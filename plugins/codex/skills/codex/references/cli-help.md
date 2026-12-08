# `/codex` Command-Line Help Reference

Complete command, option, validation, and MCP mapping reference for `agy-codex` (`/codex`). Read
this file when the user runs `/codex`, `/codex help [subcommand]`, or asks about `/codex`
commands, flags, defaults, or constraints.

## General Syntax & Parsing Rules

```text
/codex <subcommand> [options] [args | --prompt <text>]
```

- **Option naming**: Flags map `kebab-case` to MCP `camelCase` by default (including `--timeout` ->
  `timeout`, `--dest` -> `dest`, `--records` -> `records`, `--review-mode` -> `reviewMode`,
  `--thread-id` -> `threadId`, `--start-line` -> `startLine`, `--max-lines` -> `maxLines`,
  `--start-turn` -> `startTurn`, `--max-turns` -> `maxTurns`, `--older-than` -> `olderThan`,
  `--web-search` -> `webSearch`, `--include-tool-output` -> `includeToolOutput`).
- **Enum shortcut flag groups** (only non-isomorphic forms):
  - `--read` / `--write` / `--auto` -> `codex_start.level`
  - `--dirty` / `--staged` / `--unstaged` / `--commits <revspec>` -> `codex_start.target` (with
    `codex_start.commits` required when `target="commits"`)
- **Prompt boundary (run commands)**:
  - Everything after a final `--prompt` is forwarded verbatim to `codex_start.prompt` (no flags are
    parsed after `--prompt`; `--prompt=<text>` is invalid).
  - Without `--prompt`, Antigravity composes a self-contained request or brief from the user's
    instructions and conversation.
- **Strict validation**: Conflicting or invalid options (such as `--read --write`, `--detach --sync`,
  `--dirty --staged`, or inapplicable flags) are never silently resolved - surface the conflict or
  confirm with the user.
- **Session override**: Passing `--session <id>` overrides the active Antigravity `Conversation ID`
  from `<user_information>`.
- **Primary keys & spatial scope**:
  - Explicit primary keys resolve globally across workspaces: tracked conversations (`id` / `ids`),
    native Codex threads (`threadId` / `threadIds`), and jobs (`jobId` / `jobIds`).
  - Spatial filtering uses `--scope` (`session`, `workspace`, or `all`); non-spatial overrides
    (batch cancel, removing age thresholds, removing pagination caps) use `--all`.

## Help

### `/codex` | `/codex help [subcommand|all]`

Display command help directly from this reference (no MCP tool call).

- Bare `/codex` or `/codex help`: return a concise grouped summary of all subcommands and mention
  `/codex help <subcommand>` for full flag details.
- `/codex help <subcommand>` (or `/codex <subcommand> --help`): return the exact syntax, positional
  arguments, flags, defaults, constraints, and examples for `<subcommand>`.
- `/codex help all`: return the complete CLI reference.

## Run Modes (`codex_start`)

```text
/codex <ask|plan|research|review|adversarial-review|rescue|transfer> [options] [--prompt <text>]
```

| Subcommand | Purpose | Default `level` | Access Lock | Extra Mode Rules |
|---|---|---|---|---|
| `ask` | Code or design Q&A | `read` | None | Request required |
| `plan` | Independent blind plan compared side by side | `read` | None | Brief composed from conversation (or verbatim via `--prompt`); fresh run uses [plan-brief.md](./plan-brief.md) |
| `research` | Web and repository investigation with sources | `read` | None | Skill passes `--web-search live` unless user overrides |
| `review` | Code review of a Git change | `read` | Locked `read` | Supports review target flags and `--review-mode`; prompt optional |
| `adversarial-review` | Adversarial challenge of a Git change | `read` | Locked `read` | Supports review target flags (no `--review-mode`); prompt optional |
| `rescue` | Scoped workspace implementation and verification | `write` | None | Warn first on uncommitted changes; request required |
| `transfer` | Session handoff + private `transcript.jsonl` copy to `codex resume <uuid>` | `read` | Locked `read` | Brief composed from conversation (or verbatim via `--prompt`); uses [transfer-brief.md](./transfer-brief.md); supports `--source`; rejects `--resume`/`--fork` |

