---
name: codex
description: >-
  Run local OpenAI Codex via MCP for second opinions, blind planning, research,
  code review, scoped implementation, session handoff, and Codex thread/job management.
  Use when the user invokes /codex or expresses intent to involve Codex/GPT, acting as
  their delegate within that scope; leave unused on tasks that never mention Codex.
---

# agy-codex (`/codex`)

`agy-codex` drives the local **Codex CLI** (`codex app-server` v2) through its bundled `codex_*`
MCP tools. Treat Codex as an independent perspective: attribute its output clearly and apply your
own judgment.

## Delegation & Access Levels

- **Act proactively once Codex intent is clear**: When the conversation reflects user intent to
  involve Codex (invoking `/codex`, asking for a second opinion/review, delegating work, or
  managing a Codex thread), act proactively as the user's delegate across turns within that scope.
  Skip Codex on tasks that never mention it (such as an unrequested review).
- **Match access levels to user authorization**: Choose the minimum level matching what the user
  authorized (`read` for Q&A, planning, research, and review; `write` for `rescue` or requested
  edits; `auto` only when explicitly authorized for autonomous or Git actions). Report policy
  denials to the user rather than escalating to bypass them.
- **Require Codex OS sandbox**: All three levels require a working OS sandbox. If unavailable,
  guide the user to `/codex setup --probe`.

## Execution Protocol

1. **Start (`codex_start`)**: Always pass `session` (from `<user_information>`'s `Conversation ID`)
   and `workspace`. Forward text after a final `--prompt` verbatim; otherwise write a
   self-contained request or brief. Show `startLine` before waiting.
2. **Wait**:
   - **Attached (default)**: Run the literal `waitCommand` via `run_command` with
     `BypassSandbox: true` and `WaitMsBeforeAsync: 5000` (no variable expansions or shell chaining)
     so it runs as a Background Task and wakes with a compact receipt.
   - **Sync (`--sync`, or when `BypassSandbox` is unavailable/declined)**: Call
     `codex_wait(jobId, cancelOnAbort=true)`.
   - **Detached (`--detach`)**: Pass `detach: true`, report `jobId` with management commands, and
     stop.
3. **Consume output**: Inspect the receipt, then read with `codex_result` (`summary` default,
   `info`, or `content` with `startLine`/`maxLines` or `all: true`) or save directly with
   `codex_export_result` (`/codex export`) for large or save-first outputs without loading them into
   context.
4. **Admin commands**: Call `codex_status`, `codex_cancel`, `codex_threads`, `codex_conversations`,
   `codex_jobs`, `codex_models`, `codex_model`, and `codex_setup` directly according to their MCP
   tool schemas, passing `session` and `workspace` where accepted.

## Mode-Specific Rules

- **`research`**: Pass `webSearch: "live"` unless the user requested `cached` or `disabled`.
- **`plan`**: Send a blind problem brief without your own plan or hints (template in
  [references/prompting.md](./references/prompting.md)); show Codex's plan first, then compare
  side by side.
- **`review` / `adversarial-review`**: Read-only; use `nativeReview: true` only on a fresh `review`
  with a standard target (no focus text, explicit `effort`, `resume`, or `fork`).
- **`rescue`**: Warn first if the workspace has uncommitted changes; afterward inspect actual edits
  with read-only `git --no-optional-locks status` and `git --no-optional-locks diff`, and commit
  only when asked.
- **`transfer`**: Confirm first if the session touched confidential material (copies
  `transcript.jsonl` into plugin data for Codex); send a handoff brief (template in
  [references/prompting.md](./references/prompting.md)) and present the returned
  `codex resume <uuid>` verbatim.
- **Models & receipts**: Use canonical slugs or family aliases from `codex_models` (never display
  names). Preserve model/reroute notes on receipts and report any effort adjustment when changing
  the saved default model.

## Threads, Stalled Jobs & Cleanup

- **Continuity**: Bare `resume: true` continues this Antigravity conversation's latest tracked
  thread (never handoffs); explicit `resume`, `fork`, and tracked thread operations take full
  36-char UUIDs from `codex_conversations(action="list")`.
- **Direct Codex threads (`codex_threads`)**: Use `codex_threads(action="discover")` to find
  untracked non-archived Codex threads, `action="history"` to read any Codex thread's turn
  structure (`info`), excerpts (`summary`), or verbatim turns (`content`, or save to `destPath`),
  and `action="adopt"` only with user-chosen UUIDs (`force: true` only when the user asks to bind
  another or missing directory). Inform the user that adopted threads enter cleanup previews,
  original `transfer` jobs remain standalone, and the first managed turn uses `--resume <uuid>`.
- **Stalled jobs**: Ask the user to verify the worker process before calling
  `codex_cancel(jobId, force=true)`.
- **Release & deletion**: Suggest exporting valued outputs before `release` (purges local plugin
  jobs while keeping the Codex thread). Any thread or standalone job **deletion** requires preview
  (`clean`) plus explicit interactive confirmation via `ask_question` - read
  [references/cleanup.md](./references/cleanup.md) before deleting.

## References

- [references/access-levels.md](./references/access-levels.md) - sandbox, approval interception,
  `web_search`, external MCP isolation, and sensitive-file rules.
- [references/prompting.md](./references/prompting.md) - blind `plan` brief, `transfer` handoff
  brief, and `rescue`/review prompt templates.
- [references/cleanup.md](./references/cleanup.md) - interactive confirmation rules for deleting
  tracked threads and standalone jobs.
