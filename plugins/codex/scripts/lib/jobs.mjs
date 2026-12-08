// Job records and atomic state machine:
//   queued -> running <-> stalled -> done | failed | cancelled
//   queued -> cancelled | failed
//
// Each job lives under <dataDir>/jobs/<job-id>/ with meta.json, spec.json, progress.log,
// immutable output.<nonce>.md, ledger.ack, heartbeat, cancel.request, and meta.lock.
// Global uniqueness is enforced structurally by exclusive mkdirSync under <dataDir>/jobs/
// with a cryptographic 16-hex (64-bit) suffix lexically disjoint from 36-char thread UUIDs.
// Terminal states (`done`, `failed`, `cancelled`) are strictly write-once and irreversible.
// Only the owning worker process stops its Codex child; nothing ever kills by stored PID.
import { randomBytes } from "node:crypto";
import {
  appendFileSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync,
  writeFileSync, writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JOB_ID_RE, isJobId } from "./args.mjs";
import {
  canonicalPath, dataDir, ensureDir, probeProcessLiveness, normalizeThreadId,
  readJson, readJsonStrict, writeJson,
} from "./paths.mjs";
import { currentBootId, loadBootId, readProcessStartId } from "./process-identity.mjs";

export { JOB_ID_RE };
export const HEARTBEAT_MS = 5000;
export const STALE_MS = 30000;

const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const ACTIVE = new Set(["queued", "running", "stalled"]);
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const PURGE_NONCE_RE = /^[0-9a-f]{12}$/;

function isPurgingEntryName(name) {
  if (typeof name !== "string") return false;
  const idx = name.lastIndexOf("-");
  if (idx <= 0) return false;
  return isJobId(name.slice(0, idx)) && PURGE_NONCE_RE.test(name.slice(idx + 1));
}

export function jobsRoot() { return join(dataDir(), "jobs"); }
export function purgingRoot() { return join(jobsRoot(), ".purging"); }

