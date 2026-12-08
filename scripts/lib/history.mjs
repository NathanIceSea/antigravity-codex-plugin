// Deterministic Codex thread history projection, window selection, and Markdown rendering.
// Pure functions with zero filesystem, network, or LLM side effects.
import { basename } from "node:path";

const PLUGIN_POLICY_PREFIX = "SESSION POLICY: set by the caller through agy-codex plugin settings";

/**
 * Shared 1-based range selector used by both `result` (head default) and `threads history` (tail default).
 * Returns `{ start, end, hasMoreBefore, hasMoreAfter }` where `start`/`end` are null when empty or out of range.
 */
export function selectWindow(total, { start = null, max = 1, all = false, defaultFromHead = false } = {}) {
  if (!Number.isSafeInteger(total) || total <= 0) {
    return { start: null, end: null, hasMoreBefore: false, hasMoreAfter: false };
  }
  if (all) {
    return { start: 1, end: total, hasMoreBefore: false, hasMoreAfter: false };
  }
  if (start != null) {
    if (start > total) {
      return { start: null, end: null, hasMoreBefore: true, hasMoreAfter: false };
    }
    const end = Math.min(total, start + max - 1);
    return { start, end, hasMoreBefore: start > 1, hasMoreAfter: end < total };
  }
  if (defaultFromHead) {
    const end = Math.min(total, max);
    return { start: 1, end, hasMoreBefore: false, hasMoreAfter: end < total };
  }
  const end = total;
  const s = Math.max(1, total - max + 1);
  return { start: s, end, hasMoreBefore: s > 1, hasMoreAfter: false };
}

export function countTextLines(text) {
  if (!text) return 0;
  return String(text).replace(/\r?\n$/, "").split(/\r?\n/).length;
}

export function formatBytesCompact(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return "?B";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatDurationMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "-";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m${s}s` : `${m}m`;
}

function formatTimestampShort(ms) {
  if (ms == null || !Number.isFinite(ms)) return "-";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

/**
 * Strip verified `agy-codex` plugin prompt framing (`SESSION POLICY: ... ## Request`)
 * for compact summary excerpts only when the `## Request` boundary is unambiguous.
 * If multiple `## Request` headings appear (e.g. inside supplied material), preserve
 * the original text rather than guessing.
 */
export function stripPluginPolicyHeader(text) {
  const src = String(text ?? "");
  if (!src.startsWith(PLUGIN_POLICY_PREFIX)) return src;
  const matches = [...src.matchAll(/^## Request\r?$/gm)];
  if (matches.length !== 1) return src;
  const afterHeading = matches[0].index + matches[0][0].length;
  return src.slice(afterHeading).replace(/^\r?\n/, "");
}

/** Codepoint-safe head-and-tail excerpting for summary mode. */
export function excerptHeadTail(text, { maxChars = 180, headChars = 100, tailChars = 75 } = {}) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "(empty)";
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  const head = chars.slice(0, headChars).join("").trimEnd();
  const tail = chars.slice(-tailChars).join("").trimStart();
  return `${head} ... ${tail}`;
}

function renderUserInputParts(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "localImage") {
      parts.push(`[localImage: ${part.path ? basename(String(part.path)) : "image"}]`);
    } else if (part.type === "image") {
      parts.push("[image]");
    } else if (typeof part.type === "string") {
      parts.push(`[${part.type}]`);
    }
  }
  return parts.join("\n");
}

