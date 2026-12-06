// Job records and atomic state machine:
//   queued -> running <-> stalled -> done | failed | cancelled
//   queued -> cancelled | failed
//
// Each job lives under <dataDir>/jobs/<workspace-key>/<job-id>/ with meta.json, spec.json,
// progress.log, immutable output.<nonce>.md, ledger.ack, heartbeat, cancel.request, and meta.lock.
// Terminal states (`done`, `failed`, `cancelled`) are strictly write-once and irreversible.
// Only the owning worker process stops its Codex child; nothing ever kills by stored PID.
import { randomBytes } from "node:crypto";
import {
  appendFileSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, rmSync, unlinkSync,
  writeFileSync, writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  canonicalPath, dataDir, ensureDir, probeProcessLiveness, normalizeThreadId,
  readJson, readJsonStrict, workspaceKey, writeJson,
} from "./paths.mjs";
import { currentBootId, loadBootId, readProcessStartId } from "./process-identity.mjs";

export const JOB_ID_RE = /^\d{8}-\d{6}-[a-z0-9]{4}$/;
export const HEARTBEAT_MS = 5000;
export const STALE_MS = 30000;

const SLEEPER = new Int32Array(new SharedArrayBuffer(4));
const ACTIVE = new Set(["queued", "running", "stalled"]);
const TERMINAL = new Set(["done", "failed", "cancelled"]);

export function jobsRoot() { return join(dataDir(), "jobs"); }
export function workspaceJobsDir(root) { return join(jobsRoot(), workspaceKey(canonicalPath(root))); }

/** Canonical workspace-scoped key for indexing jobs in memory without cross-workspace collisions. */
export function jobKey(root, id) {
  return `${workspaceKey(canonicalPath(root))}:${assertJobId(id)}`;
}

export function newJobId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
}

