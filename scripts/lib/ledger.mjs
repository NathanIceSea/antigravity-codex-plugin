// Global Codex thread ledger: tracks only threads created by normal plugin runs
// (never handoff threads from `transfer`).
// Enforces:
//   - Strict JSON reading (corrupted ledger throws rather than wiping state);
//   - Zero permanent tombstones: only currently managed threads live in `conversations`,
//     with a normally empty `pendingJobPurges` queue for crash/EBUSY retry of exact
//     snapshotted job directories (`{ id, workspace, threadId }`);
//   - Pure read-only snapshot overlay (`readSnapshotWithPending`) with revision consistency
//     checks so queries never write `conversations.json` or `ledger.ack`;
//   - Idempotent job op replay (`appliedOps`) with monotonic `lastUsedAt`;
//   - Short ledger transactions and durable acknowledgement of applied job operations.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isThreadId } from "./args.mjs";
import {
  JOB_ID_RE, isActive, jobBelongsToTrackedEntry, jobLedgerAcknowledged, listAllJobs, purgeJobDir, readJob,
  sweepPurgingDirs, withAsyncLock, withLock, writeJobLedgerAck,
} from "./jobs.mjs";
import { dataDir, ensureDir, normalizeThreadId, readJsonStrict, writeJson } from "./paths.mjs";

const VERSION = 1;
export const OUTSIDE_MARGIN_MS = 3 * 60 * 1000;

function file() { return join(dataDir(), "conversations.json"); }
function lockFile() { return join(dataDir(), "conversations.lock"); }
function threadLockFile(id) {
  const tid = normalizeThreadId(id);
  if (!isThreadId(tid)) throw new Error(`Not a thread id: ${id}`);
  return join(dataDir(), "locks", `thread-${tid}.lock`);
}