For audits without a Git change or needing `write`/`auto` capabilities, choose an appropriate run
mode (such as `ask`, `research`, or `rescue`) and authorized level instead of `review` or
`adversarial-review`.

### Shared Run Options

| Flag | MCP Field | Values & Default | Rules & Mutual Exclusions |
|---|---|---|---|
| `--read` / `--write` / `--auto` | `level` | Default per mode above | Mutually exclusive; `review`, `adversarial-review`, and `transfer` allow `read` only; never self-escalate |
| `--model <slug\|alias>` | `model` | Canonical slug or family alias | Display names are rejected; run `/codex models` for slugs |
| `--effort <level>` | `effort` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | Validated against model capabilities; saved `defaultEffort` is inherited on single runs (rejected if incompatible with `--model`, ignored only on `--review-mode codex`) |
| `--resume [uuid]` | `resume` | `true` or full 36-char tracked UUID | Bare `--resume` continues this `session`'s latest tracked conversation (never handoffs or newly adopted threads before their first managed turn); disallowed on `transfer`; mutually exclusive with `--fork`; non-review resume requires a follow-up message |
| `--fork <uuid>` | `fork` | Full 36-char tracked UUID | Branches into a new Codex thread; disallowed on `transfer`; mutually exclusive with `--resume`; non-review fork requires a follow-up message |
| `--detach` | `detach` | Boolean | Runs as an independent background worker surviving MCP reloads; mutually exclusive with `--sync` |
| `--sync` | `sync` | Boolean | Blocks synchronously on MCP `codex_wait`; mutually exclusive with `--detach` |
| `--timeout <seconds>` | `timeout` | Integer `20..86400`; omitted = no timeout | Job execution timeout; expiry interrupts the Codex turn (`timedOut: true`) |
| `--web-search <mode>` | `webSearch` | `live`, `cached`, `disabled` | Defaults by `level`: `cached` for `read`/`write`, `live` for `auto` (Antigravity `/codex research` passes `live`) |
| `--prompt <text>` | `prompt` | Verbatim request text | Must be the final flag; cannot use `--prompt=<text>` |

Stopping the default attached Background Task wait or aborting `codex_wait` leaves the Codex job
running (`cancelOnAbort: false` by default); run `/codex cancel <jobId>` to interrupt it.

### Review & Adversarial-Review Options

| Flag | MCP Field | Applies To | Values & Rules |
|---|---|---|---|
| `--dirty` | `target: "dirty"` | `review`, `adversarial-review` | Default when omitted: staged + unstaged + untracked changes; mutually exclusive with `--staged`, `--unstaged`, `--commits` |
| `--staged` | `target: "staged"` | `review`, `adversarial-review` | Staged changes only (`git diff --cached`); mutually exclusive with other target flags |
| `--unstaged` | `target: "unstaged"` | `review`, `adversarial-review` | Unstaged tracked changes only (`git diff`, no untracked); mutually exclusive with other target flags |
| `--commits <revspec>` | `target: "commits"`, `commits: "<revspec>"` | `review`, `adversarial-review` | Single commit `<rev>`, two-dot `<A>..<B>` (`B` defaults to `HEAD`), or three-dot `<ref>...<B>` (`B` defaults to `HEAD`); mutually exclusive with other target flags; in MCP, `commits` requires `target="commits"` |
| `--review-mode <mode>` | `reviewMode` | `review` only | `structured` (default, JSON schema findings sorted by severity) or `codex` (native `review/start` RPC); disallowed on `adversarial-review` |

`--review-mode codex` (`reviewMode="codex"`) requires a fresh `review` with no focus text,
explicit `--effort`, `--resume`, or `--fork`, and accepts only these targets:

| Target | `commits` Shape | Native `review/start` Target |
|---|---|---|
| `dirty` (default) | *(omitted)* | `uncommittedChanges` |
| `commits` | Single commit `<rev>` (no `..` / `...`) | `commit` (resolved 40-hex SHA) |
| `commits` | Three-dot `<ref>...HEAD` or `<ref>...` | `baseBranch` (`<ref>`) |
| `staged`, `unstaged`, `<A>..<B>`, `<A>...<non-HEAD>` | *(rejected)* | Use `--review-mode structured` (or `<ref>...HEAD` for branch base) |

