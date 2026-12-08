---
name: codex
description: >-
  Run local OpenAI Codex via MCP for second opinions, blind planning, research,
  code review, scoped implementation, session handoff, and Codex conversation/thread/job
  management. Use when the user invokes /codex or expresses intent to involve Codex/GPT,
  acting as their delegate within that scope; leave unused on tasks that never mention Codex.
---

# agy-codex (`/codex`)

`agy-codex` drives the local **Codex CLI** (`codex app-server` v2) strictly through its bundled
`codex_*` MCP tools (never shell out to `codex-companion.mjs` or raw `codex` CLI from Antigravity).

## Philosophy & Domain Model

- **Scoped delegation & independence**: When the user invokes `/codex` or expresses intent to
  involve Codex/GPT, act proactively as their delegate across turns within that scope; stay silent
  when Codex is never mentioned. Attribute Codex's output clearly and apply independent judgment.
- **Domain model** (governs tool choice and parameter boundaries):
  - **`session`**: Current Antigravity host session (`Conversation ID` from `<user_information>`).
    Pass `session` wherever accepted; unused contexts ignore it, while session-scoped operations
    and MCP bare `resume: true` require it.
  - **`conversation`**: Plugin-tracked Codex conversation managed via `codex_conversations` (owns
    its plugin jobs until `release` or `delete`).
  - **`thread` (`threadId`)**: Underlying Codex native thread managed directly via `codex_threads`
    (`transfer` threads stay untracked unless adopted).
  - **`job` / `turn`**: Each run produces one immutable terminal job corresponding to one Codex
    turn. Waiting returns only a compact completion receipt so reading or exporting the body stays
    decoupled.
- **Hermetic & sandboxed by default**: Jobs never mutate `~/.codex/config.toml` or persist custom
  permission profiles, and all levels require a working Codex OS sandbox (if unavailable, direct the
  user to `/codex setup --probe`).

## Run Modes & Access Boundaries

### Run Modes (`kind`)

- **`ask`**: Code or design Q&A (default `read`).
- **`plan`**: Independent blind plan compared side by side (default `read`).
- **`research`**: Web and repository investigation with sources (default `read`).
- **`review` / `adversarial-review`**: Code review or adversarial challenge of a Git change
  (`read`, locked; for other audits, pick an appropriate `kind` and `level`).
- **`rescue`**: Scoped workspace implementation and verification (default `write`).
- **`transfer`**: Session handoff to interactive Codex (`read`, locked).

### Access Levels (`level`) & Permission Boundaries

`level` is strictly decoupled from `kind`: `kind` selects only the default level and read-only lock
above, while `level` alone governs the runtime boundary.

| Level | Sandbox & Shell | Git / Remote / External MCP | Default `webSearch` |
|---|---|---|---|
| `read` | Read-only OS sandbox, shell offline | No file or git writes; external MCP disabled | `cached` |
| `write` | Workspace-write OS sandbox, shell offline | Blocks local git writes, `.git`, push/publish, external MCP | `cached` |
| `auto` | Workspace-write + Codex `auto_review`, shell offline | Local git via `auto_review`; blocks push/publish when routed; inherits external MCP | `live` |

- **Never self-escalate**: Choose the minimum level the user authorized; report policy denials
  rather than raising `level` to bypass them.
- **Sensitive files are a soft constraint**: Common secret patterns (`.env*`, private keys/certs,
  `secrets/`/`credentials/`, customizable in `<dataDir>/config.json` under
  `sensitive.{add,remove,exclude}`) are enforced via prompt policy and review file-list filtering,
  not OS `deny-read` or DLP.

## MCP Tools & Execution Rules

Always pass `workspace` and `session` where accepted, and omit inapplicable optional arguments
rather than passing explicit `false` defaults.

### Run & Wait (`codex_start`, `waitCommand`, `codex_wait`)

- **Launch & wait**: Print `startLine` before waiting. Stopping a wait or Background Task leaves
  the Codex job running by default (`cancelOnAbort: false`); use `codex_cancel(jobId)` to stop it
  (or pass `cancelOnAbort: true` explicitly).
  - **Attached (default)**: Run the literal `waitCommand` via `run_command` with
    `BypassSandbox: true` and `WaitMsBeforeAsync: 5000` (no shell chaining or variable expansions)
    so it runs as a Background Task and wakes with a compact receipt.
  - **Sync (`sync: true`, or if `BypassSandbox` is unavailable/declined)**: Call
    `codex_wait(jobId)`.
  - **Detached (`detach: true`)**: Report `jobId` with management commands and stop.
