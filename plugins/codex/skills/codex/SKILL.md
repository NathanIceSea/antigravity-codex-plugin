---
name: codex
description: >-
  Use OpenAI Codex (via the local Codex CLI app-server) as an independent second model
  inside Google Antigravity. Supports: one-shot Q&A (ask), independent blind planning &
  side-by-side comparison (plan), web-sourced investigation (research), structured code
  review (review) and design-challenging adversarial review (adversarial-review),
  scoped code delegation (rescue), full session handoff to interactive Codex (transfer),
  resumable/forkable multi-turn threads (--resume / --fork), and job/thread/model/health
  management (status, result, export, cancel, conversations, cleanup, models, model, setup).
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
| `status` / `result` / `export` / `cancel` | Inspect, read/save output, or stop active/detached jobs | - | - |
| `conversations` / `cleanup` | List, inspect, release, or two-step delete plugin-tracked Codex threads | - | - |
| `models` / `model` | List live Codex models & reasoning efforts; get/set default model | - | - |
| `setup` | Check Node, Codex CLI, auth, live models, sandbox readiness (`--probe`, `--doctor`) | - | - |

## Standard Execution Protocol (All Run Commands)

1. **Always pass host identity**: include your `conversationId` (from `<user_information>`) and
   `workspace` (active workspace root) on `codex_start`, `codex_conversations`, `codex_export_result`,
   and `codex_setup`.
2. **Start the job (`codex_start`)**: returns immediately with `jobId`, `startLine`, and `waitCommand`.
   Show `startLine` so the user sees the exact model, effort, and access level before waiting.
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

Admin commands (`status`, `result`, `export`, `cancel`, `conversations`, `cleanup`, `models`,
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
  - Any trailing user text is passed as `prompt` (review focus). Follow-ups after fixes can reuse
    the same Codex thread via `resume: true` (or explicit ID).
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
    (never another conversation's thread, never a handoff thread). Pass a full thread UUID, 6+ char
    prefix from `codex_conversations`, or `jobId` to resume across sessions, or `fork: "<id>"` to
    branch a thread without mutating the original.
- **Stalled Jobs & Thread Cleanup**:
  - If a job is `stalled`, ask the user to verify its worker process before calling `codex_cancel`
    with an explicit `jobId` and `force: true`. Force-closing settles only the local job record and
    reports unconfirmed process cleanup.
  - Thread cleanup (`codex_conversations(action="clean")` / `codex_cleanup`) always requires user
    confirmation via the preview token; before each delete, the plugin checks local occupancy for
    the root thread and known subagent descendants.

For prompt-shaping templates and GPT/Codex phrasing best practices, read
[references/prompting.md](./references/prompting.md).
