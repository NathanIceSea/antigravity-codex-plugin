// Formatting finished outputs, structured reviews, [codex] footer lines, and compact
// completion receipts returned by the decoupled wait API.
import { formatModel, modelSlug } from "./models.mjs";

const SEVERITY_ORDER = { critical: 0, major: 1, minor: 2, nit: 3 };

/** Render structured JSON review output (matching schemas/review.schema.json) as Markdown. */
export function renderReview(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.findings)) return null;
  const lines = [];
  if (data.verdict) lines.push(`**Verdict:** ${data.verdict}`);
  if (typeof data.summary === "string" && data.summary.trim()) lines.push("", data.summary.trim());
  const findings = data.findings.filter((finding) => finding && typeof finding === "object");
  const severityRank = (value) => typeof value === "string" ? SEVERITY_ORDER[value] ?? 9 : 9;
  findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  if (!findings.length) {
    lines.push("", "No findings.");
    return lines.join("\n");
  }
  lines.push("", "### Findings");
  for (const f of findings) {
    const severity = typeof f.severity === "string" ? f.severity : "?";
    const category = typeof f.category === "string" ? f.category : "?";
    const title = typeof f.title === "string" && f.title ? f.title : "(untitled)";
    const where = typeof f.file === "string" && f.file ? ` (\`${f.file}${Number.isInteger(f.line) ? `:${f.line}` : ""}\`)` : "";
    lines.push("", `- **[${severity} · ${category}] ${title}**${where}`);
    if (typeof f.detail === "string" && f.detail.trim()) lines.push(`  ${f.detail.trim().replace(/\n/g, "\n  ")}`);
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
  if (r.changesStatus === "skipped_cancelled") {
    lines.push("[codex] changes: unchecked (run cancelled)");
  } else if (r.changes === null) {
    lines.push("[codex] could not check the workspace for changes (not a git repository, or git failed)");
  } else if (r.changes && r.changes.length) {
    const warn = r.level === "read" ? " (UNEXPECTED for a read-only run)" : "";
    lines.push(`[codex] files changed during the run${warn}: ${r.changes.join(", ")}`);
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

/** Render the shared completion facts without reading or exposing answer text. */
export function renderWaitReceipt(job, data) {
  const out = [];
  out.push("[codex] job " + data.jobId + " finished: " + data.status + (data.elapsed ? " (" + data.elapsed + ")" : ""));
  out.push("[codex] " + [data.kind || "job", data.model, data.level].filter(Boolean).join(" · "));
  if (data.threadId) out.push("[codex] thread " + data.threadId);
  if (data.outputPresent) {
    out.push("[codex] output: " + (data.outputLines ?? "unknown") + " lines · " + data.outputBytes + " bytes");
  }
  if (data.cancelNotice) out.push("[codex] " + data.cancelNotice.split("\n")[0]);
  if (data.terminationNote) out.push("[codex] note: " + data.terminationNote);
  if (data.blockedActions.length) out.push("[codex] blocked by policy: " + data.blockedActions.join(", "));
  if (data.changesStatus === "checked") {
    if (!data.changesCount) {
      out.push("[codex] changes: 0 files");
    } else {
      const warn = job.level === "read" ? " (UNEXPECTED for read-only!)" : "";
      const listed = data.changedFiles || [];
      const more = listed.length > 10 ? " (+" + (listed.length - 10) + " more; see full result)" : "";
      out.push("[codex] changes (" + data.changesCount + " files)" + warn + ": " + listed.slice(0, 10).join(", ") + more);
    }
  } else if (data.changesStatus === "skipped_cancelled") {
    out.push("[codex] changes: unchecked (run cancelled)");
  } else if (data.changesStatus === "unchecked") {
    out.push("[codex] changes: unchecked (not a git repo or git failed)");
  } else {
    out.push("[codex] changes: unknown");
  }
  if (data.gitHead === null) out.push("[codex] git HEAD: unchecked");
  else if (data.gitHead?.before && data.gitHead?.after) {
    const { before, after } = data.gitHead;
    if (before.ref !== after.ref || before.commit !== after.commit) {
      out.push("[codex] git HEAD changed: " + before.ref + " " + before.commit.slice(0, 12) +
        " -> " + after.ref + " " + after.commit.slice(0, 12));
    }
  }
  if (data.reviewSummary?.valid === false) {
    out.push("[codex] review: structured summary unavailable");
  } else if (data.reviewSummary?.valid) {
    const { verdict, total, counts } = data.reviewSummary;
    const breakdown = total ? " (" + Object.entries(counts).map(([severity, n]) => severity + " " + n).join(", ") + ")" : "";
    out.push("[codex] review: verdict " + verdict + " · " + total + " findings" + breakdown);
  }
  for (const retry of data.retries) {
    out.push("[codex] retried " + retry.method + " once after Codex overload (" + retry.code + ")");
  }
  if (data.timedOut) out.push("[codex] note: hit --timeout limit; " +
    (data.partialOutputSaved ? "partial output saved" : "no output saved"));
  if (data.processExit) out.push("[codex] Codex process exit: " + data.processExit);
  if (data.treeKillUnconfirmed) out.push("[codex] warning: child process tree exit could not be confirmed");
  if (data.outputPresent) {
    out.push('[codex] next: call codex_result(jobId="' + data.jobId + '") to read into context, or ' +
      'codex_export_result(jobId="' + data.jobId + '", destPath=...) to save to a file');
  }
  return out.join("\n");
}