### Transfer Option

| Flag | MCP Field | Applies To | Values & Rules |
|---|---|---|---|
| `--source <path>` | `source` | `transfer` only | Explicit Antigravity `.jsonl` transcript path inside Antigravity app data (symlinks rejected) |

## Consume, Observe & Cancel

### `/codex status [jobId] [options]` (`codex_status`)

Inspect one job (progress or terminal completion receipt) or list jobs sorted by last update
descending.

- **Single-job mode (`/codex status <jobId> [--wait [--timeout <seconds>]]`)**:
  - `<jobId>` -> `jobId` (globally unique; works across workspaces).
  - `--wait` -> `wait` (requires `<jobId>`; waits without cancelling the job on abort).
  - `--timeout <seconds>` -> `timeout` (`1..86400`; requires `--wait` and `<jobId>`; omitted waits
    until terminal without cancelling the job; sets `waitTimedOut: true` on expiry).
  - Rejects list flags (`--records`, `--state`, `--category`, `--thread-id`, `--scope`).
  - For synchronous MCP waiting, `codex_wait(jobId, timeout?, cancelOnAbort?)` takes the same
    `1..86400` wait timeout and optional `cancelOnAbort` (default `false`).
- **List mode (`/codex status [options]`)**:
  - `--state <all|active|finished>` -> `state` (default `all`).
  - `--category <all|conversation|standalone>` -> `category` (default `all`).
  - `--scope <workspace|all>` -> `scope` (default `workspace`; mutually exclusive with `--thread-id`).
  - `--thread-id <uuid>` -> `threadId` (full 36-char UUID; searches across all workspaces; mutually
    exclusive with `--scope`; compatible with `--category standalone`).
  - `--records <count>` -> `records` (integer `1..2000`, default `10`).
  - Rejects `--wait` and `--timeout`.

### `/codex result <jobId> [options]` (`codex_result`)

Read a finished job's receipt or output into chat context (`<jobId>` resolves globally).

| Flag | MCP Field | Values & Default | Rules |
|---|---|---|---|
| `<jobId>` | `jobId` | Required 32-char job ID | Global lookup |
| `--mode <mode>` | `mode` | `info`, `summary` (default), `content` | `info` = receipt metadata only; `summary` = receipt + 20-line preview; `content` = output text |
| `--start-line <n>` | `startLine` | Integer `>= 1` (default `1`) | Valid only in `mode=content`; mutually exclusive with `--all` |
| `--max-lines <n>` | `maxLines` | Integer `1..2000` (default `200`) | Valid only in `mode=content`; mutually exclusive with `--all` |
| `--all` | `all` | Boolean | Return full verbatim output; valid only in `mode=content`; mutually exclusive with `--start-line` / `--max-lines` |

### `/codex export <jobId> <dest> [--overwrite]` (`codex_export_result`)

Write a finished job's verbatim Markdown output directly to disk without loading the body into
context (`<jobId>` resolves globally).

