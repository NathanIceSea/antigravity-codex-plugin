// Authenticated HTTP-over-IPC streaming wait server embedded inside the MCP Server.
// Uses OS-native local IPC - Windows Named Pipe (`\\.\pipe\agy-codex-wait-...`) on Windows
// and a `0600` Unix Domain Socket on POSIX - with a 256-bit random Bearer token and
// per-instance runtime metadata (`<dataDir>/runtime/wait-server-<pid>-<nonce>.json`).
// Zero TCP ports are opened; attached workers bind lifetime to a `stdin` pipe EOF.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync, closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, rmSync, statSync, lstatSync,
} from "node:fs";
import http from "node:http";
import { basename, dirname, join } from "node:path";
import { MAX_TIMEOUT_SEC } from "./args.mjs";
import { killProcessTree } from "./codex-rpc.mjs";
import {
  assertJobId, failQueuedJob, findJobById, isTerminal, jobKey, jobPaths,
  markWorkerExited, readJob, reconcileJobAsync, requestCancel,
} from "./jobs.mjs";
import { IS_WIN, canonicalPath, dataDir, ensureDir, probeProcessLiveness, writeJson } from "./paths.mjs";
import { WORKER_SCRIPT, buildJobReceiptData, getJobReceipt } from "./service.mjs";

export const RUNTIME_DIRNAME = "runtime";
export const RUNTIME_FILE_RE = /^wait-server-(\d+)-([0-9a-f]{16})\.json$/;

const MAX_LINES = 500;
const MAX_LINE_CHARS = 4096;
const MAX_LINE_BUF = 16384;
const MAX_LOG_TAIL_BYTES = 32768;
const MAX_WAIT_CONNS = 64;
const MAX_BACKPRESSURE_BYTES = 65536;
const STALE_RUNTIME_SWEEP_MS = 60000;
const WORKER_SHUTDOWN_GRACE_MS = 12000;
const STREAM_DRAIN_FLUSH_MS = 250;
const POSIX_SUN_PATH_SAFE_BYTES = 96;

/** Parse `{ pid, nonce }` strictly from a per-instance runtime filename. */
export function parseRuntimeFilename(filePath) {
  const base = basename(String(filePath || ""));
  const m = RUNTIME_FILE_RE.exec(base);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, nonce: m[2] };
}

/**
 * Derive the ONLY allowed IPC socketPath candidate(s) directly from an explicit runtime file
 * path (never relying on the wait client inheriting `AGY_CODEX_DATA_DIR`, and checking
 * POSIX sockaddr_un UTF-8 byte length on every candidate).
 */
function privateSocketDir() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return "/tmp/agy-codex-" + uid;
}

export function verifyPrivateSocketDir(dir) {
  const stat = lstatSync(dir);
  const wrongOwner = typeof process.getuid === "function" && stat.uid !== process.getuid();
  if (!stat.isDirectory() || stat.isSymbolicLink() || wrongOwner || (stat.mode & 0o077)) {
    throw new Error("Unsafe wait socket directory: " + dir);
  }
}

export function expectedSocketPathsForRuntime(runtimePath, { win = IS_WIN } = {}) {
  const parsed = parseRuntimeFilename(runtimePath);
  if (!parsed) return [];
  const { pid, nonce } = parsed;
  if (win) {
    return [`\\\\.\\pipe\\agy-codex-wait-${pid}-${nonce}`];
  }
  const canonRuntime = canonicalPath(runtimePath);
  const runtimeDir = dirname(canonRuntime);
  const baseDir = dirname(runtimeDir);
  const rawCandidates = [
    join(baseDir, `wait-${pid}-${nonce}.sock`),
    join(privateSocketDir(), `w-${pid}-${nonce}.sock`),
  ];
  const seen = new Set();
  const valid = [];
  for (const c of rawCandidates) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    if (Buffer.byteLength(c, "utf8") <= POSIX_SUN_PATH_SAFE_BYTES) valid.push(c);
  }
  return valid;
}

function allocateSocketPath(runtimeFile) {
  const candidates = expectedSocketPathsForRuntime(runtimeFile);
  if (!candidates.length) {
    throw new Error(`Could not allocate a valid IPC socket path for runtime file: ${runtimeFile}`);
  }
  const selected = candidates[0];
  if (!IS_WIN && dirname(selected) === privateSocketDir()) {
    ensureDir(privateSocketDir());
    verifyPrivateSocketDir(privateSocketDir());
  }
  return selected;
}

