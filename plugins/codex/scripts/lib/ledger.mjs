// Global Codex thread ledger: tracks only threads created by normal plugin runs
// (never handoff threads from `transfer`).
// Enforces:
//   - Strict JSON reading (corrupted ledger throws rather than wiping state);
//   - Zero permanent tombstones: only currently managed threads live in `conversations`,
//     with a normally empty `pendingJobPurges` queue for crash/EBUSY retry of exact
//     snapshotted job directories;
//   - Idempotent job op replay (`appliedOps`) with monotonic `lastUsedAt`;
//   - Short ledger transactions and durable acknowledgement of applied job operations.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isThreadId } from "./args.mjs";
import {
  JOB_ID_RE, jobKey, jobLedgerAcknowledged, listAllJobs, purgeJobDir, readJob, withLock, writeJobLedgerAck,
} from "./jobs.mjs";
import { dataDir, ensureDir, normalizeThreadId, readJsonStrict, writeJson } from "./paths.mjs";

const VERSION = 1;
export const OUTSIDE_MARGIN_MS = 3 * 60 * 1000;

function file() { return join(dataDir(), "conversations.json"); }
function lockFile() { return join(dataDir(), "conversations.lock"); }

function emptyLedger() {
  return {
    version: VERSION,
    conversations: {},
    appliedOps: {},
    pendingJobPurges: [],
  };
}

function normalizePurgeQueue(rawQueue) {
  if (!Array.isArray(rawQueue)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawQueue) {
    if (!item || typeof item !== "object") continue;
    const workspace = typeof item.workspace === "string" ? item.workspace : "";
    const id = typeof item.id === "string" ? item.id : "";
    const threadId = normalizeThreadId(item.threadId);
    if (!workspace || !JOB_ID_RE.test(id) || !threadId) continue;
    const key = jobKey(workspace, id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ workspace, id, threadId });
  }
  return out;
}

