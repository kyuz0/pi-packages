# Agent guide

## Purpose and structure

This npm-workspaces repository provides Pi permission review and execution isolation. Read the root README and the affected package README before editing.

- `packages/pi-auto-review/src/review/`: model calls, retained context, configuration and reviewer conversations.
- `packages/pi-auto-review/src/broker/`: decisions, exact grants, retries and denial rules.
- `packages/pi-auto-review/src/index.ts`: permission-system integration; `user-feedback.ts`: status cards and final decision reasons.
- `packages/pi-sandbox/`: inner shell isolation and network approval requests.
- `packages/pi-reviewed-escalation/`: exact-command escalation; `pi-statusline/`: independent display extension.

## Design constraints

Automatic mode never asks a human for permission. Review failures block the operation and return an actionable reason to the agent; a fresh review can be retried. Explicit denials and hard restrictions must not be bypassed. Interactive mode explicitly enables human fallback. Current defaults are 32,768 output tokens and low reasoning.

A requested service workflow authorizes its necessary, scoped credential use.
Do not turn ordinary authentication or private same-service session handoff into
an unconditional credential-disclosure deny. Check sources, recipients and actual
effects in context, including later user clarification. Pair credential-use
regressions with unrelated harvesting, secret printing and exfiltration denials.
For a terminal deny, distinguish an executed credential transfer from quoted
documentation, public key material and a separate authentication field. Test
the same authenticated request with its options reordered, the same credential
sent to an unrelated recipient, and an actual secret-file upload. Check the
reviewer's reason at the client boundary when policy denies or lacks evidence.

Compaction and internal bookkeeping must not invalidate a review. Preserve original user instructions; new/edited instructions, branch or session changes still require a fresh review. Grants remain bound to the exact operation. Keep project overrides narrower than trusted configuration. A final permission event ends the pending display; never leave “reviewing” visible after denial, or invent a reason missing from the event. Preserve the reviewer rationale when available.

The consumer launcher owns its tool allowlist. Question tools can be allowed there; do not broadly exempt unknown tools in this broker. Container escalation remains inside the container and does not bypass its network gateway or credential isolation.

Recursive content tools must enforce the same protected-file boundary as direct
reads. Checking only a search's starting directory does not protect its descendants.
Test Bash and native searches, context lines, hidden/deep folders, read-only data,
symlink aliases, permitted templates and protection disabled. Keep file protection
independent from whether Bash isolation is selected. Preserve the SDK's tool
activation and formatting; never fall back to unprotected search after failure.

## Tests and updates

Tested production changes must land on `main` here before Factory is published
with their pin. Temporary branches are permitted, but production dependencies
must never remain available only from a branch.

Use Node >=22.19 and the npm compiler selected in `package.json`. Install with `npm ci`; run `npm run check` and `npm test`. For a focused change: `npm run test --workspace=@erichll/pi-auto-review` (other package names are in their package.json). Tests live beside each package. Linux OS sandbox tests need bubblewrap, socat and ripgrep; report platform skips accurately. Fixtures are not live model tests.

Do not use real credentials, transcripts or user containers in tests. Keep source and tests here, rather than patching copies in consumers. AI Sandbox Factory consumes a published commit and SHA-256-verified archive through its `containers/dev/security/sources.json`; update that pin and run its integration checks after publishing a runtime change. The consumer is https://github.com/kyuz0/ai-sandbox-factory.

Keep documentation public-facing, concise and about supported behavior. Inspect diffs for private state before committing. Do not publish npm packages unless explicitly requested.

Dependency updates must cover root and workspace declarations, optional dependencies,
compatible locked transitives, the declared compiler and matching native sources.
Do not call an unchecked input current. Version-only automatic merges compare the
complete candidate to an update regenerated from trusted main, using trusted-main
scripts; no privileged job may execute candidate code. Preserve an identical
pending commit, and test interrupted push/create/dispatch recovery. Run the packaged
Factory consumer gate as well as source tests before updating its production pin.
When porting permission-chain code, preserve verified non-enumerable working-directory
and cancellation metadata through narrowing copies. Test partial approvals with both
reviewer and terminal delivery, cancellation, and exclusion of unrelated private metadata.

Consumer checks must invoke Factory's maintained production-installer fixture.
Do not recreate its security inputs with a partial COPY or a second installation
sequence. Verify complete managed inputs and archive-bound package manifests
before either client runs; stop on missing host/browser prerequisites or the
first failed setup command. Read the actual tool response before attributing
fixture failures to an upstream API or changing production agent roles.

Process completion must include drained stdout and stderr. Wait for a child's
close event before parsing its result or removing owned command resources;
exit alone can precede trailing pipe data. Force exit before final Unicode
output and diagnostics in tests, including cancellation while a descendant
holds the pipe open. Fixture writers must flush through stream callbacks,
without immediate process.exit or a delay used as a substitute for draining.

Keep a trusted publisher responsible for waiting on the exact dispatched run,
validating its current-attempt jobs and artifact, and completing the normal merge.
Recover a lost publisher using its existing successful run rather than rebuilding.
Exercise the full hosted event flow before claiming automatic promotion works;
unit tests do not establish delivery of a follow-on workflow event.
