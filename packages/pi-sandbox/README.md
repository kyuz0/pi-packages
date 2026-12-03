# @erichll/pi-sandbox

`pi-sandbox` is a Linux and macOS process sandbox for Pi backed by Anthropic's
`@anthropic-ai/sandbox-runtime`. It protects main-agent Bash commands and can
also run complete process-backed subagent trees inside independent sandboxes.
Managed launchers can also protect native Pi content searches.

## Contents

- [Security model](#security-model)
- [Linux requirements](#linux-requirements)
- [Subagent provider](#subagent-provider)
  - [`pi-subagents` native-background tool boundary](#pi-subagents-native-background-tool-boundary)
- [Network domain policy](#network-domain-policy)
- [Optional host IPC fallback](#optional-host-ipc-fallback)
- [Additional trusted read paths](#additional-trusted-read-paths)
- [Installation](#installation)
- [Development](#development)
- [Upstream](#upstream)

## Security model

- Linux uses bubblewrap mount/network namespaces and seccomp.
- macOS uses generated Seatbelt profiles.
- Filesystem access is a static policy: reads outside the allowed regions and
  writes outside the workspace fail closed. Runtime filesystem denials are not
  converted into dynamic grants because Sandbox Runtime does not expose a
  trustworthy filesystem ask callback.
- Network policy is evaluated as static deny, then static allow, then dynamic
  review. Each unmatched public destination is sent to `pi-auto-review` as a
  canonical hostname and concrete port. An approval applies only to that
  connection.
- Every Bash command and persistent subagent session owns a separate broker
  process and Sandbox Runtime manager. Concurrent workers therefore keep
  independent policy, proxy, approval, and cleanup lifecycles.
- Each sandboxed command is given a **private, writable temp directory**: a
  fresh `pi-sandbox-tmp-*` subdirectory of the host temp tree that is added to
  the sandbox's read/write allowlists, with the command's `TMPDIR`, `TMP`, and
  `TEMP` pointed at it. Only that isolated directory is writable — the shared
  host temp root (e.g. `/tmp` itself) stays read-only to the sandbox — and it
  is removed when the command exits. If the host temp directory is unavailable
  (e.g. a read-only `/tmp`) the command degrades to the previous denied-temp
  behaviour rather than failing.
- Project and global Pi security configuration, the trusted extensions tree,
  the installed package, Git hooks, and other Sandbox Runtime mandatory paths
  remain write-protected.
- Common workspace secrets are write-denied by default: root-level `.env`
  variants, `secrets/` / `.secrets/`, plus a shallow scan for nested `.env*`,
  `*.pem`, `*.key`, `*.p12`, and `*.pfx`. Template files such as
  `.env.example` stay writable. On macOS, additional globs also block nested
  creates; Linux Sandbox Runtime only enforces literal paths, so nested creates
  of new secret files remain a residual risk outside the scanned set.
- With `filesystem.credentialRoots` configured and
  `filesystem.protectCommonCredentialFiles` enabled, recursive Bash and
  native grep searches cannot read `*.env`, `*.env.*`, `*.pem` or `*.key`
  beneath the workspace and configured credential roots. `*.env.example`
  remains readable. Linux resolves these patterns when each command starts.
  The trusted `filesystem.credentialRoots` setting includes read-only data folders without granting
  write access. Omitting it retains the existing shell-only policy and native
  grep registration.
  Disabling `protectCommonCredentialFiles` restores ordinary credential-file access.
- Native grep keeps Pi's parameters, formatting and activation defaults. It runs
  inside the filesystem boundary, including context-line reads. Launchers that
  disable Bash isolation can load `src/grep.ts` instead of `src/index.ts` to retain
  file protection without replacing Bash. Track both paths when changing modes.
- Optional host IPC execution is disabled by default. When enabled, every
  complete host command still requires a one-shot `pi-auto-review` or human
  approval and runs outside the OS sandbox.

Windows is not supported by this Pi adapter.

## Linux requirements

Install the native helpers before loading the extension:

```bash
sudo apt-get install bubblewrap socat ripgrep
```

Unprivileged user namespaces must be available. On Ubuntu 24.04+, either
configure an AppArmor profile for bubblewrap or disable
`kernel.apparmor_restrict_unprivileged_userns`.

macOS uses built-in Seatbelt support but still requires `ripgrep`.

For Bun-compiled standalone Pi, install **Node.js >=22.19.0** and include its
`bin` directory as an absolute entry on `PATH`. The sandbox broker runs in that
separate Node process; built-in subagents launch the Pi executable directly.
If no usable `node` is found, the command fails before execution. Node-based Pi
and ordinary `bun cli.js` launches use their existing JavaScript runtime.

## Subagent provider

The provider is selected from the configuration (`~/.pi/agent/extensions/pi-sandbox/config.json` globally or `.pi/extensions/pi-sandbox/config.json` project-locally):

```json
{
  "subagents": {
    "provider": "builtin"
  }
}
```

Supported modes:

- `builtin` (default): register the process-backed `subagent` tool and sandbox
  each complete worker process tree.
- `pi-subagents`: let `pi-subagents >=0.76.1` own orchestration under the required
  native-background tool boundary described below.
- `off`: protect Bash only.

### `pi-subagents` native-background tool boundary

This provider requires `pi-subagents >=0.76.1` (deterministically validated on
0.76.1) and fails closed if its public ceiling API, module layout, or internal
discovery layout drifts. The peer dependency is a floor with no upper pin; the
loader's explicit export and layout checks are the real gate. On Node, the
loader aliases the `@earendil-works/pi-tui` host peer to the running Pi package.
On Bun, including compiled Pi, it passes Pi's `pi-tui` and `typebox` module
objects into its internal loader, so those peers can be embedded in Pi instead
of installed beside `pi-subagents`.
Configure both the protection mode and a non-empty canonical whitelist:

```json
{
  "subagents": {
    "provider": "pi-subagents",
    "protection": "native-background-tools",
    "allowedNativeAgents": ["worker", "reviewer", "scout"]
  }
}
```

The `pi-subagents` config at
`~/.pi/agent/extensions/subagent/config.json` must also contain
`"scheduledRuns": { "enabled": false }`. Every launch must explicitly set
`async: true`. Only direct single-agent launches are supported. Public
`workflowScript` / `workflowScriptPath` children disable ambient
extensions upstream, so both are rejected along with named workflows, schedules,
configuration mutations, resume, nested subagents, and external runners.

Every child is constrained by the upstream capability ceiling to `bash`,
`read`, `grep`, `find`, and `ls`. The child loads ambient extensions and must
acknowledge `@erichll:pi-sandbox`; writes can therefore occur only through the
sandboxed Bash tool. `write`, `edit`, MCP, and other extension tools are not
available.

| Capability | `builtin` | `pi-subagents` protected mode |
| --- | --- | --- |
| Outer worker sandbox | Yes | No |
| Bash sandbox | Yes | Yes |
| Persistent follow-up | Yes | Yes |
| Public async `workflowScript` | No | No (ambient extensions disabled upstream) |
| Schedules / named workflow resources | No | No |
| Child tools | Configured parent tools | Fixed five-tool ceiling |

Before a release, run the deterministic and model-backed portions of
`npm run gate:pi-subagents`. See
`docs/compat-notes.md` for the recorded compatibility seams and how each is
verified on upgrade.

The configuration parser rejects malformed JSON, unknown fields, and unknown
providers instead of silently weakening isolation.

## Network domain policy

Domain authorization can be configured globally at
`~/.pi/agent/extensions/pi-sandbox/config.json` or project-locally at
`.pi/extensions/pi-sandbox/config.json` (merged with union semantics):

```json
{
  "network": {
    "strictAllowlist": false,
    "allowedDomains": [
      "github.com",
      "*.github.com",
      "registry.npmjs.org:443"
    ],
    "deniedDomains": [
      "uploads.github.com",
      "*:22"
    ]
  }
}
```

Entries support exact domains, strict-subdomain wildcards such as
`*.example.com`, and an optional `:port` restriction. A bare `*` (optionally
with a port) is accepted only in `deniedDomains`. Values are trimmed and
deduplicated, and malformed or unknown configuration fails closed.

The precedence is deterministic:

1. A matching `deniedDomains` entry rejects the connection.
2. Otherwise, a matching `allowedDomains` entry permits it without review.
3. Otherwise, if `strictAllowlist` is `true`, the connection is denied without
   invoking the Runtime ask callback, model review, or human approval.
4. Otherwise, the canonical public hostname and port enter the existing
   one-shot auto-review or human approval flow.

Both arrays default to empty and `strictAllowlist` defaults to `false`, preserving
the existing per-connection approval behavior. The setting accepts only a boolean.
With strict mode and an empty allowlist, all proxied destinations are denied.
`deniedDomains: ["*"]` also blocks allowed entries because deny rules take priority.
The same network policy governs main-agent Bash, user Bash, built-in subagents, and the
sandboxed Bash tool loaded by protected native `pi-subagents` children.

For a worker restricted to explicitly approved inference endpoints:

```json
{
  "subagents": { "provider": "builtin" },
  "network": {
    "strictAllowlist": true,
    "allowedDomains": ["inference.example.com:443"],
    "deniedDomains": []
  },
  "hostIPC": { "mode": "off" }
}
```

Replace the example hostname with your approved endpoint. Global and project
`strictAllowlist` values merge with logical OR: a project cannot disable strict
mode required globally. Domain lists still form unions, so a project **can add
allowed destinations**. Both files are trusted policy inputs; the global allowlist
is not an administrative upper bound on project permissions.

Strict mode cannot be combined with `hostIPC.mode: "ask"`, since host execution
would escape the network sandbox. The effective configuration is rejected before
tools or workers are created; set Host-IPC mode to `off`. This is checked after
global/project merging, and again after an embedding's Host-IPC override.

Configuration is loaded when the extension is registered. Existing persistent
workers keep their policy through follow-up, and handoff workers receive the same
configured policy. Reload the extension and create new workers to apply file
changes; there is no configuration hot reload. Broker startup failure never retries
the worker outside the sandbox, and unavailable approval services cannot relax a
strict network denial.

Domain allowlists are not a complete data-loss-prevention boundary. A
multi-tenant or user-uploadable destination such as `github.com` can itself be
an exfiltration channel; grant only the narrow domains and ports you intend.
Real package-manager traffic may require additional hosts—for example, PyPI
downloads commonly use `files.pythonhosted.org`. `pi-sandbox` never infers or
silently adds those domains.

Native background runner initialization itself is outside the OS sandbox.
Only the child's Bash modification channel is sandboxed. Select `builtin` when
the entire worker process tree must be contained by Sandbox Runtime.

## Optional host IPC fallback

Some host services expose only a Unix socket that the OS sandbox cannot use.
The trusted global configuration can enable an approval-driven local Bash
backend for those commands:

```json
{
  "hostIPC": {
    "mode": "ask",
    "preflightCommandPrefixes": ["tmux", "/usr/bin/tmux"],
    "retryOnUnixSocketError": true
  }
}
```

`mode` is `off` by default and only accepts `off` or `ask`. Prefixes are
trimmed, deduplicated, and must be non-empty. A prefix matches only at the
start of the trimmed command and must end at whitespace or the end of the
command. Prefixes select commands for review; they never authorize execution.
The reviewer and one-shot grant are bound to the full command and working
directory.

With `retryOnUnixSocketError` enabled, commands not selected for preflight
still run in Sandbox Runtime first. A single host retry is considered only
after a nonzero exit whose stderr identifies both `Operation not permitted`
and a socket/connect/IPC operation. The original output is retained, and the
approval warns that the first attempt may already have had partial side
effects. Successful, timed-out, or aborted commands are never retried.

Host forwarding is intentionally unavailable inside built-in subagents in
this version. It is also incompatible with `network.strictAllowlist: true`.

## Additional trusted read paths

The trusted global configuration may append absolute paths to the sandbox's
default read allowlist. This is useful for executables installed below the
otherwise-denied home directory:

```json
{
  "subagents": {
    "provider": "builtin"
  },
  "filesystem": {
    "additionalAllowRead": [
      "/home/user/.local/bin/rtk"
    ]
  }
}
```

`filesystem.additionalAllowRead` must be an array of absolute paths. These
paths extend the defaults; they do not replace the workspace, Node.js, or
Sandbox Runtime read permissions. Keep entries as narrow as possible and
prefer an exact executable path over allowing an entire bin directory.

Persistent built-in sessions support `start`, `follow_up`, `wait`, `status`,
`stop`, and nested `handoff` operations. At most four sessions are live at
once, and nesting depth is capped at three.

## Project-level configuration and read-only protection

In addition to user-level configuration at `~/.pi/agent/extensions/pi-sandbox/config.json`,
`pi-sandbox` supports project-level configuration placed at:

```
.pi/extensions/pi-sandbox/config.json
```

When present, project configuration is merged with global configuration:

- Array policies (`additionalAllowRead`, `allowedDomains`, `deniedDomains`, `preflightCommandPrefixes`) form a deduplicated union.
- Scalar settings (`provider`, `mode`, `retryOnUnixSocketError`) allow project-level overrides.
- `network.strictAllowlist` uses logical OR: `true` in either file enables it.
  Both configuration files are trusted; project allowlist additions remain effective.
- `filesystem.protectCommonCredentialFiles` also uses logical OR. A project may
  enable the protection but cannot disable a protection required globally.
- The merged configuration must not enable both strict allowlist and Host-IPC `ask`.

**Read-only Security Guarantee**:
Project-level configuration is explicitly protected in the sandbox policy (`denyWrite`),
meaning sandboxed tasks can read `.pi/extensions/pi-sandbox/config.json` but can never
tamper with or overwrite it from within the sandbox.

```bash
pi install npm:@erichll/pi-auto-review
pi install npm:@erichll/pi-sandbox
```

Do not install security packages project-locally. Development loading from
this repository requires `PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1`.

## Development

From the monorepo root:

```bash
npm install
npm run check
npm test
npm run gate:pi-subagents
```

`gate:pi-subagents` verifies the pinned development dependency's package layout,
discovery behavior,
capability ceiling, and protected launch policy in an isolated temporary agent
directory. It never reads or updates production Pi configuration. Model-backed
acceptance requires `PI_SUBAGENTS_GATE_MODEL` and an already-exported matching
credential; missing prerequisites are reported as `SKIP`. The current peer
floor and development baseline are Pi 1.1.0, with pi-subagents 0.76.1 and
`typebox >=1.3.36`. The deterministic and model-backed native-baseline /
protected-child gates pass on this baseline.

The test suite covers real Linux Sandbox Runtime enforcement when its native
dependencies are installed, plus deterministic broker, network approval,
process cleanup, concurrency, and cross-platform orchestration tests.

## Upstream

Sandbox Runtime is an Apache-2.0 licensed research preview:
<https://github.com/anthropic-experimental/sandbox-runtime>.

### Additional writable folders

Trusted configuration can set `filesystem.additionalWriteRoots` to absolute paths.
Each root receives the same configuration and secret-file protections as the
working directory. Project configuration cannot add write roots. In a managed
container, configure these in `/opt/pi-security/config/sandbox.json`.

### Common credential files

`filesystem.protectCommonCredentialFiles` defaults to `true`. The default
policy then blocks writes to common workspace credential files and directories,
including `.env` variants, key material and `secrets` directories. Set it to
`false` only when the agent should be able to read and write those files like
other workspace files. Sandbox configuration, extension files, network policy
and paths outside the configured write roots remain protected.

## Container browser adapter

The container browser adapter keeps an encrypted Betterwright credential vault
at `~/.betterwright/vault`, separate from its temporary browser profiles. Browser
sessions share the vault; closing a session removes its profile and retains saved
credentials. The browser API lists account metadata and fills credentials only
on matching sites. Human logins in the native browser viewer are not saved automatically; native
password saving is disabled. Each session uses a private display with native tabs
and popups. A closed or crashed browser restarts on the next browser tool call.

After the user signs in, `browser_session_export` can save cookies matching one
exact service URL for an authorized local script. It returns a private file path
and count, never cookie values. The file contains a Cookie header value (not a
Netscape cookie jar), is mode 0600 in a 0700 directory, and stays outside the
workspace. Native file tools cannot read it; an explicitly reviewed outer-shell
client can use it only for the same service. Do not print it, send it to advisors,
or commit it. Re-export when the login expires. Matching respects domain, path,
Secure and expiry; partitioned and unrelated-service cookies are excluded.

Run `test/browser-session-export.test.mjs` with the package unit suite. In a
disposable Factory browser container, run `test/browser-session-lifecycle-check.mjs`
for close, crash and abort cleanup, missing-browser and wrong-origin rejection,
and continued browser/viewer use after export. Factory's `TESTING.md` covers the
rendered popup login and actual Pi/Pendant private-client workflow.

Run `test/browser-vault-check.mjs` inside a disposable Factory browser container
to check shared storage, origin matching, file permissions, trusted filling and
password redaction with synthetic credentials.

The Factory image supplies TigerVNC, Openbox, noVNC and the WebSocket transport.
Run `test/browser-lifecycle-check.mjs` in a disposable Factory browser container
to check transient startup failure, queued start versus close, concurrent close
and adapter reuse. Factory's `TESTING.md` covers rendered interaction, popup and
tab switching, crash recovery and container-bound relay cleanup. Run browser
integration suites sequentially within the container's process limit.

## Factory browser development

Start a local development server with `bash_escalate` or the editor terminal,
then navigate the managed browser to `http://localhost:PORT`. Ordinary sandboxed
Bash uses a separate network namespace. Browser loopback requests stay inside
the development container; external requests retain the configured proxy policy.
HTTP, HTTPS tunnels, WebSockets and popup tabs use the same routing. Internal
proxy and browser-control listeners are reserved.

Factory additionally grants shared container `/tmp` scratch access. Private
command temporary directories and approval IPC live outside that shared tree.
