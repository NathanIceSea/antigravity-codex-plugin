# agy-codex: Design Notes

Architecture, invariants, and maintainer guide for `antigravity-codex-plugin` (`agy-codex`), a
zero-dependency Node.js (>= 18.18 ESM) Google Antigravity plugin that drives the local OpenAI
**Codex CLI** (`codex app-server` v2) through `/codex`.

## Goals and Core Principles

`agy-codex` lets Google Antigravity (Antigravity 2.0 App, Antigravity IDE, and the `agy` CLI) use
OpenAI's Codex CLI as an independent second model for these workflows:

- **A second perspective:** a model from another vendor writes an independent blind plan, reviews a
  change, challenges a design, or researches a question so the user can compare views.
- **Sharing the work:** Antigravity delegates a scoped edit to Codex, or hands an entire task and
  conversation transcript over to an interactive Codex thread.

Core engineering principles governing the design:

- **Public interfaces only:** build strictly on Antigravity's native plugin primitives
  (`plugin.json`, `mcp_config.json`, root `hooks.json`, `skills/`) and Codex's public `app-server`
  v2 JSON-RPC protocol - never on Codex's private rollout/SQLite storage or interactive TUI.
- **Single source of truth for permissions:** both the hermetic per-job Codex enforcement
  configuration and the prompt's `SESSION POLICY` derive from one level definition.
- **Explicit ownership boundaries:** the plugin owns **jobs**; Codex owns **threads**. Nothing
  mutates `~/.codex/config.toml`, nothing kills processes by stored PID, and terminal job states
  are strictly write-once.

## Host Architecture and Process Topology

### Why Antigravity Uses an MCP Server + Local IPC Wait Bridge

Unlike hosts where tool commands run directly on the user's machine without sandboxing, Antigravity
introduces distinct platform constraints:

- **Terminal sandbox wall:** `run_command` runs inside an OS terminal sandbox by default (Windows
  AppContainer, macOS Seatbelt, Linux namespaces) with no outbound network, no access to
  `~/.codex/`, and no nested OS sandboxing. Launching `codex` inside `run_command` fails immediately.
- **Host-side plugin MCP hosting:** Antigravity's Language Server launches stdio MCP servers
  declared in `mcp_config.json` on the host, expanding `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` and
  supporting `"timeoutSeconds": -1`.
- **Zero-extra-quota async wakeup:** MCP `tools/call` is synchronous request-response and cannot
  wake an idle conversation asynchronously, while spawning a waiter subagent burns subagent quota.
  Pairing the host MCP server with an authenticated OS-native local IPC endpoint (Windows Named
  Pipe `\\.\pipe\agy-codex-wait-...` or POSIX `0600` Unix Domain Socket; zero TCP ports) lets a
  single-purpose wait client (`bin/agy-codex-wait`) run as a native Antigravity Background Task
  (`BypassSandbox: true`, `WaitMsBeforeAsync: 5000`): zero subagent quota, kernel-guaranteed
  disconnect detection (stopping wait defaults to `cancelOnAbort: false` so the job keeps running
  and can be managed via `codex_status` / `codex_cancel`; passing `--cancel-on-abort` /
  `cancelOnAbort: true` triggers immediate `turn/interrupt` on disconnect even under Windows
  `TerminateProcess`), live progress streaming, and reactive wakeup on completion.

### Process Topology

```text
Google Antigravity Host (App 2.0 / IDE / agy CLI)
  |
  |-- (SessionStart hook) --------> scripts/session-hook.mjs
  |                                   writes ${PLUGIN_DATA}/sessions/<conversationId>.json
  |
  |-- (Background Task, default) -> bin/agy-codex-wait -> scripts/wait-client.mjs
  |                                   |  (Named Pipe / 0600 Unix Socket + 256-bit Bearer token)
  |                                   v
  |-- (Stdio MCP 2025-06-18) -----> scripts/mcp-server.mjs
                                      |-- WaitServer (lib/wait-server.mjs)
                                      |-- ControlPlane (lazy, idle-reaped codex app-server --stdio)
                                      |     account/read, config/read, model/list, thread/list,
                                      |     thread/read, thread/turns/list, thread/items/list,
                                      |     thread/delete, windowsSandbox/readiness,
                                      |     command/exec (read-only sandbox probe)
                                      |
                                      +-- spawns per-job owner worker:
                                            scripts/job-worker.mjs (--attached | detached)
                                              +-- hermetic codex app-server --stdio (-c overrides)
                                                    config/read -> thread/start|resume|fork ->
                                                    thread/name/set -> turn/start|review/start
```

- **Control Plane (`ControlPlane`):** One lazy-started, idle-reaped (60s) `codex app-server --stdio`
  managed with per-generation lifecycle tracking and an in-flight refcount. Retiring generations are
  tracked and closed cleanly on shutdown.
- **Execution Plane (`job-worker.mjs`):** One dedicated worker and hermetic `codex app-server` per
  job. This guarantees config isolation across concurrent jobs, clean `turn/interrupt` cancellation,
  and survival of `--detach` jobs across MCP reloads or IDE restarts.

## Codebase Map (For Maintainers)