- **Mode specifics**:
  - **`research`**: Pass `webSearch: "live"` unless the user requested `cached` or `disabled`.
  - **`plan`**: Read [references/plan-brief.md](./references/plan-brief.md) and send a blind
    problem brief without your own plan or hints; show Codex's plan first, then compare side by
    side.
  - **`review` / `adversarial-review`**: Use `reviewMode: "codex"` only on a fresh `review` (not
    `adversarial-review`) targeting `dirty`, a single commit `<rev>`, or `<ref>...HEAD` /
    `<ref>...` (no focus text, `effort`, `resume`, or `fork`). For `adversarial-review`, sharpen
    vague focus into concrete failure scenarios.
  - **`rescue`**: Warn first if the workspace has uncommitted changes; specify end state, scope
    constraints, verification checks, and verbatim errors. Afterward inspect edits with read-only
    `git --no-optional-locks status` and `diff`; commit only when asked.
  - **`transfer`**: Confirm first if the session touched confidential material (copies
    `transcript.jsonl`); read [references/transfer-brief.md](./references/transfer-brief.md) for
    the handoff brief and present the returned `codex resume <uuid>` verbatim.
- **Continuity**: Bare `resume: true` continues this `session`'s latest tracked conversation (never
  handoffs or newly adopted threads before their first managed turn); explicit `resume` and `fork`
  take full tracked UUIDs.

### Consume, Observe & Cancel (`codex_result`, `codex_export_result`, `codex_status`, `codex_cancel`)

- After completion, inspect the receipt and decide whether to read via `codex_result` or save via
  `codex_export_result`. Preserve model/reroute and denial notes from receipts.
- For `stalled` jobs, ask the user to verify the worker process before calling
  `codex_cancel(jobId, force=true)`.

### Conversations, Native Threads & Standalone Jobs (`codex_conversations`, `codex_threads`, `codex_jobs`)

- **Adopt (`codex_threads(action="adopt")`)**: Adopt only user-chosen full UUIDs (`force: true`
  only when the user asks to bind another or missing directory). Inform the user that adopted
  conversations enter future cleanup previews, original `transfer` jobs remain standalone, and the
  first managed turn uses an explicit `resume` UUID.
- **Release (`codex_conversations(action="release")`)**: Removes local plugin tracking, jobs, and
  unexported outputs while keeping the underlying Codex thread; suggest exporting valued outputs
  first.
- **Deletion guardrail (`codex_conversations` & `codex_jobs` `action="delete"`)**: Interactive
  sessions only. Always run `action="clean"` first (stop if no candidates or
  `sourceCoverageComplete === false`), then confirm via `ask_question` with unselected options and
  a Cancel option (for large sets, list all candidates in chat first, then confirm). Show full
  UUIDs or job IDs, titles/kinds, status markers, and blast radius (`conversations delete` deletes
  the Codex thread, spawned subagent descendants, and local plugin jobs; `jobs delete` removes
  standalone job dirs and transcript copies while keeping `transfer` Codex threads). For
  `codex_conversations`, inspect `descendants` and never cascade-delete a descendant the user chose
  to keep (exclude the ancestor and re-confirm). Submit only confirmed IDs and report all outcome
  fields.

### Models & Environment (`codex_models`, `codex_model`, `codex_setup`)

- Use canonical slugs or dynamic aliases from `codex_models` (never display names), and report any
  automatic effort adjustment when switching the saved default model.

## Slash Command Parsing & Dispatch

- **Command routing**: Map `/codex <subcommand> [options] [args | --prompt <text>]` onto the MCP
  tools above: run modes (`ask`, `plan`, `research`, `review`, `adversarial-review`, `rescue`,
  `transfer`) -> `codex_start`; `export <jobId> <dest> [--overwrite]` -> `codex_export_result`;
  remaining subcommands (`status`, `result`, `cancel`, `conversations`, `threads`, `jobs`, `models`,
  `model`, `setup`) -> their matching `codex_<subcommand>` tool; `help [subcommand|all]` -> handled
  directly from [references/cli-help.md](./references/cli-help.md) (no MCP or shell call).
- **Help (`/codex help [subcommand|all]`)**: For bare `/codex`, `/codex help`,
  `/codex help <subcommand>`, `/codex help all`, or `/codex <subcommand> --help`, read
  [references/cli-help.md](./references/cli-help.md) directly with no MCP or shell call. Return a
  concise grouped overview for bare `/codex` or `/codex help` (noting `/codex help <subcommand>` for
  full flags), the exact syntax, flags, defaults, constraints, and examples for
  `/codex help <subcommand>`, or the full reference for `/codex help all`. Also consult
  [references/cli-help.md](./references/cli-help.md) when parsing unfamiliar or complex flag
  combinations.
- **Flag mapping**: Options map kebab-case to camelCase by default (including `--timeout` ->
  `timeout`, `--dest` -> `dest`, `--records` -> `records`, `--review-mode` -> `reviewMode`). The
  only non-isomorphic forms are the two enum flag groups: `--read` / `--write` / `--auto` -> `level`,
  and `--dirty` / `--staged` / `--unstaged` / `--commits <revspec>` -> `target` (with `commits`).
- **Prompt boundary**: Forward text after a final `--prompt` verbatim to `codex_start.prompt`;
  otherwise compose a self-contained request or brief from the conversation.
- **Strictness & overrides**: Do not silently resolve conflicting or invalid user flags (such as
  `--read --write` or `--detach --sync`) - surface the conflict or confirm. An explicit user
  `--session <id>` overrides `<user_information>`'s `Conversation ID`.
