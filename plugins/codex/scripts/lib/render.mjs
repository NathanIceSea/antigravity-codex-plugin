// Formatting finished outputs, structured reviews, [codex] footer lines, and compact
// completion receipts returned by the decoupled wait API.
import { formatModel, modelSlug } from "./models.mjs";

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

/** Render the model segment using the most specific observation available. */
export function renderModelLabel(info, fallback, { models = [], notes = null } = {}) {
  if (!info) return fallback;
  const thread = modelSlug(info.threadModel, models);
  const requested = modelSlug(info.requestedModel, models);
  const rerouted = modelSlug(info.reroutedModel, models);
  const from = modelSlug(info.reroutedFromModel, models);
  const confirmed = info.threadConfirmed ?? Boolean(thread);
  const accepted = confirmed && (info.turnAccepted ?? Boolean(info.requestedEffort));
  const modelDefault = info.modelSource === "plugin" ? "plugin default" : info.modelSource === "codex" ? "Codex default" : null;
  const effortDefault = info.effortSource === "plugin" ? "plugin default" : info.effortSource === "codex" ? "Codex default" : null;
  const requestLabel = requested ? (modelDefault === "plugin default" ? modelDefault : "requested") + " " + requested : null;
  if (rerouted) {
    const origin = from && from === requested && modelDefault === "plugin default" ? "plugin default " + from : from;
    if (accepted && info.requestedEffort) notes?.push("this turn requested effort " + info.requestedEffort);
    else if (info.threadEffort) notes?.push("thread default effort is " + info.threadEffort);
    return formatModel(rerouted, null, [
      origin ? "rerouted from " + origin : "rerouted",
      requested && requested !== from ? requestLabel : null,
    ].filter(Boolean));
  }

  if (!confirmed && fallback) return fallback;
  const slug = confirmed
    ? thread || "unconfirmed"
    : requested || (modelDefault === "Codex default" ? "Codex default" : info.modelSource === "thread" ? "unspecified" : "unconfirmed");
  const effort = (accepted || !confirmed) && info.requestedEffort ? info.requestedEffort : confirmed ? info.threadEffort : null;
  const modelNotes = [];
  const mismatch = confirmed && requested && thread !== requested;
  const requestedEffortShown = info.requestedEffort && (accepted || !confirmed);
  const unacceptedEffort = confirmed && info.requestedEffort && !accepted;
  const changedEffort = accepted && info.requestedEffort && info.threadEffort !== info.requestedEffort;
  if (unacceptedEffort) notes?.push("turn was not accepted; requested effort " + info.requestedEffort);
  if (changedEffort && info.threadEffort) {
    notes?.push(`thread default effort is ${info.threadEffort}; this turn requested ${info.requestedEffort}`);
  }
  const effortMark = unacceptedEffort ? null : effortDefault;
  const modelMark = mismatch || slug === "Codex default" || slug === "unspecified" || slug === "unconfirmed" ? null : modelDefault;
  if (mismatch) modelNotes.push(requestLabel);
  if (modelMark && modelMark === effortMark) modelNotes.push(modelMark);
  else {
    if (modelMark) modelNotes.push("model: " + modelMark);
    if (effortMark) modelNotes.push("effort: " + effortMark);
  }
  if (requestedEffortShown && changedEffort) {
    if (!notes) modelNotes.push("requested effort");
    else if (!info.threadEffort) notes.push("this turn requested effort " + info.requestedEffort);
  }
  return formatModel(slug, effort, modelNotes);
}

export function renderFooter(r) {
  const lines = [];
  const modelNotes = [];
  const confirmed = r.modelReceipt?.threadConfirmed ?? Boolean(r.modelReceipt?.threadModel);
  const facts = [
    r.modelReceipt ? (confirmed ? "thread confirmed" : "requested") : null,
    renderModelLabel(r.modelReceipt, r.modelEffort, { models: r.models || [], notes: modelNotes }),
    r.level || null,
    r.threadId && (confirmed || !r.modelReceipt) ? `thread ${r.threadId}` : null,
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
  for (const n of [...modelNotes, ...(r.notes || [])]) lines.push(`[codex] ${n}`);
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
  out.push(`[codex] ${job.kind} · ${renderModelLabel(job.modelReceipt, job.actualModelEffort || job.modelEffort || "default")} · ${job.level}`);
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