function readTailLines(filePath, maxBytes = MAX_LOG_TAIL_BYTES, maxLines = 20) {
  let fd = null;
  try {
    fd = openSync(filePath, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const readLen = Math.min(st.size, maxBytes);
    const start = st.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let total = 0;
    while (total < readLen) {
      const n = readSync(fd, buf, total, readLen - total, start + total);
      if (n <= 0) break;
      total += n;
    }
    const text = buf.subarray(0, total).toString("utf8");
    const rawLines = text.split(/\r?\n/).filter(Boolean);
    // If we started mid-line, drop the potentially partial first line.
    if (start > 0 && rawLines.length > 1) rawLines.shift();
    return rawLines.slice(-maxLines).map((l) => l.replace(/^\[[^\]]+\]\s*/, "").slice(0, MAX_LINE_CHARS));
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch {} }
  }
}

function sweepStaleRuntimeFiles(runtimeDir) {
  let names = [];
  try { names = readdirSync(runtimeDir); } catch { return; }
  const now = Date.now();
  for (const name of names) {
    const full = join(runtimeDir, name);
    const parsed = parseRuntimeFilename(full);
    if (!parsed || parsed.pid === process.pid) continue;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs < STALE_RUNTIME_SWEEP_MS) continue;
      if (probeProcessLiveness(parsed.pid) !== "dead") continue;
      // Only remove the runtime file itself and sockets strictly derived from its filename (never JSON content).
      if (!IS_WIN) {
        for (const sock of expectedSocketPathsForRuntime(full)) {
          try {
            if (dirname(sock) === privateSocketDir()) verifyPrivateSocketDir(privateSocketDir());
            rmSync(sock, { force: true });
          } catch {}
        }
      }
      try { rmSync(full, { force: true }); } catch {}
    } catch {}
  }
}

export class WaitServer {
  constructor() {
    this.nonce = randomBytes(8).toString("hex");
    this.token = randomBytes(32).toString("hex");
    this.server = null;
    this.socketPath = null;
    this.runtimeDir = join(dataDir(), RUNTIME_DIRNAME);
    this.runtimeFile = join(this.runtimeDir, `wait-server-${process.pid}-${this.nonce}.json`);
    this.closing = false;
    this._closingPromise = null;
    /** Map<jobKey(root,id), { id, key, root, emitter, child, lines, exited, exitCode, exitSignal, done, exitPromise }> */
    this.tracked = new Map();
    /** Set<{ res, drain }> for active HTTP NDJSON wait streams */
    this.activeWaitStreams = new Set();
  }

