// Single-source-of-truth access control. Strictly keyed by access level (`read`, `write`, `auto`)
// and completely decoupled from command `kind`. Produces:
//   1. Hermetic per-job Codex app-server CLI `-c` overrides (web_search, read/write MCP disables)
//      and standard stable `sandbox` / `sandboxPolicy` / `approvalPolicy` / `approvalsReviewer`
//      params (zero `permissions.*`, zero `experimentalApi`, zero `~/.codex/config.toml` mutation);
//   2. The programmatic ServerRequest approval evaluator (`evaluateApproval`);
//   3. The synchronized SESSION POLICY header placed at the top of every turn's prompt.
import { join, relative, resolve } from "node:path";
import { canonicalPath, isInside } from "./paths.mjs";

export const LEVELS = ["read", "write", "auto"];

/** Commands that reach a remote or publish artifacts: blocked at write and auto levels. */
export const REMOTE_COMMANDS = [
  "git push", "gh", "npm publish", "pnpm publish", "yarn publish", "cargo publish", "twine upload", "docker push",
];

/** Local git commands that rewrite state or history: blocked at write level only. */
export const LOCAL_GIT_COMMANDS = [
  "add", "commit", "pull", "fetch", "reset", "checkout", "switch", "rebase", "merge",
  "cherry-pick", "revert", "stash", "tag", "clean", "branch",
].map((s) => `git ${s}`);

const REMOTE_SUMMARY = "git push, the gh CLI and package publishing (npm/pnpm/yarn/cargo publish, twine upload, docker push)";
const LOCAL_SUMMARY = "git add/commit/pull/fetch/reset/checkout/switch/rebase/merge/cherry-pick/revert/stash/tag/clean/branch";

/** Which level a flag set asks for, falling back to the command's default. */
export function resolveLevel(flags, fallback) {
  if (flags.auto) return "auto";
  if (flags.write) return "write";
  if (flags.read) return "read";
  return fallback;
}

/**
 * Default Codex Responses API `web_search` mode strictly by access level (decoupled from `kind`):
 * `auto` -> `"live"`, `read` / `write` -> `"cached"`, unless explicitly overridden via `--web-search`.
 */
export function resolveWebSearch(level, explicit = null) {
  if (explicit) return String(explicit).toLowerCase();
  if (!LEVELS.includes(level)) throw new Error(`Unknown access level: ${level}`);
  return level === "auto" ? "live" : "cached";
}

/** Spec-compliant TOML 1.0 basic string (escapes backslashes, quotes, and all control chars including 0x7F). */
export function tomlBasicString(value) {
  let out = '"';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (code === 0x08) out += "\\b";
    else if (code === 0x09) out += "\\t";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0d) out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Serialize `[key, rawTomlValue]` pairs into a TOML 1.0 inline table using quoted keys. */
export function tomlInlineTable(entries) {
  return `{${entries.map(([k, rawVal]) => `${tomlBasicString(k)}=${rawVal}`).join(",")}}`;
}

/**
 * Build hermetic per-job Codex configuration strictly from `level` (+ explicit overrides).
 * Requires an active Codex OS sandbox across all levels, never mutates `~/.codex/config.toml`,
 * and never persists custom `permissions.*` profiles into Codex session rollouts.
 */