- `<jobId>` -> `jobId` (required).
- `<dest>` -> `dest` (required; destination must stay inside the caller's `workspace` or current
  `session` artifact directory - never falls back to the job's original workspace or session).
- `--overwrite` -> `overwrite` (boolean, default `false`; refuses symlinks and directories).

### `/codex cancel <jobId [--force] | --all>` (`codex_cancel`)

Stop active Codex jobs via clean `turn/interrupt`, or force-close one verified stalled job locally.
Requires either `<jobId>` or `--all` (bare `/codex cancel` is rejected).

- `<jobId>` -> `jobId` (globally unique; mutually exclusive with `--all`).
- `--all` -> `all` (cancels all active jobs in the current `workspace`; mutually exclusive with
  `<jobId>` and `--force`).
- `--force` -> `force` (valid only with a single `<jobId>` in `stalled` state after verifying its
  worker process; never signals the old PID).

## Conversations, Native Threads & Standalone Jobs

### `/codex conversations [action] [args] [options]` (`codex_conversations`)

Manage plugin-tracked Codex conversations. Omitting `action` defaults to `list`.

- **`/codex conversations [list] [--scope <session|workspace|all>] [--session <id>]`**:
  - `--scope` defaults strictly to `session` (filters across workspaces by bound host `session`,
    with no fallback to `workspace`; errors when unbound - pass `--scope workspace` or
    `--scope all` without a session).
  - Read-only; marks externally removed threads `[missing in Codex]`.
- **`/codex conversations show <uuid>`**:
  - `<uuid>` -> `id` (single full 36-char tracked UUID; global lookup).
- **`/codex conversations release <uuid...>`**:
  - `<uuid...>` -> `ids` (one or more full tracked UUIDs; global lookup). Removes plugin tracking,
    associated plugin jobs, logs, and unexported outputs while keeping the Codex thread (`transfer`
    and pre-adopt orphan jobs stay untouched).
- **`/codex conversations clean [--scope <workspace|all>] [--older-than <dur> | --all]`** or **`/codex conversations clean <uuid...>`**:
  - Read-only cleanup preview (required before interactive `delete`).
  - Filter form: `--scope` (`workspace` default, or `all`; rejects `session`), `--older-than <dur>`
    (`<n><s|m|h|d|w>`, e.g. `30m`, `24h`, `7d`, `2w`, default `7d`) mutually exclusive with `--all`.
  - Explicit form: `<uuid...>` -> `ids` (mutually exclusive with `--scope`, `--older-than`, `--all`).
- **`/codex conversations delete <uuid...>`**:
  - `<uuid...>` -> `ids` (one or more confirmed full tracked UUIDs; interactive Antigravity sessions
    confirm after `clean` preview). Deletes the underlying Codex thread, spawned subagent
    descendants, and associated local plugin jobs.

### `/codex threads <discover|adopt|history> [args] [options]` (`codex_threads`)

Operate directly on Codex's native thread store.

- **`/codex threads discover [--scope <workspace|all>] [--records <1..100>]`**:
  - Read-only listing of untracked, non-archived, non-subagent, non-ephemeral Codex threads (badges
    local `transfer` handoffs).
  - `--scope`: `workspace` (default) or `all`.
  - `--records`: integer `1..100` (default `20`).
- **`/codex threads adopt [--force] <uuid...>`**:
  - `<uuid...>` -> `threadIds` (`1..100` user-chosen full 36-char UUIDs).
  - `--force` -> `force` (binds threads from another or missing directory to the current workspace;
    still rejects archived, subagent, ephemeral, active-occupied, or pending-purge threads).
- **`/codex threads history <uuid> [options]`**:
  - Strictly read-only inspection of any Codex thread (tracked or untracked, zero model calls).
  - `<uuid>` -> `threadId` (single full 36-char UUID).
  - `--mode <info|summary|content>` -> `mode` (default `summary`; `info` = all-turn structural
    table, `summary` = deterministic head/tail excerpts + tools, `content` = verbatim dialogue).
  - `--start-turn <n>` -> `startTurn` (`>= 1`; omitted selects the latest `maxTurns` tail window;
    valid in `summary`/`content`; mutually exclusive with `--all`).
  - `--max-turns <n>` -> `maxTurns` (`1..100`, default `1`; valid in `summary`/`content`; mutually
    exclusive with `--all`).
  - `--all` -> `all` (include all turns; valid in `summary`/`content`; mutually exclusive with
    `--start-turn`/`--max-turns`).
  - `--include-tool-output` -> `includeToolOutput` (expand verbatim command stdout and file diffs;
    valid only in `mode=content`).
  - `--dest <path>` -> `dest` (export rendered Markdown to caller's `workspace` or current `session`
    artifact directory, returning only a compact receipt).
  - `--overwrite` -> `overwrite` (valid only with `--dest`).

### `/codex jobs <clean|delete> [args] [options]` (`codex_jobs`)

Preview or delete terminal standalone jobs (`transfer` handoffs with transcript copies, failed or
cancelled runs without a tracked conversation, and pre-adopt orphans). Active jobs and jobs owned by
tracked conversations are skipped.

- **`/codex jobs clean [--scope <workspace|all>] [--older-than <dur> | --all]`** or **`/codex jobs clean <jobId...>`**:
  - Filter form: `--scope` (`workspace` default, or `all`), `--older-than <dur>` (`<n><s|m|h|d|w>`,
    default `7d`) mutually exclusive with `--all`.
  - Explicit form: `<jobId...>` -> `jobIds` (global lookup; mutually exclusive with `--scope`,
    `--older-than`, `--all`).
- **`/codex jobs delete <jobId...>`**:
  - `<jobId...>` -> `jobIds` (confirmed standalone job IDs; global lookup; interactive sessions
    confirm after `clean` preview). Deletes job directories, logs, unexported outputs, and private
    transcript copies while leaving Codex threads untouched.

## Models & Environment

All three tools are workspace-independent.

### `/codex models [--refresh]` (`codex_models`)

List account-available Codex model slugs, dynamic family aliases (`codex`, `gpt`, `mini`, `spark`,
`o3`, `o4`), and supported reasoning efforts (cached 24h per Codex binary).

- `--refresh` -> `refresh` (bypass cache and query Codex live).

### `/codex model [slug|alias|default] [--effort <level>]` (`codex_model`)

Show or update the plugin's default Codex model and reasoning effort.

- No arguments: show current plugin default and Codex default.
- `<slug|alias>` -> `model`, `--effort <level>` -> `effort`: validates against the account's model
  catalog and saves the plugin default. Switching only `model` without `--effort` adjusts any saved
  `defaultEffort` to the nearest supported effort (or clears it) and reports the change.
- `default`: resets both saved `defaultModel` and `defaultEffort` to Codex's defaults (pair with
  `--effort <level>` to keep a valid effort override).