  _isAuthorized(req) {
    const auth = String(req.headers.authorization || "");
    if (!auth.startsWith("Bearer ")) return false;
    const given = Buffer.from(auth.slice(7), "utf8");
    const expected = Buffer.from(this.token, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  async start() {
    if (this.closing) throw new Error("WaitServer is closing");
    if (this.server) return { socketPath: this.socketPath, runtimeFile: this.runtimeFile };
    ensureDir(dataDir());
    ensureDir(this.runtimeDir);
    sweepStaleRuntimeFiles(this.runtimeDir);

    this.socketPath = allocateSocketPath(this.runtimeFile);
    if (!IS_WIN) {
      try { rmSync(this.socketPath, { force: true }); } catch {}
    }

    this.server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => this._handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    if (!IS_WIN) {
      try { chmodSync(this.socketPath, 0o600); } catch {}
    }
    this.server.unref?.();

    writeJson(this.runtimeFile, {
      pid: process.pid,
      nonce: this.nonce,
      transport: IS_WIN ? "named-pipe" : "unix-socket",
      socketPath: this.socketPath,
      token: this.token,
      dataDir: dataDir(),
      startedAt: new Date().toISOString(),
    });
    return { socketPath: this.socketPath, runtimeFile: this.runtimeFile };
  }

  /**
   * Idempotent shutdown:
   *   1. Reject new requests and cleanly drain active NDJSON streams WITHOUT cancelling
   *      detached jobs that merely happened to be observed via this WaitServer;
   *   2. Signal all live attached workers (`requestCancel` + `child.stdin.end()`) and
   *      wait up to `workerGraceMs` (12s, covering worker interrupt + Codex tree teardown);
   *   3. Delete ONLY this instance's socket and runtime metadata file.
   */
  close({ workerGraceMs = WORKER_SHUTDOWN_GRACE_MS } = {}) {
    if (this._closingPromise) return this._closingPromise;
    this._closingPromise = this._closeInternal({ workerGraceMs });
    return this._closingPromise;
  }

  async _closeInternal({ workerGraceMs = WORKER_SHUTDOWN_GRACE_MS } = {}) {
    this.closing = true;
    const srv = this.server;
    const sock = this.socketPath;
    this.server = null;
    this.socketPath = null;

    const deadline = performance.now() + workerGraceMs;
    const live = [...this.tracked.values()].filter((entry) => !entry.exited && entry.child);
    for (const entry of live) {
      // Owner gets cancellation via EOF without holding up shutdown on a metadata lock.
      try { entry.child.stdin?.end(); } catch {}
    }
    const drain = (async () => {
      const streams = [...this.activeWaitStreams];
      for (const stream of streams) try { stream.drain(); } catch {}
      if (streams.length) await new Promise((done) => setTimeout(done, STREAM_DRAIN_FLUSH_MS));
      if (srv) {
        await new Promise((done) => {
          const timer = setTimeout(done, 1000);
          srv.close(() => { clearTimeout(timer); done(); });
          srv.closeAllConnections?.();
        });
      }
    })();
    const budget = () => Math.max(0, deadline - performance.now());
    if (live.length) {
      await new Promise((done) => {
        const timer = setTimeout(done, Math.max(0, budget() - 1500));
        Promise.all(live.map((entry) => entry.exitPromise)).then(() => { clearTimeout(timer); done(); });
      });
      await Promise.allSettled(live.filter((entry) => !entry.exited && entry.child.pid).map(async (entry) => {
        await killProcessTree(entry.child.pid, { budgetMs: budget(), child: entry.child });
        if (!entry.exited) {
          entry.child.stdout?.destroy();
          entry.child.stderr?.destroy();
          entry.child.unref();
        }
      }));
    }
    await drain;

    // 3. Remove ONLY this instance's IPC endpoint and runtime file.
    if (sock && !IS_WIN) {
      try { rmSync(sock, { force: true }); } catch {}
    }
    try { rmSync(this.runtimeFile, { force: true }); } catch {}
  }

  /**
   * Launch an attached worker process bound to this MCP Server's lifetime via a `stdin`
   * pipe EOF and wire its bounded live progress stream into `this.tracked`.
   */
  spawnAttachedWorker(root, id) {
    const canonRoot = canonicalPath(root);
    if (this.closing) {
      failQueuedJob(canonRoot, id, "cancelled during MCP server shutdown", { cancelled: true });
      return null;
    }
    const key = jobKey(canonRoot, id);
    const emitter = new EventEmitter();
    let resolveExit;
    const exitPromise = new Promise((r) => { resolveExit = r; });
    const entry = {
      id,
      key,
      root: canonRoot,
      emitter,
      child: null,
      lines: [],
      exited: false,
      exitCode: null,
      exitSignal: null,
      done: false,
      exitPromise,
    };
    this.tracked.set(key, entry);

    // Use `detached: true` WITH piped stdin (and no unref): prevents Windows libuv's
    // KILL_ON_JOB_CLOSE (and POSIX process-group kills) from hard-killing the worker before
    // it can receive stdin EOF, send `turn/interrupt`, clean up Codex, and commit `cancelled`.
    const child = spawn(process.execPath, [WORKER_SCRIPT, "--cwd", canonRoot, "--job", id, "--stream-progress", "--attached"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: true,
    });
    entry.child = child;
    child.stdin.on("error", () => {});

    let buf = "";
    const pushLine = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return;
      let text = s;
      try {
        const ev = JSON.parse(s);
        if (ev?.type === "progress" && ev.line) text = String(ev.line);
      } catch {}
      if (text.length > MAX_LINE_CHARS) text = `${text.slice(0, MAX_LINE_CHARS)}…`;
      entry.lines.push(text);
      if (entry.lines.length > MAX_LINES) entry.lines.splice(0, entry.lines.length - MAX_LINES);
      emitter.emit("progress", text);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        pushLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      if (buf.length > MAX_LINE_BUF) {
        pushLine(buf.slice(0, MAX_LINE_CHARS));
        buf = "";
      }
    });
    child.stderr.on("data", () => {});

    const finalizeEntry = () => {
      if (entry.done) return;
      entry.done = true;
      emitter.emit("done");
      setTimeout(() => { if (this.tracked.get(key) === entry) this.tracked.delete(key); }, 60000).unref?.();
    };

    child.on("error", (err) => {
      entry.exited = true;
      try { markWorkerExited(canonRoot, id, { reason: `failed to spawn attached worker: ${err.message}` }); } catch {}
      resolveExit();
      finalizeEntry();
    });

    child.on("exit", (code, signal) => {
      entry.exited = true;
      entry.exitCode = code;
      entry.exitSignal = signal;
      resolveExit();
      try {
        const cur = readJob(canonRoot, id);
        if (cur && !isTerminal(cur)) markWorkerExited(canonRoot, id, { code, signal });
      } catch {}
    });

    child.on("close", () => {
      if (buf.trim()) pushLine(buf);
      buf = "";
      entry.exited = true;
      resolveExit();
      finalizeEntry();
    });

    return child;
  }

