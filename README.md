# pi-packages

An npm workspaces monorepo for Pi extensions:

| Package | Purpose |
| --- | --- |
| [`pi-auto-review`](packages/pi-auto-review) | Model-backed boundary approval broker and permission-system authorizer |
| [`pi-reviewed-escalation`](packages/pi-reviewed-escalation) | Optional exact-command approval for host Bash execution |
| [`pi-sandbox`](packages/pi-sandbox) | Anthropic Sandbox Runtime-backed Bash sandbox, with an optional process-backed subagent provider |
| [`pi-statusline`](packages/pi-statusline) | Configurable footer with Git, session usage, themes, and interactive configuration preview |

The layout follows the package-per-directory structure used by
[`gotgenes/pi-packages`](https://github.com/gotgenes/pi-packages). The
extensions are published to npm as `@erichll/pi-auto-review`,
`@erichll/pi-sandbox` and `@erichll/pi-statusline`; the matching unscoped names
are owned by unrelated projects. The repository can also be installed as one Git-backed Pi package.

## Platform status

The platform status and security setup below apply to `pi-auto-review` and
`pi-sandbox`. The standalone statusline requires only Node.js and Pi 1.0;
see its [README](packages/pi-statusline/README.md) for local loading and configuration.

- Linux: bubblewrap filesystem/network isolation and end-to-end sandbox paths
  are tested.
- macOS x64/arm64: Sandbox Runtime uses native Seatbelt profiles; deterministic
  broker orchestration is covered on Linux, while native smoke coverage is
  still pending.
- Windows: not supported.

## Requirements

- Node.js 22.19 or newer
- npm (the selected compiler version is recorded in `package.json`)
- Pi 1.1.0 or newer
- `@gotgenes/pi-permission-system` 40.1.1 or later
- Linux: `bubblewrap`, `socat`, and `ripgrep`

## Development

```bash
npm install
npm run check
npm test
```

Start Pi from this repository root to load the local package through
`.pi/settings.json`. Local source is agent-writable, so development runs must
explicitly opt in with
`PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1 pi --approve`.

## Installation

Install the security packages at user scope. Load `pi-auto-review` first so its
broker service is available when `pi-sandbox` starts:

```bash
pi install npm:@erichll/pi-auto-review
pi install npm:@erichll/pi-sandbox
```

The statusline is independent of the two security packages and does not require
the permission system:

```bash
pi install npm:@erichll/pi-statusline
```

Alternatively, install a reviewed, immutable repository tag or commit as one
Git-backed package:

```bash
pi install git:github.com/erichll/pi-packages@v0.1.1
```

Do not pass `-l` with either installation method: project-local installation
would put the security controls back under the agent-writable workspace. Pi
installs user npm packages under `~/.pi/agent/npm/` and Git packages under
`~/.pi/agent/git/`. The packaged sandbox denies writes to its installed package
root and global Pi security configuration.

Production runs must not set `PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV`; that escape
hatch is only for loading this repository directly during development.

For a private repository, use the SSH form and make sure the host has a GitHub
SSH key with read access:

```bash
pi install git:git@github.com:erichll/pi-packages@v0.1.1
```

Enable the authorizer in the permission-system configuration:

```json
{
  "authorizerChain": ["pi-auto-review"],
  "permission": {
    "bash_escalated": "ask",
    "external_directory": "ask"
  }
}
```

`pi-auto-review` publishes a cross-extension broker service. The local
`pi-sandbox` package consumes that service, owns Bash execution, and routes
network connections through Sandbox Runtime's reviewed proxy. Its default
`builtin` provider also owns process-backed subagent execution, including
persistent background RPC sessions, follow-up, and nested handoff. Set the
trusted global provider to `pi-subagents` to let that extension own
orchestration under the required native-background protection mode
(`pi-subagents >=0.76.1`, deterministically validated on 0.90.0).
That mode validates a canonical agent whitelist and restricts children to
`bash`, `read`, `grep`, `find`, and `ls`; writes go through sandboxed Bash. It
is not whole-worker process isolation. Keep the default `builtin` provider for
that guarantee. Do not load another extension that also replaces Pi's Bash
tool. See the package READMEs for provider, platform, and trust-boundary details.

## Development and release verification

Run deterministic checks with `npm run check` and `npm test`. The external
provider peer dependency is the range `pi-subagents >=0.76.1` with no upper pin,
and the development dependency follows `^0.90.0`. The compatibility gate
verifies package layout, discovery, ceiling registration, launch guards, and
child acknowledgement. Its model portion uses
only already-exported credentials and prints `SKIP` rather than claiming
success when model setup is absent.

To test upstream updates immediately without opening a PR or changing either
repository, run **Preview dependency compatibility (test only)** on `main`:

```bash
gh workflow run compat-preview.yml --repo kyuz0/pi-packages --ref main
```

The preview generates the candidate lock and source selections in a disposable
runner and runs the same deterministic source suite against that candidate. Its
artifact records the generated patch, resolution and source tree, but cannot
trigger the publisher. No publication credentials or paid-model secrets are
used. Preview success is source-side evidence only, not packaged Pi/FrostPi
qualification. The scheduled maintenance path below still verifies the packaged
clients against the exact PR head before any merge.

The existing compatibility workflow runs deterministic tests on pushes, pull
requests and each night. Its nightly refresh checks stable dependency releases,
updates workspace declarations and the lock, and selects matching native source
archives with verified checksums. It prepares one dependency PR and explicitly
dispatches its read-only checks. GitHub can hold workflow-created PR checks for
approval. Resolution runs without publication credentials. A separate main-defined
publisher validates the transferred metadata's base, tree and originating run,
waits for the exact candidate's checks, and completes the normal merge. It can
resume a successful check run after interruption. Version-only updates merge through the
repository's normal rules after the complete candidate matches an update
regenerated from trusted `main`. Identical pending updates retain their existing
commit and checks. Changes to patches, scripts or policy require review. Failed
checks keep the current source and identify the update that needs repair.

The read-only consumer gate overlays the exact source on Factory's published Pi
image and exercises delegated work and approvals in Pi and FrostPi with a
synthetic model. It records the Factory revision and image digest. Native helper
compilation runs inside that image.

The optional paid-model job runs only when explicitly selected in a manual
maintenance workflow run on `main`, with `PI_SUBAGENTS_GATE_MODEL` and a matching credential
secret configured. Dependency candidates receive no model credentials.

## Container policy entry points

Container launchers can load `packages/pi-auto-review/src/container-approval-mode.ts` for manual or disabled approvals, using `SANDBOX_APPROVAL_MODE=manual|off`. `packages/pi-sandbox/src/container-child-policy.ts` applies the selected approval, permissions and inner-sandbox settings to child sessions. The launcher supplies `/opt/sandbox/options.json` and the policy configuration; automatic review uses the normal auto-review entry point.