function emptyLedger() {
  return {
    version: VERSION,
    revision: 0,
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
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, workspace, threadId });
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
  return {
    version: VERSION,
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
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

function saveUnlocked(data) {
  data.revision = (Number.isInteger(data.revision) && data.revision >= 0 ? data.revision : 0) + 1;
  writeJson(file(), data);
}

function cloneLedger(data) {
  const conversations = {};
  for (const [k, v] of Object.entries(data.conversations)) {
    conversations[k] = { ...v, jobIds: Array.isArray(v.jobIds) ? [...v.jobIds] : [] };
  }
  return {
    version: data.version,
    revision: data.revision,
    conversations,
    appliedOps: { ...data.appliedOps },
    pendingJobPurges: data.pendingJobPurges.map((e) => ({ ...e })),
  };
}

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

/**
 * Cross-process per-thread operation lock serializing `adopt`, `release`, and `delete`
 * on the same UUID. Lock order invariant: sorted thread lock(s) -> `conversations.lock` (never reverse).
 */
export async function withThreadLock(id, fn, { timeoutMs = 30000, staleMs = 60000, signal = null } = {}) {
  return withAsyncLock(threadLockFile(id), fn, { timeoutMs, staleMs, signal });
}

/** Acquire per-thread locks in strictly ascending UUID order under one shared wait budget. */
export async function withThreadLocks(ids, fn, { timeoutMs = 30000, staleMs = 60000, signal = null } = {}) {
  const uniqueSorted = [...new Set(ids.map(normalizeThreadId).filter(Boolean))].sort();
  if (!uniqueSorted.length) return fn();
  const deadline = performance.now() + timeoutMs;
  const acquire = (index) => {
    if (index >= uniqueSorted.length) return fn();
    const remaining = Math.max(1, Math.floor(deadline - performance.now()));
    return withAsyncLock(threadLockFile(uniqueSorted[index]), () => acquire(index + 1), {
      timeoutMs: remaining, staleMs, signal,
    });
  };
  return acquire(0);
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
    const current = readJob(job.id);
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
    writeJobLedgerAck(job.id, job.ledgerOp.opId);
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

/**
 * Pure read-only ledger snapshot overlaying any unacknowledged `job.ledgerOp` in memory.
 * Never acquires `conversations.lock` and never writes `conversations.json` or `ledger.ack`.
 * Uses `revision` consistency checks across the job scan; retries boundedly if a concurrent
 * writer commits mid-scan, falling back cleanly to the persisted ledger view.
 */
export function readSnapshotWithPending({ maxAttempts = 3 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const before = loadStrict();
    const pending = listAllJobs().filter((job) => job.ledgerOp && !jobLedgerAcknowledged(job));
    const after = loadStrict();
    const same = before.revision === after.revision &&
      Object.keys(before.conversations).length === Object.keys(after.conversations).length &&
      Object.keys(before.appliedOps).length === Object.keys(after.appliedOps).length;
    if (!same) continue;
    if (!pending.length) return { data: after, consistent: true };
    const overlay = cloneLedger(after);
    pending.sort((a, b) => Number(a.ledgerOp.type === "touch") - Number(b.ledgerOp.type === "touch"));
    for (const job of pending) {
      const op = job.ledgerOp;
      const id = normalizeThreadId(op.threadId);
      if (!op.opId || !id || !["track", "touch"].includes(op.type)) continue;
      applyOpUnlocked(overlay, op);
    }
    return { data: overlay, consistent: true };
  }
  return { data: loadStrict(), consistent: false };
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

/**
 * Execute a critical section under `conversations.lock` using ONE strict job scan for both
 * pending `ledgerOp` replay and caller inspection. Corrupted job metadata fails closed before
 * any ledger mutation.
 */
export function withStrictSyncedLedgerLock(fn, { scanJobs = () => listAllJobs({ strict: true }) } = {}) {
  return withLedgerLock(() => {
    const allJobs = scanJobs();
    const data = loadStrict();
    const opJobs = allJobs.filter((j) => j.ledgerOp);
    if (opJobs.length || Object.keys(data.appliedOps).length) syncJobOpsUnlocked(data, opJobs);
    return fn(data, allJobs);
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

export function isTracked(id, { snapshot = null } = {}) {
  const tid = normalizeThreadId(id);
  const data = snapshot || loadStrict();
  return Boolean(tid && data.conversations[tid]);
}

export function get(id, { snapshot = null } = {}) {
  const tid = normalizeThreadId(id);
  const data = snapshot || loadStrict();
  return tid ? (data.conversations[tid] || null) : null;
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
 * Inside a single `conversations.lock` critical section using ONE strict job scan:
 *   1. Scan jobs strictly first so corrupted metadata fails closed with ZERO ledger writes;
 *   2. Replay pending job ledger ops (`track` before `touch`) from that same scan;
 *   3. Re-check tracked status, `pendingJobPurges`, and `checkBeforeAdopt(id, data, allJobs)`;
 *   4. Atomically insert adopted entries with zero extra persisted fields.
 */
export function commitAdoptedThreads(candidates, { checkBeforeAdopt = null, scanJobs = () => listAllJobs({ strict: true }) } = {}) {
  return withLedgerLock(() => {
    let allJobs;
    try {
      allJobs = scanJobs();
    } catch (error) {
      return { ok: false, adopted: [], alreadyTracked: [], skipped: [], errors: ["jobs: " + error.message] };
    }
    const data = loadStrict();
    const opJobs = allJobs.filter((j) => j.ledgerOp);
    if (opJobs.length || Object.keys(data.appliedOps).length) syncJobOpsUnlocked(data, opJobs);

    const pendingPurgeThreads = new Set(data.pendingJobPurges.map((e) => normalizeThreadId(e.threadId)).filter(Boolean));
    const adopted = [];
    const alreadyTracked = [];
    const skipped = [];

    for (const cand of candidates) {
      const tid = normalizeThreadId(cand.id);
      if (!tid) continue;
      if (Object.hasOwn(data.conversations, tid)) {
        alreadyTracked.push(tid);
        continue;
      }
      if (pendingPurgeThreads.has(tid)) {
        skipped.push({ id: tid, reason: "previous release/delete job cleanup is still pending for this thread; retry shortly" });
        continue;
      }
      if (checkBeforeAdopt) {
        const reason = checkBeforeAdopt(tid, data, allJobs);
        if (reason) {
          skipped.push({ id: tid, reason });
          continue;
        }
      }
      const nowIso = cand.lastUsedAt || new Date().toISOString();
      const createdAt = cand.createdAt || nowIso;
      const entry = {
        id: tid,
        workspace: cand.workspace,
        hostSession: cand.hostSession || null,
        kind: "adopted",
        forkedFrom: normalizeThreadId(cand.forkedFrom),
        preview: String(cand.preview || "").replace(/\s+/g, " ").trim().slice(0, 120),
        createdAt,
        lastUsedAt: nowIso,
        jobIds: [],
      };
      data.conversations[tid] = entry;
      adopted.push(entry);
    }

    if (adopted.length) saveUnlocked(data);
    return { ok: true, adopted, alreadyTracked, skipped, errors: [] };
  });
}

/**
 * Inside a single `conversations.lock` critical section (never nesting `meta.lock`):
 *   1. Run strict job scan FIRST so any corrupted job fails closed with ZERO ledger writes;
 *   2. Replay pending job ledger ops from that scan (preserving save-op-then-ack order);
 *   3. Check preconditions (`checkBeforeRemove(data, allJobs)`);
 *   4. Atomically remove `id` from `conversations` and enqueue exact owned non-transfer job directories
 *      (`{ id, workspace, threadId }`) into `pendingJobPurges` in one save.
 */
export function commitThreadRemoval(id, { checkBeforeRemove = null, scanJobs = () => listAllJobs({ strict: true }) } = {}) {
  const tid = normalizeThreadId(id);
  if (!tid) return { ok: false, skipped: true, reason: "invalid thread id", removed: false, queued: [], errors: [] };
  return withLedgerLock(() => {
    let allJobs = null;
    if (scanJobs) {
      try {
        allJobs = scanJobs();
      } catch (error) {
        return { ok: false, skipped: false, removed: false, queued: [], errors: ["jobs: " + error.message] };
      }
    }
    const data = loadStrict();
    const opJobs = (allJobs || listAllJobs()).filter((j) => j.ledgerOp);
    if (opJobs.length || Object.keys(data.appliedOps).length) syncJobOpsUnlocked(data, opJobs);

    if (checkBeforeRemove) {
      const reason = checkBeforeRemove(data, allJobs);
      if (reason) return { ok: false, skipped: true, reason, removed: false, queued: [], errors: [] };
    }
    const entry = Object.hasOwn(data.conversations, tid) ? data.conversations[tid] : null;
    const removed = Boolean(entry);
    if (removed) delete data.conversations[tid];

    const queued = [];
    if (allJobs) {
      const existingIds = new Set(data.pendingJobPurges.map((e) => e.id));
      for (const job of allJobs) {
        if (job.kind === "transfer") continue;
        if (normalizeThreadId(job.threadId) !== tid) continue;
        if (entry && !isActive(job) && !jobBelongsToTrackedEntry(job, entry)) continue;
        const item = {
          id: job.id,
          workspace: job.workspace,
          threadId: tid,
        };
        queued.push(item);
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id);
          data.pendingJobPurges.push(item);
        }
      }
    }
    saveUnlocked(data);
    return { ok: true, skipped: false, removed, queued, errors: [] };
  });
}

export function hasPendingJobPurges() {
  return loadStrict().pendingJobPurges.length > 0;
}

export function listPendingJobPurges() {
  return [...loadStrict().pendingJobPurges];
}

/** Remove one completed globally unique job ID from `pendingJobPurges` if it happened to be queued. */
export function clearPendingJobPurge(id) {
  if (!existsSync(file()) || !JOB_ID_RE.test(String(id || ""))) return false;
  return withLedgerLock(() => {
    const data = loadStrict();
    const before = data.pendingJobPurges.length;
    if (!before) return false;
    data.pendingJobPurges = data.pendingJobPurges.filter((e) => e.id !== id);
    if (data.pendingJobPurges.length === before) return false;
    saveUnlocked(data);
    return true;
  });
}

/**
 * Drain queued job directory purges outside `conversations.lock`, then remove every
 * retired/purged/gone entry from `pendingJobPurges` under the lock and sweep `<jobsRoot>/.purging/`.
 * `purged` counts only physically removed directories; `retired` counts directories atomically
 * retired from live jobs whose physical removal was deferred to `.purging/`.
 */
export function drainPendingJobPurges(targetIds = null) {
  const entries = existsSync(file()) ? withLedgerLock(() => [...loadStrict().pendingJobPurges]) : [];
  const targetSet = targetIds ? new Set(targetIds) : null;
  const doneIds = new Set();
  let purged = 0;
  let retired = 0;
  let deferred = 0;
  const errors = [];
  const warnings = [];

  for (const entry of entries) {
    const isTarget = !targetSet || targetSet.has(entry.id);
    const res = purgeJobDir(entry);
    if (res.status === "purged") {
      doneIds.add(entry.id);
      if (isTarget) purged++;
    } else if (res.status === "retired") {
      doneIds.add(entry.id);
      if (isTarget) {
        retired++;
        if (res.warning) warnings.push("job " + entry.id + ": " + res.warning);
      }
    } else if (res.status === "gone") {
      doneIds.add(entry.id);
    } else if (res.status === "deferred") {
      if (isTarget) deferred++;
    } else {
      if (isTarget) errors.push("job " + entry.id + ": " + res.error);
    }
  }

  if (doneIds.size) {
    withLedgerLock(() => {
      const data = loadStrict();
      data.pendingJobPurges = data.pendingJobPurges.filter((e) => !doneIds.has(e.id));
      saveUnlocked(data);
    });
  }
  const swept = sweepPurgingDirs();
  return { purged, retired, deferred, errors, warnings, purgingRemaining: swept.remaining };
}

export function list({ workspace = null, hostSession = null, snapshot = null } = {}) {
  const data = snapshot || loadStrict();
  return Object.values(data.conversations)
    .filter((c) => (!workspace || c.workspace === workspace) && (!hostSession || c.hostSession === hostSession))
    .sort((a, b) => String(b.lastUsedAt || "").localeCompare(String(a.lastUsedAt || "")));
}

/** Resolve full UUIDs strictly against the global tracked conversation ledger (or a single request snapshot). */
export function resolveIds(inputs, { snapshot = null } = {}) {
  const { conversations } = snapshot || loadStrict();
  const ids = [];
  const errors = [];
  for (const raw of inputs) {
    if (!isThreadId(raw)) {
      errors.push(`Invalid conversation id ${JSON.stringify(raw)}. Use a full UUID.`);
      continue;
    }
    const id = raw.toLowerCase();
    if (Object.hasOwn(conversations, id)) ids.push(id);
    else errors.push(`No tracked conversation has id ${id}.`);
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
      archived: t?.archived === true,
      parentThreadId: normalizeThreadId(t?.parentThreadId),
      forkedFromId: normalizeThreadId(t?.forkedFromId || c.forkedFrom),
      lastActiveAt,
      activeSource: codexAt != null ? "codex" : (pluginAt != null ? "plugin" : "unknown"),
      activityKnown: codexAt != null,
      continuedOutside: codexAt != null && pluginAt != null && codexAt > pluginAt + OUTSIDE_MARGIN_MS,
    };
  });
}