/** Project one Codex `Turn` into deterministic metrics and display-ready items. */
export function analyzeTurn(turn, turnNumber, { keepItems = true } = {}) {
  if (turn && turn._analyzed === true) {
    return turnNumber != null && turn.turnNumber !== turnNumber ? { ...turn, turnNumber } : turn;
  }
  const itemsView = turn?.itemsView || "full";
  const itemsLoaded = itemsView !== "notLoaded";
  const items = itemsLoaded && Array.isArray(turn?.items) ? turn.items : [];

  const userChunks = [];
  const codexChunks = [];
  const agentMessages = [];
  const reviewMessages = [];
  const planMessages = [];
  const hookPrompts = [];
  const editedPaths = [];
  const editedSet = new Set();
  const toolCounts = {
    commands: 0,
    failedCommands: 0,
    fileChanges: 0,
    mcpCalls: 0,
    webSearches: 0,
    compactions: 0,
    other: 0,
  };
  let toolOutputBytes = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    switch (item.type) {
      case "userMessage": {
        const text = renderUserInputParts(item.content);
        if (text) userChunks.push(text);
        break;
      }
      case "hookPrompt": {
        const frags = Array.isArray(item.fragments)
          ? item.fragments.map((f) => (typeof f === "string" ? f : f?.text || "")).filter(Boolean).join("\n")
          : "";
        hookPrompts.push(frags || "(hook prompt)");
        break;
      }
      case "agentMessage": {
        if (typeof item.text === "string" && item.text) {
          agentMessages.push(item.text);
          codexChunks.push(item.text);
        }
        break;
      }
      case "exitedReviewMode": {
        if (typeof item.review === "string" && item.review) {
          reviewMessages.push(item.review);
          codexChunks.push(item.review);
        }
        break;
      }
      case "plan": {
        if (typeof item.text === "string" && item.text) {
          planMessages.push(item.text);
          codexChunks.push(item.text);
        }
        break;
      }
      case "commandExecution": {
        toolCounts.commands++;
        if (item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0)) {
          toolCounts.failedCommands++;
        }
        if (typeof item.aggregatedOutput === "string" && item.aggregatedOutput) {
          toolOutputBytes += Buffer.byteLength(item.aggregatedOutput, "utf8");
        }
        break;
      }
      case "fileChange": {
        toolCounts.fileChanges++;
        if (Array.isArray(item.changes)) {
          for (const ch of item.changes) {
            if (typeof ch?.path === "string" && ch.path && !editedSet.has(ch.path)) {
              editedSet.add(ch.path);
              editedPaths.push(ch.path);
            }
            if (typeof ch?.diff === "string" && ch.diff) {
              toolOutputBytes += Buffer.byteLength(ch.diff, "utf8");
            }
          }
        }
        break;
      }
      case "mcpToolCall":
        toolCounts.mcpCalls++;
        break;
      case "webSearch":
        toolCounts.webSearches++;
        break;
      case "contextCompaction":
        toolCounts.compactions++;
        break;
      case "reasoning":
      case "enteredReviewMode":
        break;
      default:
        toolCounts.other++;
        break;
    }
  }

  const userText = userChunks.join("\n\n");
  const codexText = codexChunks.join("\n\n");
  const primaryCodexText = reviewMessages[reviewMessages.length - 1]
    || agentMessages[agentMessages.length - 1]
    || planMessages[planMessages.length - 1]
    || "";

  const userLines = itemsLoaded ? countTextLines(userText) : null;
  const userBytes = itemsLoaded ? Buffer.byteLength(userText, "utf8") : null;
  const codexLines = itemsLoaded ? countTextLines(codexText) : null;
  const codexBytes = itemsLoaded ? Buffer.byteLength(codexText, "utf8") : null;

  return {
    _analyzed: true,
    turnNumber,
    id: turn.id,
    status: turn.status,
    startedAtMs: turn.startedAtMs ?? null,
    completedAtMs: turn.completedAtMs ?? null,
    durationMs: turn.durationMs ?? (
      turn.startedAtMs != null && turn.completedAtMs != null && turn.completedAtMs >= turn.startedAtMs
        ? turn.completedAtMs - turn.startedAtMs
        : null
    ),
    error: turn.error || null,
    itemsView,
    itemsLoaded,
    items: keepItems ? items : [],
    userText,
    codexText,
    primaryCodexText,
    hookPromptCount: hookPrompts.length,
    userLines,
    userBytes,
    codexLines,
    codexBytes,
    toolCounts: itemsLoaded ? toolCounts : null,
    toolOutputBytes: itemsLoaded ? toolOutputBytes : null,
    editedPaths: itemsLoaded ? editedPaths : null,
  };
}

