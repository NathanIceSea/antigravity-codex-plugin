# Interactive Cleanup Confirmation Workflow

Destructive thread and standalone job deletions are supported in interactive Antigravity sessions
only. Always preview first, confirm explicitly with `ask_question`, and never guess user intent.

## 1. Deleting Tracked Codex Threads (`codex_conversations`)

1. **Preview (`action="clean"`)**: Call `codex_conversations(action="clean", ...)` using either
   explicit `ids` or filter options (`scope`, `olderThan` or `all`). If there are no candidates or
   `sourceCoverageComplete` is false, stop and report the result.
2. **Confirm with the user (`ask_question`)**:
   - **1 to 4 candidates**: Use `ask_question(is_multi_select: true)` with one option per thread
     and a Cancel option. Leave every option unselected and omit `(Recommended)`. Show each full
     UUID, title, and applicable markers (`[missing in Codex]`, `[archived]`, `[continued outside
     plugin]`), and note that Codex cascades deletion to spawned subagent descendants while the
     plugin purges associated local jobs and unexported outputs.
   - **More than 4 candidates**: First list every candidate in chat with the same UUIDs, titles,
     and markers. Then call `ask_question(is_multi_select: false)` with Cancel and
     `"Delete all N threads"` (the user can use Other to specify full UUIDs to keep). A cancelled,
     empty, out-of-scope, or ambiguous response stops deletion or requires a follow-up question.
3. **Protect retained descendants**: Inspect each candidate's `descendants`. If a selected ancestor
   would delete a descendant the user chose to keep, exclude that ancestor, show the adjusted
   selection, and confirm the final set before proceeding. Stop if no threads remain.
4. **Execute (`action="delete"`)**: Submit only the final confirmed full UUIDs via
   `codex_conversations(action="delete", ids=[...])` and report `deleted`, `already_absent`,
   `purgedJobs`, `skipped`, `localSyncFailed`, and `retainedDescendants`.

## 2. Deleting Terminal Standalone Jobs (`codex_jobs`)

1. **Preview (`action="clean"`)**: Call `codex_jobs(action="clean", ...)` using either explicit
   `ids` or filter options (`scope`, `olderThan` or `all`). Stop and report if there are no
   candidates.
2. **Confirm with the user (`ask_question`)**: Apply the same 1 to 4 vs >4 rule as thread deletion
   (leave options unselected, include Cancel). Show `jobId`, `kind`, `status`, age, preview,
   `[has transcript copy]` when present, and workspace when `scope="all"`, noting that Codex
   threads created by `transfer` remain saved in Codex.
3. **Execute (`action="delete"`)**: Submit only the confirmed job IDs via
   `codex_jobs(action="delete", ids=[...])` (omit `workspace` when deleting across multiple
   workspaces, or pass `workspace` to enforce single-workspace ownership) and report `deleted`,
   `retired`, `skipped`, and `failed`.