### `/codex setup [--probe] [--doctor]` (`codex_setup`)

Health check for Node.js, Codex CLI version, authentication, live model catalog, OS sandbox
readiness, plugin data dir, and `SessionStart` host session binding.

- `--probe` -> `probe` (zero-model-call read-only `command/exec` sandbox verification).
- `--doctor` -> `doctor` (also runs `codex doctor --json`).

## Standalone CLI Companion Notes

When running `node plugins/codex/scripts/codex-companion.mjs <subcommand> ...` directly from a
terminal (outside Antigravity MCP):

- Help queries: `help` / `--help` / `-h` prints a compact command overview; `help <subcommand>` (or
  `<subcommand> --help`) prints that subcommand's section from this reference; `help all` prints
  the complete reference.
- Global transport options: `--cwd <dir>`, `--session <id>`, `--input <file>` (plus helper
  `new-input` to allocate a `0600` temp input file).
- Run commands require `--prompt <text>` before request text (bare request text without `--prompt`
  is rejected; unfocused `review` / `adversarial-review` may omit `--prompt`).
- `research` inherits `read`'s `cached` web-search default unless `--web-search live` is passed.
- Bare `--resume` may select the newest workspace conversation and prints the selected thread ID.
- Attached wait helper (`agy-codex-wait <jobId>` / `wait-client.mjs`): accepts `--runtime <file>`,
  `--timeout <seconds>` (`1..86400`), and `--cancel-on-abort` (default `false`).

## Quick Examples

```text
/codex help review
/codex ask Where does cache invalidation happen?
/codex plan
/codex research Compare Node test runner vs Vitest
/codex review --staged
/codex review --commits main... --review-mode codex
/codex adversarial-review --commits HEAD~2..HEAD focus on retry races
/codex rescue --timeout 300 Fix add() in calc.js and verify with npm test
/codex transfer
/codex status --scope all --records 20
/codex status <jobId> --wait --timeout 60
/codex result <jobId> --mode content --start-line 1 --max-lines 200
/codex export <jobId> docs/codex-review.md --overwrite
/codex cancel <jobId>
/codex conversations list --scope workspace
/codex threads discover --scope all --records 50
/codex threads history <uuid> --mode content --all --dest docs/thread.md
/codex jobs clean --scope all --older-than 7d
/codex model gpt-5.4-codex --effort high
/codex setup --probe
```