function formatToolsSummary(a, { includeFileNames = false } = {}) {
  if (!a.itemsLoaded || !a.toolCounts) return "items not loaded";
  const c = a.toolCounts;
  const parts = [];
  if (c.commands > 0) {
    parts.push(`${c.commands} cmd${c.commands === 1 ? "" : "s"}${c.failedCommands ? ` (${c.failedCommands} failed)` : ""}`);
  }
  if (c.fileChanges > 0) {
    const names = includeFileNames && a.editedPaths?.length
      ? ` (${a.editedPaths.slice(0, 5).map((p) => basename(p)).join(", ")}${a.editedPaths.length > 5 ? `, +${a.editedPaths.length - 5}` : ""})`
      : "";
    parts.push(`${c.fileChanges} file change${c.fileChanges === 1 ? "" : "s"}${names}`);
  }
  if (c.mcpCalls > 0) parts.push(`${c.mcpCalls} mcp`);
  if (c.webSearches > 0) parts.push(`${c.webSearches} search`);
  if (c.compactions > 0) parts.push(`${c.compactions} compaction`);
  if (c.other > 0) parts.push(`${c.other} other`);
  if (!parts.length) return "none";
  const outSuffix = a.toolOutputBytes > 0 ? ` [${formatBytesCompact(a.toolOutputBytes)} tool out]` : "";
  return parts.join(", ") + outSuffix;
}

function renderThreadHeader({ thread, trackedEntry, totalTurns, mode, range }) {
  const title = String(thread.name || thread.preview || "").replace(/\s+/g, " ").trim();
  const trackedStr = trackedEntry
    ? `yes (${trackedEntry.kind}, ${trackedEntry.workspace})`
    : "no (untracked in plugin)";
  const windowStr = range
    ? `Showing turns ${range.startTurn}..${range.endTurn} of ${totalTurns} (${mode})`
    : `Showing 0 of ${totalTurns} turns (${mode})`;
  const lines = [
    `Codex thread history: ${thread.id}`,
    `Tracked: ${trackedStr} | Total turns: ${totalTurns} | ${windowStr}`,
  ];
  if (title) lines.push(`Title: ${title}`);
  if (thread.cwd) lines.push(`Codex cwd: ${thread.cwd}`);
  return lines;
}