export function newJobId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${randomBytes(8).toString("hex")}`;
}

/** Exclusively allocate a globally unique job ID directory (retrying on collision). */
export function reserveJobId(maxAttempts = 16) {
  const base = ensureDir(jobsRoot());
  for (let i = 0; i < maxAttempts; i++) {
    const id = newJobId();
    try {
      mkdirSync(join(base, id), { mode: 0o700 });
      return id;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  throw new Error("Could not allocate a unique job id.");
}

export function assertJobId(id) {
  if (!JOB_ID_RE.test(String(id))) throw new Error(`Not a job id: ${id}`);
  return id;
}

export function jobPaths(id) {
  const dir = join(jobsRoot(), assertJobId(id));
  return {
    dir,
    meta: join(dir, "meta.json"),
    spec: join(dir, "spec.json"),
    log: join(dir, "progress.log"),
    out: join(dir, "output.md"),
    stagedOut: (nonce) => join(dir, "output." + String(nonce).replace(/[^A-Za-z0-9_-]/g, "_") + ".md"),
    ledgerAck: join(dir, "ledger.ack"),
    cancel: join(dir, "cancel.request"),
    heartbeat: join(dir, "heartbeat"),
    lock: join(dir, "meta.lock"),
    transcriptDir: join(dir, "transcript"),
  };
}

function readLockInfo(path) {
  try {
    if (!lstatSync(path).isFile()) return { exists: true };
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isInteger(value?.pid) && value.pid > 0 && value.pid <= 0x7fffffff &&
        typeof value.token === "string" && value.token.length > 0 && Number.isFinite(value.at)) {
      return { exists: true, ...value, complete: true };
    }
  } catch (error) {
    if (error.code === "ENOENT") return { exists: false };
  }
  return { exists: true };
}

function writeExclusiveTokenFile(path, payload) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0), 0o600);
  try {
    const buf = Buffer.from(JSON.stringify(payload));
    let offset = 0;
    while (offset < buf.length) {
      const n = writeSync(fd, buf, offset, buf.length - offset);
      if (n <= 0) throw new Error("Short write publishing lock " + path);
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
}

function reclaimable(info, staleMs) {
  return info.complete && Date.now() - info.at > staleMs && probeProcessLiveness(info.pid) === "dead";
}

/** Serialize stale-lock reclamation. An incomplete or unreadable lock remains occupied. */
function tryReclaimDeadLock(lockPath, observed, staleMs) {
  const guard = lockPath + ".reclaim";
  const token = randomBytes(12).toString("hex");
  try {
    writeExclusiveTokenFile(guard, { pid: process.pid, token, at: Date.now() });
  } catch { return false; }
  try {
    const current = readLockInfo(lockPath);
    if (!current.exists) return true;
    if (current.token !== observed.token || current.pid !== observed.pid || !reclaimable(current, staleMs)) return false;
    unlinkSync(lockPath);
    return true;
  } catch { return false; }
  finally {
    try { if (readLockInfo(guard).token === token) unlinkSync(guard); } catch {}
  }
}

/** Synchronous critical section. Callers never wait on RPC or acquire another lock here. */
export function withLock(lockPath, fn, { timeoutMs = 10000, staleMs = 30000, createDir = true } = {}) {
  if (createDir) ensureDir(dirname(lockPath));
  const token = randomBytes(12).toString("hex");
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      writeExclusiveTokenFile(lockPath, { pid: process.pid, token, at: Date.now() });
      break;
    } catch (error) {
      if (!createDir && error.code === "ENOENT") return null;
      if (!["EEXIST", "EPERM", "EISDIR", "EACCES"].includes(error.code)) throw error;
      const info = readLockInfo(lockPath);
      const dead = reclaimable(info, staleMs);
      if (dead && tryReclaimDeadLock(lockPath, info, staleMs)) continue;
      if (performance.now() >= deadline) {
        const guard = lockPath + ".reclaim";
        const blocker = dead && readLockInfo(guard).exists ? guard + " (recovery of " + lockPath + ")" : lockPath;
        throw new Error("Timed out waiting for lock " + blocker);
      }
      Atomics.wait(SLEEPER, 0, 0, 25);
    }
  }

  try {
    return fn();
  } finally {
    try { if (readLockInfo(lockPath).token === token) unlinkSync(lockPath); } catch {}
  }
}

/**
 * Asynchronous cross-process lock using non-blocking waits so long-lived RPC operations
 * (such as per-thread `adopt` / `release` / `delete` serialization) do not stall the event loop.
 */
export async function withAsyncLock(lockPath, fn, { timeoutMs = 30000, staleMs = 60000, createDir = true, signal = null } = {}) {
  if (createDir) ensureDir(dirname(lockPath));
  const token = randomBytes(12).toString("hex");
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error("Request cancelled"), { code: "ABORT_ERR" });
    try {
      writeExclusiveTokenFile(lockPath, { pid: process.pid, token, at: Date.now() });
      break;
    } catch (error) {
      if (!createDir && error.code === "ENOENT") return null;
      if (!["EEXIST", "EPERM", "EISDIR", "EACCES"].includes(error.code)) throw error;
      const info = readLockInfo(lockPath);
      const dead = reclaimable(info, staleMs);
      if (dead && tryReclaimDeadLock(lockPath, info, staleMs)) continue;
      const left = deadline - performance.now();
      if (left <= 0) {
        const guard = lockPath + ".reclaim";
        const blocker = dead && readLockInfo(guard).exists ? guard + " (recovery of " + lockPath + ")" : lockPath;
        throw new Error("Timed out waiting for lock " + blocker);
      }
      await delay(Math.max(1, Math.min(25, left)), undefined, signal ? { signal } : undefined);
    }
  }

  try {
    return await fn();
  } finally {
    try { if (readLockInfo(lockPath).token === token) unlinkSync(lockPath); } catch {}
  }
}

export function createJob(root, meta) {
  const canonRoot = canonicalPath(root);
  const paths = jobPaths(meta.id);
  ensureDir(paths.dir);
  const record = {
    ...meta,
    threadId: normalizeThreadId(meta.threadId),
    forkedFromThreadId: normalizeThreadId(meta.forkedFromThreadId),
    parentPid: meta.parentPid ?? process.pid,
    queuedUptimeSec: uptime(),
    bootId: currentBootId(),
    status: "queued",
    workspace: canonRoot,
    createdAt: meta.createdAt || new Date().toISOString(),
  };
  writeJson(paths.meta, record);
  return paths;
}

export function readJob(id, { workspace = null } = {}) {
  if (!JOB_ID_RE.test(String(id))) return null;
  const job = readJson(jobPaths(id).meta, null);
  if (!job) return null;
  if (workspace && (!job.workspace || canonicalPath(job.workspace) !== canonicalPath(workspace))) return null;
  return job;
}

/** O(1) lookup by globally unique job ID; explicit `workspace` enforces strict workspace ownership. */
export function findJobById(id, { workspace = null } = {}) {
  assertJobId(id);
  return readJob(id, { workspace });
}

export function updateJob(id, patch, { from = null, timeoutMs } = {}) {
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) return null;
  return withLock(paths.lock, () => {
    const cur = readJson(paths.meta, null);
    if (!cur) return null;
    if (from && !from.includes(cur.status)) return null;
    const p = typeof patch === "function" ? patch(cur) : patch;
    if (!p) return null;
    const next = { ...cur, ...p, updatedAt: new Date().toISOString() };
    writeJson(paths.meta, next, { createDir: false });
    return next;
  }, { timeoutMs, createDir: false });
}

/** queued -> running for exactly one owner, recording initial heartbeat atomically. */
export function claimJob(id, owner) {
  return updateJob(id, (cur) => {
    if (cur.cancelRequested || cancelRequested(id)) return null;
    beat(id, owner.nonce);
    return { status: "running", startedAt: new Date().toISOString(), owner };
  }, { from: ["queued"] });
}

/** Record a newly created or forked Codex thread ID early while the job is still running. */
export function recordJobThread(id, ownerNonce, threadId) {
  const tid = normalizeThreadId(threadId);
  if (!tid) return null;
  return updateJob(id, (cur) => {
    if (!cur.owner || cur.owner.nonce !== ownerNonce) return null;
    if (cur.threadId === tid) return null;
    return { threadId: tid };
  }, { from: ["running", "stalled"] });
}

/** Close a queued job immediately when spawning failed or shutdown arrived before start. */
export function failQueuedJob(id, summary, { cancelled = false } = {}) {
  return updateJob(id, (cur) => {
    const status = cancelled || cur.cancelRequested || cancelRequested(id) ? "cancelled" : "failed";
    return { status, endedAt: new Date().toISOString(), summary, terminationNote: summary };
  }, { from: ["queued"] });
}

/**
 * Called by WaitServer when an attached worker process exits while meta.json is still
 * non-terminal. Closes the job immediately inside meta.lock without waiting for STALE_MS.
 */
export function markWorkerExited(id, { code = null, signal = null, reason = null } = {}) {
  return updateJob(id, (cur) => {
    const wasStarted = cur.status !== "queued";
    const isCancelled = Boolean(cur.cancelRequested || cancelRequested(id));
    const detail = reason
      || (signal ? `worker exited on signal ${signal}` : code != null ? `worker exited with code ${code}` : "worker exited unexpectedly");
    return {
      status: isCancelled ? "cancelled" : "failed",
      endedAt: new Date().toISOString(),
      treeKillUnconfirmed: wasStarted ? true : Boolean(cur.treeKillUnconfirmed),
      terminationNote: "Worker exited before publishing a result.",
      summary: isCancelled
        ? `cancelled; ${detail}`
        : `the worker process running this job ended without recording a result (${detail})`,
    };
  }, { from: ["queued", "running", "stalled"], timeoutMs: 75 });
}

/**
 * Publish one immutable result reference and terminal state under meta.lock.
 * Only the owning worker can publish an output.
 */
export function finishJob(id, ownerNonce, patch, { stagedOutputPath = null } = {}) {
  const paths = jobPaths(id);
  let committed = null;
  let discardUnpublished = false;
  try {
    committed = withLock(paths.lock, () => {
      const { exists, data: cur } = readJsonStrict(paths.meta);
      discardUnpublished = Boolean(stagedOutputPath && stagedOutputPath === paths.stagedOut(ownerNonce) &&
        (!exists || cur?.outputFile !== basename(stagedOutputPath)));
      if (!cur || !["running", "stalled"].includes(cur.status)) return null;
      if (!cur.owner || cur.owner.nonce !== ownerNonce) return null;
      const p = typeof patch === "function" ? patch(cur) : patch;
      if (!p) return null;
      const nowIso = new Date().toISOString();
      const coercedStatus = (cur.cancelRequested || cancelRequested(id)) ? "cancelled" : p.status;
      if (!TERMINAL.has(coercedStatus)) {
        throw new Error(`finishJob requires a terminal status, got "${coercedStatus}"`);
      }
      if (stagedOutputPath && (stagedOutputPath !== paths.stagedOut(ownerNonce) || !existsSync(stagedOutputPath))) {
        throw new Error("Invalid or missing immutable job output");
      }
      const next = {
        ...cur,
        ...p,
        threadId: normalizeThreadId(p.threadId !== undefined ? p.threadId : cur.threadId),
        status: coercedStatus,
        ...(stagedOutputPath ? { outputFile: basename(stagedOutputPath) } : {}),
        ...(coercedStatus === "cancelled" && p.status === "done"
          ? { cancelNotice: "The run was cancelled before its result was committed.\n\nPartial answer:\n\n" }
          : coercedStatus === "cancelled" && p.turnStopReason === "timeout"
            ? { cancelNotice: "The task was cancelled after the Codex turn timed out.\n\n" } : {}),
        stalledAt: undefined,
        endedAt: p.endedAt || nowIso,
        updatedAt: nowIso,
      };
      delete next.stalledAt;
      writeJson(paths.meta, next, { createDir: false });
      return next;
    }, { createDir: false });
  } finally {
    if (!committed && discardUnpublished) {
      try { unlinkSync(stagedOutputPath); } catch {}
    }
  }
  return committed;
}

export function jobOutputPath(job) {
  const paths = jobPaths(job.id);
  if (job.outputFile == null) return paths.out;
  if (job.outputFile !== basename(paths.stagedOut(job.owner?.nonce))) throw new Error("Invalid job output reference");
  return join(paths.dir, job.outputFile);
}

export function beat(id, ownerNonce = readJob(id)?.owner?.nonce) {
  if (!ownerNonce) return;
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) return;
  try {
    writeJson(paths.heartbeat, {
      version: 1, ownerNonce, uptimeSec: uptime(), bootId: currentBootId(), at: new Date().toISOString(),
    }, { createDir: false });
  } catch {}
}

function heartbeatFor(job, now = uptime()) {
  const record = readJson(jobPaths(job.id).heartbeat);
  const boot = currentBootId();
  const valid = record?.version === 1 && record.ownerNonce === job.owner?.nonce &&
    Number.isFinite(record.uptimeSec) && record.uptimeSec >= 0;
  const bootChanged = Boolean(boot && [job.bootId, valid && record.bootId].some((id) => id && id !== boot));
  const age = valid && !bootChanged && now >= record.uptimeSec ? (now - record.uptimeSec) * 1000 : Infinity;
  return { age, bootChanged, record: valid ? record : null };
}

export function heartbeatAge(id, now = uptime()) {
  const job = readJob(id);
  return job ? heartbeatFor(job, now).age : Infinity;
}

export async function recordOwnerStartId(id, owner) {
  const startId = await readProcessStartId(owner.pid);
  if (!startId) return;
  updateJob(id, (cur) => cur.owner?.nonce === owner.nonce && !cur.owner.startId
    ? { owner: { ...cur.owner, startId } } : null, { from: ["running", "stalled"] });
}

export function cancelRequested(id) {
  return existsSync(jobPaths(id).cancel);
}

function exitedPatch(cur, summary) {
  return {
    status: cur.cancelRequested || cancelRequested(cur.id) ? "cancelled" : "failed",
    endedAt: new Date().toISOString(),
    stalledAt: null,
    treeKillUnconfirmed: cur.status !== "queued",
    summary,
    terminationNote: summary,
  };
}

export function requestCancel(id, { liveOwner = false, force = false } = {}) {
  const paths = jobPaths(id);
  const result = updateJob(id, (cur) => {
    if (force && (cur.status !== "stalled" || heartbeatFor(cur).age <= STALE_MS)) {
      throw new Error("Force requires a stalled job whose heartbeat has not recovered.");
    }
    if (TERMINAL.has(cur.status)) return null;
    const now = new Date().toISOString();
    writeFileSync(paths.cancel, now, { encoding: "utf8", mode: 0o600 });
    if (force) {
      const summary = "Manually force-closed locally; Codex process cleanup unconfirmed.";
      return { status: "cancelled", endedAt: now, forcedClose: true, treeKillUnconfirmed: true, summary, terminationNote: summary };
    }
    if (cur.status === "queued") return { status: "cancelled", endedAt: now, summary: "cancelled before it started", terminationNote: "Cancelled before it started." };
    if (!liveOwner && probeProcessLiveness(cur.owner?.pid) === "dead") {
      return exitedPatch(cur, "Cancelled after worker exit; Codex process cleanup unconfirmed.");
    }
    return { cancelRequested: true, cancelRequestedAt: cur.cancelRequestedAt || now };
  });
  if (force && result?.forcedClose) appendLog(id, result.summary);
  return result;
}

function queuedExpired(job, nowUptime) {
  if (Number.isFinite(job.queuedUptimeSec) && nowUptime >= job.queuedUptimeSec) {
    return (nowUptime - job.queuedUptimeSec) * 1000 > STALE_MS;
  }
  const createdMs = Date.parse(job.createdAt);
  return Number.isFinite(createdMs) && Date.now() - createdMs > STALE_MS;
}

/** Fresh running jobs stay lock-free. Dead-owner decisions recheck the committed owner and heartbeat. */
export function reconcile(job, { nowUptime = uptime(), liveOwner = false, ownerExited = false, mismatch = null } = {}) {
  if (!isActive(job)) return job;
  if (!mismatch && job.owner?.startId) {
    const cached = identityChecks.get(job.id + ":" + job.owner.nonce);
    if (cached?.identity && cached.identity !== job.owner.startId) {
      mismatch = { nonce: job.owner.nonce, startId: job.owner.startId, heartbeat: cached.heartbeat };
    }
  }
  if (job.status === "running" && !ownerExited && !mismatch && heartbeatFor(job, nowUptime).age <= STALE_MS) return job;
  if (job.status === "queued" && !ownerExited && (!currentBootId() || !job.bootId || currentBootId() === job.bootId) &&
      (liveOwner || !queuedExpired(job, nowUptime))) return job;
  const updated = updateJob(job.id, (cur) => {
    const hb = heartbeatFor(cur, nowUptime);
    if (hb.bootChanged) return exitedPatch(cur, "System reboot confirmed.");
    if (ownerExited) return exitedPatch(cur, "Worker exited before publishing a result.");
    if (cur.status === "queued") {
      if (!liveOwner && queuedExpired(cur, nowUptime)) return exitedPatch(cur, "The job never started.");
      return null;
    }
    if (hb.age <= STALE_MS) return cur.status === "stalled" ? { status: "running", stalledAt: null } : null;
    const identityMismatch = mismatch && mismatch.nonce === cur.owner?.nonce &&
      mismatch.startId === cur.owner?.startId && mismatch.heartbeat === hb.record?.uptimeSec;
    if (identityMismatch || (!liveOwner && probeProcessLiveness(cur.owner?.pid) === "dead")) {
      return exitedPatch(cur, "Worker exited; Codex process cleanup unconfirmed.");
    }
    return cur.status === "running" ? { status: "stalled", stalledAt: new Date().toISOString() } : null;
  }, { from: [...ACTIVE], timeoutMs: 500 });
  return updated || readJob(job.id);
}

const identityChecks = new Map();

export async function reconcileJobAsync(job, options = {}) {
  await loadBootId();
  const current = reconcile(job, options);
  const owner = current?.owner;
  if (current?.status !== "stalled" || !owner?.startId || options.liveOwner ||
      probeProcessLiveness(owner.pid) !== "alive") return current;

  const key = current.id + ":" + owner.nonce;
  let check = identityChecks.get(key);
  if (!check || performance.now() - check.at > HEARTBEAT_MS && check.done) {
    check = { at: performance.now(), done: false, heartbeat: heartbeatFor(current).record?.uptimeSec };
    check.promise = readProcessStartId(owner.pid).then((identity) => {
      check.identity = identity;
      return identity;
    }).finally(() => {
      check.done = true;
      const expiry = setTimeout(() => { if (identityChecks.get(key) === check) identityChecks.delete(key); }, HEARTBEAT_MS);
      expiry.unref?.();
    });
    identityChecks.set(key, check);
  }
  const heartbeat = check.heartbeat;
  const startId = await check.promise;
  const mismatch = startId && startId !== owner.startId ? {
    nonce: owner.nonce, startId: owner.startId, heartbeat,
  } : null;
  return reconcile(readJob(current.id), { ...options, mismatch });
}

export function appendLog(id, line) {
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) return;
  try { appendFileSync(paths.log, `[${new Date().toISOString()}] ${line}\n`, { encoding: "utf8", mode: 0o600 }); } catch {}
}

/** Write ledger acknowledgement only if the job directory still exists (never recreates purged jobs). */
export function writeJobLedgerAck(id, opId) {
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) return false;
  try {
    writeJson(paths.ledgerAck, { opId }, { createDir: false });
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function listAllJobs({ strict = false } = {}) {
  const base = jobsRoot();
  let ids;
  try { ids = readdirSync(base); }
  catch (error) {
    if (error.code === "ENOENT" || !strict) return [];
    throw error;
  }
  const all = [];
  for (const id of ids) {
    if (!JOB_ID_RE.test(id)) continue;
    const file = join(base, id, "meta.json");
    if (strict) {
      const { exists, data } = readJsonStrict(file);
      if (!exists) continue;
      if (data?.id !== id || typeof data.workspace !== "string" || !data.workspace ||
          (!isActive(data) && !isTerminal(data)) ||
          [data.threadId, data.forkedFromThreadId].some((value) => value != null && typeof value !== "string")) {
        throw new Error("Invalid job record " + file);
      }
      all.push(data);
    } else {
      const job = readJson(file);
      if (job) all.push(job);
    }
  }
  return all;
}

export function listJobs(root) {
  const canon = canonicalPath(root);
  return listAllJobs()
    .filter((j) => j.workspace && canonicalPath(j.workspace) === canon)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function scanActiveJobsStrict() { return listAllJobs({ strict: true }).filter(isActive); }

export function jobLedgerAcknowledged(job) {
  return !job.ledgerOp || readJson(jobPaths(job.id).ledgerAck)?.opId === job.ledgerOp.opId;
}

export function isActive(job) { return Boolean(job && ACTIVE.has(job.status)); }
export function isTerminal(job) { return Boolean(job && TERMINAL.has(job.status)); }

export function jobUpdatedIso(job) {
  return job?.updatedAt || job?.endedAt || job?.createdAt || null;
}

export function jobUpdatedMs(job) {
  const ts = Date.parse(jobUpdatedIso(job));
  return Number.isFinite(ts) ? ts : null;
}

export function compareJobsNewestFirst(a, b) {
  const ta = jobUpdatedMs(a);
  const tb = jobUpdatedMs(b);
  if (ta != null && tb != null && tb !== ta) return tb - ta;
  if (tb != null && ta == null) return 1;
  if (ta != null && tb == null) return -1;
  return String(b?.id || "").localeCompare(String(a?.id || ""));
}

/**
 * True when a terminal (or non-transfer) job belongs to the tracked thread entry's lifecycle:
 *   - `transfer` jobs are ALWAYS standalone (independent lifecycle);
 *   - for `kind === "adopted"` entries, only jobs explicitly recorded in `entry.jobIds`
 *     belong to the thread so historical pre-adopt orphans remain standalone;
 *   - for plugin-created entries, any non-transfer job with matching `threadId` belongs to it.
 */
export function jobBelongsToTrackedEntry(job, entry) {
  if (!job || !entry || job.kind === "transfer") return false;
  const tid = normalizeThreadId(job.threadId);
  if (!tid || tid !== normalizeThreadId(entry.id)) return false;
  if (entry.kind === "adopted") {
    return Array.isArray(entry.jobIds) && entry.jobIds.includes(job.id);
  }
  return true;
}

/**
 * Partition every job into one of two disjoint lifecycles without extra persisted state:
 *   - `conversation`: active non-transfer jobs and terminal jobs belonging to a tracked conversation;
 *   - `standalone`: `transfer` handoffs and terminal jobs with no tracked conversation (e.g. pre-thread
 *     failures/cancellations, pre-adopt orphans, or unattached residuals).
 * Accepts either a tracked `conversations` map (preferred, enforces `adopted` `jobIds` ownership)
 * or a `Set` of tracked conversation UUIDs.
 */
export function jobCategory(job, tracked = null) {
  if (!job || job.kind === "transfer") return "standalone";
  if (isActive(job)) return "conversation";
  const tid = normalizeThreadId(job.threadId);
  if (!tid) return "standalone";
  if (tracked instanceof Set) return tracked.has(tid) ? "conversation" : "standalone";
  if (tracked && typeof tracked === "object") {
    const entry = Object.hasOwn(tracked, tid) ? tracked[tid] : null;
    return entry && jobBelongsToTrackedEntry(job, entry) ? "conversation" : "standalone";
  }
  return "conversation";
}

/**
 * Newest job of this workspace with a tracked Codex thread. When `hostSession`
 * (Antigravity conversationId) is known, only that conversation's jobs count so
 * parallel conversations never accidentally resume each other's threads.
 */
export function latestThreadJob(root, { hostSession = null, trackedMap = null, trackedIds = null, excludeJobIds = null, exclude = null } = {}) {
  const usable = listJobs(root).filter((j) => {
    if (excludeJobIds && excludeJobIds.has(j.id)) return false;
    const tid = normalizeThreadId(j.threadId);
    if (!tid) return false;
    if (trackedMap) {
      const entry = Object.hasOwn(trackedMap, tid) ? trackedMap[tid] : null;
      if (!entry) return false;
      if (!isActive(j) && !jobBelongsToTrackedEntry(j, entry)) return false;
    } else if (trackedIds && !trackedIds.has(tid)) {
      return false;
    }
    if (exclude && exclude(j)) return false;
    return true;
  });
  return (hostSession ? usable.find((j) => j.hostSession === hostSession) : usable[0]) || null;
}

/**
 * Atomically retire a verified live job directory into `<jobsRoot>/.purging/` under `meta.lock`,
 * then remove the retired directory outside the lock. Missing `meta.json` in a live job directory
 * fails closed rather than deleting an unverified directory.
 */
function retireAndPurgeJobDir({ id, workspace = null, threadId = null, requireThreadId = false }, { renameDir = renameSync, removeDir = rmSync } = {}) {
  if (!JOB_ID_RE.test(String(id || ""))) {
    return { status: "failed", error: "Invalid purge target." };
  }
  const expectedTid = requireThreadId ? normalizeThreadId(threadId) : null;
  if (requireThreadId && (!expectedTid || typeof workspace !== "string" || !workspace)) {
    return { status: "failed", error: "Invalid purge target." };
  }
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) return { status: "gone" };

  let lockRes;
  try {
    ensureDir(purgingRoot());
    lockRes = withLock(paths.lock, () => {
      const { exists, data } = readJsonStrict(paths.meta);
      if (!exists) {
        return { status: "failed", error: "Job metadata is missing; refusing to purge unverified directory." };
      }
      if (data?.id !== id) {
        return { status: "failed", error: "Job metadata ID mismatch." };
      }
      if (workspace && (!data?.workspace || canonicalPath(data.workspace) !== canonicalPath(workspace))) {
        return { status: "failed", error: "Job metadata workspace mismatch." };
      }
      if (requireThreadId && normalizeThreadId(data?.threadId) !== expectedTid) {
        return { status: "failed", error: "Job metadata no longer matches the queued purge target." };
      }
      if (isActive(data)) return { status: "deferred", reason: "job is still active" };
      if (!isTerminal(data)) return { status: "failed", error: "Job is not in a terminal state." };
      if (!jobLedgerAcknowledged(data)) return { status: "deferred", reason: "job ledger operation is not yet acknowledged" };

      const retiredDir = join(purgingRoot(), `${id}-${randomBytes(6).toString("hex")}`);
      renameDir(paths.dir, retiredDir);
      return { status: "retired", retiredDir };
    }, { createDir: false, timeoutMs: 500 });
  } catch (error) {
    if (/^Timed out waiting for lock\b/.test(error.message)) {
      return { status: "deferred", reason: "job metadata is locked" };
    }
    return { status: "failed", error: error.message };
  }

  if (lockRes == null) return { status: "gone" };
  if (lockRes.status !== "retired") return lockRes;

  try {
    removeDir(lockRes.retiredDir, { recursive: true, force: true });
  } catch (error) {
    return {
      status: "retired",
      retiredDir: lockRes.retiredDir,
      warning: `retired from live jobs; physical cleanup deferred (${error.message})`,
    };
  }
  if (existsSync(lockRes.retiredDir)) {
    return {
      status: "retired",
      retiredDir: lockRes.retiredDir,
      warning: "retired from live jobs; physical cleanup deferred (directory remained)",
    };
  }
  return { status: "purged" };
}

/**
 * Remove one exact, previously snapshotted thread job directory (`{ id, workspace, threadId }`).
 * Re-verifies job identity, workspace, thread binding, terminal status, and ledger
 * acknowledgement under `meta.lock`, atomically retires it to `.purging/`, and deletes it outside the lock.
 */
export function purgeJobDir(entry, ops) {
  return retireAndPurgeJobDir({
    id: entry?.id,
    workspace: entry?.workspace,
    threadId: entry?.threadId,
    requireThreadId: true,
  }, ops);
}

/**
 * Remove one exact terminal standalone job directory (`{ id, workspace }`).
 */
export function purgeStandaloneJobDir(target, ops) {
  const opts = typeof target === "string"
    ? { id: target }
    : { id: target?.id, workspace: target?.workspace ?? null };
  return retireAndPurgeJobDir({ ...opts, requireThreadId: false }, ops);
}

/** Sweep previously retired directories under `<jobsRoot>/.purging/` (bounded per call). */
export function sweepPurgingDirs({ limit = 64 } = {}) {
  const base = purgingRoot();
  let entries;
  try { entries = readdirSync(base); }
  catch (error) {
    if (error.code === "ENOENT") return { removed: 0, remaining: 0 };
    return { removed: 0, remaining: 0 };
  }
  const valid = entries.filter((name) => isPurgingEntryName(name));
  let removed = 0;
  let remaining = 0;
  for (let i = 0; i < valid.length; i++) {
    if (i >= limit) {
      remaining += valid.length - i;
      break;
    }
    const target = join(base, valid[i]);
    try {
      rmSync(target, { recursive: true, force: true });
      if (existsSync(target)) remaining++;
      else removed++;
    } catch {
      remaining++;
    }
  }
  return { removed, remaining };
}
