---
name: codex
description: >-
  Use OpenAI Codex (via the local Codex CLI app-server) as an independent second model
  inside Google Antigravity. Supports: one-shot Q&A (ask), independent blind planning &
  side-by-side comparison (plan), web-sourced investigation (research), structured code
  review (review) and design-challenging adversarial review (adversarial-review),
  scoped code delegation (rescue), full session handoff to interactive Codex (transfer),
  resumable/forkable multi-turn threads (--resume / --fork), and job/thread/model/health
  management (status, result, export, cancel, jobs, conversations, models, model, setup).
  TRIGGER whenever the user invokes /codex or asks to consult Codex/GPT, get a second
  model's plan, review, or opinion, delegate a fix to Codex, or hand work over to Codex.
  Do not trigger on your own initiative for tasks the user did not ask to send to Codex.
---

# agy-codex: Second Model Workflow (`/codex`)

The `agy-codex` plugin runs OpenAI's local **Codex CLI** (`codex app-server` v2) through its bundled
MCP server (`codex_*` tools). Codex is an independent second perspective, not ground truth:
always attribute Codex's output clearly to Codex and apply your own judgment.

## Command Matrix

| Subcommand / Intent | Purpose | Default Level | Allowed Levels |
|---|---|---|---|
| `ask` | One-shot question about code or design | `read` | `read`, `write`, `auto` |
| `plan` | Independent blind plan, then side-by-side comparison with yours | `read` | `read`, `write`, `auto` |
| `research` | Web-sourced investigation with citations (pass `webSearch: "live"` unless overridden) | `read` | `read`, `write`, `auto` |
| `review` | Structured code review of uncommitted changes, `--base <ref>`, or `--commit <sha>` | `read` | **`read` only** |
| `adversarial-review` | Challenge design, assumptions, and failure scenarios (same git scope) | `read` | **`read` only** |
| `rescue` | Delegate a scoped code edit; verifies and reports changes | `write` | `read`, `write`, `auto` |
| `transfer` | Hand current work + Antigravity transcript copy to interactive Codex (`codex resume`) | `read` (first turn) | **`read` only** (user can switch permissions in Codex afterwards) |
| `status` / `result` / `export` / `cancel` | Inspect, filter, read/save output, or stop active/detached jobs | - | - |
| `jobs` | Preview (`clean`) or delete (`delete`) terminal standalone jobs (`transfer` and pre-thread failures/cancellations) | - | - |
| `conversations` | List, inspect, discover untracked non-archived Codex threads (`discover`), adopt them (`adopt`), release, preview cleanup (`clean`), or delete plugin-tracked Codex threads | - | - |
| `models` / `model` | List live Codex models & reasoning efforts; get/set default model | - | - |
| `setup` | Check Node, Codex CLI, auth, live models, sandbox readiness (`--probe`, `--doctor`) | - | - |

## Request Text

- A final `--prompt <text>` means the user wants that text forwarded verbatim. Put only options
  before `--prompt`. Pass its body directly to `codex_start.prompt` without rewriting it.
- Without `--prompt`, read the user's message as instructions for Antigravity, then write a
  self-contained request or brief for Codex. Choose one mode per run.
- In the standalone CLI, use the final `--prompt` marker for request text. Put all options
  before it. Use one quoted argument or an input file for exact whitespace. Multiple arguments
  after the marker are joined with one space.

## Standard Execution Protocol (All Run Commands)

1. **Always pass host identity**: include your `conversationId` (from `<user_information>`) and
   `workspace` (active workspace root) on `codex_start`, `codex_conversations`, `codex_export_result`,
   and `codex_setup`.
2. **Start the job (`codex_start`)**: returns immediately with `jobId`, `startLine`, and `waitCommand`.
   Show `startLine` to report the requested model settings and access level before waiting.