/** Render `threads history` verbatim for `mode = "info" | "summary" | "content"`. */
export function renderThreadHistory({
  thread,
  trackedEntry = null,
  turns = [],
  totalTurns = turns.length,
  mode = "summary",
  range = null,
  includeToolOutput = false,
} = {}) {
  const analyzed = turns.map((t, idx) => analyzeTurn(t, range ? range.startTurn + idx : idx + 1));
  const out = renderThreadHeader({ thread, trackedEntry, totalTurns, mode, range });

  if (mode === "info") {
    let sumUserLines = 0;
    let sumUserBytes = 0;
    let sumCodexLines = 0;
    let sumCodexBytes = 0;
    let sumToolBytes = 0;
    let partialStats = false;
    for (const a of analyzed) {
      if (!a.itemsLoaded || a.itemsView !== "full") partialStats = true;
      if (a.userLines != null) sumUserLines += a.userLines;
      if (a.userBytes != null) sumUserBytes += a.userBytes;
      if (a.codexLines != null) sumCodexLines += a.codexLines;
      if (a.codexBytes != null) sumCodexBytes += a.codexBytes;
      if (a.toolOutputBytes != null) sumToolBytes += a.toolOutputBytes;
    }
    const statTag = partialStats ? " (partial: some turns lack full items)" : "";
    out.push(
      `Dialogue totals: user ${sumUserLines}L/${formatBytesCompact(sumUserBytes)}, codex ${sumCodexLines}L/${formatBytesCompact(sumCodexBytes)}, tool output ${formatBytesCompact(sumToolBytes)}${statTag}`,
    );
    if (!analyzed.length) {
      out.push("", "(no turns recorded in this thread)");
    } else {
      out.push("");
      for (const a of analyzed) {
        const flags = [
          a.status === "inProgress" ? "snapshot" : null,
          a.itemsView !== "full" ? `items:${a.itemsView}` : null,
          a.hookPromptCount > 0 ? `hooks:${a.hookPromptCount}` : null,
          a.error ? `error` : null,
        ].filter(Boolean);
        const uStr = a.itemsLoaded ? `user ${a.userLines}L/${formatBytesCompact(a.userBytes)}` : "user ?L/?B";
        const cStr = a.itemsLoaded ? `codex ${a.codexLines}L/${formatBytesCompact(a.codexBytes)}` : "codex ?L/?B";
        out.push(
          `  Turn #${String(a.turnNumber).padEnd(3)}  ${String(a.status).padEnd(11)}  ${formatTimestampShort(a.startedAtMs)}  ${formatDurationMs(a.durationMs).padEnd(6)}  ${uStr.padEnd(18)}  ${cStr.padEnd(19)}  tools: ${formatToolsSummary(a)}` +
          (flags.length ? ` [${flags.join(", ")}]` : ""),
        );
      }
    }
  } else if (mode === "summary") {
    if (!analyzed.length) {
      out.push("", totalTurns === 0 ? "(no turns recorded in this thread)" : "(no turns in requested range)");
    } else {
      for (const a of analyzed) {
        const meta = [
          a.status === "inProgress" ? "inProgress (snapshot)" : a.status,
          formatTimestampShort(a.startedAtMs),
          formatDurationMs(a.durationMs),
          a.itemsView !== "full" ? `itemsView=${a.itemsView}` : null,
        ].filter(Boolean).join(", ");
        out.push("", `Turn #${a.turnNumber} [${meta}]`);
        if (!a.itemsLoaded) {
          out.push("  (turn items were not loaded by Codex)");
          continue;
        }
        const strippedUser = stripPluginPolicyHeader(a.userText);
        out.push(`  User (${a.userLines}L):  ${excerptHeadTail(strippedUser, { maxChars: 180, headChars: 100, tailChars: 75 })}`);
        if (a.hookPromptCount > 0) out.push(`  Hooks:      ${a.hookPromptCount} hook prompt(s)`);
        out.push(`  Codex (${a.codexLines}L): ${excerptHeadTail(a.primaryCodexText, { maxChars: 220, headChars: 135, tailChars: 80 })}`);
        out.push(`  Tools:      ${formatToolsSummary(a, { includeFileNames: true })}`);
        if (a.error) out.push(`  Error:      ${excerptHeadTail(a.error, { maxChars: 180, headChars: 120, tailChars: 50 })}`);
      }
    }
  } else {
    // mode === "content"
    if (!analyzed.length) {
      out.push("", totalTurns === 0 ? "(no turns recorded in this thread)" : "(no turns in requested range)");
    } else {
      for (const a of analyzed) {
        const meta = [
          a.status === "inProgress" ? "inProgress (snapshot)" : a.status,
          formatTimestampShort(a.startedAtMs),
          formatDurationMs(a.durationMs),
          a.itemsView !== "full" ? `itemsView=${a.itemsView}` : null,
        ].filter(Boolean).join(", ");
        out.push("", `## Turn #${a.turnNumber} (${meta})`);
        if (a.error) out.push(`> Error: ${a.error}`);
        if (!a.itemsLoaded) {
          out.push("*(turn items were not loaded by Codex)*");
          continue;
        }
        if (!a.items.length) {
          out.push("*(no items in this turn)*");
          continue;
        }
        for (const item of a.items) {
          if (!item || typeof item !== "object") continue;
          switch (item.type) {
            case "userMessage": {
              const text = renderUserInputParts(item.content);
              out.push("", "### User", text || "(empty)");
              break;
            }
            case "hookPrompt": {
              const frags = Array.isArray(item.fragments)
                ? item.fragments.map((f) => (typeof f === "string" ? f : f?.text || "")).filter(Boolean).join("\n")
                : "";
              out.push("", "### Hook Prompt", frags || "(empty)");
              break;
            }
            case "agentMessage": {
              const phase = item.phase ? ` (${item.phase})` : "";
              out.push("", `### Codex${phase}`, typeof item.text === "string" && item.text ? item.text : "(empty)");
              break;
            }
            case "plan": {
              out.push("", "### Codex Plan", typeof item.text === "string" && item.text ? item.text : "(empty)");
              break;
            }
            case "exitedReviewMode": {
              out.push("", "### Codex Review", typeof item.review === "string" && item.review ? item.review : "(empty)");
              break;
            }
            case "commandExecution": {
              const exitStr = typeof item.exitCode === "number" ? `exit=${item.exitCode}` : (item.status || "unknown");
              const cmd = String(item.command || "").replace(/\s+/g, " ").trim();
              out.push("", `- [cmd ${exitStr}] \`${cmd || "(command)"}\``);
              if (includeToolOutput && typeof item.aggregatedOutput === "string" && item.aggregatedOutput) {
                out.push("```text", item.aggregatedOutput, "```");
              }
              break;
            }
            case "fileChange": {
              const changes = Array.isArray(item.changes) ? item.changes : [];
              const summaryPaths = changes.map((c) => {
                const k = c?.kind?.type || "update";
                return `${k}:${c?.path || "?"}`;
              }).join(", ");
              out.push("", `- [fileChange ${item.status || "completed"}] ${summaryPaths || "(none)"}`);
              if (includeToolOutput) {
                for (const c of changes) {
                  if (typeof c?.diff === "string" && c.diff) {
                    out.push(`  File: ${c.path || "?"}`, "```diff", c.diff, "```");
                  }
                }
              }
              break;
            }
            case "mcpToolCall": {
              out.push("", `- [mcp ${item.status || "completed"}] ${item.server || "?"}/${item.tool || "?"}`);
              break;
            }
            case "webSearch": {
              out.push("", `- [webSearch] ${item.query || "(query)"}`);
              break;
            }
            case "contextCompaction": {
              out.push("", "- [contextCompaction] Codex compacted earlier context here.");
              break;
            }
            case "imageView": {
              out.push("", `- [imageView] ${item.path ? basename(String(item.path)) : "(image)"}`);
              break;
            }
            case "imageGeneration": {
              out.push("", `- [imageGeneration ${item.status || "completed"}]`);
              break;
            }
            case "collabAgentToolCall":
            case "subAgentActivity": {
              out.push("", `- [${item.type}] ${item.tool || item.kind || ""}`.trimEnd());
              break;
            }
            case "reasoning":
            case "enteredReviewMode":
              break;
            default: {
              if (typeof item.type === "string") out.push("", `- [${item.type}]`);
              break;
            }
          }
        }
      }
    }
  }

  const turnMeta = analyzed.map((a) => ({
    turnNumber: a.turnNumber,
    id: a.id,
    status: a.status,
    startedAt: a.startedAtMs != null ? new Date(a.startedAtMs).toISOString() : null,
    completedAt: a.completedAtMs != null ? new Date(a.completedAtMs).toISOString() : null,
    durationMs: a.durationMs,
    itemsView: a.itemsView,
    userLines: a.userLines,
    userBytes: a.userBytes,
    codexLines: a.codexLines,
    codexBytes: a.codexBytes,
    toolCounts: a.toolCounts,
    toolOutputBytes: a.toolOutputBytes,
    editedPaths: a.editedPaths,
    error: a.error,
  }));

  return {
    text: out.join("\n"),
    turns: turnMeta,
  };
}