export function buildCodexConfig({
  level,
  root,
  sandbox = true,
  disabledMcpServers = [],
  webSearch = null,
}) {
  if (!LEVELS.includes(level)) throw new Error(`Unknown access level: ${level}`);
  if (!sandbox) {
    throw new Error(
      `Codex's OS sandbox is required for all access levels (including ${level}), but is unavailable on this machine. ` +
      `Configure Codex's sandbox and re-check with \`/codex setup --probe\`.`,
    );
  }

  const canonRoot = canonicalPath(root);
  const effectiveWebSearch = resolveWebSearch(level, webSearch);
  const cliOverrides = [`web_search=${tomlBasicString(effectiveWebSearch)}`];

  // Disable user's external Codex MCP servers in read & write levels (in-memory only;
  // never persisted into Codex sessions) using an RHS TOML inline table so names containing
  // `.` or `=` are never dot-split by Codex's `-c` parser.
  if (level !== "auto") {
    const mcpNames = [...new Set(disabledMcpServers.filter((n) => typeof n === "string" && n.length > 0))];
    if (mcpNames.length) {
      cliOverrides.push(`mcp_servers=${tomlInlineTable(mcpNames.map((name) => [name, "{enabled=false}"]))}`);
    }
  }

  const isRead = level === "read";
  const threadSandbox = isRead ? "read-only" : "workspace-write";
  const turnSandboxPolicy = isRead
    ? { type: "readOnly", networkAccess: false }
    : {
        type: "workspaceWrite",
        writableRoots: [canonRoot],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };

  const approvalPolicy = level === "write" ? "untrusted" : "on-request";
  const approvalsReviewer = level === "auto" ? "auto_review" : "user";

  const threadParams = {
    cwd: canonRoot,
    sandbox: threadSandbox,
    approvalPolicy,
    approvalsReviewer,
  };

  const turnParams = {
    cwd: canonRoot,
    sandboxPolicy: turnSandboxPolicy,
    approvalPolicy,
    approvalsReviewer,
  };

  const guard = {
    level,
    root: canonRoot,
    dotGit: canonicalPath(join(canonRoot, ".git")),
    blockedCommands: level === "write"
      ? [...LOCAL_GIT_COMMANDS, ...REMOTE_COMMANDS]
      : level === "auto"
        ? [...REMOTE_COMMANDS]
        : [],
  };

  const verification = {
    requireNoEnabledMcp: level !== "auto",
    expectedSandboxType: isRead ? "readOnly" : "workspaceWrite",
  };

  return {
    level,
    webSearch: effectiveWebSearch,
    cliOverrides,
    threadParams,
    turnParams,
    guard,
    verification,
  };
}

// ---------------------------------------------------------------------------
// Command & path matching for programmatic ServerRequest approval handling
// ---------------------------------------------------------------------------

const BIN_EXT = "(?:\\.(?:exe|cmd|bat|ps1))?";

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCommandMatchers(commands) {
  const prefix = `(?:(?:"[^"\\r\\n]*[\\\\/]|'[^'\\r\\n]*[\\\\/]|[^\\s"'&|;\\r\\n]*[\\\\/])|["'])?`;
  return commands.map((cmd) => {
    const parts = cmd.trim().split(/\s+/);
    let body;
    if (parts[0] === "git" && parts.length === 2) {
      // Allow common global git options between `git` and the subcommand (e.g. `git -C dir commit`).
      body = `git${BIN_EXT}["']?(?:\\s+(?:-[Cc]\\s+\\S+|--git-dir(?:=|\\s+)\\S+|--work-tree(?:=|\\s+)\\S+|--no-pager|--no-optional-locks|-c\\s+\\S+))*\\s+${escapeRe(parts[1])}`;
    } else if (parts.length === 1) {
      body = `${escapeRe(parts[0])}${BIN_EXT}["']?`;
    } else {
      body = `${escapeRe(parts[0])}${BIN_EXT}["']?\\s+${parts.slice(1).map(escapeRe).join("\\s+")}`;
    }
    return {
      cmd,
      re: new RegExp(`(?:^|[;&|\\r\\n]|&&|\\|\\|)\\s*${prefix}${body}(?:[\\s;&|\\r\\n"']|$)`, "i"),
    };
  });
}

/**
 * Unwrap common shell wrappers (`powershell -Command "..."`, `bash -lc "..."`, `sh -c "..."`,
 * `cmd /d /s /c "..."`) so inner commands are inspected against deny lists.
 */
export function extractInnerCommand(raw) {
  const s = String(raw ?? "").trim();
  const shellBin = `(?:powershell|pwsh|cmd|bash|sh|zsh|dash|ksh)(?:\\.exe)?`;
  const m = new RegExp(
    `^(?:"[^"\\r\\n]*${shellBin}"|'[^'\\r\\n]*${shellBin}'|[^\\s"']*${shellBin})\\s+(?:(?:-\\w+(?:\\s+(?!-)\\S+)?|\\/[a-z])\\s+)*(?:-Command|-[a-zA-Z]*c[a-zA-Z]*|\\/[ck])\\s+([\\s\\S]+)$`,
    "i",
  ).exec(s);
  if (!m) return s;
  let inner = m[1].trim();
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
    inner = inner.slice(1, -1);
  }
  return inner;
}