3. **Choose waiting mode**:
   - **Attached (default)**: run the exact literal `waitCommand` returned by `codex_start` using
     `run_command` with `BypassSandbox: true` and `WaitMsBeforeAsync: 5000` (no variable expansions,
     no shell chaining). This turns automatically into a native Antigravity Background Task with
     live progress streaming, zero extra subagent quota, and instant `turn/interrupt` if stopped.
     When it completes, Antigravity wakes you with a **compact receipt** (not the full body).
   - **Sync fallback (`--sync`, or when `BypassSandbox` is unavailable/declined)**: call MCP
     `codex_wait(jobId, cancelOnAbort=true)`. It also returns only the compact receipt.
   - **Detached (`--detach`)**: pass `detach: true` to `codex_start`, report `jobId` plus
     `status`/`result`/`export`/`cancel` instructions, and stop - do not wait.
4. **Consume the result (decoupled from waiting)**:
   - Normal workflow: call `codex_result(jobId, mode="full")` (or `"summary"` / `"slice"` for
     very large outputs) and present Codex's answer verbatim/attributed to Codex.
   - Save-first workflow (when the user wants to inspect a long plan/review before loading it into
     context): call `codex_export_result(jobId, destPath, conversationId=...)` to write verbatim
     Markdown directly to a workspace or artifact file without pulling the full text into context.

Admin commands (`status`, `result`, `export`, `cancel`, `jobs`, `conversations`, `models`,
`model`, `setup`) call their corresponding MCP tools directly and return quickly.

## Strict Permission Guardrails

- **Only the user raises access levels.** Never pass `level="write"` or `level="auto"` on your own
  (except `rescue`, whose explicit default is `write`), and never retry a blocked `read` run at a
  higher level to bypass a policy denial - report the block to the user instead.
- All three access levels require a working Codex OS sandbox; if a run fails because the sandbox is
  unavailable, instruct the user to run `/codex setup --probe` rather than working around it.
- See [references/access-levels.md](./references/access-levels.md) for the exact sandbox,
  approval-interception, `web_search`, external MCP, and sensitive-file rules.

## Workflow Checklists for Specialized Commands

- **`research` (Web-Sourced Investigation)**:
  - Because `read` defaults to `web_search: "cached"`, explicitly pass `webSearch: "live"` on
    `codex_start(kind="research", ...)` unless the user explicitly requested `cached` or `disabled`.
- **`plan` (Independent Blind Plan)**:
  - Write a **Problem Brief** stating ONLY: goal & why, relevant system context & file paths,
    hard constraints (with reasons), soft preferences (with room left), acceptance criteria, and
    open points. **Never include your own plan, preferred approach, or hints.**
  - Write the brief in the user's language.
  - After retrieving Codex's plan, show Codex's plan attributed to Codex first; then if you have
    your own plan, present a side-by-side comparison (agreements, differences & why, what each
    plan misses) and let the user decide.
- **`review` / `adversarial-review`**:
  - Always `read`-only. Supports uncommitted changes (default), `base: "<ref>"`, or `commit: "<sha>"`.
  - Use the request text rules for review focus. Follow-ups after fixes can reuse the same Codex
    thread via `resume: true` or a full UUID.
  - `nativeReview: true` is allowed only on a fresh `review` with a standard target (no focus text,
    explicit `effort`, `resume`, or `fork`); use the default structured review otherwise.
- **`rescue` (Delegated Edit)**:
  - Default level is `write`. Before starting, check if the workspace has uncommitted changes and
    warn the user that Codex's edits will mix with them.
  - After retrieving the result, inspect actual workspace edits with read-only
    `git --no-optional-locks status` and `git --no-optional-locks diff`, report what Codex changed
    and anything suspicious, and **never commit unless the user asks**.
- **`transfer` (Session Handoff)**:
  - Always `read`-only for the first turn; never accepts `resume` or `fork`.
  - **Privacy reminder first**: the handoff brief and a private copy of this Antigravity session's
    `transcript.jsonl` are stored under plugin data and sent to OpenAI when Codex reads them. If
    the session touched confidential material, confirm with the user before starting.
  - Write a **Handoff Brief** covering: goal, current state (done / in progress / verified),
    decisions made & rejected alternatives with reasons, active constraints/preferences, next steps
    & open questions, key files/commands, and any focus the user asked to stress.
  - Present Codex's reply verbatim - it ends with the exact `codex resume <threadId>` command. The
    first turn is saved in standard `read-only` mode with no custom permission profile so it opens
    cleanly in Codex Desktop App or CLI; the user can switch back to write permissions anytime via
    the Codex UI, `/permissions`, or `codex resume <threadId> -s workspace-write`.
