// Global Codex thread ledger: tracks only threads created by normal plugin runs
// (never handoff threads from `transfer` and never external threads continued by ID).
// Enforces:
//   - Strict JSON reading (corrupted ledger throws rather than wiping state);
//   - Idempotent job op replay (`appliedOps`) with `released` / `deletedThreads` tombstones
//     and monotonic `lastUsedAt`;
//   - Short ledger transactions and durable acknowledgement of applied job operations.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { jobLedgerAcknowledged, jobPaths, readJob, withLock } from "./jobs.mjs";
import { dataDir, ensureDir, normalizeThreadId, readJson, readJsonStrict, writeJson } from "./paths.mjs";

const VERSION = 1;
export const OUTSIDE_MARGIN_MS = 3 * 60 * 1000;
const PENDING_TTL_MS = 30 * 60 * 1000;

function file() { return join(dataDir(), "conversations.json"); }
function lockFile() { return join(dataDir(), "conversations.lock"); }
function pendingFile() { return join(dataDir(), "pending-clean.json"); }

function emptyLedger() {
  return {
    version: VERSION,
    conversations: {},
    appliedOps: {},
    released: {},
    deletedThreads: {},
  };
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
  const normMap = (obj) => {
    const out = {};
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        const nk = normalizeThreadId(k);
        if (nk) out[nk] = v;
      }
    }
    return out;
  };
  return {
    version: VERSION,
    conversations,
    appliedOps: raw.appliedOps && typeof raw.appliedOps === "object" && !Array.isArray(raw.appliedOps) ? { ...raw.appliedOps } : {},
    released: normMap(raw.released),
    deletedThreads: normMap(raw.deletedThreads),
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
    const releasedAt = d.released[id];
    const deletedAt = d.deletedThreads[id];
    if (releasedAt || deletedAt) {
      d.appliedOps[op.opId] = at;
      return false;
    }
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

/** Apply an idempotent job ledger operation (never resurrects released/deleted threads, keeps monotonic timestamps). */
export function applyJobOp(op) {
  if (!op || !op.opId || !op.threadId) return false;
  return mutate((d) => applyOpUnlocked(d, op));
}

/** Replay using the job itself as the durable queue. Never trust a scan across lock acquisition. */
export function syncJobOps(jobs) {
  if (!jobs.some((job) => !jobLedgerAcknowledged(job))) return 0;
  return withLedgerLock(() => {
    const data = loadStrict();
    const pending = [];
    const acknowledged = [];
    const acknowledgedTrackIds = new Set();
    for (const job of jobs) {
      const current = readJob(job.workspace, job.id);
      if (!current?.ledgerOp) continue;
      if (jobLedgerAcknowledged(current)) {
        acknowledged.push(current.ledgerOp.opId);
        if (current.ledgerOp.type === "track") {
          const trackId = normalizeThreadId(current.ledgerOp.threadId);
          if (trackId) acknowledgedTrackIds.add(trackId);
        }
      } else {
        pending.push(current);
      }
    }
    pending.sort((a, b) => Number(a.ledgerOp.type === "touch") - Number(b.ledgerOp.type === "touch"));
    for (const opId of acknowledged) delete data.appliedOps[opId];
    const settled = [];
    for (const job of pending) {
      const op = job.ledgerOp;
      const id = normalizeThreadId(op.threadId);
      if (!op.opId || !id || !["track", "touch"].includes(op.type)) throw new Error("Invalid job ledger operation");
      const external = op.external ?? !jobs.some((candidate) =>
        candidate.ledgerOp?.type === "track" && normalizeThreadId(candidate.ledgerOp.threadId) === id);
      if (op.type === "touch" && !external && !acknowledgedTrackIds.has(id) && !data.conversations[id] &&
          !data.released[id] && !data.deletedThreads[id] && !data.appliedOps[op.opId]) continue;
      applyOpUnlocked(data, op);
      settled.push(job);
    }
    if (!settled.length) return 0;
    saveUnlocked(data);
    for (const job of settled) {
      writeJson(jobPaths(job.workspace, job.id).ledgerAck, { opId: job.ledgerOp.opId });
      delete data.appliedOps[job.ledgerOp.opId];
    }
    saveUnlocked(data);
    return settled.length;
  });
}

export function wasDeleted(id) { return Boolean(loadStrict().deletedThreads[normalizeThreadId(id)]); }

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

export function remove(ids, { recordRelease = false, recordDeleted = false } = {}) {
  const set = new Set(ids.map(normalizeThreadId).filter(Boolean));
  if (!set.size) return 0;
  const nowIso = new Date().toISOString();
  return mutate((d) => {
    let n = 0;
    for (const id of set) {
      if (d.conversations[id]) { delete d.conversations[id]; n++; }
      if (recordRelease) d.released[id] = nowIso;
      if (recordDeleted) d.deletedThreads[id] = nowIso;
    }
    return n;
  });
}

export function list({ workspace = null, hostSession = null } = {}) {
  return Object.values(loadStrict().conversations)
    .filter((c) => (!workspace || c.workspace === workspace) && (!hostSession || c.hostSession === hostSession))
    .sort((a, b) => String(b.lastUsedAt).localeCompare(String(a.lastUsedAt)));
}

/**
 * Resolve full or 6+-char unique ID prefixes against the tracked ledger.
 * Returns `{ ids, errors }`.
 */
export function resolveIds(inputs) {
  const all = Object.keys(loadStrict().conversations);
  const ids = [];
  const errors = [];
  for (const raw of inputs) {
    const p = String(raw).toLowerCase();
    if (p.length < 6) { errors.push(`"${raw}" is too short; give at least 6 characters of the thread id`); continue; }
    const hits = all.filter((id) => id.toLowerCase().startsWith(p));
    if (hits.length === 1) ids.push(hits[0]);
    else if (!hits.length) errors.push(`no tracked thread starts with "${raw}"`);
    else errors.push(`"${raw}" matches ${hits.length} threads; give more of the id`);
  }
  return { ids: [...new Set(ids)], errors };
}

/**
 * Combine ledger entries with Codex's paginated `thread/list` result AND an optional set of
 * IDs individually confirmed absent by `thread/read` (`verifiedMissingIds`).
 * Never marks an entry `missing` based solely on absence from `thread/list` (guards against
 * unarchive races between active/archived partitions and provider/source filter gaps).
 */
export function annotate(entries, codexList, { queriedAt = null, verifiedMissingIds = null } = {}) {
  const map = codexList?.ok ? codexList.map : null;
  const verifiedSet = verifiedMissingIds
    ? new Set([...verifiedMissingIds].map(normalizeThreadId).filter(Boolean))
    : null;
  return entries.map((c) => {
    const id = normalizeThreadId(c.id);
    const t = map ? map.get(id) : undefined;
    const pluginAt = Date.parse(c.lastUsedAt);
    const createdAt = Date.parse(c.createdAt);
    const tooNew = queriedAt != null && Number.isFinite(createdAt) && createdAt >= queriedAt - 5000;
    const codexAt = t && Number.isFinite(t.updatedAtMs) ? t.updatedAtMs : null;
    const missing = Boolean(verifiedSet && verifiedSet.has(id) && !t && !tooNew);
    return {
      ...c,
      id,
      missing,
      title: t?.name || t?.preview || c.preview || "",
      model: t?.model || null,
      archived: Boolean(t?.archived),
      parentThreadId: normalizeThreadId(t?.parentThreadId),
      forkedFromId: normalizeThreadId(t?.forkedFromId || c.forkedFrom),
      lastActiveAt: codexAt != null ? Math.max(codexAt, pluginAt) : pluginAt,
      activeSource: codexAt != null ? "codex" : "plugin",
      activityKnown: codexAt != null,
      continuedOutside: codexAt != null && codexAt > pluginAt + OUTSIDE_MARGIN_MS,
    };
  });
}

/** Drop entries individually proven missing via `thread/read` (re-verifying grace window under lock). */
export function reconcileMissing(annotated, { queriedAt = null } = {}) {
  const gone = annotated.filter((c) => c.missing).map((c) => normalizeThreadId(c.id)).filter(Boolean);
  if (!gone.length) return 0;
  const set = new Set(gone);
  const nowIso = new Date().toISOString();
  return mutate((d) => {
    let n = 0;
    for (const id of set) {
      const c = d.conversations[id];
      if (!c) continue;
      if (queriedAt != null && Date.parse(c.lastUsedAt) >= queriedAt - 5000) continue;
      delete d.conversations[id];
      d.deletedThreads[id] = nowIso;
      n++;
    }
    return n;
  });
}

export function savePending(items, scope) {
  const normalized = items.map((item) => ({ id: normalizeThreadId(item.id) }));
  return withLedgerLock(() => {
    const token = randomBytes(4).toString("hex");
    writeJson(pendingFile(), { token, items: normalized, scope, createdAt: new Date().toISOString() });
    return token;
  });
}

export function takePendingUnlocked(token, now = Date.now()) {
    const p = readJson(pendingFile(), null);
    if (!p || p.token !== token) throw new Error("Unknown or outdated confirmation token. Run the preview again.");
    if (now - Date.parse(p.createdAt) > PENDING_TTL_MS) throw new Error("The confirmation token has expired. Run the preview again.");
    writeJson(pendingFile(), { token: null, items: [], scope: null, createdAt: p.createdAt });
    const items = Array.isArray(p.items) ? p.items : [];
    return { ...p, items, ids: items.map((x) => x.id) };
}

export function takePending(token, now) {
  return withLedgerLock(() => takePendingUnlocked(token, now));
}