function normalizeLedgerData(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid ledger format in ${file()}: expected a JSON object.`);
  }
  if (raw.version !== VERSION || !raw.conversations || typeof raw.conversations !== "object" || Array.isArray(raw.conversations)) {
    throw new Error(`Unsupported or corrupted ledger schema in ${file()} (version=${raw.version}).`);
  }
  const conversations = {};
  for (const [k, v] of Object.entries(raw.conversations)) {
    const id = normalizeThreadId(v?.id || k);
    if (!id || !v || typeof v !== "object") continue;
    const { deleting: _legacyReservation, ...thread } = v;
    conversations[id] = { ...thread, id };
  }
  // Legacy `released` and `deletedThreads` maps (if present on disk) are ignored on read and never written back.
  return {
    version: VERSION,
    conversations,
    appliedOps: raw.appliedOps && typeof raw.appliedOps === "object" && !Array.isArray(raw.appliedOps) ? { ...raw.appliedOps } : {},
    pendingJobPurges: normalizePurgeQueue(raw.pendingJobPurges),
  };
}

function loadStrict() {
  const { exists, data } = readJsonStrict(file());
  if (!exists) return emptyLedger();
  return normalizeLedgerData(data);
}

function saveUnlocked(data) { writeJson(file(), data); }

function maxIso(a, b) {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta)) return b || new Date().toISOString();
  if (!Number.isFinite(tb)) return a;
  return tb > ta ? b : a;
}

/** Execute a short critical section under `conversations.lock` (never nest job locks or RPCs). */
export function withLedgerLock(fn) {
  ensureDir(dataDir());
  return withLock(lockFile(), fn);
}

function mutate(fn) {
  return withLedgerLock(() => {
    const data = loadStrict();
    const out = fn(data);
    saveUnlocked(data);
    return out;
  });
}

function applyOpUnlocked(d, op) {
  if (!op || !op.opId || !op.threadId) return false;
  if (d.appliedOps[op.opId]) return false;
  const id = normalizeThreadId(op.threadId);
  if (!id) return false;
  const at = op.at || new Date().toISOString();

  if (op.type === "track") {
    if (!d.conversations[id]) {
      d.conversations[id] = {
        id,
        workspace: op.workspace,
        hostSession: op.hostSession || null,
        kind: op.kind,
        forkedFrom: normalizeThreadId(op.forkedFrom),
        preview: String(op.preview || "").replace(/\s+/g, " ").trim().slice(0, 120),
        createdAt: at,
        lastUsedAt: at,
        jobIds: op.jobId ? [op.jobId] : [],
      };
    } else {
      const c = d.conversations[id];
      c.lastUsedAt = maxIso(c.lastUsedAt, at);
      if (op.jobId && !c.jobIds.includes(op.jobId)) c.jobIds.push(op.jobId);
    }
  } else if (op.type === "touch") {
    const c = d.conversations[id];
    if (c) {
      c.lastUsedAt = maxIso(c.lastUsedAt, at);
      if (op.jobId && !c.jobIds.includes(op.jobId)) c.jobIds.push(op.jobId);
    }
  }
  d.appliedOps[op.opId] = at;
  return true;
}

/** Apply an idempotent job ledger operation (keeps monotonic timestamps). */
export function applyJobOp(op) {
  if (!op || !op.opId || !op.threadId) return false;
  return mutate((d) => applyOpUnlocked(d, op));
}

function syncJobOpsUnlocked(data, jobs) {
  const hasPending = jobs.some((job) => !jobLedgerAcknowledged(job));
  const hasStaleApplied = Object.keys(data.appliedOps).length > 0;
  if (!hasPending && !hasStaleApplied) return 0;
  const pending = [];
  const acknowledged = [];
  for (const job of jobs) {
    const current = readJob(job.workspace, job.id);
    if (!current?.ledgerOp) continue;
    if (jobLedgerAcknowledged(current)) {
      acknowledged.push(current.ledgerOp.opId);
    } else {
      pending.push(current);
    }
  }
  pending.sort((a, b) => Number(a.ledgerOp.type === "touch") - Number(b.ledgerOp.type === "touch"));
  let drainedApplied = false;
  for (const opId of acknowledged) {
    if (Object.hasOwn(data.appliedOps, opId)) {
      delete data.appliedOps[opId];
      drainedApplied = true;
    }
  }
  const settled = [];
  for (const job of pending) {
    const op = job.ledgerOp;
    const id = normalizeThreadId(op.threadId);
    if (!op.opId || !id || !["track", "touch"].includes(op.type)) throw new Error("Invalid job ledger operation");
    applyOpUnlocked(data, op);
    settled.push(job);
  }
  if (!settled.length) {
    if (drainedApplied) saveUnlocked(data);
    return 0;
  }
  saveUnlocked(data);
  for (const job of settled) {
    writeJobLedgerAck(job.workspace, job.id, job.ledgerOp.opId);
    delete data.appliedOps[job.ledgerOp.opId];
  }
  saveUnlocked(data);
  return settled.length;
}

/** Replay using the job itself as the durable queue. Never trust a scan across lock acquisition. */
export function syncJobOps(jobs) {
  if (!jobs?.length && !existsSync(file())) return 0;
  return withLedgerLock(() => syncJobOpsUnlocked(loadStrict(), jobs));
}

/** Execute a critical section under `conversations.lock` after settling all pending job ledger ops. */
export function withSyncedLedgerLock(fn) {
  return withLedgerLock(() => {
    const data = loadStrict();
    const withOps = listAllJobs().filter((j) => j.ledgerOp);
    if (withOps.length || Object.keys(data.appliedOps).length) syncJobOpsUnlocked(data, withOps);
    return fn(data);
  });
}

/** Record a Codex thread created by a plugin run. */
export function track({ id, workspace, hostSession = null, kind, preview = "", jobId = null, forkedFrom = null, at = new Date().toISOString() }) {
  const tid = normalizeThreadId(id);
  if (!tid) return null;
  return mutate((d) => {
    if (d.conversations[tid]) return d.conversations[tid];
    d.conversations[tid] = {
      id: tid,
      workspace,
      hostSession,
      kind,
      forkedFrom: normalizeThreadId(forkedFrom),
      preview: String(preview).replace(/\s+/g, " ").trim().slice(0, 120),
      createdAt: at,
      lastUsedAt: at,
      jobIds: jobId ? [jobId] : [],
    };
    return d.conversations[tid];
  });
}

/** Update last-used metadata on an already tracked thread monotonically; untracked IDs are ignored. */
export function touch(id, { jobId = null, at = new Date().toISOString() } = {}) {
  const tid = normalizeThreadId(id);
  if (!tid) return null;
  return mutate((d) => {
    const c = d.conversations[tid];
    if (!c) return null;
    c.lastUsedAt = maxIso(c.lastUsedAt, at);
    if (jobId && !c.jobIds.includes(jobId)) c.jobIds.push(jobId);
    return c;
  });
}

export function isTracked(id) {
  const tid = normalizeThreadId(id);
  return Boolean(tid && loadStrict().conversations[tid]);
}

export function get(id) {
  const tid = normalizeThreadId(id);
  return tid ? (loadStrict().conversations[tid] || null) : null;
}

export function remove(ids) {
  const set = new Set(ids.map(normalizeThreadId).filter(Boolean));
  if (!set.size) return 0;
  return mutate((d) => {
    let n = 0;
    for (const id of set) {
      if (d.conversations[id]) { delete d.conversations[id]; n++; }
    }
    return n;
  });
}

/**
 * Atomically settle pending ledger ops, optionally check preconditions, remove `id`
 * from `conversations`, and enqueue its exact job directories into `pendingJobPurges`
 * inside a single `conversations.lock` critical section (never nesting `meta.lock`).
 */
export function commitThreadRemoval(id, { checkBeforeRemove = null, scanJobs = () => listAllJobs({ strict: true }) } = {}) {
  const tid = normalizeThreadId(id);
  if (!tid) return { ok: false, skipped: true, reason: "invalid thread id", removed: false, queued: [], errors: [] };
  return withLedgerLock(() => {
    const data = loadStrict();
    const withOps = listAllJobs().filter((j) => j.ledgerOp);
    if (withOps.length) syncJobOpsUnlocked(data, withOps);
    if (checkBeforeRemove) {
      const reason = checkBeforeRemove(data);
      if (reason) return { ok: false, skipped: true, reason, removed: false, queued: [], errors: [] };
    }
    const removed = Boolean(data.conversations[tid]);
    if (removed) delete data.conversations[tid];

    const queued = [];
    const errors = [];
    if (scanJobs) {
      try {
        const allJobs = scanJobs();
        const existingKeys = new Set(data.pendingJobPurges.map((e) => jobKey(e.workspace, e.id)));
        for (const job of allJobs) {
          if (normalizeThreadId(job.threadId) !== tid) continue;
          const entry = { workspace: job.workspace, id: job.id, threadId: tid };
          const key = jobKey(entry.workspace, entry.id);
          queued.push(entry);
          if (!existingKeys.has(key)) {
            existingKeys.add(key);
            data.pendingJobPurges.push(entry);
          }
        }
      } catch (error) {
        errors.push("jobs: " + error.message);
      }
    }
    saveUnlocked(data);
    return { ok: errors.length === 0, skipped: false, removed, queued, errors };
  });
}

export function hasPendingJobPurges() {
  return loadStrict().pendingJobPurges.length > 0;
}

export function listPendingJobPurges() {
  return [...loadStrict().pendingJobPurges];
}

/** Remove one completed job key from `pendingJobPurges` if it happened to be queued. */
export function clearPendingJobPurge(workspace, id) {
  if (!existsSync(file())) return false;
  const target = jobKey(workspace, id);
  return withLedgerLock(() => {
    const data = loadStrict();
    const before = data.pendingJobPurges.length;
    if (!before) return false;
    data.pendingJobPurges = data.pendingJobPurges.filter((e) => jobKey(e.workspace, e.id) !== target);
    if (data.pendingJobPurges.length === before) return false;
    saveUnlocked(data);
    return true;
  });
}

/**
 * Drain queued job directory purges outside `conversations.lock`, then remove every
 * completed entry from `pendingJobPurges` under the lock. When `targetKeys` is given,
 * returned counts and errors are scoped to those exact keys while all pending entries
 * are retried opportunistically.
 */
export function drainPendingJobPurges(targetKeys = null) {
  if (!existsSync(file())) return { purged: 0, deferred: 0, errors: [] };
  const entries = withLedgerLock(() => [...loadStrict().pendingJobPurges]);
  if (!entries.length) return { purged: 0, deferred: 0, errors: [] };
  const targetSet = targetKeys ? new Set(targetKeys) : null;
  const doneKeys = new Set();
  let purged = 0;
  let deferred = 0;
  const errors = [];

  for (const entry of entries) {
    const key = jobKey(entry.workspace, entry.id);
    const isTarget = !targetSet || targetSet.has(key);
    const res = purgeJobDir(entry);
    if (res.status === "purged") {
      doneKeys.add(key);
      if (isTarget) purged++;
    } else if (res.status === "gone") {
      doneKeys.add(key);
    } else if (res.status === "deferred") {
      if (isTarget) deferred++;
    } else {
      if (isTarget) errors.push("job " + entry.id + ": " + res.error);
    }
  }

  if (doneKeys.size) {
    withLedgerLock(() => {
      const data = loadStrict();
      data.pendingJobPurges = data.pendingJobPurges.filter((e) => !doneKeys.has(jobKey(e.workspace, e.id)));
      saveUnlocked(data);
    });
  }
  return { purged, deferred, errors };
}

export function list({ workspace = null, hostSession = null } = {}) {
  return Object.values(loadStrict().conversations)
    .filter((c) => (!workspace || c.workspace === workspace) && (!hostSession || c.hostSession === hostSession))
    .sort((a, b) => String(b.lastUsedAt || "").localeCompare(String(a.lastUsedAt || "")));
}

/** Resolve full UUIDs strictly against the global tracked thread ledger. */
export function resolveIds(inputs) {
  const { conversations } = loadStrict();
  const ids = [];
  const errors = [];
  for (const raw of inputs) {
    if (!isThreadId(raw)) {
      errors.push(`Invalid thread id ${JSON.stringify(raw)}. Use a full UUID.`);
      continue;
    }
    const id = raw.toLowerCase();
    if (Object.hasOwn(conversations, id)) ids.push(id);
    else errors.push(`No tracked thread has id ${id}.`);
  }
  return { ids: [...new Set(ids)], errors };
}

/**
 * Combine ledger entries with Codex's paginated `thread/list` result AND an optional set of
 * IDs individually confirmed absent by `thread/read` (`verifiedMissingIds`).
 * Read-only: marks verified absent entries `missing: true` without mutating the ledger.
 */
export function annotate(entries, codexList, { queriedAt = null, verifiedMissingIds = null } = {}) {
  const map = codexList?.ok ? codexList.map : null;
  const verifiedSet = verifiedMissingIds
    ? new Set([...verifiedMissingIds].map(normalizeThreadId).filter(Boolean))
    : null;
  return entries.map((c) => {
    const id = normalizeThreadId(c.id);
    const t = map ? map.get(id) : undefined;
    const rawPluginAt = Date.parse(c.lastUsedAt);
    const pluginAt = Number.isFinite(rawPluginAt) ? rawPluginAt : null;
    const createdAt = Date.parse(c.createdAt);
    const tooNew = queriedAt != null && Number.isFinite(createdAt) && createdAt >= queriedAt - 5000;
    const codexAt = t && Number.isFinite(t.updatedAtMs) ? t.updatedAtMs : null;
    const missing = Boolean(verifiedSet && verifiedSet.has(id) && !t && !tooNew);
    const lastActiveAt = codexAt != null && pluginAt != null
      ? Math.max(codexAt, pluginAt)
      : (codexAt ?? pluginAt);
    return {
      ...c,
      id,
      missing,
      title: t?.name || t?.preview || c.preview || "",
      model: t?.model || null,
      archived: Boolean(t?.archived),
      parentThreadId: normalizeThreadId(t?.parentThreadId),
      forkedFromId: normalizeThreadId(t?.forkedFromId || c.forkedFrom),
      lastActiveAt,
      activeSource: codexAt != null ? "codex" : (pluginAt != null ? "plugin" : "unknown"),
      activityKnown: codexAt != null,
      continuedOutside: codexAt != null && pluginAt != null && codexAt > pluginAt + OUTSIDE_MARGIN_MS,
    };
  });
}
