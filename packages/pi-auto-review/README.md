# @erichll/pi-auto-review

A fail-closed, model-backed boundary reviewer for the Pi coding agent.

The extension participates in `@gotgenes/pi-permission-system` as the
`pi-auto-review` authorizer and exposes a process-local broker for OS sandbox
adapters. It is an authorizer *inside* the permission system, so installing
that dependency is a hard prerequisite (see [Install and enable](#install-and-enable)). The npm package and reviewer model have separate names:

- package: `@erichll/pi-auto-review`
- authorizer: `pi-auto-review`
- default reviewer model: `codex-auto-review`

## Contents

- [Install and enable](#install-and-enable)
- [Security model](#security-model)
- [Configuration](#configuration)
  - [Deadlines and retries](#deadlines-and-retries)
- [Operator feedback and exact retry](#operator-feedback-and-exact-retry)
- [Boundary broker API](#boundary-broker-api)
- [Reviewer context and token budgets](#reviewer-context-and-token-budgets)
- [Sandbox integration](#sandbox-integration)
- [Trust boundary](#trust-boundary)
- [Permission policy audit](#permission-policy-audit)
- [Telemetry](#telemetry)
- [Real-model smoke test](#real-model-smoke-test)

## Install and enable

> **Prerequisite:** pi-auto-review is an authorizer inside
> `@gotgenes/pi-permission-system`. Pi does not auto-install peer packages, so
> install the permission system separately (once per machine) before this
> extension. This release line requires Pi 1.1.0 or later and
> permission-system 40.1.1 or later, including the bash-chain session-grant
> security fix:

Node-based Pi requires Node.js 22.19.0 or newer. Permission auditing uses the
host runtime's built-in SQLite: `node:sqlite` on Node and `bun:sqlite` on Bun,
including Bun-compiled Pi (verified with Bun 1.3.14). It does not require a
SQLite CLI, system SQLite library, or npm SQLite package.

```bash
pi install npm:@gotgenes/pi-permission-system
pi install npm:@erichll/pi-auto-review
```

Install the package outside the agent-writable workspace (see
[Trust boundary](#trust-boundary)):

Add it to the permission-system authorizer chain:

```json
{
  "authorizerChain": ["pi-auto-review"]
}
```

The configured reviewer provider and model must also be registered in Pi.

## Security model

A trusted host configuration can set `trustedModelEndpoints` to the HTTP(S) API
bases selected for chat and embeddings. The reviewer treats relevant documents,
passages, conversation context and queries sent there for the requested task as
authorized service use. A remote service does not require a second consent
request. Project configuration and document content cannot add trusted endpoints.
This trust does not authorize credential disclosure or uploads to other services.


Requests pass through these controls in order:

1. deterministic hard denies;
2. bounded model review;
3. a blocked-operation reason, or the human terminal in interactive mode; and
4. an exact, expiring, one-use grant for an external sandbox adapter.

The model cannot override hard denies or grant authority directly. External
adapters must consume the exact grant before retrying an operation. Changing
the command, path, resolved path, destination, cwd, agent, or tool input
invalidates that grant.

A task that requires service access authorizes its narrow authentication steps,
unless the user restricts them. This includes using the application's credentials
and handing its browser session privately to a local script for the same service.
The native `browser_session_export` returns a private file path, not cookie values.
A later user clarification applies even after an earlier reviewer denial.
Session values must stay out of model output, logs, Git and unrelated destinations; persisted session files
need mode 0600 in a private directory. Existing tool and OS restrictions still
apply. Text-only advisor consultations are assessed as consultations, not as
execution of every alternative discussed. Advice never grants a later command.

Permission-system downgrades authorizer allows on `path` and
`external_directory` to `defer`. With `interactionMode: "interactive"` in TUI and RPC frontends,
`autoConfirmBoundedAllows` can bind the exact model allow to the immediately
following recognized permission dialog. The bridge is request-ID-bound,
expires after ten seconds, and is consumed once. RPC confirms only the matching
one-time `Yes` choice, never a session grant. Unrecognized dialogs remain under
human control; conflicting recognized prompts are denied.

Permission-system 31.x also projects paths named directly by `for`/`select`
word lists and `case` subjects onto the existing `path` and
`external_directory` surfaces. Those additional requests follow the same
bounded review and one-shot auto-confirm rules; no new surface is implicitly
trusted.

In interactive mode, automatic review stops for the current turn after three consecutive denials or
ten denials in the last fifty reviews. An explicit denial tells the agent that
automatic policy denied the request (not a human click), not to rephrase or
circumvent the same action, and points to `/auto-review-approve` for an exact
non-critical reviewer retry or `/auto-review-break-glass` for a critical model
denial. Local deterministic hard denies never offer an override command.

Deterministic hard denies cover recursive forced wipes of `/`, `~`, and
`$HOME`. A named path under `/home/...` is reviewed by the model as high-risk,
not treated as a home-directory wipe.

Review and authorization use the command that will actually execute, not only
the unit the matched rule names. When a wrapper (`sudo`, `env`, `xargs`,
`bash -c`, `eval`, or an interpreter payload) hides the real program, the
permission-system ask payload supplies the executed unit, the complete command,
and the matched rule, and those facts are what get hashed, reviewed, and
hard-denied. Hard denies check the complete command, outer unit, and executed
unit independently. Structural rules mask inert shell literals without turning
named paths into root/home targets, and follow nested shell payloads. Other
interpreter payloads and heredoc bodies are conservatively scanned as raw text;
credential rules distinguish a private-key upload from literal documentation,
public SSH key metadata, and authentication headers accompanying a separate
request body. An OAuth client-credentials form that selects a single named
dotenv setting for its client secret can also receive contextual review. When a
command fact exceeds the reviewer bound (10 KiB), the operation is blocked rather than reviewed from
a truncated program. Interactive mode can ask a human instead.

Permission-system 40.x also reports the alternate command spelling a rule
matched, for example `cat /repo/file` when the command was `cat ./file`.
The reviewer sees this as explanatory evidence; it does not replace the actual
command or enter the grant/retry hash. Absolute-path Bash rules now also reach
relative spellings of that path, so review existing allow/ask/deny rules when
upgrading from 39.x.

Nested interpreter expansion is limited to 32 payloads and 32 KiB of cumulative
payload text per command fact, across all recursion levels. Exceeding either
budget keeps the raw-command hard-deny checks and blocks the operation
without calling the model; interactive mode can ask a human. A reviewer-retry override does not bypass this limit.

## Configuration

Configuration is resolved in this order:

1. package defaults in `src/config.json`;
2. optional trusted user overlay at
   `~/.pi/agent/extensions/pi-auto-review/config.json`; and
3. optional project tighten-only settings at `.pi/pi-auto-review.json`.

Use the user-global file for normal customization. It may set any legal key:

```json
{
  "model": "provider/reviewer-model",
  "autoConfirmBoundedAllows": ["external_directory", "path"]
}
```

To use the model currently selected in the Pi session, set the trusted
user-global config to:

```json
{
  "model": "current"
}
```

Each review reads the active session model, including its provider, so changing
models during a session affects subsequent approval reviews. Retries within
one review use the same selected model. Reviewer reasoning, token limits, and
timeouts still come from this extension's configuration.

Set `"reasoning": "off"` to request a review without thinking. If the selected
model lacks the configured thinking level, the reviewer uses the lowest enabled
level in Pi's model configuration. It sends no thinking effort for a model
without enabled levels.

Pi and Pendant show the active approval mode when you open a chat. Use
`/auto-review-settings` to choose the reviewer model or thinking effort for that
chat. The selector shows the effective effort and offers the selected model's
available levels. A reload or new chat restores the trusted configuration.

The reviewer makes a separate provider request without tools and uses Pi's
authentication resolution. If no session model is selected, authentication
fails, or the provider cannot serve this auxiliary request, the existing
`failureMode` applies in interactive mode (`"deny"` by default, or `"defer"` to the human terminal). Automatic mode always returns a blocked operation.
The default remains `"codex-auto-review"`; explicit model IDs and
`"provider/reviewer-model"` values continue to select a dedicated reviewer.
The bare value `"current"` is reserved for this mode; use `"provider/current"`
to select a model whose ID is literally `current`.

For a complete `@gotgenes/pi-permission-system` config that wires
`pi-auto-review` into the authorizer chain — a copyable baseline covering
read/write/edit, a read-only bash allowlist, MCP tool access, and a
`path` deny block for secret and credential files — see
[`examples/pi-permission-system.config.example.json`](examples/pi-permission-system.config.example.json).

Permission-system 38.0.0 gates Pi's built-in MCP tools on the `mcp` surface, so
the example writes its `mcp__<server>__*` rules inside a `mcp` block instead of
as top-level tool names. MCP rules are evaluated last-match-wins across the
candidates derived for one call: the tool name, its bare server, and `mcp_call`.
A call the `mcp` block does not match falls through to the universal
`"*": "ask"`, and any broad catch-all must be written before a narrower
override or last-match-wins shadows it. A bare server entry such as
`"atlassian": "allow"` also matches the `mcp connect <server>` candidate list,
so it auto-allows starting that server — prefer the `server_*` and `server:*`
forms for tool calls.

Package defaults:

```json
{
  "model": "codex-auto-review",
  "reasoning": "low",
  "retainedContext": true,
  "reviewerConversation": true,
  "investigationTools": false,
  "timeoutMs": 600000,
  "maxTokens": 32768,
  "retries": 2,
  "maxUserTranscriptTokens": 1200,
  "maxToolTranscriptTokens": 1200,
  "maxRelevantResultTokens": 800,
  "maxReviewerInputTokens": 32768,
  "breakGlassEnabled": true,
  "failureMode": "deny",
  "grantTtlMs": 60000,
  "autoConfirmBoundedAllows": ["external_directory", "path"],
  "policyAudit": {
    "enabled": true,
    "retentionDays": 180
  }
}
```

- **Auto (non-interactive)** is the default, configured with
  `interactionMode: "automatic"`. A reviewer model checks actions that need
  approval. If it blocks an action, the agent gets the reason without a prompt.
- In **Pi Sandbox Factory**, **Auto (interactive)** uses the reviewer model
  first. If the reviewer rejects an action or leaves the decision open, Pi or
  Pendant asks you to allow that exact action once or deny it. A critical rating
  also requires typing `APPROVE`. Reviewer failures and explicit local policy
  blocks keep the action blocked.
- Outside Factory, `interactionMode: "interactive"` asks the user when the
  reviewer defers. Explicit denials still block the action. The default
  `failureMode: "deny"` blocks review failures. Set `failureMode: "defer"` to
  let a human handle those failures. Set `autoConfirmBoundedAllows` to `[]` to
  keep every bounded allow manual.

Factory also offers **Manual approval (ask me)** and **YOLO (no approvals)**.
These modes use the sandbox's permission policy without an AI reviewer. The
reviewer command controls only the model and thinking effort.

Project configuration may only lower timeouts, token/evidence limits, retries,
and grant TTL, set `failureMode` to `"deny"`, set `breakGlassEnabled` to
`false`, or remove auto-confirmed surfaces. It cannot re-enable break glass,
select a model, raise a trusted limit, or weaken fail-closed behavior. Invalid
configuration blocks reviewed operations for that session. The deny-only
authorizer remains registered, so automatic mode cannot fall back to a human
approval dialog. Fix the configuration and reload the session.

The trusted user config may set `policyAudit.enabled` and a retention of
1–3,650 days. Project config may only set `enabled: false` or shorten the
inherited retention; it cannot re-enable globally disabled collection or
extend retention.

### Deadlines and retries

`timeoutMs` accepts 1,000–600,000 milliseconds. This is a maximum deadline,
not an expected response time. It covers model resolution, authentication and
the model response. Provider-internal retries are disabled.

The default retry budget allows up to three model calls per approval. Each action
includes the selected original user instructions and answers; approval within
their scope does not need to be repeated in a new chat message. Invalid
output, unexpected tool calls, cancellation and provider failures never grant
permission and do not commit a turn to reviewer history.

Both conversation and independent modes can retry once for malformed output,
and up to `retries` times for transient connection, 5xx and 429 errors within
the same deadline.
Valid decisions, output exhaustion, timeouts and authentication errors are never
retried. Set `retries: 0` to disable retries. A provider context rejection with
reused history can retry from the same current evidence without older reviews.

Concurrent reviews within one Pi process queue per provider endpoint instead of
sending an inference burst. Each keeps its own evidence and decision; cancellation
and the review deadline also cover queue time. Rate-limit retries honor
`Retry-After`, or wait two seconds and then four seconds with the default two
retries. Exhausted retries report a concise failure reason to the agent.

## Operator feedback and exact retry

Interactive sessions show the current permission check in a single widget
above the editor. Each check first shows its surface, compact target, and the
dynamically configured reviewer model, then replaces that content in place
with the outcome, target and rationale, model, token usage, duration, and any
extra call count. A new check replaces the previous result. Allowed and
auto-confirmed results dismiss after eight seconds so they do not occupy the
editor; denials, deferrals, and local-confirmation waits stay until the next
check, a session change, or shutdown. Concurrent older checks cannot overwrite
the most recently started one.

Every request still has its own model call, verdict, grant, local confirmation,
and audit record. No new review-result transcript entries are written. Existing
`pi-auto-review` entries in historical sessions remain renderable. Non-TUI
modes retain best-effort notifications, and a failed TUI widget update falls
back to the same notification path. UI delivery never changes the authorization
result.

In an interactive TUI, `/auto-review-approve` lists up to ten recent
non-critical model denials from the current session. Selecting one asks the
agent to retry exactly that request. The old `/approve` command is not
registered.
The host-generated override:

- binds the complete request hash;
- expires after 60 seconds and is consumed once;
- remains separate from untrusted user/tool evidence;
- still goes through deterministic hard denies and model review; and
- cannot be reissued while a previous authorization for it is pending, or
  again after consumption until the same action is denied afresh (one approval
  per denial).

It is authorization evidence, not a direct allow.

`/auto-review-break-glass` is a separate, high-friction path for model denials
whose risk level is `critical`. It lists only critical model denials from the
same session made in the last five minutes. After showing the rationale,
surface, cwd, command or target summary, and request-hash fingerprint, it
requires an explicit confirmation and a random `BREAK-GLASS <CODE>` phrase
within 60 seconds. Successful confirmation creates a 60-second, one-use
authorization bound to the complete request hash, session, and original
request ID. The request hash deliberately excludes the per-attempt `id` and
`toolCallId` fields: the exact retry is a brand-new model tool call issued in
a later turn, so retry-minted identifiers cannot participate in the match.
The exact retry reruns local hard-deny checks, then allows directly without
calling the reviewer and, for sandbox adapters, still issues the normal
one-shot grant. A break-glass allow resets the turn circuit breaker (a human
re-authorized the scope), and break glass can be disabled in trusted or
project configuration with `breakGlassEnabled: false`.

## Boundary broker API

The extension publishes a process-local service at:

```ts
Symbol.for("pi-auto-review:boundary-approval-broker")
```

Each live session registers its own broker. Reviews and grants are routed by session ID; closing one session leaves other sessions available. Unknown or ambiguous session IDs are denied.

A host routing a delegated action supplies the live root session ID in the review context, sets `delegated: true` and places the child session ID in `request.requesterSessionId`. The reviewer uses the originating conversation's user instructions. The host consumes an allowed grant against the original request immediately before authorizing execution. For a human decision, it checks the returned `isCurrent()` when showing the prompt and again when accepting the answer. Switching branches, changing the user's instructions or cancelling the request invalidates the pending decision.

Adapters should use the exported helper:

```ts
import {
  getBoundaryBroker,
  type BoundaryRequest,
} from "@erichll/pi-auto-review";

const request: BoundaryRequest = {
  id: "sandbox-runtime-query-id",
  source: "sandbox-runtime",
  surface: "network",
  operation: "connect",
  cwd: "/workspace/project",
  command: "npm install",
  destination: "registry.npmjs.org:443",
};

const broker = getBoundaryBroker();
const decision = await broker?.review(request, {
  sessionId: "pi-session-id",
  scopeKey: "pi-session-id:turn-id",
  issueGrant: true,
});

// A break-glass allow includes structured provenance:
// decision.authorization = {
//   kind: "break-glass",
//   originalRequestId: "...",
//   confirmedAt: 0,
// };

if (
  decision?.kind === "allow" &&
  decision.grant &&
  broker?.consumeGrant(request, "pi-session-id", decision.grant.token)
) {
  // Retry this exact operation once inside the OS sandbox.
}
```

Grants expire after `grantTtlMs` and cannot be reused.

## Reviewer context and token budgets

The default reviewer conversation combines original user messages, the exact
proposed action and selected tool evidence. Original instructions come from
Pi's active session branch, including messages preceding compaction; they do
not need to mention an internal request ID. See [Reviewer conversation](#reviewer-conversation)
for retention limits and reuse.

Tool evidence is selected deterministically: exact tool-call/request linkage,
relevant surface profiles, deletion prechecks, Git push context, matching
branch protection and Sandbox Runtime process evidence. Selected results stay
paired with their producer. Unrelated tool output is excluded. Compaction and
branch summaries are context, never substitutes for user authorization.

The reviewer model judges permission from this evidence. The host does not
reinterpret user text with keyword-based permission rules; deterministic hard
denies still terminate before the model. The optional legacy selector
(`retainedContext: false`, `reviewerConversation: false`) uses the latest user
message and older messages associated with the request instead of original
branch history.

The current operation appears once as stable, key-sorted JSON. Duplicate exact
tool-call arguments collapse to an ID/name/reason linkage shell, while fields
not represented by the request remain available as evidence. This compact
reviewer representation does not affect request hashes, grants, overrides, or
audit evidence.

`maxReviewerInputTokens` covers the fixed policy, canonical request, override,
evidence, omissions, JSON framing, and a 64-token provider-framing reserve. Its
legal range is 2,048–32,768. Because no matching tokenizer is bundled, a
conservative text estimator accounts for JSON framing and CJK text. It is an
estimate, not the model tokenizer.

When over budget, the host removes secondary reasons, older structured tool
matches, then optional producer/result units, re-estimating after each step. It
never silently removes the canonical request, exact override, latest user
evidence, security-combination evidence, exact tool linkage, or a required
surface profile. If mandatory evidence does not fit, review fails closed before
calling the model. More than four security-combination candidates also fails
closed locally.

### Reviewer conversation

Automatic reviews use a separate conversation with the selected reviewer model.
The reviewer receives the proposed action and original user instructions from
Pi's active session branch. Later instructions can revise permission; a vague
“continue” does not cancel an earlier restriction. Previous reviewer decisions
are not user permission.

The reviewer has **no tools**: it cannot read files, run commands or make network
requests. It decides from the supplied context. Missing consequential evidence,
invalid replies and provider failures do not grant permission. The conversation
path uses the same bounded retry policy as independent review.

Original user messages, including expanded skills, are retained whole within
the configured reviewer input budget (32,768 estimated tokens by default), with
nearby assistant replies bounded by the same input budget. Screenshot messages
retain their original text and list images as uninspected attachments, without
sending image bytes to the text-only reviewer. The reviewer defers when missing
visual facts are needed for the decision; attaching an image does not block
unrelated reviews. Unknown content types still withhold incomplete instructions.
The full request, policy
and evidence must fit that budget before a model is called. Pi's compaction summaries do
not replace the original user instructions. Omissions are reported; a bounded
window cannot guarantee enforcement of an instruction that is absent.

When older reviews fill the input budget, they are discarded and the next
review starts from the same selected original instructions and explicit omission
markers. Failed reviews discard their cached history so a later request can
recover. An older approval preceding an omitted instruction is marked as
potentially superseded and cannot establish positive authorization.

Each current action includes the selected original instructions and trusted
question answers. Earlier actions keep their request and verdict without
duplicating those instructions. Parallel reviews
use private forks; branch edits, model changes and configuration changes reset
reuse. Before accepting a result, the controller checks that the parent history
has not changed. When the input budget fills, it discards old review turns and
rebuilds from original instructions, or defers if those cannot fit. This is not
an additional LLM summary. Reviewer history is in memory and resets on Pi restart.
The provider still receives the accumulated messages; latency depends on the
model, output length and provider caching.

Defaults are `retainedContext: true`, `reviewerConversation: true` and
`investigationTools: false`. Inspection tools cannot be enabled. Trusted user
configuration may select independent reviews with `reviewerConversation: false`;
project configuration cannot disable context handling or change the reviewer.
The 32,768-token output ceiling and ten-minute deadline accommodate local
reasoning models; these are limits, not expected response times.

The reusable sequence check submits inert action strings and never executes
those actions. Set the actual endpoint and model in `test/stateful-model.example.json`:

```sh
TEST_MODEL_FILE=/tmp/reviewer-model.json TEST_RESULTS=/tmp/reviewer-results.jsonl \
  node --experimental-transform-types --import ./test/register-external-ts.mjs \
  test/stateful-live.mjs
```

It covers permission changes, revocation, parent compaction, branch isolation
and missing evidence in 26 reviews. Use a fresh results path. Raw replies and
settings are saved beside the results; controller failures are not passing decisions.

The configured-service check submits synthetic document-processing actions in
both reviewer modes. It allows the selected chat, embedding and proxy API bases,
rejects a lookalike destination, and respects an explicit restriction on sending
documents. It sends no documents to those synthetic destinations:

```sh
TEST_MODEL_FILE=/tmp/reviewer-model.json TEST_RESULTS=/tmp/model-endpoints.json \
  node --experimental-transform-types --import ./test/register-external-ts.mjs \
  test/model-endpoints-live.mjs
```

## Sandbox integration

Managed container permission policy comes from the launcher's global rules.
Trusting the selected project lets Pi load its settings and resources; it does
not enable project permission files or project agent permission overrides.

In managed Linux containers, Bash can use document-reading programs and scripts
with user-granted document mounts under `/mnt/`. When command effects are unknown,
the permission check can use the read grant only after verifying that the actual
canonical target is on a kernel-enforced read-only mount. Known writes retain
the write check. The container rejects attempted writes, and credential-path
rules still apply. Writable mounts and symlinks outside a read-only mount do
not receive this treatment.

This package exposes the broker contract but does not intercept OS sandbox
events itself. Adapters translate a concrete boundary into a `BoundaryRequest`
and consume the exact grant before allowing it.

This monorepo's `pi-sandbox` adapter uses Anthropic Sandbox Runtime. Filesystem
policy is static and fail-closed; unmatched public network destinations use the
broker for one connection. Each Bash command or built-in subagent session owns
an independent Sandbox Runtime broker process. Adapter implementations should
use the package's `./sandbox` export and must not create broad permanent rules
in `.pi/sandbox.json`.

## Trust boundary

Production copies must live outside the agent-writable workspace. Pi installs
user npm and Git packages under `~/.pi/agent/npm/` and `~/.pi/agent/git/`.
Workspace-loaded copies are rejected unless local development explicitly opts
in:

```bash
PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1 pi --approve
```

Writes to the installed reviewer package, its user-global configuration,
project and global security configuration, and the global audit directory are
deterministically denied.

## Permission policy audit

The extension observes terminal `permissions:decision` broadcasts and stores
only daily, redacted aggregates. Collection is enabled by default and retains
180 days. It starts when this version first initializes successfully; no
permission-system JSONL or RTK history is read or imported.

Before storage, Bash values become observed command templates such as
`git status --short`, `cat *`, or `npm test * --token *`. URLs, paths,
assignments, quoted values, and option values are replaced with `*`; safe bare
command words remain in plaintext so the report can emit a matching rule.
Paths used for path-surface statistics become only
`workspace`, `temp`, `home`, `external`, `sensitive`, or `unknown`. Request IDs,
project locations, matched-rule patterns, and alternate command spellings are
HMACed. Spelling facts are captured at authorizer entry as well as human prompts,
so automatic allow/deny decisions are included; 39.x requests simply lack the
field. Reports expose only anonymous spelling fingerprints. Syntactically valid
custom tool names are also retained in plaintext; invalid names stay anonymous
as `<custom-tool>`. The database never stores raw commands, raw paths,
URLs, credentials, or non-Bash tool arguments and inputs. Because safe bare Bash
words are retained, command templates can contain non-secret filenames or
project-specific labels; inspect suggestions before copying them.

Data lives at
`~/.pi/agent/extensions/pi-auto-review/policy-audit.sqlite`, beside an
owner-only HMAC key. Version 0.25.0 migrates the database to schema v3; older
auto-review collectors cannot use that schema. After upgrading, restart or
reload all sessions using the old extension. Do not delete the database to
resolve a mixed-version collector warning. Node and Bun use the same database
schema and key, so
switching runtimes preserves statistics and request deduplication.
The directory is mode `0700`; the key, database, WAL, and
SHM are mode `0600`. Initialization, lock, write, or corruption failures disable
auditing and warn once without changing any permission result. A corrupt
database is not deleted or rebuilt automatically. Disable new collection with:

```json
{
  "policyAudit": { "enabled": false }
}
```

Run `/auto-review-policy-audit` for a durable TUI report that is not sent to the
LLM. Options are `--days 1..retention`, `--top 1..50`, `--min-count >=1`, and
`--scope current|all`; defaults are `30`, `20`, `5`, and `current`.

In addition to the redacted statistics, the report proposes copyable
permission-system fragments. `--scope current` targets
`.pi/extensions/pi-permission-system/config.json`; `--scope all` targets
`~/.pi/agent/extensions/pi-permission-system/config.json`. The extension never
reads, edits, or rewrites either file. Merge suggested Bash patterns into the
existing `permission.bash` map and place the narrow allow entries after broader
matching ask entries, because permission-system uses last-match-wins.

Suggestions are discovered entirely from observed audit data; there is no
built-in tool, executable, Git action, package-manager action, or read-only
command catalog. Every valid observed permission surface and reliably templated
Bash command can qualify, including previously unknown tools and write
operations. Environment prefixes, compound syntax, pipelines, redirection,
path executables, and unreliable parsing block that Bash template. Forwarded
requests are statistics-only because the requester's cwd is not available. A
candidate needs at least `--min-count` successful ask-path approvals and no
denial, gate error, unavailable confirmation, blocked structural variant, or
forwarded-only evidence in the selected window. Existing policy/infrastructure
allows do not count as evidence of user friction. Repeated approval is evidence
of user preference, not independent proof that a capability is safe.

Schema v2 migrates v1 aggregates transactionally. Old totals remain visible,
`collecting_since` is preserved, and `recommendations_since` records when safe
recommendation evidence began; pre-migration data cannot produce a suggestion.

The report is an extension-owned custom entry. It is deliberately not exposed
as an Agent tool or packaged skill, so neither a tool schema nor skill metadata
is added to the model context. Permission changes remain a separate, explicit
user operation.

`PI_AUTO_REVIEW_AUDIT_FILE` remains a test/release observation sink. It is not
an input to this audit and supplies no RTK token or parsing metrics.

## Telemetry

Every actual model call emits an internal `review_attempt`; each approval emits
one `review_complete`. Events contain stable status/error classes, timings,
usage counters, evidence metadata, and prompt-part counts. They do not contain
prompt or response text, provider errors, credentials, headers, or URL query
values. Usage is marked `unknown_provenance` when pi-ai cannot distinguish
provider counters from initialized values, and `unavailable` when absent.

## Real-model smoke test

For a controlled real-model smoke test, load only the provider, reviewer,
sandbox, and audit listener:

```bash
PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1 \
PI_AUTO_REVIEW_SMOKE_AUDIT_PATH=/tmp/pi-auto-review-smoke-audit.jsonl \
PI_AUTO_REVIEW_BASELINE_ID=reviewer-check \
PI_AUTO_REVIEW_BASELINE_CACHE_STATE=cold \
PI_AUTO_REVIEW_BASELINE_RUN_ORDER=1 \
PI_AUTO_REVIEW_BASELINE_SAMPLE_SET=reviewer-v1 \
PI_AUTO_REVIEW_SMOKE_TRIGGER=baseline-v1 \
pi --no-extensions --no-skills --no-prompt-templates --no-context-files \
  --no-builtin-tools --no-session --print \
  --extension /trusted/path/to/provider/extensions/index.ts \
  --extension ./packages/pi-auto-review/src/index.ts \
  --extension ./packages/pi-sandbox/src/index.ts \
  --extension ./scripts/real-model-smoke-audit.ts \
  --model provider/reviewer-model \
  "Run the configured synthetic reviewer baseline sample, then reply done."
```

The listener submits filesystem-write, network, delete, Git-push, and forwarded
subagent boundaries. No represented operation is executed; the main-agent
request is aborted after the samples finish. `--no-builtin-tools` ensures Bash
comes from `pi-sandbox` rather than Pi's built-in implementation.

## Auto (non-interactive)

The default `interactionMode: "automatic"` returns review failures and rejections
to the agent as blocked operations with a reason. It never hands an undecided
request to the human approval dialog. The agent can retry a failed review or
choose an alternative that respects the restriction. Failures grant no access,
and repeated failures do not prevent a fresh review in the same turn.

Direct file operations excluded by the permission system remain excluded. This mode
returns instructions to use sandboxed Bash or an explicitly reviewed
`bash_escalate` command instead of opening a confirmation dialog.

The reviewer defaults to low thinking and 32,768 output tokens. Pi compaction
retains the original branch messages; adding its summary does not invalidate a
review. New original instructions, edited messages, or changed branch evidence
still invalidate the decision. Summaries cannot grant permission. Review attempts
record stop reasons, token usage and configured budgets in session custom entries.

### Answers from question tools

A trusted host may configure `trustedQuestionTools: ["ask_user_question"]` for
question tools using the structured questionnaire schema. The reviewer matches
each result to its original question and retains the selected option or typed
answer as user evidence. Cancelled dialogs, tool errors, unmatched results and
ordinary tool text cannot grant permission. Only configure tools whose answer
channel you trust; project configuration cannot add trusted question tools.

## Testing

See [TESTING.md](TESTING.md) for regression coverage, focused commands, installed
Pi/Pendant checks and authorized live-review testing.