/** Match a command string against a deny list; returns the matched rule name or null. */
export function matchBlockedCommand(command, blockedCommands) {
  if (!command || !blockedCommands?.length) return null;
  const matchers = buildCommandMatchers(blockedCommands);
  const candidates = [String(command)];
  const inner = extractInnerCommand(command);
  if (inner !== candidates[0]) candidates.push(inner);
  for (const text of candidates) {
    for (const { cmd, re } of matchers) {
      if (re.test(text)) return cmd;
    }
  }
  return null;
}

function hitsDotGit(targetPath, dotGit, root = null) {
  if (!targetPath || !dotGit) return false;
  const canon = canonicalPath(targetPath);
  if (isInside(dotGit, canon)) return true;
  if (root && isInside(root, canon)) {
    const rel = relative(root, canon);
    if (rel && rel.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git")) return true;
  }
  return false;
}

function commandActionsTargetDotGit(actions, cwd, dotGit, root = null) {
  if (!Array.isArray(actions) || !dotGit) return null;
  for (const a of actions) {
    const action = a?.type || "access";
    if (action === "read" || action === "listFiles") continue;
    if (a?.path) {
      const abs = resolve(cwd, a.path);
      if (hitsDotGit(abs, dotGit, root)) return { action, path: abs };
    }
  }
  return null;
}

/**
 * Evaluate a Codex app-server ServerRequest (`item/commandExecution/requestApproval`,
 * `item/fileChange/requestApproval`, `item/permissions/requestApproval`,
 * `mcpServer/elicitation/request`, `item/tool/requestUserInput`).
 *
 * Always returns `{ response, denied }`, where `denied` is non-null when declined by policy.
 * Returning `"decline"` lets Codex continue the turn cleanly rather than aborting.
 */
export function evaluateApproval(method, params = {}, guard) {
  const deny = (action, displayName, reason) => ({
    response: method === "item/tool/requestUserInput"
      ? { answers: {} }
      : method === "mcpServer/elicitation/request"
        ? { action: "decline", content: null }
        : method === "item/permissions/requestApproval"
          ? { permissions: {}, scope: "turn" }
          : { decision: "decline" },
    denied: { method, action, display_name: displayName, reason },
  });

  if (method === "item/tool/requestUserInput") {
    return deny("user_input", "interactive user input", "headless run cannot prompt the user interactively");
  }

  if (method === "mcpServer/elicitation/request") {
    return deny(
      "mcp_elicitation",
      `mcp:${params.serverName || "unknown"}`,
      guard.level === "auto" ? "headless run cannot answer interactive MCP prompts" : "MCP tools are disabled at this access level",
    );
  }

  if (method === "item/permissions/requestApproval") {
    return deny(
      "permissions",
      "additional permissions",
      `unconditional permission expansion is declined in headless mode (${guard.level} level)`,
    );
  }

  if (method === "item/fileChange/requestApproval") {
    if (guard.level === "read") {
      return deny("file_change", params.grantRoot || "file change", "file writes are disabled at the read level");
    }
    const grantRoot = params.grantRoot ? canonicalPath(params.grantRoot) : null;
    if (guard.level === "write") {
      if (grantRoot && !isInside(guard.root, grantRoot)) {
        return deny("file_change", grantRoot, "writes outside the workspace are blocked at the write level");
      }
      if (grantRoot && hitsDotGit(grantRoot, guard.dotGit, guard.root)) {
        return deny("file_change", grantRoot, "writing inside .git is blocked at the write level");
      }
    }
    return { response: { decision: "accept" }, denied: null };
  }

  if (method === "item/commandExecution/requestApproval") {
    const cmd = String(params.command || "").trim();
    const cwd = params.cwd ? canonicalPath(params.cwd) : guard.root;
    const label = cmd.slice(0, 120) || "command";

    if (guard.level === "read") {
      return deny("command", label, "escalated or mutating commands are blocked at the read level");
    }
    const blocked = matchBlockedCommand(cmd, guard.blockedCommands);
    if (blocked) {
      return deny("command", blocked, `command "${blocked}" is blocked at the ${guard.level} level`);
    }
    if (guard.level === "write") {
      if (params.networkApprovalContext) {
        return deny("network", params.networkApprovalContext.host || label, "network commands are blocked at the write level");
      }
      if (params.additionalPermissions) {
        return deny("command", label, "sandbox escalation is blocked at the write level");
      }
      if (!isInside(guard.root, cwd)) {
        return deny("command", label, "running commands outside the workspace is blocked at the write level");
      }
      const gitHit = commandActionsTargetDotGit(params.commandActions, cwd, guard.dotGit, guard.root);
      if (gitHit) {
        return deny("command", label, "modifying .git is blocked at the write level");
      }
    }
    return { response: { decision: "accept" }, denied: null };
  }

  return deny(method, method, `unsupported server request "${method}" in headless mode`);
}

// ---------------------------------------------------------------------------
// Session policy text (derived from the same level spec as buildCodexConfig)
// ---------------------------------------------------------------------------

const HEADER = "SESSION POLICY: set by the caller through agy-codex plugin settings for this turn. These are tool restrictions, not interruptions by the user.";
const ON_DENIED = "If a tool call or command is declined, do not retry it or work around it; continue with the tools you are allowed to use and finish your answer.";

export function secretSoftRule(patterns, { level = "read" } = {}) {
  if (level === "read") {
    return `- Sensitive files (${patterns}) are off-limits by session policy (soft constraint - not enforced by OS deny-read rules). Do not read, print, or quote secrets from them.`;
  }
  return `- Do not print, echo, commit, or leak secrets from sensitive files (${patterns}) in your output or edits.`;
}

/**
 * Build the SESSION POLICY block prepended to every turn, accurately distinguishing
 * hard OS sandbox enforcement, programmatic approval interception, and soft prompt constraints.
 */
export function buildPolicy({
  level,
  root,
  sensitivePatterns = null,
  replaces = false,
  webSearch = null,
}) {
  const effectiveWebSearch = resolveWebSearch(level, webSearch);
  const lines = [HEADER];
  if (replaces) lines.push("- This policy replaces any session policy given earlier in this thread.");
  const webNote = effectiveWebSearch === "disabled"
    ? "Web search is disabled for this run."
    : `Web search is enabled (${effectiveWebSearch}).`;

  if (level === "read") {
    lines.push(`- Access level: READ-ONLY. Creating, editing, and deleting files is blocked by the read-only sandbox; external MCP tools are disabled. ${webNote}`);
    lines.push("- Available: reading files and running non-mutating terminal commands inside the read-only sandbox (shell network is disabled).");
  } else if (level === "write") {
    lines.push(`- Access level: WRITE. You may create and edit files inside the workspace (${root}; system temp dirs remain writable for build/test tools). External MCP tools are disabled. ${webNote}`);
    lines.push("- Commands run in the workspace-write sandbox (shell network disabled); sandbox escalations are declined.");
    lines.push(`- Blocked by policy: ${LOCAL_SUMMARY}; ${REMOTE_SUMMARY}; modifying .git metadata (including submodule .git). Version control is handled by the caller, so leave your changes uncommitted.`);
  } else {
    lines.push(`- Access level: AUTO. Starts in the workspace-write sandbox with Codex's automatic safety review (auto_review); external MCP tools are enabled, and local git operations are subject to Codex's own safety checks. ${webNote}`);
    lines.push(`- Blocked by policy: ${REMOTE_SUMMARY}. Pushing and publishing are left to the caller.`);
  }

  if (sensitivePatterns) lines.push(secretSoftRule(sensitivePatterns, { level }));
  lines.push(`- ${ON_DENIED}`);
  if (level === "read") lines.push("- When the task calls for changes, describe the exact changes in your answer instead of making them.");
  else lines.push("- Finish with: the files you changed, how you verified them, and anything left undone.");
  return lines.join("\n");
}