  /**
   * Programmatic wait used by both MCP `codex_wait` and HTTP-over-IPC `wait-client.mjs`.
   * Explicit `workspace` lookups never silently fall back to a different workspace.
   */
  async waitForJob(id, { workspace = null, cancelOnAbort = false, maxWaitSec = null, signal = null, drainSignal = null, onProgress = null } = {}) {
    assertJobId(id);
    let job = findJobById(id, { workspace });
    if (!job) throw new Error("No job " + id + " found" + (workspace ? " in " + workspace : "") + ".");
    const root = job.workspace;

    const entry = this.tracked.get(jobKey(root, id));
    const isLiveOwner = () => Boolean(entry && !entry.exited);
    job = await reconcileJobAsync(root, job, { liveOwner: isLiveOwner(), ownerExited: entry?.exited === true });

    if (isTerminal(job)) {
      return getJobReceipt(root, id);
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = [];
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        for (const c of cleanup) try { c(); } catch {}
        fn();
      };

      let checking = false;
      const checkNow = async (maxWait = null) => {
        if (settled || (checking && maxWait === null)) return;
        checking = true;
        try {
          const cur = await reconcileJobAsync(root, readJob(root, id), { liveOwner: isLiveOwner(), ownerExited: entry?.exited === true });
          if (!cur || isTerminal(cur)) {
            const result = getJobReceipt(root, id, cur);
            finish(() => resolve(result));
          } else if (maxWait !== null) {
            const data = buildJobReceiptData(root, cur, { waitTimedOut: true });
            finish(() => resolve({
              job: cur, data,
              receipt: "[codex] job " + id + " is still " + cur.status + " after waiting " + maxWait + "s",
            }));
          }
        } catch (error) {
          if (!settled) finish(() => reject(error));
        } finally {
          checking = false;
        }
      };

      if (entry) {
        if (onProgress) {
          for (const l of entry.lines) onProgress(l);
          const onP = (line) => onProgress(line);
          entry.emitter.on("progress", onP);
          cleanup.push(() => entry.emitter.off("progress", onP));
        }
        const onD = () => checkNow();
        entry.emitter.on("done", onD);
        cleanup.push(() => entry.emitter.off("done", onD));
      }

      const poll = setInterval(() => checkNow(), 500);
      if (poll.unref) poll.unref();
      cleanup.push(() => clearInterval(poll));

      if (maxWaitSec != null && maxWaitSec > 0) {
        const clampedSec = Math.min(maxWaitSec, MAX_TIMEOUT_SEC);
        const timer = setTimeout(() => { void checkNow(clampedSec); }, clampedSec * 1000);
        if (timer.unref) timer.unref();
        cleanup.push(() => clearTimeout(timer));
      }

      if (drainSignal) {
        const onDrain = () => {
          // Server shutdown drain: NEVER cancel detached jobs!
          finish(() => reject(Object.assign(new Error("MCP wait server is shutting down"), { code: "SERVER_DRAIN" })));
        };
        if (drainSignal.aborted) { onDrain(); return; }
        drainSignal.addEventListener("abort", onDrain, { once: true });
        cleanup.push(() => drainSignal.removeEventListener("abort", onDrain));
      }

      if (signal) {
        const onAbort = () => {
          if (cancelOnAbort && signal.reason !== "server_shutdown") {
            try { requestCancel(root, id, { liveOwner: isLiveOwner() }); } catch {}
          }
          finish(() => reject(Object.assign(new Error("Wait aborted"), { code: "ABORT_ERR" })));
        };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup.push(() => signal.removeEventListener("abort", onAbort));
      }

      checkNow();
    });
  }

  async _handle(req, res) {
    if (this.closing) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "wait server is shutting down" }) + "\n");
      return;
    }
    if (!this._isAuthorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }) + "\n");
      return;
    }

    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "malformed request URL" }) + "\n");
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, nonce: this.nonce }) + "\n");
      return;
    }

    const m = /^\/jobs\/([^/]+)\/wait$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      let id;
      try {
        id = decodeURIComponent(m[1]);
        assertJobId(id);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid job id" }) + "\n");
        return;
      }

      const workspace = url.searchParams.get("workspace") || null;
      const cancelOnAbort = url.searchParams.get("cancelOnAbort") !== "0";
      const maxWaitRaw = url.searchParams.get("maxWaitSec");
      let maxWaitSec = null;
      if (maxWaitRaw !== null && maxWaitRaw !== "") {
        const parsed = Number(maxWaitRaw);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_SEC) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `Invalid maxWaitSec (must be 1..${MAX_TIMEOUT_SEC})` }) + "\n");
          return;
        }
        maxWaitSec = parsed;
      }

      if (this.activeWaitStreams.size >= MAX_WAIT_CONNS) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Too many concurrent wait streams" }) + "\n");
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();

      const ac = new AbortController();
      const drainAc = new AbortController();
      let completedNormally = false;
      let draining = false;

      const writeEvent = (obj, { critical = false } = {}) => {
        if (res.writableEnded || res.destroyed) return;
        if (!critical && res.writableLength > MAX_BACKPRESSURE_BYTES) return;
        try { res.write(JSON.stringify(obj) + "\n"); } catch {}
      };

      const streamRec = {
        res,
        drain: () => {
          if (draining || completedNormally) return;
          draining = true;
          drainAc.abort();
          writeEvent({ type: "error", message: "MCP wait server is shutting down" }, { critical: true });
          if (!res.writableEnded && !res.destroyed) {
            try { res.end(); } catch {}
          }
        },
      };
      this.activeWaitStreams.add(streamRec);

      res.on("close", () => {
        this.activeWaitStreams.delete(streamRec);
        if (!completedNormally && !draining && !ac.signal.aborted) {
          ac.abort("user_disconnect");
        }
      });

      try {
        const resolvedRoot = workspace ? canonicalPath(workspace) : null;
        const existingJob = findJobById(id, { workspace: resolvedRoot });
        if (existingJob && !this.tracked.has(jobKey(existingJob.workspace, id))) {
          for (const line of readTailLines(jobPaths(existingJob.workspace, id).log)) {
            writeEvent({ type: "progress", line });
          }
        }
        const result = await this.waitForJob(id, {
          workspace: resolvedRoot,
          cancelOnAbort,
          maxWaitSec,
          signal: ac.signal,
          drainSignal: drainAc.signal,
          onProgress: (line) => writeEvent({ type: "progress", line }),
        });
        completedNormally = true;
        writeEvent({
          type: "done",
          status: result.job?.status || "unknown",
          exitCode: result.job?.status === "done" ? 0 : 1,
          receipt: result.receipt,
          waitTimedOut: result.data.waitTimedOut,
        }, { critical: true });
        res.end();
      } catch (err) {
        if (err?.code === "ABORT_ERR" || err?.code === "SERVER_DRAIN") {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        completedNormally = true;
        writeEvent({ type: "error", message: err.message }, { critical: true });
        if (!res.writableEnded && !res.destroyed) res.end();
      } finally {
        this.activeWaitStreams.delete(streamRec);
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }) + "\n");
  }
}
