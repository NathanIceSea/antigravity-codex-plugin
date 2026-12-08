# agy-codex: OpenAI Codex for Google Antigravity

[English](README.md) · [简体中文](README.zh-CN.md)

Use **OpenAI Codex** (through your local `codex` CLI) as an independent second model inside
**Google Antigravity** (Antigravity 2.0 App, Antigravity IDE, and `agy` CLI): ask for a blind
independent plan and compare it side by side, run structured or adversarial code reviews, do
web-sourced research, delegate scoped edits, or hand the whole task and session context over to
interactive Codex.

> **Unofficial.** A community plugin, not affiliated with or endorsed by Google or OpenAI. Its
> command design, safety boundaries, and engineering conventions are modeled after
> [claude-agy-plugin](https://github.com/NathanIceSea/claude-agy-plugin) and built natively for
> Google Antigravity.

## How it works

When you run a `/codex` command (or ask in plain language), `agy-codex` starts a dedicated
**job** with your local Codex CLI: Codex reads the files it needs, runs allowed commands or web
searches, writes an answer, and exits. Antigravity stays responsive while Codex works, shows live
progress in **Background Tasks**, and wakes up automatically when the job ends.

Core concepts controlling every run:

- **Access level (`read`, `write`, or `auto`):** decides whether Codex can edit files, run
  mutating commands, or use your configured external MCP servers. Each job applies its level
  temporarily for that run only and **never modifies `~/.codex/config.toml`**, while repeating the
  same boundary at the top of the prompt as a **session policy**.
- **Workspace:** the root directory Codex operates in. Inside a Git repository, this is the
  repository root; outside Git, it is the current working directory.
- **Decoupled result viewing:** when a job finishes, Antigravity receives only a short
  **completion receipt** first. You (or Antigravity) can then read receipt metadata (`info`), a
  preview (`summary`), a line slice or the full answer (`content`), or save the verbatim Markdown
  straight to a file so you can review a long plan or code review before spending main-agent
  context.

Everything Codex reads is sent to OpenAI: prompts, code, diffs, and (for `/codex transfer`) a
private copy of the current Antigravity session transcript. Do not send material you cannot share
with a third party.

## Before you start

- **Google Antigravity** (Antigravity 2.0 App, Antigravity IDE, or `agy` CLI) with plugin support.
- **Node.js 18.18 or later.** The plugin has zero third-party runtime dependencies.
- **OpenAI Codex CLI** (`npm install -g @openai/codex`), version `0.150.0` or later, signed in via
  `codex login` (ChatGPT subscription or API key).
- **Codex OS sandbox** (Windows 11 24H2+ sandbox / macOS Seatbelt / Linux Landlock) - **required**
  for all three access levels (`read`, `write`, `auto`). Without a working OS sandbox, jobs refuse
  to start instead of falling back to unsandboxed execution.

## Install and verify

### Global install (all workspaces - Antigravity 2.0 App / IDE / `agy` CLI)

With the Antigravity CLI (`agy`), validate and install directly from the repository root (or a
GitHub repository URL):

```bash
agy plugin validate --strict .
agy plugin install .
```

Or clone or symlink the repository directly into `~/.gemini/config/plugins/agy-codex`:

```bash
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/agy-codex
```

On Windows PowerShell (use a directory junction to keep updates in sync, or clone directly into the
target folder):

```powershell
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null
New-Item -ItemType Junction -Path "$HOME\.gemini\config\plugins\agy-codex" -Target (Resolve-Path ".")
```

### Single workspace only

Symlink or clone the repository into `<your-project>/.agents/plugins/agy-codex`:

```bash
mkdir -p /path/to/your/project/.agents/plugins
ln -s "$(pwd)" /path/to/your/project/.agents/plugins/agy-codex
```

### Verify setup

Open Antigravity and run `/codex setup` (or ask *"Check if Codex is set up"*). It checks Node.js,
Codex CLI version, login status, live account models, sandbox readiness, and `SessionStart` hook
binding.

Pass `--probe` (`/codex setup --probe`) to run a **zero-model-call** read-only command inside the
host OS sandbox and verify its exit code and output directly.

On your first attached run, Antigravity prompts once to run `bin/agy-codex-wait` outside the
terminal sandbox. Clicking **Always Allow** scopes approval strictly to that local wait client. If
your environment forbids bypassing the terminal sandbox, pass `--sync` or `--detach` instead.

## Getting started

Common slash commands:

```text
/codex ask Where does this repository invalidate its cache?
/codex plan
/codex research What are the trade-offs between Node's built-in test runner and Vitest?
/codex review --commits main...
/codex adversarial-review focus on cancellation races and error recovery
/codex rescue Fix the add() bug in calc.js and verify with npm test
/codex transfer
```

Natural language works the same way across Antigravity: *"Have Codex write an independent plan for
this refactor and save it to docs/codex-plan.md for me to read first"*, *"Resume the last Codex
thread at --write level and apply the caching finding"*, or *"Fork that Codex thread to try an
event-driven alternative"*.

`/codex plan` and `/codex transfer` work without extra arguments: Antigravity writes a brief from
the current conversation. For `/codex plan`, the brief states only goals, constraints, and
acceptance criteria - never Antigravity's own plan - so Codex forms an independent view before you
compare both side by side. For `/codex transfer`, Codex reads the handoff brief plus a private
copy of the session transcript, summarizes its understanding, and prints the exact
`codex resume <thread-id>` command to continue interactively in a terminal or Codex Desktop App.

### Request text

In Antigravity, put options first and use `--prompt <text>` to send your exact wording to Codex.
Leave out `--prompt` when you want Antigravity to turn your instructions into a self-contained
request. Choose one mode per command.

For the standalone CLI, put all options before the final `--prompt`, for example
`node scripts/codex-companion.mjs ask --read --prompt "Explain this module."`. Use one quoted argument or an `--input`
file for exact whitespace. Multiple argv arguments after `--prompt` are joined with one space.
An input file keeps everything after the first delimiter, including line breaks and indentation.
A review without focus can omit `--prompt`.

### What you see during a run

- **Start line** (printed before waiting):

```text
[codex] starting ask · gpt-5.4-high (Codex default) · read
```

- **Completion receipt** (returned when the Background Task finishes): status, elapsed time,
  model and effort, thread ID, output size, workspace changes, review verdict and finding counts,
  blocked actions, retries, and exit diagnostics. The receipt contains no answer text.
- **Info lines** (appended to the saved Markdown output, prefixed with `[codex]`): thread-confirmed
  model and effort, requested values, any observed model rerouting, access level, thread and job
  IDs, blocked actions, workspace file changes, observed Git `HEAD` changes, and run warnings.

## Commands and options

| Command | What it does | Default level |
|---|---|---|
| `/codex ask` | One-shot question about code or design | `read` |
| `/codex plan` | Independent blind plan, compared side by side with Antigravity's | `read` |
| `/codex research` | Web-sourced research with citations (Antigravity skill passes `--web-search live`; standalone CLI inherits `read`'s `cached` default unless `--web-search live` is given) | `read` |
| `/codex review` | Structured (or `--review-mode codex`) review of a Git change (`--dirty` default, `--staged`, `--unstaged`, or `--commits <rev\|A..B\|ref...B>`) | `read` (locked) |
| `/codex adversarial-review` | Adversarial challenge of a Git change (same Git targets; for other audits, pick an appropriate command and level) | `read` (locked) |
| `/codex rescue` | Delegate a scoped edit inside the workspace and verify it | `write` |
| `/codex transfer` | Hand current work + transcript copy over to `codex resume <id>` | `read` first turn (locked) |
| `/codex status` `/codex result` `/codex export` `/codex cancel` | Inspect/filter jobs, read output into chat, export to a file, or stop jobs | - |
| `/codex jobs` | Preview (`clean`) or delete (`delete`) terminal standalone jobs (`transfer` and pre-thread failures/cancellations) | - |
| `/codex conversations` | List, inspect, release, preview cleanup (`clean`), or delete plugin-tracked Codex conversations | - |
| `/codex threads` | Directly inspect Codex threads: discover untracked threads (`discover`), adopt (`adopt`), or read any thread's history (`history`) | - |
| `/codex models` `/codex model` | List live account models & reasoning efforts; view or set plugin default | - |
| `/codex setup` | Health check (`--probe` read-only sandbox check, `--doctor` for `codex doctor`) | - |
| `/codex help [subcommand\|all]` | Show command overview, full flags and examples for one subcommand, or the complete CLI reference | - |

### Common options

| Option | Effect |
|---|---|
| `--read` `--write` `--auto` | Choose access level (`review`, `adversarial-review`, and `transfer` allow `read` only). |
| `--model <slug\|alias>` `--effort <effort>` | Choose model by canonical slug or family alias (display names are rejected; run `/codex models` for slugs) and reasoning effort. |
| `--resume [uuid]` | Continue a plugin-tracked conversation by full UUID, or select the latest eligible conversation when omitted. |
| `--fork <uuid>` | Branch a plugin-tracked conversation by full UUID. |
| `--detach` / `--sync` | Run as a detached background worker, or block synchronously on MCP `codex_wait`. |
| `--timeout <seconds>` | Optional timeout in seconds: job limit (`20..86400`, interrupts job on expiry) on run commands; wait limit (`1..86400`, stops waiting without cancelling job) on `status --wait` and `codex_wait`. Omitted means no timeout. |
| `--dirty` / `--staged` / `--unstaged` / `--commits <revspec>` | Review target (`review` and `adversarial-review`; omitted defaults to `--dirty`; `--commits` accepts `<rev>`, `<A>..<B>`, or `<ref>...<B>`). |
| `--review-mode <structured\|codex>` | Review execution mode (`review` only; default `structured` schema review; `codex` uses native `review/start` on fresh `dirty`, `<rev>`, or `<ref>...HEAD` / `<ref>...` without focus, `--effort`, `--resume`, or `--fork`). |
| `--web-search <live\|cached\|disabled>` | Override Codex's native web search mode for this run. |
| `--source <transcript.jsonl>` | Explicit Antigravity transcript path for `/codex transfer`. |
| `--dest <path>` / `--overwrite` | Export thread history (`threads history --dest <path>`) to a file, or allow overwriting an existing file on `export <jobId> <dest> --overwrite` and `threads history --dest <path> --overwrite`. |
| `--force` | With `/codex cancel <job-id> --force`, close one verified stalled job locally (cannot combine with `--all`); with `/codex threads adopt --force <uuid...>`, bind threads from another or missing directory to the current workspace. |

## Access levels

All three levels require Codex's OS sandbox and use only Codex's standard stable parameters
(`sandbox`, `approvalPolicy`, and `approvalsReviewer`, never custom `permissions.*` profiles or
experimental flags). Every saved thread opens cleanly in Codex Desktop App and `codex resume`
without `config.toml` conflicts, and you can switch permissions freely in Codex afterward.

Access level is strictly decoupled from command kind: identical levels always produce identical
Codex runtime configuration.

| Capability | `read` | `write` | `auto` |
|---|---|---|---|
| Edit workspace files | No (`read-only` sandbox) | Yes (`workspace-write` sandbox; top-level `.git` protected natively + approval checks) | Yes (`workspace-write` sandbox) |
| Terminal commands | Read-only sandbox (shell offline) | Workspace sandbox (shell offline) | Workspace sandbox (shell offline; Codex `auto_review`) |
| Local Git writes (`add`, `commit`, `reset`, `clean`, ...) | No | Declined via approval check | Left to Codex `auto_review` |
| Push and publish (`git push`, `gh`, `* publish`, `docker push`) | No | Declined | Declined (when routed to client) |
| Codex native `web_search` default | `cached` (Antigravity `/codex research` passes `live`; standalone CLI inherits `cached`) | `cached` | `live` |
| Codex external MCP servers | Off (verified before start) | Off (verified before start) | Inherited from user config |
| Sensitive files (`.env`, `*.key`, ...) | Soft session-policy rule (omitted from review overviews) | Soft session-policy reminder | Soft session-policy reminder |

**How to choose:**

- **`read`** (default for questions, plans, research, reviews, and handoff): Codex inspects code
  and runs read-only commands, but cannot modify files. When changes are needed, it explains the
  exact edits in its answer.
- **`write`** (default for `/codex rescue`): Codex edits files inside the workspace and runs tests,
  while local Git rewrites (`git add`, `commit`, `pull`, `fetch`, `reset`, `checkout`, `switch`,
  `rebase`, `merge`, `cherry-pick`, `revert`, `stash`, `tag`, `clean`, `branch`) and remote
  push/publish commands (`git push`, `gh`, `npm`/`pnpm`/`yarn`/`cargo publish`, `twine upload`,
  `docker push`) are declined so version control stays under your control.
- **`auto`**: use only when you explicitly want Codex to finish autonomously, including local Git
  operations judged by Codex's own `auto_review`.

Only you raise the access level. Antigravity never adds `--write` or `--auto` on its own to bypass
a denial. Every run also records observed Git `HEAD` (ref and commit) changes in its `[codex]`
footer.

## Sensitive files

The plugin recognizes common secret files and directories (case-insensitive across platforms):

- `.env` and `.env.*` (excluding `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, and
  `.env.defaults`);
- Certificates and private keys (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ecdsa*`,
  `id_ed25519*`, excluding `*.pub`);
- Any file under `secrets/`, `.secrets/`, `credentials/`, or `.credentials/`.

Sensitive file protection is a **soft prompt constraint** (plus filtering them out of generated
review file overviews), not an OS-level `deny-read` barrier or DLP scanner. You can customize
patterns in `<data-dir>/config.json` under `sensitive.add`, `sensitive.remove`, and
`sensitive.exclude`.

## Models and reasoning effort

No model names are hardcoded. `/codex models` fetches your account's live model catalog from Codex
(cached for 24 hours per Codex binary version) along with supported reasoning efforts and dynamic
aliases (`codex`, `gpt`, `mini`, `spark`, `o3`, `o4`).

- Use `--model <slug|alias>` and `--effort <level>` on any run. Display names are rejected (with
  the matching slug suggested when cached); unknown slug-shaped names pass through to Codex for
  backend validation.
- Use `/codex model <slug|alias> --effort <level>` to save a plugin default (validated strictly
  against your account's available models and supported efforts), or `/codex model default` to reset
  both saved model and effort to Codex's defaults (pair with `--effort <level>` to keep an effort
  override).
- When you switch the saved default model via `/codex model <slug|alias>` without an explicit
  effort, the plugin keeps a supported saved effort, otherwise chooses the nearest supported lower
  effort and then the nearest higher one (or falls back to the model's supported default / clears
  the override) and reports every adjustment. On a single run (`/codex ask --model ...`), any saved
  default effort is inherited as-is and rejected with an error if the chosen model does not support
  it (except `--review-mode codex`, which ignores saved default effort while still rejecting
  explicit `--effort`). Explicit unsupported efforts are always rejected.
- Start lines, receipts, and footers use `action · <slug>[-<effort>]` where the action
  identifies the stage. The footer distinguishes a confirmed thread from a request. A reroute
  reports the observed model and origin without assigning an effort to the target model.

## Running modes and cancellation

- **Attached (default):** runs via Antigravity's native Background Task (`agy-codex-wait`). Keeps
  chat non-blocking, streams live progress, and consumes zero subagent quota. Stopping the
  Background Task or wait leaves the Codex job running by default (`cancelOnAbort: false`); run
  `/codex cancel <job-id>` to stop it (or pass `cancelOnAbort: true` / `--cancel-on-abort`).
- **Sync (`--sync`):** blocks directly on MCP `codex_wait` without running a shell wait command
  (useful when bypassing the terminal sandbox is not allowed; stopping wait also leaves the job
  running by default unless `cancelOnAbort: true`).
- **Detached (`--detach`):** launches an independent background worker that survives MCP reloads
  and Antigravity restarts. Manage it with `/codex status`, `/codex result`, `/codex export`, and
  `/codex cancel <job-id>` (or `/codex cancel --all`).
- **Stalled jobs:** if a worker stops updating its heartbeat while its process state cannot be
  confirmed as dead, the job enters `stalled` and keeps its thread protected from conflicting
  resumes or deletions. Verify the worker process first, then run `/codex cancel <job-id> --force`
  to close the local job record (process cleanup remains marked unconfirmed).

## Continuity and thread cleanup

- **Resuming and forking:**
  - In Antigravity (MCP), bare `--resume` requires a bound host `session` and continues only the
    latest Codex conversation from **this** session (never another session's conversation, and never
    a `/codex transfer` handoff thread).
  - In the standalone CLI, bare `--resume` can pick the newest workspace conversation and prints the
    selected thread ID.
  - Copy the **full conversation UUID** from `/codex conversations` for `--resume`, `--fork`, or
    `conversations show / release / clean / delete`. Only plugin-tracked conversations are accepted.
    To bring an existing non-archived Codex thread (including a `/codex transfer` thread) under
    plugin management, run `/codex threads discover [--scope workspace|all] [--records 1..100]`
    and `/codex threads adopt [--force] <uuid...>`.
  - Concurrent `--resume` calls targeting the same active or stalled conversation are rejected safely.
- **Direct Codex threads (`/codex threads`):**
  - `/codex threads discover` (read-only, default `--scope workspace`, `--records 20`, max `100`)
    lists untracked non-archived Codex threads, excluding subagents and ephemeral threads and
    flagging known local `transfer` handoffs.
  - `/codex threads adopt [--force] <uuid...>` verifies each full UUID is an existing,
    non-archived, non-subagent, non-ephemeral Codex thread and binds it to the current workspace and
    Antigravity host session just like opening a new conversation (`--force` bypasses only remote
    `cwd` existence/workspace matching and never overwrites already-tracked entries). Bare `--resume`
    still picks only conversations used through the plugin (pass `--resume <uuid>` for the first
    managed turn), and original `transfer` jobs remain independent under `/codex jobs`.
  - `/codex threads history <uuid>` reads any Codex thread's turn history directly (tracked or
    untracked, strictly read-only with zero model calls): `--mode info` returns a full turn
    structure table (status, message/tool counts, line and byte sizes), `--mode summary` (default)
    returns deterministic head-and-tail excerpts of selected turns (defaulting to the latest 1 turn;
    pass `--start-turn <N>`, `--max-turns <1..100>`, or `--all`), and `--mode content` returns full
    turn text (optionally `--include-tool-output` for command output and file diffs). Pass
    `--dest <path> [--overwrite]` (MCP `dest` / `overwrite`) to export the rendered history directly
    into the caller's workspace or current session artifact directory.
- **Tracked conversation listing, release, and interactive deletion (`/codex conversations`):**
  - `/codex conversations list` defaults strictly to `--scope session` (filtering across workspaces
    by the current bound host session via MCP `session`, CLI `--session`,
    `ANTIGRAVITY_CONVERSATION_ID`, or `AGY_CODEX_SESSION_ID`; errors when unbound - pass
    `--scope workspace` or `--scope all` to list without a session), `/codex conversations show
    <uuid>` (MCP `id`), and `/codex conversations clean` (either explicit `<uuid...>` or filtered by
    `--scope workspace|all`, default `workspace`, with `--older-than 7d` or `--all`) keep the ledger,
    `ledger.ack`, and job directories strictly read-only (active-job liveness checks may still
    reconcile `meta.json`): conversations removed externally in Codex are marked
    `[missing in Codex]` rather than silently dropped, and no confirmation state or deletions are
    written.
  - `/codex conversations release <uuid...>` removes tracked conversation(s) from plugin management
    and purges their associated plugin jobs, logs, and unexported outputs while keeping the
    underlying Codex thread saved in Codex (`transfer` jobs and pre-adopt standalone jobs stay
    untouched; export first with `/codex export` if you want to keep an output).
  - Antigravity asks which conversations to delete and shows the spawned subagent cascade and local
    job cleanup before submitting the selected full UUIDs. The plugin supports interactive
    Antigravity sessions. Headless mode is unsupported.
  - For manual terminal use, `codex-companion.mjs conversations delete <uuid...>` acts on the
    supplied full UUIDs directly, deleting the underlying Codex threads in Codex and purging their
    associated plugin jobs and unexported outputs.
  - Both release and deletion reject conversations occupied by active jobs; deletion also requires
    complete thread coverage and checks local occupancy immediately before each request, then Codex
    arbitrates the deletion and any cascade.
- **Standalone job cleanup (`/codex jobs`):**
  - Jobs belonging to tracked conversations are retained until you release or delete their
    conversation (no automatic 50-job rolling pruning). Terminal standalone jobs (`transfer` handoffs
    with transcript copies and failed/cancelled runs without a tracked conversation) are previewed
    with `/codex jobs clean [--scope workspace|all] [--older-than 7d|--all]` (default `--scope workspace`)
    or `/codex jobs clean <jobId...>`, and deleted explicitly via `/codex jobs delete <jobId...>`
    after interactive confirmation.
  - Whenever any tracked conversation or standalone job is older than 7 days, the `[codex]` footer
    adds a scope-aware reminder pointing to `/codex conversations clean` or `/codex jobs clean`
    (with `--scope all` if stale entries exist only in other workspaces).

## Finding and reading job results

Use `/codex status` without a job ID to list recent jobs (sorted by last update time descending),
filtering by `--state <all|active|finished>`, `--category <all|conversation|standalone>`, either
`--scope <workspace|all>` (default `workspace`) or `--thread-id <uuid>` (searches across all
workspaces, mutually exclusive with `--scope`, compatible with `--category standalone`), and
`--records <1..2000>` (default `10`). Explicit job IDs are globally unique and work across
workspaces on `status`, `result`, `export`, `cancel`, and `jobs clean`/`delete`. Use
`/codex status <jobId>` for live progress or its completion receipt, and add `--wait [--timeout <s>]`
on a specific job (omitting `--timeout` waits until terminal without cancelling the job).

Use `/codex result <jobId>` to inspect or read the answer: `--mode info` returns receipt metadata
only, `--mode summary` (default) returns the receipt plus a 20-line preview, and `--mode content`
reads a line window (`--start-line 1 --max-lines 200` by default) or the full verbatim output
(`--all`). Use `/codex export <jobId> <dest> [--overwrite]` (standalone CLI:
`export <jobId> <dest> [--overwrite]`) to save the full verbatim answer directly into the caller's
workspace or current session artifact directory (never falling back to the job's original workspace
or session) without loading it into main-agent context. Use `/codex cancel <jobId> [--force]` or
`/codex cancel --all` to stop active jobs (an explicit job ID or `--all` is required).

## Local data

When launched by Antigravity, plugin data is stored under `${PLUGIN_DATA}`. In standalone CLI mode
it defaults to `~/.agy-codex` (overridable via `AGY_CODEX_HOME`):

- `jobs/<job-id>/` - globally unique job directories containing `meta.json`, `spec.json`,
  `progress.log`, immutable `output.<nonce>.md`, `ledger.ack`, and private `transcript/` copies for
  handoffs (retained until cleared via `conversations release/delete` for tracked-thread jobs, or
  `jobs delete` for standalone jobs; atomic directory retirement uses `jobs/.purging/`).
- `conversations.json` - tracked thread ledger (per-thread short-lived operation locks live under `locks/`).
- `sessions/<conversationId>.json` - Antigravity `SessionStart` metadata (`0600`).
- `config.json`, `models.json`, `state.json`, and `runtime/wait-server-<pid>-<nonce>.json`.

## Development and testing

```bash
# Automated unit and end-to-end tests against a local fake Codex app-server (zero quota)
npm test

# Live smoke test against your real local Codex CLI
# Default: zero-model probe, live models, real MCP + WaitServer IPC read-only turn, --resume, and cleanup checks
CODEX_SMOKE=1 npm run smoke

# Add workspace-write rescue edit and live git-commit approval-guard probe
CODEX_SMOKE=1 CODEX_SMOKE_WRITE=1 npm run smoke

# Add full protocol coverage (structured review outputSchema, --review-mode codex, --fork + release, transfer + threads history/adopt + jobs, live cancel)
CODEX_SMOKE=1 CODEX_SMOKE_WRITE=1 CODEX_SMOKE_FULL=1 npm run smoke
```

In Windows PowerShell:

```powershell
$env:CODEX_SMOKE = '1'; npm run smoke
$env:CODEX_SMOKE = '1'; $env:CODEX_SMOKE_WRITE = '1'; $env:CODEX_SMOKE_FULL = '1'; npm run smoke
```

Architecture, invariants, and maintainer guidance are documented in
[docs/design.md](docs/design.md).

## License

MIT. See [LICENSE](LICENSE).