| Path | Role |
|---|---|
| `plugins/codex/plugin.json` | Antigravity plugin manifest (`name: "agy-codex"`, starter prompts, logo). |
| `plugins/codex/mcp_config.json` | Declares the `agy-codex` host stdio MCP server (`timeoutSeconds: -1`, `AGY_CODEX_DATA_DIR`, `AGY_CODEX_PLUGIN_ROOT`). |
| `plugins/codex/hooks.json` | Registers the silent `SessionStart` hook (`agy-codex-session-context`). |
| `plugins/codex/skills/codex/SKILL.md` | Concise `/codex` skill (domain model, access boundaries, command parsing, grouped MCP rules, deletion guardrail) with split references `references/{cli-help,plan-brief,transfer-brief}.md`. |
| `plugins/codex/bin/agy-codex-wait(.cmd)` | Narrow-prefix shell shim invoking `scripts/wait-client.mjs` for Background Tasks. |
| `plugins/codex/scripts/mcp-server.mjs` | Stdio MCP `2025-06-18` server, strict JSON Schema argument validation, request cancellation (`AbortController`), WaitServer & ControlPlane host. |
| `plugins/codex/scripts/job-worker.mjs` | Per-job worker entrypoint; handles `--attached` stdin-EOF parent binding, progress streaming, and failure fallback. |
| `plugins/codex/scripts/wait-client.mjs` | Authenticated IPC NDJSON stream client; validates runtime metadata strictly from `--runtime` (or errors on multiple active servers). |
| `plugins/codex/scripts/codex-companion.mjs` | Thin standalone CLI adapter sharing 100% of `lib/service.mjs` for terminal use, debugging, and smoke tests. |
| `plugins/codex/scripts/session-hook.mjs` | Silent `SessionStart` recorder writing `0600` session records and returning `{}`. |
| `plugins/codex/scripts/lib/service.mjs` | Domain service layer: `prepareRun`, `executeJob`, `getJobResult`, `exportJobResult`, `statusCommand`, `cancelCommand`, `threadsCommand`, `conversationsCommand`, `jobsCommand`, `modelsCommand`, `modelCommand`, `setupCommand`. |
| `plugins/codex/scripts/lib/history.mjs` | Deterministic zero-LLM turn windowing, plugin `SESSION POLICY:` stripping, codepoint-safe head/tail excerpting, turn analysis, and `info`/`summary`/`content` Markdown rendering for `threads history`. |
| `plugins/codex/scripts/lib/access.mjs` | Access-level config builder (`buildCodexConfig`), programmatic `ServerRequest` approval engine (`evaluateApproval`), and `SESSION POLICY` generator (`buildPolicy`). |
| `plugins/codex/scripts/lib/codex-rpc.mjs` | JSON-RPC 2.0 stdio client for `codex app-server`, safe Windows `.cmd` shim resolution (no `cmd.exe /c`), and process-tree teardown. |
| `plugins/codex/scripts/lib/codex-runtime.mjs` | Binary discovery, sandbox readiness, `ControlPlane`, and `runCodexTurn` (deadline, stop/interrupt separation, `-32001` overload retry, fail-closed checks). |
| `plugins/codex/scripts/lib/jobs.mjs` | Job storage, conservative token file locks, monotonic heartbeat reconciliation, write-once `finishJob`, and `cancel --force`. |
| `plugins/codex/scripts/lib/process-identity.mjs` | Cross-platform `bootId` and process start-identity probes (Linux `/proc/<pid>/stat`, macOS `ps` + `sysctl`, Windows PowerShell UTC `FILETIME`). |
| `plugins/codex/scripts/lib/ledger.mjs` | Global thread ledger (`conversations.json`), `ledger.ack` replay, `pendingJobPurges` retry queue, and activity metadata. |
| `plugins/codex/scripts/lib/wait-server.mjs` | Loopback-only HTTP-over-IPC server, attached worker spawning, drain-safe shutdown, and `waitForJob`. |
| `plugins/codex/scripts/lib/args.mjs` | Per-command flag specs, tokenizer, and strict combination validators (`validateRunFlags`, `validateCancelArgs`). |
| `plugins/codex/scripts/lib/models.mjs` | Live `model/list` normalization, 24h binary-fingerprinted cache, alias resolution, and effort validation. |
| `plugins/codex/scripts/lib/prompts.mjs` | Prompt assembly (`SESSION POLICY` -> `## Role` -> `## Material` -> `## Request`) and `[agy-codex <kind>]` thread naming. |
| `plugins/codex/scripts/lib/render.mjs` | Structured review Markdown renderer, model receipt formatter, `[codex]` footer, and compact wait receipt. |
| `plugins/codex/scripts/lib/paths.mjs` | Canonical physical paths, trusted absolute `PATH` lookups, `probeProcessLiveness`, atomic `0600` file writes, and safe read-only `git` wrapper. |
| `plugins/codex/scripts/lib/sensitive.mjs` | Case-insensitive sensitive file/directory matcher with `config.json` customization. |
| `plugins/codex/scripts/lib/transcript.mjs` | Host `session` resolution and strict session-matched transcript lookup/copy for `transfer` (internal hook reads Antigravity's `payload.conversationId`). |
| `plugins/codex/scripts/lib/workspace.mjs` | Workspace change snapshots (`git status` + content signature), `snapshotHead` (ref + commit), and filtered review material collection. |
| `tests/fixtures/fake-codex.mjs` | Protocol-accurate mock `codex app-server` v2 driving all zero-quota unit and E2E tests. |

## End-to-End Job Lifecycle

- **Preparation (`codex_start` -> `prepareRun`):**
  - Requires explicit `workspace` in MCP (never silently falling back to the MCP server's own
    `process.cwd()`), validates flags and text (`validateRunFlags`), checks Codex version, queries
    `config/read` and `windowsSandbox/readiness` via `ControlPlane`, and fails closed if OS sandbox
    is unavailable or if `config/read` fails at `read`/`write` level.
  - Resolves model/effort, optional `--resume`/`--fork` target, builds `codexConfig` and
    `SESSION POLICY`, writes `spec.json`, and atomically creates `meta.json` (`queued`). For
    `--resume`/`--fork`, thread selection, tracked-ledger checks, occupancy checks, and `queued`
    record creation run serially inside `conversations.lock`.
  - Returns `jobId`, `startLine` (`[codex] starting <kind> · <slug>[-<effort>] · <level>`), and
    literal `waitCommand` (omitting `--workspace` because `jobId` resolves globally).
- **Dispatch (Attached / Sync / Detached):**
  - **Attached (default):** `WaitServer.spawnAttachedWorker` spawns `job-worker.mjs --attached`
    with `detached: true` + piped `stdin` (no `unref`), and the main agent runs `waitCommand` as a
    Background Task.
  - **Sync (`--sync`):** launches the attached worker and blocks on MCP `codex_wait(jobId)`
    (default `cancelOnAbort: false`; stopping wait leaves the job running unless `cancelOnAbort: true`).
  - **Detached (`--detach`):** `spawnDetachedWorker` spawns an unref'd `job-worker.mjs` and
    returns immediately.
- **Execution (`job-worker.mjs` -> `executeJob`):**
  - Loads `bootId`, claims `queued -> running` under `meta.lock` with a unique owner nonce, starts
    the 5s monotonic heartbeat, samples owner `startId` off the hot path, and snapshots workspace
    status and Git `HEAD`.
  - Runs `runCodexTurn`: launches hermetic `codex app-server --stdio` with `-c` overrides, verifies
    `config/read` (no enabled external MCP servers in `read`/`write`), calls
    `thread/start|resume|fork`, verifies returned `sandbox.type === expectedSandboxType`, sets
    thread name, submits `turn/start` or `review/start`, and intercepts `ServerRequest` approvals.
  - Stages immutable output `output.<nonce>.md` (`O_EXCL`), commits terminal `meta.json` (status,
    `outputFile`, optional `cancelNotice`, `modelReceipt`, `gitHead`, `ledgerOp`) in one atomic
    lock section, and triggers best-effort ledger sync.
- **Decoupled Consumption:**
  - `agy-codex-wait` or `codex_wait` returns only a compact **completion receipt** (~8-12 lines).
  - The main agent chooses `codex_result` (`summary` default, `info` metadata-only, or `content`
    with `startLine`/`maxLines` or `all: true`) or `codex_export_result` (shared symlink-safe,
    atomic export `writeExportFile` strictly into the caller's `workspace` or current `session`
    artifact directory, with no fallback to `job.workspace` or `job.hostSession`).

## Access Levels, Sandbox, and Policy Enforcement

### Level Matrix and Decoupling

Every run executes at `read`, `write`, or `auto`. `review`, `adversarial-review`, and `transfer`
lock to `read` only.

Access level is **strictly decoupled from command kind**: `buildCodexConfig()` and
`resolveWebSearch(level, explicit)` depend only on `level` plus explicit overrides. Command kind
only picks the default level (`rescue` -> `write`, all others -> `read`) and enforces the read-only
lock. When `/codex research` wants live search, `SKILL.md` passes `webSearch: "live"` explicitly
(standalone CLI `codex-companion.mjs research` inherits `read`'s `cached` default unless
`--web-search live` is given).

| Level | Default for | Runtime Boundary |
|---|---|---|
| `read` | `ask`, `plan`, `research`, `review`, `adversarial-review`, first turn of `transfer` | `sandbox: "read-only"`, `sandboxPolicy: { type: "readOnly", networkAccess: false }`, `approvalPolicy: "on-request"` + `approvalsReviewer: "user"`, all `ServerRequest` approvals declined, external `mcp_servers` disabled, default `web_search: "cached"`, soft sensitive-file policy |
| `write` | `rescue` and delegated edits | `sandbox: "workspace-write"`, `sandboxPolicy: { type: "workspaceWrite", writableRoots: [root], networkAccess: false }` (top-level `.git` protected natively by Codex), `approvalPolicy: "untrusted"` + `approvalsReviewer: "user"`, local git rewrites, push/publish, out-of-workspace paths, `.git` writes, and permission/network escalations declined, external `mcp_servers` disabled, default `web_search: "cached"` |
| `auto` | Explicit autonomous runs (local Git included) | `sandbox: "workspace-write"`, `sandboxPolicy: { type: "workspaceWrite", writableRoots: [root], networkAccess: false }`, `approvalPolicy: "on-request"` + `approvalsReviewer: "auto_review"`, external `mcp_servers` inherited, default `web_search: "live"`; push/publish, unconditional permission escalations, MCP elicitations, and user-input prompts declined if routed to client |

Blocked command families (checked both directly and inside shell wrappers such as `bash -lc`,
`zsh -ilc`, `powershell -NoProfile -Command`, and `cmd /d /s /c`):

- **Local Git rewrites (`write` only):** `git add`, `commit`, `pull`, `fetch`, `reset`, `checkout`,
  `switch`, `rebase`, `merge`, `cherry-pick`, `revert`, `stash`, `tag`, `clean`, `branch`.
- **Remote push and publish (`write` and `auto`):** `git push`, `gh`, `npm publish`,
  `pnpm publish`, `yarn publish`, `cargo publish`, `twine upload`, `docker push`.

### Standard Protocol Mapping (Zero `permissions.*` Profiles)

- **No custom permission profiles or experimental flags:** each worker passes only process-scoped
  `-c` overrides (`web_search=...`, and `mcp_servers={"<name>"={enabled=false},...}` as a single
  RHS TOML 1.0 inline table so server names containing `.` or `=` are never dot-split) and standard
  `sandbox`, `sandboxPolicy`, `approvalPolicy`, and `approvalsReviewer` fields. Custom
  `[permissions.*]` profiles and `experimentalApi` are never used because Codex persists
  `activePermissionProfile` into session rollouts, breaking reopening in Codex Desktop App when an
  ephemeral profile is absent from `~/.codex/config.toml`. Persisted threads always carry
  `activePermissionProfile = null`.
- **In-worker fail-closed verification:** before opening a thread in `read`/`write`, `config/read`
  inside the worker's own `app-server` verifies zero external MCP servers remain enabled; right
  after `thread/start|resume|fork`, the worker verifies `threadRes.sandbox.type` matches
  `expectedSandboxType`.
- **Soft-denial approval interception:** forbidden `ServerRequest` approvals receive
  `{"decision": "decline"}` (letting Codex continue the turn with allowed tools instead of
  aborting), while safe in-workspace build/test commands receive `{"decision": "accept"}`. Once
  `stopReason` is set, every approval is declined unconditionally.
- **Git `HEAD` observation:** runs snapshot `HEAD` (symbolic ref and object ID) before and after
  execution and surface any change in the `[codex]` footer independently of working-tree status.

### Mandatory OS Sandbox and Zero-Model Probe

All levels require a working Codex OS sandbox. Precedence in `sandboxStatus()` (highest to lowest):

- Live Windows failure (`windowsSandbox/readiness` omitting `params` returning `notConfigured` or
  `updateRequired`) immediately overrides any cached pass.
- Saved `/codex setup --probe` result keyed to the Codex binary fingerprint (`size|mtimeMs`).
- Explicit `AGY_CODEX_SANDBOX=0|1` override.
- Live Windows `ready` status, else OS heuristics (Windows build >= 26100, macOS `sandbox-exec`,
  non-container Linux).

`/codex setup` is workspace-independent (`codex_setup` accepts no `workspace` parameter, matching
`codex_models` and `codex_model`): it reads global Codex defaults and runs its zero-model-call
`--probe` (`command/exec` RPC in `{ type: "readOnly", networkAccess: false }` using the trusted
system shell `%SystemRoot%\System32\cmd.exe` on Windows or `/bin/sh` on POSIX) against `os.tmpdir()`,
verifying both `exitCode === 0` and exact random 24-hex `stdout`. `outputBytesCap` is intentionally
omitted because Codex's Windows sandbox rejects custom `outputBytesCap` values on `command/exec`.

### Sensitive Files (Soft Policy)

Patterns (`.env`, `.env.*` excluding examples/templates, certificates/private keys excluding
`*.pub`, and secret directories; customizable in `<dataDir>/config.json`) are enforced via
`SESSION POLICY` and omitted from review file overviews. OS-level `deny-read` profiles are avoided
deliberately so threads remain portable and unelevated Windows sandboxes stay compatible.

## Prompts, Reviews, Continuity, and Handoff

- **Prompt layout:** `SESSION POLICY` -> `## Role` -> `## Material` (optional) -> `## Request`, plus
  native `thread/name/set` (`[agy-codex <kind>] <preview>`). Fresh `plan` runs wrap the user brief
  under `## Problem brief`; resumed or forked `plan` turns send the follow-up message directly under
  `## Request`.
- **Request modes:** in Antigravity, options followed by `--prompt <text>` pass the user text
  verbatim to `codex_start.prompt`. Without the marker, Antigravity writes a self-contained
  request or brief from the user's instructions and conversation. Use one mode per command.
- **CLI parsing:** run options must precede the final `--prompt`. Bare request text and
  `--prompt=...` are invalid. The parser reads no flags after the marker. Multiple argv arguments
  after the marker are joined with one space. One quoted argument or an input file preserves exact
  whitespace. In an input file only the delimiter after the marker is consumed, with CRLF treated
  as one delimiter. Each source parses its own options, then the CLI merges the flags and rejects
  duplicate prompt markers. An unfocused review can omit the marker.
- **Reviews:** both `review` and `adversarial-review` are strictly read-only reviews of a Git
  change target (`--dirty` default, `--staged`, `--unstaged`, or `--commits <rev | A..B | ref...B>`;
  MCP `target` + required `commits` when `target="commits"`; for other audits without a Git diff or
  needing write/auto capabilities, choose an appropriate `kind` and `level`). By default both use
  `reviewMode="structured"` (`--review-mode structured`), passing `schemas/review.schema.json` to
  `turn/start.outputSchema` and rendering findings sorted by severity (`critical > major > minor >
  nit`). `reviewMode="codex"` (`--review-mode codex`, `review` only) calls Codex's native
  `review/start` RPC and consumes `item/completed` `exitedReviewMode.review`: it strictly maps
  `dirty` -> `uncommittedChanges`, single commit `<rev>` -> `commit` (resolved 40-hex SHA), and
  `<ref>...HEAD` / `<ref>...` -> `baseBranch`, rejecting `staged`, `unstaged`, two-dot `A..B`,
  non-`HEAD` three-dot right endpoints, focus text, explicit `--effort`, `--resume`, and `--fork`
  (while ignoring any saved `defaultEffort`).
- **Multi-turn `--resume` and `--fork`:**
  - Explicit conversation references use full 36-character UUIDs, normalized to lowercase, and
    resolve strictly against the global plugin-tracked ledger. This includes `--resume`, `--fork`,
    and `conversations show / release / clean / delete`. Lists display full UUIDs. If a tracked
    conversation's underlying thread was deleted externally in Codex, Codex's own error is surfaced
    verbatim. `show` accepts a single UUID via `id` (rejecting `ids`). `clean` previews a non-empty
    `ids` list; `release` and `delete` execute explicit `ids` lists. `codex_conversations` returns
    `structuredContent` on every action (`list`, `show`, `release`, `clean`, `delete`).
  - Host session binding is unified under `session` (CLI `--session`, falling back to
    `ANTIGRAVITY_CONVERSATION_ID` then `AGY_CODEX_SESSION_ID`; the internal `SessionStart` hook
    reads Antigravity's protojson `payload.conversationId`). `session` is ambient caller context
    and is silently ignored when unused, while operations that require it (MCP bare `--resume`,
    `conversations list` with omitted or explicit `scope="session"`) hard-error listing all
    resolution sources when unbound. MCP bare `--resume` selects only that session's newest
    non-transfer conversation (including active ones so an active conversation is rejected rather
    than silently falling back to an older finished job). Standalone CLI bare `--resume` may pick
    the newest workspace conversation and prints the chosen thread ID.
  - `SESSION POLICY` is sent on every turn (declaring replacement when the level changes);
    `## Role` is re-sent on command switches or when no prior workspace job exists.
- **Handoff (`transfer`):** strictly matches `SessionStart` metadata by active `session` (or
  validates `--source` inside Antigravity app data, refusing symlinks), copies `transcript.jsonl`
  to a private `0600` job subdirectory, runs the first turn in standard `read-only` mode, excludes
  the thread from the cleanup ledger, and ends with `codex resume <id>`.

## State Machine, Concurrency, Cancellation, and Thread Ledger

### Locking and Lock-Ordering Invariants

- **Conservative token file locks (`withLock` in `lib/jobs.mjs`):** every lock file is created with
  `O_CREAT | O_EXCL | O_NOFOLLOW` containing `{ pid, token, at }`. Auto-reclamation happens ONLY
  when the primary lock parses cleanly, is past `staleMs`, `probeProcessLiveness(pid) === "dead"`
  (`ESRCH` only), and a second read inside an exclusive `<lock>.reclaim` guard still matches the
  exact `token` and `pid`. Empty, corrupt, unreadable, legacy directory locks, or leftover
  `.reclaim` files remain occupied and report the exact blocking file path on timeout.
- **Strict lock discipline (no deadlocks):**
  - Never nest `meta.lock` inside `conversations.lock` or vice versa.
  - Per-thread cross-process operation locks (`locks/thread-<uuid>.lock`, via non-blocking
    `withAsyncLock` / `withThreadLock(s)`) serialize `adopt`, `release`, and `delete` on the same
    UUID. Multi-ID batches acquire thread locks in strictly ascending UUID order, and the global
    lock order is strictly acyclic: **sorted thread lock(s) -> `conversations.lock`** (never
    reverse). Only thread locks may span remote Codex RPCs; `conversations.lock` and `meta.lock`
    are NEVER held across RPC calls or network/process waits.
  - Fresh `running` jobs stay completely lock-free during `reconcile()`.

### Job State Machine and Process Identity

```text
queued -> running <-> stalled -> done | failed | cancelled
queued -> cancelled | failed
```

- **Write-once terminal states:** once `done`, `failed`, or `cancelled` is committed, no late worker
  or cancel call can mutate `meta.json` or overwrite output.
- **Monotonic heartbeat and `startId` verification:** heartbeats store
  `{ version: 1, ownerNonce, uptimeSec, bootId, at }`. `os.uptime()` measures freshness only; clock
  regressions, corrupt files, or legacy empty heartbeats trigger identity checks instead of
  auto-closing the job. A job auto-terminalizes only on verified exit evidence: `bootId` mismatch,
  `probeProcessLiveness === "dead"`, explicit `startId` mismatch (sampled off the hot path after
  `claimJob` and deduplicated across concurrent wait polls on cold `stalled` candidates), or an
  attached `ChildProcess` exit. Queued jobs fall back to `createdAt` if `queuedUptimeSec` is
  missing or regressed (e.g., Windows reboot).
- **Local force-close (`cancel <id> --force`):** requires one explicit job ID, rejects `--all`,
  re-verifies `stalled` and stale heartbeat inside `meta.lock`, never signals the old PID, writes
  `cancel.request` for any surviving worker to observe, commits `status: "cancelled"` with
  `forcedClose: true` and `treeKillUnconfirmed: true`, and appends an audit log line.

### Atomic Output Publishing and Ledger Acknowledgement

- Workers write to an immutable owner-scoped file `output.<nonce>.md` (`O_EXCL`) and publish
  `outputFile`, terminal `status`, optional `cancelNotice` (when a late cancel coerces `done` to
  `cancelled`), and a globally unique `ledgerOp.opId` (`job:<id>:<nonce>`) inside one atomic
  `meta.json` replacement under flat `<dataDir>/jobs/<job-id>/` (allocated exclusively with a
  cryptographic 16-hex 64-bit suffix lexically disjoint from 36-char thread UUIDs). Legacy
  `output.md` remains readable.
- `ledger.syncJobOps` replays unacknowledged ops in `conversations.lock`, applying `track` before
  `touch`, persisting `conversations.json` with `appliedOps[opId]`, writing per-job `ledger.ack`,
  and then draining `appliedOps[opId]`. Jobs are never auto-pruned by a rolling count cap; instead,
  tracked-thread jobs stay until `conversations release`/`delete`, and terminal standalone jobs are
  removed explicitly via `codex_jobs(action="delete")`.
- `codex_result` uses zero parameter-dependent defaults (`mode="summary"` default; `info` returns
  receipt metadata only; `content` reads line windows sequentially via readline streams defaulting to
  `startLine=1`, `maxLines=200`, or full verbatim output when `all: true`; out-of-range slices and
  0-line outputs return empty text with `range: null`, and `startLine`/`maxLines`/`all` are rejected
  outside `mode="content"`).

### Retry Boundaries (Explicit Exception Over Zero-Retry)

By default, a job runs once and never replays a failed turn (just like `cc-agy`, because error text
after a failure cannot prove no edit or side effect occurred). `agy-codex` permits **one narrow,
code-based exception** for `codex app-server`:

- **Only retryable error:** explicit JSON-RPC error code **`-32001`** (`err instanceof RpcError &&
  err.code === -32001`). **Zero message-substring matching is used** (no regex heuristics on error
  text).
- **Why `-32001` is safe:** in OpenAI Codex's `codex-rs/app-server-transport` crate, `-32001`
  (`OVERLOADED_ERROR_CODE`, `"Server overloaded; retry later."`) is returned by the ingress
  transport queue (`transport_event_tx`) when bounded ingress capacity is saturated, **before** the
  request is admitted into the server processor. An explicit `-32001` guarantees that the rejected
  request was never accepted or executed. For `turn/start` and `review/start`, the runtime also
  verifies `!turnStarted && !observedStart && toolEvents.length === 0 && !stopReason`.
- **Exact definition of side effects:** `thread/start`, `thread/resume`, or `thread/fork` being
  accepted; `thread/name/set` (best-effort, never retried); and `turn/start` or `review/start`
  being accepted (returning a turn ID or emitting `turn/started` / tool events). Once a thread has
  been created or opened, the runtime **never** restarts the app-server or creates a second thread.
- **Total attempt cap (no stacking):** a single run shares one retry budget of **at most 1 retry
  total (at most 2 attempts across the entire run, never 3)**. That single retry may be consumed
  once at `initialize`, `config/read`, thread admission (`thread/start|resume|fork`), or turn
  admission (`turn/start|review/start`, retried on the **same** thread). Once spent at any stage,
  later stages cannot retry again. Transport drops, timeouts, non-`-32001` RPC errors, and
  asynchronous `error` notifications are never retried.
- **Backoff, cancellation, and deadline:** the default backoff is 1500 ms plus up to 249 ms of
  jitter. At least 20 seconds must remain after the planned backoff and again immediately before
  dispatch. One stop observer spans attempts and backoff. It preserves the first stop reason and
  wakes the backoff on cancellation or deadline. A late local cancellation can settle the task as
  cancelled while retaining an observed turn timeout.
- **Dispatch and audit:** the attempt counts when the request is handed to the local transport.
  A replacement app-server must spawn before its `initialize` can be counted. If a retry never
  reaches dispatch, the budget and audit history remain untouched. Each dispatched retry appears
  in `progress.log` and the result footer.

### Cancellation and MCP `2025-06-18` Transport

- **Attached worker lifetime:** attached workers spawn with `detached: true` + piped `stdin` (no
  `unref`) so even if the MCP server is force-killed (including Windows `TerminateProcess`), the
  worker stays alive long enough to observe `stdin` EOF, send `turn/interrupt`, tear down Codex, and
  commit `cancelled`.
- **Shutdown isolation and shared budget:** `CodexMcpServer.shutdown()` aborts in-flight requests
  with reason `"server_shutdown"`, preventing `codex_wait(cancelOnAbort=true)` on a watched detached
  job from cancelling that detached job. `WaitServer.close()` drains HTTP wait streams and shuts
  down attached workers under one unified `workerGraceMs` budget (12s).
- **Honest process exit reporting:** `CodexRpcClient.close()` checks POSIX `-pid` process-group
  existence after stdio close and reports Windows tree teardown strictly from `taskkill /T /F` exit
  status 0, surfacing exact exit certainty (`main process`, `POSIX process group`, or unconfirmed
  descendants).
- **MCP `2025-06-18`:** declares only `2025-06-18`, rejects tool calls prior to
  `notifications/initialized`, returns `-32700` on invalid JSON and `-32600` on invalid requests or
  batches, propagates `AbortSignal` into control-plane and wait tools, and omits any JSON-RPC
  response when a request was cancelled via `notifications/cancelled`.
- **POSIX IPC path hygiene:** when a workspace data directory exceeds the POSIX `sockaddr_un` byte
  limit, socket fallback uses deterministic user-private `/tmp/agy-codex-<uid>` (verified non-symlink,
  owner-only `0700`, never env `TMPDIR`). `wait-client.mjs` errors instead of guessing if multiple
  active wait servers exist and `--runtime` was omitted.

### Thread Ledger, Release, and Interactive Deletion

- **Strict ledger loading without permanent tombstones:** corrupted `conversations.json` throws
  rather than silently wiping state. The ledger stores only currently managed threads
  (`conversations`), monotonic `revision`, in-flight `appliedOps`, and a normally empty
  `pendingJobPurges` retry queue for exact snapshotted job directories (`{ id, workspace,
  threadId }`). `lastUsedAt` advances monotonically; activity calculation keeps
  `max(codexAt, lastUsedAt)` when both timestamps are finite and falls back cleanly when either is
  missing.
- **Read-only listing, discovery, history, and previews (zero ledger/ACK/purge writes):** read-only
  views (`status` list, `threads discover`/`history`, `conversations list`/`show`/`clean`, `jobs
  clean`) read one in-memory snapshot overlaying unacknowledged `ledgerOp`s via `revision`-checked
  reads without acquiring `conversations.lock` or writing `conversations.json`, `ledger.ack`, or
  `pendingJobPurges` (active-job liveness checks may still update `meta.json`). `normalizeThreadRecord`
  faithfully reflects Codex runtime state with `createdAtMs`, `ephemeral`, and tri-state `archived`
  (`true` / `false` from `thread/list` partitions; `null` when `thread/read` omits `archived`),
  while `ledger.annotate()` keeps a boolean `archived` projection (`t?.archived === true`) for
  `list`/`clean`. Listing queries both `archived: false` and `archived: true` with
  `modelProviders: []` and all 10 `sourceKinds` (falling back cleanly if an older Codex rejects
  `sourceKinds`); already-tracked threads remain managed even if later archived in Codex. Entries
  absent from `thread/list` are individually verified via `thread/read` and marked `missing`
  (`[missing in Codex]`) without removing them from the ledger or purging their jobs.
  `codex_conversations(action="clean")` unifies explicit UUID previews (`ids=[...]`) and filter
  previews (`scope="workspace"|"all"`, default `"workspace"`, `olderThan` default `"7d"` or
  `all: true`), returning candidates (including verified missing threads), skipped entries, and
  known descendant UUIDs without storing confirmation state or deleting threads.
- **Direct Codex thread operations (`codex_threads`: `discover` / `adopt` / `history`):**
  - `codex_threads(action="discover")` queries only the `archived: false` partition, excludes
    tracked threads, subagents (`parentThreadId` / `source.subAgent`), and `ephemeral` threads,
    flags known local `transfer` handoffs from read-only job scanning, resolves existing `cwd`s via
    a per-call deduplicated cache with time/count budget when `scope="workspace"` (displaying raw
    `cwd` without git calls for `scope="all"`), sorts by `updatedAtMs` descending (UUID tie-break),
    truncates to `records` (`1..100`, default `20`), and reports `complete` and
    `sourceCoverageComplete` honestly.
  - `codex_threads(action="adopt", threadIds=[...], force?)` validates the full 36-char UUID batch
    upfront (up to 100 unique IDs per call) and runs under sorted per-thread locks with one shared
    wait budget (`withThreadLocks`), draining settled purges, short-circuiting already-tracked IDs
    under `withStrictSyncedLedgerLock`, and verifying remaining IDs under one shared remote budget
    via the `archived: false` partition first (using targeted `includedThreadIds` when supported,
    falling back to full partition pagination on `-32602`, and checking `archived: true` across all
    remaining targets plus `thread/read` on misses so threads archived mid-batch are rejected and
    absent-from-both records fail closed as `verification_unavailable`). By default, remote `cwd`
    must exist on disk as a directory and resolve to the current workspace root; `--force`
    (`force: true`) skips the remote `cwd` probe completely and never overwrites already-tracked
    entries or bypasses non-archived, non-subagent, non-ephemeral, active-occupancy, or
    `pendingJobPurges` guards. Adopted entries use the exact existing ledger fields (`kind:
    "adopted"`, `workspace: root`, `hostSession` via `resolveHostSession`, `createdAt` from remote
    `createdAtMs` or now, `lastUsedAt: now`, `jobIds: []`) with zero extra persisted fields.
  - `codex_threads(action="history", threadId, ...)` reads any tracked or untracked Codex thread
    strictly read-only (zero model calls, zero ledger writes). On Codex >= 0.173 it fetches metadata
    via `thread/read(includeTurns: false)` and paginates turns via `thread/turns/list` to completion
    (guarded by duplicate cursor detection, per-RPC timeout, `AbortSignal`, and strict turn/item
    payload validation), hydrating only the selected turns via `thread/items/list` (discarding
    unselected turns per page if falling back to `thread/turns/list(itemsView: "full")`, and falling
    back to `thread/read(includeTurns: true)` on `-32601`/`-32602`). Modes match `codex_result` with
    zero parameter-dependent defaults: `info` (full turn structural table, rejecting windowing flags
    and reducing turn metrics per page), `summary` (default, deterministic zero-LLM head+tail
    excerpting after unambiguously stripping verified `agy-codex` `SESSION POLICY:` framing), and
    `content` (verbatim user, assistant, review, and plan blocks, optionally expanding verbatim tool
    stdout/diffs via `includeToolOutput`, with no artificial inline byte/line truncation). Windowing
    (`startTurn` omitted = tail latest `maxTurns` turns, `maxTurns` `1..100` default `1`, or `all:
    true`) is valid only in `summary`/`content`. Setting `dest` / `--dest` writes the rendered
    Markdown atomically through shared `writeExportFile` strictly within the caller's workspace or
    current conversation artifact directory (never remote `thread.cwd` or other sessions), returning
    only a compact export receipt.
  - To prevent historical pre-adopt orphan jobs from hijacking bare `--resume` or being purged on
    subsequent `release`/`delete`, `jobBelongsToTrackedEntry(job, entry)` restricts terminal job
    ownership of `kind === "adopted"` entries strictly to `entry.jobIds` across `latestThreadJob`,
    `jobCategory`, `standaloneJobEligibility`, and `commitThreadRemoval`. `transfer` jobs are always
    excluded from `commitThreadRemoval` and remain strictly `standalone`.
- **Unified cascading `release` and `delete`:**
  - Both validate and deduplicate the full UUID batch first and guard against global active
    occupancy (both `job.threadId` and active `job.forkedFromThreadId`; `delete` also checks
    spawned subagent descendants and requires complete archive/source coverage and verified active
    ancestry). For `delete`, known fork dependencies (`forkedFromId` / `forkedFrom`) strictly within
    the explicit target set are deterministically ordered child-before-parent (picking the earliest
    input position among runnable items; conflicting parent metadata or cycles fail closed before
    dispatch, and unselected forks are never added).
  - Inside a single `conversations.lock` transaction (never nesting `meta.lock`), `commitThreadRemoval`
    runs strict job scanning first so a corrupted job fails closed with zero ledger writes, then
    replays pending `ledgerOp`s, checks preconditions, removes the thread from `conversations`, and
    enqueues its exact owned non-transfer job directories (`job.threadId === id`, excluding
    `transfer` jobs, forked child threads, and pre-adopt orphan jobs) into `pendingJobPurges`.
    Outside the lock, each verified terminal & acknowledged directory is
    atomically retired under `meta.lock` via `renameSync` into `<jobsRoot>/.purging/` (missing
    `meta.json` fails closed) and physically removed outside the lock (`updateJob`, `finishJob`,
    `beat`, `appendLog`, `requestCancel`, and `ledger.ack` never recreate deleted directories).
    Write paths sweep any deferred `.purging/` entries boundedly.
  - Both return structured outcomes separating `purgedJobs` (physically removed) from `retiredJobs`
    (atomically removed from live state with physical cleanup deferred to `.purging/`). `release`
    keeps the Codex thread saved in Codex; `delete` commits root local state before independently
    verifying and committing any confirmed `not_found` subagent descendants (any unconfirmed or
    unsynced descendant is reported separately in `retainedDescendants` by its own UUID so callers
    manage it directly rather than retrying the already-removed root). Users should export any
    result they want to keep with `codex_export_result` before releasing or deleting a thread.
- **Selection and dispatch for `delete`:** the plugin workflow supports interactive Antigravity
  sessions only. The host agent follows the SKILL and uses `ask_question` to obtain the user's
  selection and protect any descendants the user chose to retain. Confirmation is a prompt-level
  workflow rule. `codex_conversations(action="delete")` and the manual CLI
  `conversations delete <uuid...>` accept explicit full UUIDs and execute directly. Each deletion
  checks the ledger and global active occupancy under the ledger lock just before dispatch; after
  release, Codex arbitrates concurrent operations and cascades deletion to spawned subagents. An
  in-flight delete settles and is recorded even if cancellation arrives, stopping further dispatch.
  Any descendant with local records is removed locally only after individual `thread/read`
  confirms `not_found`. Remote failure or an unknown outcome leaves the ledger unchanged.

### Job Discovery, Two Lifecycles, and Completion Facts

- **Two disjoint job lifecycles (zero `KEEP_JOBS` rolling cap, zero persisted read/ack flags):**
  - **Tracked-conversation jobs (`category="conversation"`):** active non-transfer jobs and terminal
    owned jobs belonging to a conversation in `conversations.json` (for `kind === "adopted"`,
    restricted to `entry.jobIds`). Retained in full until the owning conversation leaves via
    `conversations release` or `conversations delete`.
  - **Standalone jobs (`category="standalone"`):** `transfer` handoff jobs (including private
    `transcript/` copies, remaining standalone even if their thread is later adopted) and terminal
    jobs without an owning tracked conversation (such as pre-thread failures/cancellations or
    pre-adopt orphans). Previewed via `codex_jobs(action="clean")` (explicit `jobIds` or filter by
    `scope="workspace"|"all"`, default `"workspace"`, and `olderThan` default `"7d"` or `all: true`)
    and deleted explicitly via `codex_jobs(action="delete", jobIds=[...])` after interactive
    confirmation. Active jobs and tracked-conversation jobs are always skipped by `codex_jobs`.
- **Unified 7-day soft nudges (`>= 1` stale item):** at the end of a run, the footer notes any
  tracked conversations not used through the plugin for > 7 days and any terminal standalone jobs
  whose last update (`updatedAt || endedAt || createdAt`) is > 7 days old, tailoring the command
  hint to the current workspace vs `--scope all` when stale items exist only in other workspaces.
- **Unified `scope` / `--scope` naming, global primary-key lookup, and strict MCP `workspace` discipline:**
  - **Orthogonal `scope` vs `--all`:** spatial filtering (which workspaces or sessions) uses `scope`
    exclusively (`conversations list` defaults unconditionally to `session` - filtering purely by
    `hostSession` across workspaces with no fallback to `workspace`, erroring when unbound; `status`
    list without `jobId`/`threadId`, `threads discover`, `conversations clean` without `ids`, and
    `jobs clean` without `jobIds` unconditionally default to `workspace`). Non-spatial overrides use
    `--all`: batch workspace cancel on `cancel` (bare `cancel` is rejected; `force` applies only
    with an explicit `jobId`), removing age thresholds on `conversations clean` and `jobs clean`,
    and removing pagination limits on `result` (`mode="content"`) and `threads history`
    (`mode="summary"|"content"`).
  - **Three distinct primary-key families & global lookup:** every explicit primary key resolves
    globally without workspace filtering, with strictly matched singular/plural naming across the
    three entity domains: tracked conversations (`id` / `ids` on `codex_conversations`), native
    Codex threads (`threadId` / `threadIds` on `codex_threads` and `codex_status.threadId`), and
    jobs (`jobId` / `jobIds` on `codex_wait`, `codex_status`, `codex_result`, `codex_export_result`,
    `codex_cancel`, and `codex_jobs`).
  - **Unified `timeout`, `dest`, and `records` vs `lines` naming:** all timeout/wait-limit fields
    use `timeout` (`--timeout`, integer seconds; omitted = unlimited everywhere, including
    `codex_status(wait=true)`, while receipts keep `timedOut` vs `waitTimedOut`); all file exports
    use `dest` (`--dest` on `threads history`, positional `<dest>` on `export`); record-count limits
    use `records` (`--records`; `codex_status` `1..2000` default `10`, `codex_threads(discover)`
    `1..100` default `20`), kept distinct from text-line slicing (`startLine`/`maxLines`) and turn
    slicing (`startTurn`/`maxTurns`).
  - **Strict MCP `workspace` discipline (zero silent `process.cwd()` fallback):** in MCP,
    `codex_start` requires `workspace`, and workspace-scoped operations (`status` / `conversations`
    / `threads discover` / `jobs clean` with `scope="workspace"`, `cancel(all=true)`, `threads
    adopt`, and relative `dest` exports) require an explicit non-empty `workspace` rather than
    falling back to the MCP server's own working directory. Tools with no workspace dependency
    (`codex_wait`, `codex_result`, `codex_models`, `codex_model`, `codex_setup`) omit `workspace`
    from their MCP schemas entirely.
  - **Uniform presence-based boolean validation:** inapplicable explicit boolean options (including
    `false`) are rejected consistently via presence-based validation across both `codex_start`
    (`validateRunFlags`) and all admin tools; applicable booleans accept explicit `false`.
- `codex_result` and `codex_export_result` (standalone CLI `export <jobId> <dest> [--overwrite]`)
  require an explicit job ID and resolve it globally. `codex_export_result` shares the exact same
  `writeExportFile` allowlist as `threads history --dest`: destinations must lie inside the caller's
  `workspace` or current `session` artifact directory (with no fallback to `job.workspace` or
  `job.hostSession`; omitting `workspace` rejects relative `dest` and allows only absolute paths
  inside the current `session` artifact directory).
- `codex_status(jobId)` returns progress for a live job or the shared receipt for a terminal job.
  Only this mode can wait (`wait: true`, optional `timeout` in seconds; omitted waits until
  terminal without cancelling the job). `waitTimedOut` describes the caller's wait and `timedOut`
  describes the job. Without a job ID, `state`, `category` (`all | conversation | standalone`),
  either `scope` (default `"workspace"`) or `threadId` (searches across all workspaces, mutually
  exclusive with `scope`, compatible with `category="standalone"`), and `records` (`1..2000`,
  default `10`) filter and sort jobs by last update time descending before applying the limit.
- The receipt uses metadata and file information without reading the answer. It reports up to ten
  changed paths in text, with the complete array in MCP facts and the complete list in the saved
  footer. Cancelled inspections, failed inspections, old unknown records, and successful zero-change
  observations have distinct states. Review facts contain the recorded verdict and severity counts.
  Worker termination without a result can include a plugin-generated diagnostic.

## Models

`ControlPlane.listModels` paginates live `model/list`, caches it for 24 hours keyed by Codex binary
fingerprint, and exposes `supportedReasoningEfforts`, `defaultReasoningEffort`, and `isDefault`.

- **Model resolution:** exact catalog slug, then family alias, then known display name or case
  variant with a diagnostic listing matching slugs. Unknown canonical lowercase slugs go to
  Codex for validation. A missing catalog and an unavailable alias are reported separately.
- **Saved defaults & single-run effort inheritance:** `codex_models`, `codex_model`, and
  `codex_setup` are all workspace-independent (reading global Codex defaults against `os.tmpdir()`).
  `codex_model` validates saved `(model, effort)` combinations strictly against the account's model
  catalog (never persisting unverified slugs or invalid combinations), treats only `"default"` as
  reset (clearing both `defaultModel` and `defaultEffort`, or keeping an explicit valid `effort`
  when paired), and on a default model switch without an explicit effort preserves or adjusts an
  existing saved effort via `adjustDefaultEffort` (keeping if supported, else nearest lower standard
  effort, else nearest higher, else advertised default or cleared) and reports the adjustment. On a
  single run (`codex_start`), any saved `defaultEffort` is inherited unconditionally even when an
  explicit `model` override is passed (only `reviewMode="codex"` ignores saved `defaultEffort` while
  still rejecting explicit `--effort`); if the chosen model does not support that effort, the run is
  rejected with an error instead of silently adjusting or dropping it. Resume or fork without a
  model override validates the requested effort against the opened thread's model before turn
  submission.
- **Model echo:** the common segment is `<slug>[-<effort>][ (<note>)]`. A start line reports
  resolved request configuration. A footer says `thread confirmed` after a valid thread response,
  or `requested` before one. It distinguishes defaults, observed thread values, and accepted
  turn overrides. The thread's default effort and a different request appear in a footer note.
  Observed reroutes show the source and destination slugs and omit the target effort. Resumed
  and forked threads can provide inherited settings, and native review reports thread effort.

## Testing and Maintenance Guide

- **Zero-quota test suite (`npm test`):** runs `tests/*.test.mjs` via Node's built-in test runner
  against `tests/fixtures/fake-codex.mjs`, covering access-level configs, approval matching, args,
  RPC/runtime retries, jobs/locks/ledger/transcript, MCP `2025-06-18` + WaitServer E2E, P1
  parent-kill and cleanup races, and closing contracts.
- **Live smoke test (`CODEX_SMOKE=1 npm run smoke`):** runs against the real local `codex` binary
  in an isolated temp git repo with explicit remote/local cleanup assertions:
  - Default (`CODEX_SMOKE=1`): zero-model `setup --probe`, live `models --refresh`, real MCP server
    handshake (`initialize`, `tools/list`, `codex_setup`, `codex_models`), a read-only turn via MCP
    `codex_start` + `WaitServer` IPC + `codex_result`/`codex_export_result`, a CLI `--resume` turn
    with `status --thread-id`, disk/`HEAD` invariance, and explicit `conversations list`/`clean`/`delete`
    cascade verification.
  - Write (`CODEX_SMOKE_WRITE=1`): adds a `rescue` workspace edit, a live programmatic approval-guard
    probe verifying real `item/commandExecution/requestApproval` decline of `git commit`, and `HEAD`
    invariance.
  - Full (`CODEX_SMOKE_FULL=1`): adds structured `review` (real `outputSchema` validation),
    `--review-mode codex` (`review/start`), `--fork` + `conversations release`, `transfer` +
    `threads discover`/`history`/`adopt` + `jobs clean`/`delete` (with private transcript copy),
    and live MCP `codex_cancel` (`turn/interrupt`).
- **When changing protocol or lifecycle code:**
  - Keep all wire framing and `codex app-server` quirks isolated in `lib/codex-rpc.mjs` and
    `lib/codex-runtime.mjs`.
  - Never introduce `.unref()` on timers that teardown or retry backoff awaits (prevents premature
    Node event-loop exit).
  - Update `tests/fixtures/fake-codex.mjs` to enforce any new protocol constraint (such as omitted
    `params` on `windowsSandbox/readiness` or rejecting `outputBytesCap` on Windows `command/exec`).

## Known Limitations

- **Sensitive file protection is soft-policy only:** `.env`, private keys, and similar files are
  restrained by `SESSION POLICY` and omitted from review overviews, not blocked by OS `deny-read`
  rules or DLP scanning. Do not run Codex in workspaces containing secrets you cannot share with
  OpenAI.
- **Indirect execution and repository layout:** approval rules inspect direct and shell-wrapped
  command invocations; indirect commands inside scripts or outside the approval callback depend on
  Codex's OS sandbox and the user's `exec-policy`. Nested repositories and linked worktree metadata
  can have different effective sandbox boundaries.
- **Attached Background Task requires one-time `BypassSandbox: true`:** Antigravity's terminal
  sandbox blocks reading `${PLUGIN_DATA}/runtime/wait-server-*.json` and connecting to host IPC.
  `bin/agy-codex-wait` narrows approval strictly to waiting on local Codex jobs; restricted
  environments fall back cleanly to `--sync` or `--detach`.
- **Platform sandbox setup:** all levels require Codex's OS-native sandbox (`windows.sandbox`,
  Seatbelt, or Landlock). Run `/codex setup --probe` to verify host execution.

## Glossary

- **Workspace:** Git repository root containing cwd, or canonical cwd outside a Git repo.
- **Access level:** `read`, `write`, or `auto`.
- **Session policy:** The `SESSION POLICY` block prepended to every Codex turn.
- **Start line:** `[codex] starting <kind> · <slug>[-<effort>] · <level>` printed
  before waiting.
- **Completion receipt:** Shared job facts from `buildJobReceiptData`, rendered identically by
  `agy-codex-wait`, `codex_wait`, and terminal `codex_status(jobId)`. The receipt contains no answer text.
- **Info lines:** `[codex]` lines appended to the saved Markdown result with model/effort receipt,
  level, thread/job IDs, declined actions, Git change and `HEAD` checks, and run notes.
- **Control plane / Execution plane:** Warm lazy `codex app-server` for metadata/admin RPCs vs
  hermetic per-job `codex app-server` for isolated runs.
- **Attached / Detached / Sync job:** Attached uses Background Task `agy-codex-wait` (default,
  zero subagent quota, reactive wakeup); Detached (`--detach`) runs in an unref'd OS worker; Sync
  (`--sync`) blocks directly on MCP `codex_wait`.
- **Thread ledger:** Plugin record (`conversations.json`) of plugin-created Codex threads eligible
  for listing and interactive deletion.