- **Multi-turn `--resume` & `--fork`**:
  - Bare `resume: true` requires a bound Antigravity conversation and selects its latest Codex thread
    (never another conversation's thread, never a handoff thread).
  - Use full UUIDs of plugin-tracked threads for explicit `resume`, `fork`, and
    `codex_conversations` actions `show`, `release`, `clean`, and `delete`. Copy the full UUID from
    `codex_conversations(action="list")`. `resume`, `fork`, `show`, and `clean` reject untracked
    UUIDs; batch `release` and `delete` skip untracked UUIDs and report them under `skipped`. To
    bring an existing non-archived Codex thread (including a `transfer` thread) under plugin
    management first, discover it via `codex_conversations(action="discover")` and adopt its full
    UUID via `codex_conversations(action="adopt", ids=[...])`.
- **Model names (`model`)**:
  - Pass only a canonical model slug (from `codex_models`) or a family alias (`codex`, `gpt`,
    `mini`, `spark`, `o3`, `o4`). Use the slug shown by the model list when a display name is supplied.
  - Saving a different default model can adjust the saved effort to the closest supported lower
    setting or, if needed, the closest higher setting. Report the adjustment from the command.
  - Preserve the model segment and its source or reroute note when presenting a receipt.
- **Stalled Jobs & Thread Cleanup**:
  - If a job is `stalled`, ask the user to verify its worker process before calling `codex_cancel`
    with an explicit `jobId` and `force: true`. Force-closing settles only the local job record and
    reports unconfirmed process cleanup.
  - Pass an explicit `jobId` to `codex_cancel` when the target is known. Bare cancel targets the
    newest active job in the workspace and `--all` targets all active jobs there.

## Thread Release, Conversation Deletion & Standalone Job Cleanup

- **Unified `--scope` / `scope` discipline**:
  - `conversations list` defaults to `scope="session"` (falling back to `"workspace"` without a
    host session); `status` lists (without `threadId`), `conversations discover`, `conversations
    clean` (without `ids`), and `jobs clean` (without `ids`) all default to `scope="workspace"`.
    Pass `scope="all"` (`--scope all`) to widen across workspaces.
  - `--all` (`all: true`) means only "all active jobs in workspace" on `cancel`, or "all ages
    (ignore `--older-than`)" on `conversations clean` and `jobs clean`.
- **Discovering and adopting existing Codex threads (`discover` / `adopt`)**:
  - Use `codex_conversations(action="discover", scope="workspace"|"all", lines=1..100)` (read-only,
    default `scope="workspace"`, `lines=20`) to list untracked non-archived Codex threads (excluding
    subagents and ephemeral threads, and marking known local `transfer` handoffs).
  - Submit only the full UUID(s) the user chooses via `codex_conversations(action="adopt", ids=[...],
    workspace=..., conversationId=...)`. Adoption binds `workspace` and `hostSession` just like
    starting a new conversation from Antigravity, sets `kind="adopted"` and `lastUsedAt` to adopt
    time, rejects archived/subagent/ephemeral/occupied threads, and requires the remote `cwd` to
    exist and match the current workspace unless the user explicitly requests `force: true`
    (`--force`, which skips only the remote `cwd` check and never rebinds already-tracked entries).
  - Tell the user clearly that adopted threads enter plugin management and future cleanup previews
    (deletion is executed by Codex and cascades to spawned subagent descendants), that original
    `transfer` jobs and transcript copies stay independent under `codex_jobs`, and that bare
    `--resume` still picks only threads used through the plugin (pass `--resume <uuid>` for the
    first managed turn).
- **Releasing threads (`codex_conversations(action="release")`)**: removes the specified full
  UUID(s) from the plugin ledger and purges their associated plugin jobs, logs, and unexported
  outputs while keeping the thread saved in Codex (`transfer` jobs and pre-adopt standalone jobs
  remain untouched). Refuses threads with active jobs. If the user may still want to keep a prior
  output, suggest exporting it first with `codex_export_result`.
- **Interactive conversation deletion**: the plugin workflow supports interactive Antigravity
  sessions only. For a thread deletion request:
  - Preview with `codex_conversations(action="clean", ...)` using either explicit `ids=[...]` OR
    filter options (`scope="workspace"|"all"`, `olderThan` default `"7d"` or `all: true`). Previews
    leave the thread ledger, `ledger.ack`, and job directories strictly untouched (threads missing
    in Codex appear marked `[missing in Codex]` without auto-dropping; active-job liveness checks
    may still update `meta.json`). If source coverage is incomplete or there are no candidates, stop
    and report the result.
  - For 1 to 4 candidates, use `ask_question(is_multi_select: true)` with one option per thread
    and an explicit Cancel option. Leave every option unselected and omit `(Recommended)`.
    Include the UUID, title, `[missing in Codex]`, `[archived]`, and `[continued outside plugin]`
    when applicable, and explain that Codex also deletes spawned subagent descendants and deletion
    removes associated plugin jobs and unexported outputs.
  - For more than 4 candidates, first list every thread in the conversation with the same IDs,
    titles, and markers. Use `ask_question(is_multi_select: false)` with Cancel and "Delete all
    N threads". Allow Other to specify full UUIDs to keep from that list. Never guess the user's
    meaning. A cancelled, empty, out-of-scope, or ambiguous selection stops deletion or requires
    a new question.
  - Inspect each candidate's `descendants`. If a selected ancestor would delete a descendant the
    user wants to keep, exclude that ancestor. Show any adjusted selection and confirm the final
    set before proceeding. If no threads remain, stop.
  - Submit only the final confirmed full UUIDs via `codex_conversations(action="delete", ids=[...])`.
    Summarize the reported outcomes (including `purgedJobs`, skipped entries, and any local sync
    failures). The CLI's explicit delete command is available for manual use.
- **Interactive standalone job cleanup (`codex_jobs`)**: tracked-thread jobs are retained until
  their thread is released or deleted via `codex_conversations`. Terminal standalone jobs
  (`transfer` handoffs with transcript copies, and pre-thread failed/cancelled jobs) are cleaned
  separately:
  - Preview with `codex_jobs(action="clean", ...)` using either explicit `ids=[...]` OR filter
    options (`scope="workspace"|"all"`, `olderThan` default `"7d"` or `all: true`). If there are
    no candidates, stop and report the result.
  - Obtain explicit user confirmation via `ask_question` using the same 1 to 4 vs >4 rule as
    conversation deletion (leave every option unselected, include Cancel; show `jobId`, `kind`,
    `status`, age, preview, `[has transcript copy]` when present, and workspace when `scope="all"`,
    and note that Codex threads created by `transfer` remain in Codex).
  - Submit only the confirmed job IDs via `codex_jobs(action="delete", ids=[...])` (omit
    `workspace` when deleting across multiple workspaces, or pass `workspace` to enforce strict
    single-workspace ownership) and report `deleted`, `retired`, `skipped`, and `failed`.

## Job Lookup and Output

- Use `codex_status` without `jobId` to list recent jobs (sorted by last update time descending),
  filtered by `state` (`all|active|finished`), `category` (`all|thread|standalone`), `threadId`
  (full UUID; defaults `scope` to `all` and cannot combine with `category="standalone"`), `scope`
  (`workspace|all`, default `workspace`), and `lines` (default 10).
- Pass a specific `jobId` to `codex_status` for live progress or the completion receipt (use
  `wait=true` only with a specific `jobId`).
- Always supply `jobId` for `codex_result` and `codex_export_result`. The receipt contains no answer
  excerpt. For save-first requests, call only `codex_export_result` to keep the answer out of context.

For prompt-shaping templates and GPT/Codex phrasing best practices, read
[references/prompting.md](./references/prompting.md).