/** Exclusively allocate a unique job ID directory (retrying on collision). */
export function reserveJobId(root, maxAttempts = 16) {
  const base = ensureDir(workspaceJobsDir(root));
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

export function jobPaths(root, id) {
  const dir = join(workspaceJobsDir(root), assertJobId(id));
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

export function createJob(root, meta) {
  const canonRoot = canonicalPath(root);
  const paths = jobPaths(canonRoot, meta.id);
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

export function readJob(root, id) {
  if (!JOB_ID_RE.test(String(id))) return null;
  return readJson(jobPaths(root, id).meta, null);
}

/** Resolve by exact workspace, or reject an ambiguous cross-workspace ID. */
export function findJobById(id, { workspace = null } = {}) {
  assertJobId(id);
  if (workspace) return readJob(workspace, id);
  const matches = listAllJobs().filter((job) => job.id === id);
  if (matches.length > 1) throw new Error("Job " + id + " exists in multiple workspaces; specify the workspace.");
  return matches[0] || null;
}

export function updateJob(root, id, patch, { from = null, timeoutMs } = {}) {
  const paths = jobPaths(root, id);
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
export function claimJob(root, id, owner) {
  return updateJob(root, id, (cur) => {
    if (cur.cancelRequested || cancelRequested(root, id)) return null;
    beat(root, id, owner.nonce);
    return { status: "running", startedAt: new Date().toISOString(), owner };
  }, { from: ["queued"] });
}

/** Record a newly created or forked Codex thread ID early while the job is still running. */
export function recordJobThread(root, id, ownerNonce, threadId) {
  const tid = normalizeThreadId(threadId);
  if (!tid) return null;
  return updateJob(root, id, (cur) => {
    if (!cur.owner || cur.owner.nonce !== ownerNonce) return null;
    if (cur.threadId === tid) return null;
    return { threadId: tid };
  }, { from: ["running", "stalled"] });
}

/** Close a queued job immediately when spawning failed or shutdown arrived before start. */
export function failQueuedJob(root, id, summary, { cancelled = false } = {}) {
  return updateJob(root, id, (cur) => {
    const status = cancelled || cur.cancelRequested || cancelRequested(root, id) ? "cancelled" : "failed";
    return { status, endedAt: new Date().toISOString(), summary, terminationNote: summary };
  }, { from: ["queued"] });
}

/**
 * Called by WaitServer when an attached worker process exits while meta.json is still
 * non-terminal. Closes the job immediately inside meta.lock without waiting for STALE_MS.
 */
export function markWorkerExited(root, id, { code = null, signal = null, reason = null } = {}) {
  return updateJob(root, id, (cur) => {
    const wasStarted = cur.status !== "queued";
    const isCancelled = Boolean(cur.cancelRequested || cancelRequested(root, id));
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
export function finishJob(root, id, ownerNonce, patch, { stagedOutputPath = null } = {}) {
  const paths = jobPaths(root, id);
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
      const coercedStatus = (cur.cancelRequested || cancelRequested(root, id)) ? "cancelled" : p.status;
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

export function jobOutputPath(root, job) {
  const paths = jobPaths(root, job.id);
  if (job.outputFile == null) return paths.out;
  if (job.outputFile !== basename(paths.stagedOut(job.owner?.nonce))) throw new Error("Invalid job output reference");
  return join(paths.dir, job.outputFile);
}

export function beat(root, id, ownerNonce = readJob(root, id)?.owner?.nonce) {
  if (!ownerNonce) return;
  const paths = jobPaths(root, id);
  if (!existsSync(paths.dir)) return;
  try {
    writeJson(paths.heartbeat, {
      version: 1, ownerNonce, uptimeSec: uptime(), bootId: currentBootId(), at: new Date().toISOString(),
    }, { createDir: false });
  } catch {}
}

function heartbeatFor(root, job, now = uptime()) {
  const record = readJson(jobPaths(root, job.id).heartbeat);
  const boot = currentBootId();
  const valid = record?.version === 1 && record.ownerNonce === job.owner?.nonce &&
    Number.isFinite(record.uptimeSec) && record.uptimeSec >= 0;
  const bootChanged = Boolean(boot && [job.bootId, valid && record.bootId].some((id) => id && id !== boot));
  const age = valid && !bootChanged && now >= record.uptimeSec ? (now - record.uptimeSec) * 1000 : Infinity;
  return { age, bootChanged, record: valid ? record : null };
}

export function heartbeatAge(root, id, now = uptime()) {
  const job = readJob(root, id);
  return job ? heartbeatFor(root, job, now).age : Infinity;
}

export async function recordOwnerStartId(root, id, owner) {
  const startId = await readProcessStartId(owner.pid);
  if (!startId) return;
  updateJob(root, id, (cur) => cur.owner?.nonce === owner.nonce && !cur.owner.startId
    ? { owner: { ...cur.owner, startId } } : null, { from: ["running", "stalled"] });
}

export function cancelRequested(root, id) {
  return existsSync(jobPaths(root, id).cancel);
}

function exitedPatch(root, cur, summary) {
  return {
    status: cur.cancelRequested || cancelRequested(root, cur.id) ? "cancelled" : "failed",
    endedAt: new Date().toISOString(),
    stalledAt: null,
    treeKillUnconfirmed: cur.status !== "queued",
    summary,
    terminationNote: summary,
  };
}

export function requestCancel(root, id, { liveOwner = false, force = false } = {}) {
  const paths = jobPaths(root, id);
  const result = updateJob(root, id, (cur) => {
    if (force && (cur.status !== "stalled" || heartbeatFor(root, cur).age <= STALE_MS)) {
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
      return exitedPatch(root, cur, "Cancelled after worker exit; Codex process cleanup unconfirmed.");
    }
    return { cancelRequested: true, cancelRequestedAt: cur.cancelRequestedAt || now };
  });
  if (force && result?.forcedClose) appendLog(root, id, result.summary);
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
export function reconcile(root, job, { nowUptime = uptime(), liveOwner = false, ownerExited = false, mismatch = null } = {}) {
  if (!isActive(job)) return job;
  if (!mismatch && job.owner?.startId) {
    const cached = identityChecks.get(jobKey(root, job.id) + ":" + job.owner.nonce);
    if (cached?.identity && cached.identity !== job.owner.startId) {
      mismatch = { nonce: job.owner.nonce, startId: job.owner.startId, heartbeat: cached.heartbeat };
    }
  }
  if (job.status === "running" && !ownerExited && !mismatch && heartbeatFor(root, job, nowUptime).age <= STALE_MS) return job;
  if (job.status === "queued" && !ownerExited && (!currentBootId() || !job.bootId || currentBootId() === job.bootId) &&
      (liveOwner || !queuedExpired(job, nowUptime))) return job;
  const updated = updateJob(root, job.id, (cur) => {
    const hb = heartbeatFor(root, cur, nowUptime);
    if (hb.bootChanged) return exitedPatch(root, cur, "System reboot confirmed.");
    if (ownerExited) return exitedPatch(root, cur, "Worker exited before publishing a result.");
    if (cur.status === "queued") {
      if (!liveOwner && queuedExpired(cur, nowUptime)) return exitedPatch(root, cur, "The job never started.");
      return null;
    }
    if (hb.age <= STALE_MS) return cur.status === "stalled" ? { status: "running", stalledAt: null } : null;
    const identityMismatch = mismatch && mismatch.nonce === cur.owner?.nonce &&
      mismatch.startId === cur.owner?.startId && mismatch.heartbeat === hb.record?.uptimeSec;
    if (identityMismatch || (!liveOwner && probeProcessLiveness(cur.owner?.pid) === "dead")) {
      return exitedPatch(root, cur, "Worker exited; Codex process cleanup unconfirmed.");
    }
    return cur.status === "running" ? { status: "stalled", stalledAt: new Date().toISOString() } : null;
  }, { from: [...ACTIVE], timeoutMs: 500 });
  return updated || readJob(root, job.id);
}

const identityChecks = new Map();

export async function reconcileJobAsync(root, job, options = {}) {
  await loadBootId();
  const current = reconcile(root, job, options);
  const owner = current?.owner;
  if (current?.status !== "stalled" || !owner?.startId || options.liveOwner ||
      probeProcessLiveness(owner.pid) !== "alive") return current;

  const key = jobKey(root, current.id) + ":" + owner.nonce;
  let check = identityChecks.get(key);
  if (!check || performance.now() - check.at > HEARTBEAT_MS && check.done) {
    check = { at: performance.now(), done: false, heartbeat: heartbeatFor(root, current).record?.uptimeSec };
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
  return reconcile(root, readJob(root, current.id), { ...options, mismatch });
}

export function appendLog(root, id, line) {
  const paths = jobPaths(root, id);
  if (!existsSync(paths.dir)) return;
  try { appendFileSync(paths.log, `[${new Date().toISOString()}] ${line}\n`, { encoding: "utf8", mode: 0o600 }); } catch {}
}

/** Write ledger acknowledgement only if the job directory still exists (never recreates purged jobs). */
export function writeJobLedgerAck(root, id, opId) {
  const paths = jobPaths(root, id);
  if (!existsSync(paths.dir)) return false;
  try {
    writeJson(paths.ledgerAck, { opId }, { createDir: false });
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function listJobs(root) {
  const dir = workspaceJobsDir(root);
  if (!existsSync(dir)) return [];
  const jobs = [];
  for (const id of readdirSync(dir)) {
    if (!JOB_ID_RE.test(id)) continue;
    const m = readJson(join(dir, id, "meta.json"), null);
    if (m) jobs.push(m);
  }
  return jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function listAllJobs({ strict = false } = {}) {
  const base = jobsRoot();
  let workspaces;
  try { workspaces = readdirSync(base); }
  catch (error) {
    if (error.code === "ENOENT" || !strict) return [];
    throw error;
  }
  const all = [];
  for (const ws of workspaces) {
    let ids = [];
    try { ids = readdirSync(join(base, ws)); } catch (error) {
      if (strict && error.code !== "ENOENT") throw error;
      continue;
    }
    for (const id of ids) {
      if (!JOB_ID_RE.test(id)) continue;
      const file = join(base, ws, id, "meta.json");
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
  }
  return all;
}

export function scanActiveJobsStrict() { return listAllJobs({ strict: true }).filter(isActive); }

export function jobLedgerAcknowledged(job) {
  return !job.ledgerOp || readJson(jobPaths(job.workspace, job.id).ledgerAck)?.opId === job.ledgerOp.opId;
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
 * Partition every job into one of two disjoint lifecycles without extra persisted state:
 *   - `thread`: active non-transfer jobs and terminal jobs belonging to a tracked thread;
 *   - `standalone`: `transfer` handoffs and terminal jobs with no tracked thread (e.g. pre-thread
 *     failures/cancellations or unattached residuals).
 */
export function jobCategory(job, trackedSet = null) {
  if (!job || job.kind === "transfer") return "standalone";
  if (isActive(job)) return "thread";
  const tid = normalizeThreadId(job.threadId);
  if (!tid) return "standalone";
  if (trackedSet && !trackedSet.has(tid)) return "standalone";
  return "thread";
}

/**
 * Newest job of this workspace with a Codex thread. When `hostSession`
 * (Antigravity conversationId) is known, only that conversation's jobs count so
 * parallel conversations never accidentally resume each other's threads.
 */
export function latestThreadJob(root, { hostSession = null, exclude = null } = {}) {
  const usable = listJobs(root).filter((j) => j.threadId && (!exclude || !exclude(j)));
  return (hostSession ? usable.find((j) => j.hostSession === hostSession) : usable[0]) || null;
}

/**
 * Remove one exact, previously snapshotted job directory (`{ workspace, id, threadId }`).
 * Re-verifies job identity, thread binding, terminal status, and ledger acknowledgement
 * before deleting, and never re-scans by thread UUID.
 */
export function purgeJobDir(entry) {
  const workspace = entry?.workspace;
  const id = entry?.id;
  const threadId = normalizeThreadId(entry?.threadId);
  if (typeof workspace !== "string" || !workspace || !JOB_ID_RE.test(String(id || "")) || !threadId) {
    return { status: "failed", error: "Invalid purge target." };
  }
  const paths = jobPaths(workspace, id);
  if (!existsSync(paths.dir)) return { status: "gone" };
  try {
    const res = withLock(paths.lock, () => {
      const { exists, data } = readJsonStrict(paths.meta);
      if (exists) {
        if (data?.id !== id || normalizeThreadId(data?.threadId) !== threadId) {
          return { status: "failed", error: "Job metadata no longer matches the queued purge target." };
        }
        if (isActive(data)) return { status: "deferred", reason: "job is still active" };
        if (!isTerminal(data)) return { status: "failed", error: "Job is not in a terminal state." };
        if (!jobLedgerAcknowledged(data)) return { status: "deferred", reason: "job ledger operation is not yet acknowledged" };
      }
      rmSync(paths.dir, { recursive: true, force: true });
      if (existsSync(paths.dir)) return { status: "failed", error: "Job directory remained after removal." };
      return { status: "purged" };
    }, { createDir: false, timeoutMs: 500 });
    return res ?? { status: "gone" };
  } catch (error) {
    if (/^Timed out waiting for lock\b/.test(error.message)) {
      return { status: "deferred", reason: "job metadata is locked" };
    }
    return { status: "failed", error: error.message };
  }
}

/**
 * Remove one exact terminal standalone job directory (`workspace`, `id`).
 * Re-verifies job identity, terminal status, and ledger acknowledgement before deleting.
 */
export function purgeStandaloneJobDir(workspace, id) {
  if (typeof workspace !== "string" || !workspace || !JOB_ID_RE.test(String(id || ""))) {
    return { status: "failed", error: "Invalid job purge target." };
  }
  const paths = jobPaths(workspace, id);
  if (!existsSync(paths.dir)) return { status: "gone" };
  try {
    const res = withLock(paths.lock, () => {
      const { exists, data } = readJsonStrict(paths.meta);
      if (exists) {
        if (data?.id !== id) return { status: "failed", error: "Job metadata ID mismatch." };
        if (isActive(data)) return { status: "deferred", reason: "job is still active" };
        if (!isTerminal(data)) return { status: "failed", error: "Job is not in a terminal state." };
        if (!jobLedgerAcknowledged(data)) return { status: "deferred", reason: "job ledger operation is not yet acknowledged" };
      }
      rmSync(paths.dir, { recursive: true, force: true });
      if (existsSync(paths.dir)) return { status: "failed", error: "Job directory remained after removal." };
      return { status: "purged" };
    }, { createDir: false, timeoutMs: 500 });
    return res ?? { status: "gone" };
  } catch (error) {
    if (/^Timed out waiting for lock\b/.test(error.message)) {
      return { status: "deferred", reason: "job metadata is locked" };
    }
    return { status: "failed", error: error.message };
  }
}
