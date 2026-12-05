// Formatting finished outputs, structured reviews, [codex] footer lines, and compact
// completion receipts returned by the decoupled wait API.

const SEVERITY_ORDER = { critical: 0, major: 1, minor: 2, nit: 3 };

/** Render structured JSON review output (matching schemas/review.schema.json) as Markdown. */
export function renderReview(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.findings)) return null;
  const lines = [];
  if (data.verdict) lines.push(`**Verdict:** ${data.verdict}`);
  if (data.summary) lines.push("", data.summary.trim());
  const findings = [...data.findings].sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
  if (!findings.length) {
    lines.push("", "No findings.");
    return lines.join("\n");
  }
  lines.push("", "### Findings");
  for (const f of findings) {
    const where = f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : "";
    lines.push("", `- **[${f.severity || "?"} · ${f.category || "?"}] ${f.title || "(untitled)"}**${where}`);
    if (f.detail) lines.push(`  ${String(f.detail).trim().replace(/\n/g, "\n  ")}`);
    if (f.suggestion) lines.push(`  *Fix:* ${String(f.suggestion).trim().replace(/\n/g, "\n  ")}`);
  }
  return lines.join("\n");
}

/** Extract a structured JSON object from raw response text (plain or fenced JSON). */
export function structuredFrom(text) {
  if (text && typeof text === "object") return text;
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(raw);
  try { return JSON.parse(fenced ? fenced[1] : raw); } catch { return null; }
}

/** Format human-readable duration from milliseconds or ISO timestamps. */
export function formatElapsed(job) {
  const start = Date.parse(job.startedAt || job.createdAt);
  const end = job.endedAt ? Date.parse(job.endedAt) : Date.now();
  if (!Number.isFinite(start)) return "";
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/**
 * Footer appended to the saved job output: model/effort, level, thread & job IDs, blocked actions,
 * workspace change audit, and notable run conditions.
 */
export function renderModelLabel(info, fallback) {
  if (!info) return fallback;
  const parts = [];
  if (info.threadModel || info.threadEffort) {
    parts.push("thread confirmed " + [info.threadModel, info.threadEffort].filter(Boolean).join(" / "));
  }
  if (info.requestedModel || info.requestedEffort) {
    parts.push("requested " + [info.requestedModel, info.requestedEffort].filter(Boolean).join(" / "));
  }
  if (info.reroutedModel) parts.push("rerouted to " + info.reroutedModel);
  return parts.join(" · ") || "model/effort not confirmed";
}

export function renderFooter(r) {
  const lines = [];
  const facts = [
    renderModelLabel(r.modelReceipt, r.modelEffort),
    r.level ? `level ${r.level}` : null,
    r.threadId ? `thread ${r.threadId}` : null,
    r.jobId ? `job ${r.jobId}` : null,
  ].filter(Boolean);
  if (facts.length) lines.push(`[codex] ${facts.join(" · ")}`);
  if (r.status && r.status !== "completed") lines.push(`[codex] turn status: ${r.status}`);
  if (r.timedOut) lines.push("[codex] the run hit its time limit (--timeout); the answer above may be incomplete");
  if (r.denied && r.denied.length) {
    const names = [...new Set(r.denied.map((d) => d.display_name || d.action))];
    lines.push(`[codex] blocked by policy: ${names.join(", ")}`);
  }
  if (r.changes === null) {
    lines.push("[codex] could not check the workspace for changes (not a git repository, or git failed)");
  } else if (r.changes && r.changes.length) {
    const warn = r.level === "read" ? " (UNEXPECTED for a read-only run)" : "";
    const shown = r.changes.slice(0, 20).join(", ");
    lines.push(`[codex] files changed during the run${warn}: ${shown}${r.changes.length > 20 ? ` (+${r.changes.length - 20} more)` : ""}`);
  }
  if (r.gitHead === null) lines.push("[codex] git HEAD unchecked");
  if (r.gitHead) {
    const { before, after } = r.gitHead;
    if (before.ref !== after.ref || before.commit !== after.commit) {
      lines.push("[codex] git HEAD changed during the run: " + before.ref + " " + before.commit.slice(0, 12) +
        " → " + after.ref + " " + after.commit.slice(0, 12));
    }
  }
  for (const n of r.notes || []) lines.push(`[codex] ${n}`);
  return lines.join("\n");
}

/**
 * Compact completion receipt emitted by `agy-codex-wait` and `codex_wait`.
 * Intentionally omits the full answer body so the main agent decides whether to read
 * it into context (`codex_result`) or export it to a file (`codex_export_result`).
 */
export function renderWaitReceipt(job, { bytes = 0, lines = 0 } = {}) {
  const out = [];
  const dur = formatElapsed(job);
  out.push(`[codex] job ${job.id} finished: ${job.status}${dur ? ` (${dur})` : ""}`);
  out.push(`[codex] ${job.kind} · ${renderModelLabel(job.modelReceipt, job.actualModelEffort || job.modelEffort || "model default")} · level ${job.level}`);
  if (job.threadId) out.push(`[codex] thread ${job.threadId}`);
  if (bytes || lines) out.push(`[codex] output: ${lines} lines · ${bytes} bytes`);
  if (job.cancelNotice) out.push("[codex] " + job.cancelNotice.split("\n")[0]);
  if (job.summary) out.push(`[codex] preview: ${job.summary}`);
  if (job.denied && job.denied.length) {
    const names = [...new Set(job.denied.map((d) => d.display_name || d.action))];
    out.push(`[codex] blocked by policy: ${names.join(", ")}`);
  }
  if (job.changesCount === null) out.push("[codex] changes: unchecked (not a git repo or git failed)");
  else if (typeof job.changesCount === "number") {
    const warn = job.level === "read" && job.changesCount > 0 ? " (UNEXPECTED for read-only!)" : "";
    out.push(`[codex] changes: ${job.changesCount} file(s)${warn}`);
  }
  if (job.status === "stalled") {
    const why = job.cancelRequested
      ? "cancel requested, stop unconfirmed (worker process still present)"
      : "no recent heartbeat; worker process still present - wait for recovery or run /codex cancel";
    out.push(`[codex] stalled: ${why}`);
  }
  if (job.timedOut) out.push("[codex] note: hit --timeout limit; partial output saved");
  if (job.processExit) out.push("[codex] Codex process exit: " + job.processExit);
  if (job.treeKillUnconfirmed) out.push("[codex] warning: child process tree exit could not be confirmed");
  out.push("[codex] next: call codex_result to read into context, or codex_export_result to save to a file");
  return out.join("\n");
}
