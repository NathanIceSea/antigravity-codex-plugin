# Access Levels, Sandbox Boundaries, and Policy Enforcement

Every Codex job runs in a dedicated, hermetic `codex app-server --stdio` configured solely through
standard per-job parameters (`sandbox`, `sandboxPolicy`, `approvalPolicy`, `approvalsReviewer`, and
process-scoped `-c` overrides for `web_search` and `mcp_servers`) plus a synchronized
`SESSION POLICY` header at the top of every turn.

Global `~/.codex/config.toml` is **never modified**, and custom `[permissions.*]` profiles /
`experimentalApi` are **never used**. Every persisted Codex thread carries
`activePermissionProfile = null`, so threads open cleanly in Codex Desktop App, ChatGPT UI, and
`codex resume` without `config.toml` conflicts, and the user can freely switch or reset permissions
in Codex afterward.

## Mandatory OS Sandbox

All three access levels (`read`, `write`, `auto`) **require** a working Codex OS sandbox
(Windows 11 24H2+ sandbox / macOS Seatbelt / Linux Landlock). If no OS sandbox is available - or if
a misconfigured Windows sandbox silently downgrades `workspace-write` to `readOnly` - the plugin
fails closed instead of running unsandboxed. Run `/codex setup --probe` to check read-only command
execution in the host sandbox (zero model calls).

## Level Matrix

Access level (`read` / `write` / `auto`) is strictly decoupled from command kind (`ask` / `plan` /
`research` / `review` / `adversarial-review` / `rescue` / `transfer`): identical levels always
produce identical Codex runtime configuration. Command kind only selects the default level
(`rescue` defaults to `write`; all others default to `read`) and enforces the read-only lock on
`review`, `adversarial-review`, and `transfer`.

| Capability | `read` | `write` | `auto` |
|---|---|---|---|
| Edit files in workspace | No (`read-only` OS sandbox) | Yes (`workspace-write` OS sandbox; top-level `.git` protected natively by Codex + approval checks) | Yes (`workspace-write` OS sandbox) |
| Terminal commands | Read-only sandbox (no shell network) | Workspace-write sandbox (no shell network) | Workspace-write sandbox (no shell network; Codex `auto_review` reviewer) |
| Local git writes (`add`, `commit`, `reset`, `checkout`, `clean`, …) | Declined | Declined via programmatic approval interception | Left to Codex `auto_review` |
| Remote / publish (`git push`, `gh`, `npm/pnpm/yarn/cargo publish`, `twine upload`, `docker push`) | Declined | Declined | Declined (if routed to client) |
| Codex native `web_search` default | `cached` (explicit `--web-search` / `webSearch` overrides; `/codex research` requests `live`) | `cached` (overridable) | `live` (overridable) |
| Codex external `mcp_servers` | Disabled (verified via in-worker `config/read`) | Disabled (verified via in-worker `config/read`) | Inherited from user config |
| Sensitive files on disk (`.env`, `*.pem`, `*.key`, …) | Soft `SESSION POLICY` constraint (and omitted from review overviews) | Soft `SESSION POLICY` reminder | Soft `SESSION POLICY` reminder |

## Three Defense Layers

1. **OS Sandbox & Config Isolation (hard boundary):**
   - `sandbox: "read-only"` (`readOnly`, `networkAccess: false`) at `read`; `sandbox: "workspace-write"`
     (`workspaceWrite`, `writableRoots: [root]`, `networkAccess: false`) at `write` and `auto`.
   - In `read` and `write`, all user-configured external `mcp_servers` are disabled in-memory via
     `-c mcp_servers={"<name>"={enabled=false},...}`. `config/read` must succeed before launch and
     is re-verified inside the job worker's own `app-server` before starting the thread (fail-closed).
2. **Programmatic Approval Interception (soft-denial without turn abort):**
   - `read` sets `approvalPolicy: "on-request"` + `approvalsReviewer: "user"` and declines every
     `ServerRequest` approval (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
     `item/permissions/requestApproval`, `mcpServer/elicitation/request`, `item/tool/requestUserInput`).
   - `write` sets `approvalPolicy: "untrusted"` + `approvalsReviewer: "user"`. Safe in-workspace
     commands and edits are accepted; local git write commands, remote/publish commands (including
     shell-wrapped forms like `bash -lc`, `zsh -ilc`, `powershell -Command`, `cmd /c`), out-of-workspace
     `cwd`/`grantRoot`, `.git` writes, network/permission escalations, MCP elicitations, and interactive
     prompts receive `decision: "decline"`. Codex continues the turn using allowed tools, and every
     refusal is listed under `[codex] blocked by policy:`.
   - `auto` sets `approvalPolicy: "on-request"` + `approvalsReviewer: "auto_review"`. If a request
     still reaches the client callback, remote/publish commands, unconditional
     `item/permissions/requestApproval` escalations, MCP elicitations, and interactive prompts are
     declined.
3. **Soft Prompt Constraints (`SESSION POLICY`):**
   - Sensitive file patterns (default: `.env`, `.env.*` excluding `.example`/`.sample`/`.template`/
     `.dist`/`.defaults`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ecdsa*`, `id_ed25519*`
     excluding `*.pub`, and `secrets/` / `.secrets/` / `credentials/` / `.credentials/`; customizable
     in `<dataDir>/config.json` via `sensitive.{add,remove,exclude}`) are communicated in `SESSION POLICY`
     and omitted from review file overviews. OS-level `deny-read` filesystem profiles are intentionally
     not used.

## Known Limitations

- Sensitive file protection is a **soft prompt constraint** (plus review overview filtering), not an
  OS-level `deny-read` barrier or content DLP scanner. Do not run Codex in workspaces containing
  secrets you cannot share with OpenAI.
- Command approval rules inspect direct and shell-wrapped command invocations (`bash -lc`, `sh -c`,
  `powershell -Command`, `cmd /c`); indirect invocations inside generated scripts rely on OS sandbox
  boundaries (workspace write confinement, top-level `.git` protection, shell network off) and
  `SESSION POLICY`.
- At `auto` level, Codex's own `auto_review` reviewer decides routine workspace and local git
  operations; only requests forwarded to the client callback are filtered by the plugin.
- **Git HEAD observation & repository layout:** Runs report observed changes to the current Git
  `HEAD` ref and commit in the `[codex]` footer. Commands outside the approval callback (such as
  indirect scripts) depend on Codex's OS sandbox and the user's `exec-policy`; nested repositories
  and linked worktree metadata can have different effective sandbox boundaries.
