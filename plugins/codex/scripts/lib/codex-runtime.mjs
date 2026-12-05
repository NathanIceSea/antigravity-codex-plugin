// Codex runtime management:
//   - Binary discovery, version/fingerprint, doctor diagnostics
//   - Sandbox readiness check & probe cache (tied to Codex binary fingerprint)
//   - Warm per-generation ControlPlane app-server (in-flight refcount, dual-partition
//     thread listing with cursor validation, thread/read verification, cascade-aware delete)
//   - Hermetic per-job execution (`runCodexTurn`) with single absolute deadline,
//     separate `stopRequested` vs `interruptSent`, strict side-effect retry boundary,
//     explicit `-32001` overload handling, and strict sandbox/MCP verification.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { evaluateApproval } from "./access.mjs";
import { MAX_TIMEOUT_SEC } from "./args.mjs";
import { CodexRpcClient, RpcError, codexCommand } from "./codex-rpc.mjs";
import { cacheIsFresh, normalizeModelEntry, readModelCache, writeModelCache } from "./models.mjs";
import {
  IS_WIN, findOnPath, isFullyAbsolute, isRegularFile, normalizeThreadId, readState, writeState,
} from "./paths.mjs";

export const MIN_CODEX_VERSION = "0.150.0";
export const MIN_ATTEMPT_SEC = 20;
export { MAX_TIMEOUT_SEC };
const CONTROL_IDLE_MS = 60000;
const INTERRUPT_GRACE_MS = 4000;
const CLOSE_GRACE_MS = 2500;
const OVERLOAD_CODE = -32001;

const ALL_SOURCE_KINDS = [
  "cli", "vscode", "exec", "appServer",
  "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
];

export function findCodex() {
  const env = process.env.CODEX_BIN;
  if (env) {
    const abs = resolvePath(env);
    if (isRegularFile(abs)) return abs;
  }
  const appData = process.env.APPDATA && isFullyAbsolute(process.env.APPDATA, { win: true })
    ? process.env.APPDATA : join(homedir(), "AppData", "Roaming");
  const localApp = process.env.LOCALAPPDATA && isFullyAbsolute(process.env.LOCALAPPDATA, { win: true })
    ? process.env.LOCALAPPDATA : join(homedir(), "AppData", "Local");
  const candidates = IS_WIN
    ? [
        join(appData, "npm", "codex.cmd"),
        join(appData, "npm", "codex.exe"),
        join(localApp, "codex", "bin", "codex.exe"),
      ]
    : [
        join(homedir(), ".local", "bin", "codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        "/usr/bin/codex",
      ];
  for (const c of candidates) if (isRegularFile(c)) return c;
  return findOnPath("codex");
}

export function codexSync(exe, args, opts = {}) {
  const [cmd, argv] = codexCommand(exe, args);
  return spawnSync(cmd, argv, { windowsHide: true, encoding: "utf8", ...opts });
}

export function codexVersion(exe, { timeoutMs = 15000 } = {}) {
  const r = codexSync(exe, ["--version"], { timeout: timeoutMs });
  if (r.error || r.status !== 0) return null;
  const m = /(\d+\.\d+\.\d+)/.exec(String(r.stdout || ""));
  return m ? m[1] : null;
}

export function compareSemver(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function codexFingerprint(exe) {
  try {
    const st = statSync(exe);
    return `${st.size}|${Math.round(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

export function codexDoctorJson(exe, { timeoutMs = 30000 } = {}) {
  const r = codexSync(exe, ["doctor", "--json"], { timeout: timeoutMs });
  if (r.error || r.status !== 0) {
    return { ok: false, error: (r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 300), data: null };
  }
  try {
    return { ok: true, error: null, data: JSON.parse(String(r.stdout || "")) };
  } catch {
    return { ok: false, error: "codex doctor --json printed unrecognized output", data: null, raw: String(r.stdout || "") };
  }
}

export function sandboxStatus(exe = null, { windowsReadiness = null } = {}) {
  if (IS_WIN && ["notConfigured", "updateRequired"].includes(windowsReadiness)) {
    return { available: false, method: "app-server", detail: "windowsSandbox/readiness: " + windowsReadiness };
  }
  const st = readState().sandbox;
  const sameBuild = !exe || !st?.fingerprint || st.fingerprint === codexFingerprint(exe);
  if (st && typeof st.available === "boolean" && sameBuild) {
    return { available: st.available, method: "probe", detail: st.detail || st.checkedAt };
  }
  if (process.env.AGY_CODEX_SANDBOX === "0") return { available: false, method: "env", detail: "AGY_CODEX_SANDBOX=0" };
  if (process.env.AGY_CODEX_SANDBOX === "1") return { available: true, method: "env", detail: "AGY_CODEX_SANDBOX=1" };
  if (IS_WIN) {
    if (windowsReadiness === "ready") return { available: true, method: "app-server", detail: "windowsSandbox/readiness: ready" };
    const build = Number(String(release()).split(".")[2] || 0);
    return { available: build >= 26100, method: "heuristic", detail: `Windows build ${build}` };
  }
  if (process.platform === "darwin") {
    return { available: existsSync("/usr/bin/sandbox-exec"), method: "heuristic", detail: "macOS sandbox-exec" };
  }
  const inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  return { available: !inContainer, method: "heuristic", detail: inContainer ? "container detected" : "Linux Landlock/sandbox assumed" };
}

export function saveSandboxProbe(available, detail, exe = null) {
  const state = readState();
  state.sandbox = { available: Boolean(available), detail, checkedAt: new Date().toISOString(), fingerprint: exe ? codexFingerprint(exe) : null };
  writeState(state);
}

// ---------------------------------------------------------------------------
// Warm Control-Plane Client (per-generation lifecycle + in-flight refcount)
// ---------------------------------------------------------------------------

function normalizeThreadRecord(t, forcedArchived = null) {
  if (!t || typeof t.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t.id)) return null;
  const id = normalizeThreadId(t.id);
  if (!id) return null;
  const updatedAtMs = typeof t.updatedAt === "number"
    ? (t.updatedAt < 1e12 ? t.updatedAt * 1000 : t.updatedAt)
    : (t.updatedAt ? Date.parse(t.updatedAt) : null);
  const parentFromSource = t.source?.subAgent?.thread_spawn?.parent_thread_id
    || t.source?.subAgent?.threadSpawn?.parentThreadId
    || null;
  return {
    id,
    name: t.name || null,
    preview: t.preview || "",
    cwd: t.cwd || null,
    model: t.model || null,
    effort: t.reasoningEffort || null,
    archived: forcedArchived !== null ? Boolean(forcedArchived) : Boolean(t.archived),
    parentThreadId: normalizeThreadId(t.parentThreadId || parentFromSource),
    forkedFromId: normalizeThreadId(t.forkedFromId),
    attachedToThreadId: normalizeThreadId(t.attachedToThreadId),
    source: t.source || null,
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
    status: t.status || null,
  };
}

function isNotFoundThreadError(err, id) {
  if (!(err instanceof RpcError) || ![-32600, -32004].includes(err.code)) return false;
  const message = String(err.message || "").trim().toLowerCase();
  return ["thread not loaded: ", "thread not found: ", "no rollout found for thread id "]
    .some((prefix) => message === prefix + id);
}

function ensureRequestActive(signal) {
  if (signal?.aborted) throw Object.assign(new Error("Request cancelled"), { code: "ABORT_ERR" });
}

function waitForStartup(starting, signal) {
  if (!signal) return starting;
  ensureRequestActive(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      try { ensureRequestActive(signal); } catch (error) { reject(error); }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    starting.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export class ControlPlane {
  constructor({ idleMs = CONTROL_IDLE_MS } = {}) {
    this.idleMs = idleMs;
    /** Current generation: `{ exe, client, starting, inFlight, closing } | null` */
    this.gen = null;
    this.idleTimer = null;
    this.disposed = false;
    this.retiring = new Set();
    this.closingPromise = null;
  }

  _clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _scheduleIdle(gen) {
    this._clearIdle();
    if (!this.idleMs || this.idleMs <= 0) return;
    if (this.disposed || this.gen !== gen || gen.closing || gen.inFlight > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.gen === gen && gen.inFlight === 0 && !gen.closing) {
        this._retireGen(gen)?.catch(() => {});
      }
    }, this.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  _retireGen(gen, { force = false } = {}) {
    if (!gen) return;
    if (gen.closePromise) return gen.closePromise;
    if (this.gen === gen) {
      this._clearIdle();
      this.gen = null;
    }
    this.retiring.add(gen);
    if (!force && gen.inFlight > 0) return;
    gen.closing = true;
    gen.closePromise ??= gen.client.close({ graceMs: 1500 }).finally(() => this.retiring.delete(gen));
    return gen.closePromise;
  }

  async _acquire(exe, signal) {
    ensureRequestActive(signal);
    if (this.disposed) throw new Error("ControlPlane is closed");
    if (this.gen && this.gen.exe === exe && !this.gen.closing && !this.gen.client.closed) {
      const gen = this.gen;
      gen.inFlight++;
      this._clearIdle();
      try {
        await waitForStartup(gen.starting, signal);
        if (gen.closing || this.disposed || gen.client.closed) {
          throw new Error("ControlPlane closed during startup");
        }
        return gen;
      } catch (err) {
        this._release(gen);
        throw err;
      }
    }

    // Retire any mismatched or dead generation without blocking/self-deadlocking on the new one.
    this._retireGen(this.gen)?.catch(() => {});

    const client = new CodexRpcClient(exe, { cwd: process.cwd() });
    const gen = { exe, client, starting: null, inFlight: 1, closing: false };
    this.gen = gen;
    gen.starting = client.start({ timeoutMs: 30000 }).catch(async (err) => {
      try { await this._retireGen(gen, { force: true }); } catch {}
      throw err;
    });

    try {
      await waitForStartup(gen.starting, signal);
      if (gen.closing || this.disposed || client.closed) {
        try { await client.close({ graceMs: 500 }); } catch {}
        throw new Error("ControlPlane closed during startup");
      }
      return gen;
    } catch (err) {
      this._release(gen);
      throw err;
    }
  }

  _release(gen) {
    if (!gen) return;
    gen.inFlight = Math.max(0, gen.inFlight - 1);
    if (this.gen === gen && !gen.closing && !this.disposed && gen.inFlight === 0) {
      this._scheduleIdle(gen);
    } else if (this.retiring.has(gen) && gen.inFlight === 0) {
      this._retireGen(gen)?.catch(() => {});
    }
  }

  async _withClient(exe, fn, signal) {
    const gen = await this._acquire(exe, signal);
    try {
      return await fn(gen.client);
    } finally {
      this._release(gen);
    }
  }

  close() {
    if (this.closingPromise) return this.closingPromise;
    this.disposed = true;
    this._clearIdle();
    const generations = [...this.retiring, this.gen].filter(Boolean);
    this.closingPromise = Promise.allSettled(generations.map((gen) => this._retireGen(gen, { force: true })));
    return this.closingPromise;
  }

  async readAccount(exe, { timeoutMs = 20000, signal } = {}) {
    try {
      return await this._withClient(exe, async (c) => {
        const res = await c.request("account/read", {}, { timeoutMs, signal });
        return { ok: true, account: res?.account || null, requiresOpenaiAuth: Boolean(res?.requiresOpenaiAuth), error: null };
      }, signal);
    } catch (e) {
      if (e?.code === "ABORT_ERR") throw e;
      return { ok: false, account: null, requiresOpenaiAuth: true, error: e.message };
    }
  }

  async readConfig(exe, cwd, { timeoutMs = 20000, signal } = {}) {
    try {
      return await this._withClient(exe, async (c) => {
        const res = await c.request("config/read", { cwd: cwd || process.cwd(), includeLayers: false }, { timeoutMs, signal });
        return { ok: true, config: res?.config || {}, error: null };
      }, signal);
    } catch (e) {
      return { ok: false, config: {}, error: e.message };
    }
  }

  async windowsSandboxReadiness(exe, { timeoutMs = 15000, signal } = {}) {
    if (!IS_WIN) return { ok: true, status: null, error: null };
    try {
      return await this._withClient(exe, async (c) => {
        const res = await c.request("windowsSandbox/readiness", undefined, { timeoutMs, signal });
        return { ok: true, status: res?.status || null, error: null };
      }, signal);
    } catch (e) {
      return { ok: false, status: null, error: e.message };
    }
  }

  async probeSandbox(exe, cwd, command, { signal } = {}) {
    try {
      // Omit outputBytesCap: Codex's Windows sandbox explicitly rejects custom outputBytesCap on command/exec.
      return await this._withClient(exe, (client) => client.request("command/exec", {
        cwd, command, timeoutMs: 8000,
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      }, { timeoutMs: 10000, signal }), signal);
    } catch (error) {
      if (error?.code === "ABORT_ERR") throw error;
      return { exitCode: null, error: error.message };
    }
  }

  async listModels(exe, { force = false, timeoutMs = 20000, totalTimeoutMs = 45000, signal } = {}) {
    const fp = codexFingerprint(exe);
    const cache = readModelCache();
    if (!force && cacheIsFresh(cache, fp)) {
      return { models: cache.models, state: "cached", live: false, cached: true, stale: false, error: null };
    }
    const fallback = (state, error) => (cache?.models?.length
      ? { models: cache.models, state, live: false, cached: true, stale: true, error }
      : { models: [], state, live: false, cached: false, stale: false, error });
    try {
      const deadline = performance.now() + totalTimeoutMs;
      return await this._withClient(exe, async (c) => {
        const all = [];
        const seenCursors = new Set();
        let cursor = null;
        let pages = 0;
        do {
          const left = deadline - performance.now();
          if (left <= 0) return fallback("failed", "codex model/list exceeded total timeout");
          const res = await c.request("model/list", { cursor, limit: 100, includeHidden: false }, { timeoutMs: Math.min(timeoutMs, left), signal });
          if (!res || !Array.isArray(res.data)) {
            return fallback("unrecognized", "codex model/list returned an unrecognized response shape");
          }
          for (const raw of res.data) {
            const m = normalizeModelEntry(raw);
            if (m) all.push(m);
          }
          cursor = res.nextCursor || null;
          if (cursor) {
            if (seenCursors.has(cursor)) return fallback("unrecognized", "codex model/list returned a duplicate pagination cursor");
            seenCursors.add(cursor);
          }
          pages++;
        } while (cursor && pages < 20);
        if (!all.length) return fallback("unrecognized", "codex model/list returned no models");
        writeModelCache({ fingerprint: fp, fetchedAt: new Date().toISOString(), models: all });
        return { models: all, state: "ok", live: true, cached: false, stale: false, error: null };
      }, signal);
    } catch (e) {
      return fallback("failed", e.message);
    }
  }

  /**
   * Paginate `thread/list` with a whole-call deadline and duplicate-cursor rejection.
   * When `archived === "all"` (default), queries BOTH `archived: false` and `archived: true`
   * partitions with `modelProviders: []` and full `sourceKinds` (falling back if an older
   * Codex rejects newer `sourceKinds`), tagging each entry's `archived` status explicitly.
   */
  async listThreads(exe, { cwd = null, archived = "all", timeoutMs = 20000, totalTimeoutMs = 45000, maxPages = 50, signal } = {}) {
    const partitions = archived === "all" ? [false, true] : [archived];
    const deadline = performance.now() + totalTimeoutMs;
    try {
      ensureRequestActive(signal);
      return await this._withClient(exe, async (c) => {
        const map = new Map();
        const threads = [];
        let allComplete = true;
        let sourceCoverageComplete = true;

        for (const partArchived of partitions) {
          let cursor = null;
          let pages = 0;
          let partComplete = false;
          let useSourceKinds = true;
          const seenCursors = new Set();

          while (pages < maxPages) {
            const left = deadline - performance.now();
            if (left <= 0) {
              return {
                ok: false, complete: false, sourceCoverageComplete: false, map: new Map(), threads: [],
                reason: "timeout", detail: "thread/list exceeded total timeout",
              };
            }
            const params = { cursor, limit: 100, modelProviders: [] };
            if (cwd) params.cwd = cwd;
            if (partArchived !== null) params.archived = partArchived;
            if (useSourceKinds) params.sourceKinds = ALL_SOURCE_KINDS;

            let res;
            try {
              res = await c.request("thread/list", params, { timeoutMs: Math.min(timeoutMs, left), signal });
            } catch (err) {
              if (useSourceKinds && cursor === null && err instanceof RpcError && err.code === -32602) {
                useSourceKinds = false;
                sourceCoverageComplete = false;
                continue;
              }
              throw err;
            }
            if (!res || !Array.isArray(res.data)) {
              return {
                ok: false, complete: false, sourceCoverageComplete: false, map: new Map(), threads: [],
                reason: "unrecognized", detail: "thread/list returned an unrecognized payload",
              };
            }
            for (const t of res.data) {
              const norm = normalizeThreadRecord(t, partArchived === null ? null : partArchived);
              if (!norm) throw new Error("thread/list contains an invalid thread record");
              const prev = map.get(norm.id);
              if (!prev) {
                map.set(norm.id, norm);
                threads.push(norm);
              } else if (norm.archived && !prev.archived) {
                // Keep active partition priority if seen in both, preserving parent/fork metadata.
                if (!prev.parentThreadId && norm.parentThreadId) prev.parentThreadId = norm.parentThreadId;
                if (!prev.forkedFromId && norm.forkedFromId) prev.forkedFromId = norm.forkedFromId;
              }
            }
            pages++;
            if (res.nextCursor === null) {
              partComplete = true;
              break;
            }
            if (typeof res.nextCursor !== "string" || !res.nextCursor) {
              return {
                ok: false, complete: false, sourceCoverageComplete: false, map: new Map(), threads: [],
                reason: "unrecognized", detail: "thread/list returned an invalid nextCursor",
              };
            }
            if (seenCursors.has(res.nextCursor)) {
              return {
                ok: false, complete: false, sourceCoverageComplete: false, map: new Map(), threads: [],
                reason: "unrecognized", detail: "thread/list returned a duplicate pagination cursor",
              };
            }
            seenCursors.add(res.nextCursor);
            cursor = res.nextCursor;
          }
          if (!partComplete) allComplete = false;
        }
        return { ok: true, complete: allComplete, sourceCoverageComplete, map, threads, reason: null, detail: null };
      }, signal);
    } catch (e) {
      return {
        ok: false, complete: false, sourceCoverageComplete: false, map: new Map(), threads: [],
        reason: "failed", detail: e.message,
      };
    }
  }

  /**
   * Read an individual thread by ID (`thread/read`), covering both active and archived
   * threads across providers. Returns `{ state: "exists" | "not_found" | "unknown", thread, error }`.
   */
  async readThread(exe, threadId, { timeoutMs = 15000, signal } = {}) {
    const tid = normalizeThreadId(threadId);
    if (!tid) return { state: "unknown", thread: null, error: "invalid thread id" };
    try {
      return await this._withClient(exe, async (c) => {
        const res = await c.request("thread/read", { threadId: tid, includeTurns: false }, { timeoutMs, signal });
        const raw = res?.thread || res;
        const norm = normalizeThreadRecord(raw);
        if (norm?.id !== tid) return { state: "unknown", thread: null, error: "thread/read returned an unrecognized payload" };
        return { state: "exists", thread: norm, error: null };
      }, signal);
    } catch (e) {
      if (isNotFoundThreadError(e, tid)) {
        return { state: "not_found", thread: null, error: e.message };
      }
      return { state: "unknown", thread: null, error: e.message };
    }
  }

  async deleteThread(exe, threadId, { timeoutMs = 20000 } = {}) {
    const tid = normalizeThreadId(threadId);
    try {
      await this._withClient(exe, (client) => client.request("thread/delete", { threadId: tid }, { timeoutMs }));
      return { ok: true, outcome: "deleted" };
    } catch (error) {
      return { ok: false, outcome: isNotFoundThreadError(error, tid) ? "not_found" : "unknown", error: error.message };
    }
  }

}

// ---------------------------------------------------------------------------
// Hermetic Per-Job Turn Execution
// ---------------------------------------------------------------------------

function isTransientStartupError(err) {
  if (err?.code === OVERLOAD_CODE) return true;
  const msg = String(err?.message ?? err ?? "");
  return /ECONNRESET|broken pipe|temporarily unavailable|initialized by another/i.test(msg);
}

/**
 * Read back Codex's effective parsed config inside the actual worker app-server before
 * starting any thread or turn. Fails closed if an external MCP server remained enabled
 * in a restricted level (`read` or `write`).
 */
async function verifyEffectiveConfig(client, cwd, verification, { timeoutMs = 15000 } = {}) {
  if (!verification?.requireNoEnabledMcp) return;
  const res = await client.request("config/read", { cwd, includeLayers: false }, { timeoutMs });
  const cfg = res?.config;
  if (!cfg || typeof cfg !== "object") {
    throw new Error("Could not verify effective Codex config before starting turn (config/read returned an empty payload).");
  }
  const servers = cfg.mcp_servers && typeof cfg.mcp_servers === "object" ? cfg.mcp_servers : {};
  const stillEnabled = Object.entries(servers)
    .filter(([, srv]) => srv && typeof srv === "object" && srv.enabled !== false)
    .map(([name]) => name);
  if (stillEnabled.length) {
    throw new Error(
      `Refusing to start restricted Codex run: external MCP server(s) remained enabled (${stillEnabled.join(", ")}).`,
    );
  }
}

async function abortableSleep(ms, { shouldStop = null, deadlineMs = null } = {}) {
  const end = Math.min(performance.now() + ms, deadlineMs ?? Infinity);
  while (performance.now() < end) {
    if (shouldStop?.()) return false;
    const step = Math.min(100, Math.max(1, end - performance.now()));
    await new Promise((r) => setTimeout(r, step));
  }
  return !shouldStop?.() && (deadlineMs == null || performance.now() < deadlineMs);
}

async function runCodexTurnOnce(exe, opts, hooks = {}) {
  const {
    cwd,
    codexConfig,
    model = null,
    effort = null,
    threadId = null,
    forkFromThreadId = null,
    threadName = null,
    prompt,
    outputSchema = null,
    nativeReview = null,
    ephemeral = false,
    deadline = null,
    timeoutSec = null,
  } = opts;

  const deadlineMs = deadline ?? (timeoutSec ? performance.now() + Math.min(timeoutSec, MAX_TIMEOUT_SEC) * 1000 : null);
  const client = new CodexRpcClient(exe, {
    cwd,
    cliOverrides: codexConfig.cliOverrides || [],
  });
  const denied = [];
  const toolEvents = [];
  let activeThreadId = normalizeThreadId(threadId);
  let activeTurnId = null;
  let actualModel = null;
  let threadEffort = null;
  let reroutedModel = null;
  let reviewText = null;
  let observedStart = null;
  const bufferedEvents = [];
  let streamedText = "";
  let finalMessages = [];
  let turnStatus = null;
  let turnError = null;
  let lastErrorCode = null;
  let lastErrorIsRpc = false;
  let lastFailedMethod = null;
  let sideEffectSubmitted = false;
  let turnStarted = false;
  let timedOut = false;
  let cancelled = false;
  let stopRequested = false;
  let interruptSent = false;
  let phase = "pre_submit"; // "pre_submit" | "submitting" | "running" | "closing"
  let graceTimer = null;

  client.setServerRequestHandler((method, params) => {
    if (stopRequested || phase === "closing") {
      if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
      if (method === "item/tool/requestUserInput") return { answers: {} };
      if (method === "mcpServer/elicitation/request") return { action: "decline", content: null };
      return { decision: "decline" };
    }
    const decision = evaluateApproval(method, params, codexConfig.guard);
    if (decision.denied) {
      denied.push(decision.denied);
      hooks.onEvent?.({ kind: "denied", ...decision.denied });
    } else {
      hooks.onEvent?.({ kind: "approved", method, command: params?.command || params?.grantRoot || "" });
    }
    return decision.response;
  });

  let resolveTurn;
  const turnDone = new Promise((r) => { resolveTurn = r; });

  const maybeSendInterrupt = () => {
    if (!stopRequested || interruptSent) return;
    const turnId = activeTurnId || observedStart;
    if (!activeThreadId || !turnId || client.closed) return;
    interruptSent = true;
    client.request("turn/interrupt", { threadId: activeThreadId, turnId }, { timeoutMs: INTERRUPT_GRACE_MS })
      .catch(() => {});
  };

  const triggerStop = (kind) => {
    if (kind === "cancel") cancelled = true;
    else if (kind === "timeout") timedOut = true;
    if (stopRequested) return;
    stopRequested = true;
    if (phase === "pre_submit") {
      // Nothing submitted yet: abort any pending startup/config/thread RPC immediately.
      client.close({ graceMs: 1000 }).catch(() => {});
      resolveTurn();
      return;
    }
    maybeSendInterrupt();
    if (!graceTimer) {
      graceTimer = setTimeout(() => resolveTurn(), INTERRUPT_GRACE_MS);
      if (graceTimer.unref) graceTimer.unref();
    }
  };

  const handleTurnEvent = (method, params) => {
    if (method === "turn/started") {
      turnStarted = true;
      hooks.onEvent?.({ kind: "turn_started", turnId: activeTurnId });
    } else if (method === "model/rerouted" && typeof params.toModel === "string") {
      reroutedModel = params.toModel;
    } else if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      streamedText += params.delta;
    } else if (method === "item/started" && params.item) {
      const it = params.item;
      if (it.type === "commandExecution" || it.type === "fileChange" || it.type === "mcpToolCall" || it.type === "webSearch") {
        toolEvents.push({ type: it.type, status: "started", id: it.id });
        const detail = it.command || it.query || it.tool || it.type;
        hooks.onEvent?.({ kind: "item", state: "started", type: it.type, detail: String(detail).slice(0, 140) });
      }
    } else if (method === "item/completed" && params.item) {
      const it = params.item;
      if (nativeReview && it.type === "exitedReviewMode" && typeof it.review === "string") {
        reviewText = it.review;
      } else if (it.type === "agentMessage") {
        const text = typeof it.text === "string"
          ? it.text
          : Array.isArray(it.content)
            ? it.content.map((c) => c?.text || "").join("")
            : "";
        if (text) finalMessages.push(text);
      } else if (it.type === "commandExecution" || it.type === "fileChange" || it.type === "mcpToolCall" || it.type === "webSearch") {
        toolEvents.push({ type: it.type, status: it.status || "completed", id: it.id });
        hooks.onEvent?.({ kind: "item", state: it.status || "completed", type: it.type, detail: String(it.command || it.query || it.tool || it.type).slice(0, 140) });
      }
    } else if (method === "turn/completed") {
      const turn = params.turn || {};
      if (!turn.status) return;
      turnStatus = turn.status;
      turnError = turn.error?.message || (typeof turn.error === "string" ? turn.error : null);
      if (!finalMessages.length && Array.isArray(turn.items)) {
        for (const it of turn.items) {
          if (nativeReview && it?.type === "exitedReviewMode" && typeof it.review === "string") reviewText ??= it.review;
          if (it?.type === "agentMessage" && typeof it.text === "string" && it.text) finalMessages.push(it.text);
        }
      }
      hooks.onEvent?.({ kind: "turn_completed", status: turnStatus });
      resolveTurn();
    } else if (method === "error") {
      const msg = params.error?.message || params.message || "codex app-server error";
      hooks.onEvent?.({ kind: "error", message: msg });
      if (params.willRetry !== true) {
        turnStatus = "failed";
        turnError = msg;
        resolveTurn();
      }
    }
  };

  client.onNotification((method, params) => {
    if (phase !== "submitting" && phase !== "running") return;
    if (normalizeThreadId(params.threadId) !== activeThreadId) return;
    const turnId = params.turnId || params.turn?.id;
    if (typeof turnId !== "string" || !turnId) {
      if (method === "error" && activeTurnId) handleTurnEvent(method, params);
      return;
    }
    if (activeTurnId) {
      if (turnId === activeTurnId) handleTurnEvent(method, params);
    } else {
      // Hold early events until the start response identifies the actual turn.
      if (bufferedEvents.length < 512 || method === "turn/completed") bufferedEvents.push({ method, params, turnId });
      if (method === "turn/started") {
        observedStart ??= turnId;
        maybeSendInterrupt();
      }
    }
  });

  const stepTimeout = (capMs) => {
    if (deadlineMs == null) return capMs;
    const left = deadlineMs - performance.now();
    if (left <= 0) {
      triggerStop("timeout");
      return 0;
    }
    return Math.max(1, Math.min(capMs, left));
  };

  let backstop = null;
  let poller = null;
  let unregisterStop = null;
  try {
    // Phase 0: install cancellation & absolute deadline watchers BEFORE spawning Codex.
    if (hooks.shouldStop?.()) {
      cancelled = true;
      return {
        threadId: activeThreadId, actualModel, text: "", status: "cancelled", error: null,
        errorCode: null, errorIsRpc: false, failedMethod: null, sideEffectSubmitted: false,
        denied, toolEvents, turnStarted: false, timedOut: false, cancelled: true,
        mainExited: true, treeConfirmed: true, stderr: "",
      };
    }
    if (deadlineMs != null) {
      const left = deadlineMs - performance.now();
      if (left <= 0) {
        timedOut = true;
        return {
          threadId: activeThreadId, actualModel, text: "", status: "timed_out", error: "deadline expired before startup",
          errorCode: null, errorIsRpc: false, failedMethod: null, sideEffectSubmitted: false,
          denied, toolEvents, turnStarted: false, timedOut: true, cancelled: false,
          mainExited: true, treeConfirmed: true, stderr: "",
        };
      }
      backstop = setTimeout(() => triggerStop("timeout"), left);
      if (backstop.unref) backstop.unref();
    }
    if (hooks.registerStopTrigger) {
      unregisterStop = hooks.registerStopTrigger(() => triggerStop("cancel"));
    }
    if (hooks.shouldStop) {
      poller = setInterval(() => {
        if (!cancelled && hooks.shouldStop()) triggerStop("cancel");
      }, 250);
      if (poller.unref) poller.unref();
    }

    const startCap = stepTimeout(30000);
    if (stopRequested || startCap === 0) throw new Error(cancelled ? "cancelled before startup" : "timed out before startup");
    lastFailedMethod = "initialize";
    await client.start({ timeoutMs: startCap });

    // 0. Verify effective parsed config inside this exact app-server before opening any thread/turn.
    const cfgCap = stepTimeout(15000);
    if (stopRequested || cfgCap === 0) throw new Error(cancelled ? "cancelled before config check" : "timed out before config check");
    lastFailedMethod = "config/read";
    await verifyEffectiveConfig(client, cwd, codexConfig.verification, { timeoutMs: cfgCap });

    // 1. Open, resume, or fork thread
    const threadCap = stepTimeout(30000);
    if (stopRequested || threadCap === 0) throw new Error(cancelled ? "cancelled before thread open" : "timed out before thread open");
    const baseThreadParams = {
      ...codexConfig.threadParams,
      ...(model ? { model } : {}),
      ...(ephemeral ? { ephemeral: true } : { ephemeral: false }),
    };
    let threadRes;
    if (forkFromThreadId) {
      lastFailedMethod = "thread/fork";
      sideEffectSubmitted = true;
      threadRes = await client.request("thread/fork", { ...baseThreadParams, threadId: forkFromThreadId }, { timeoutMs: threadCap });
    } else if (threadId) {
      lastFailedMethod = "thread/resume";
      sideEffectSubmitted = true;
      threadRes = await client.request("thread/resume", { ...baseThreadParams, threadId }, { timeoutMs: threadCap });
    } else {
      lastFailedMethod = "thread/start";
      sideEffectSubmitted = true;
      threadRes = await client.request("thread/start", baseThreadParams, { timeoutMs: threadCap });
    }

    // Strict fail-closed verification: require `sandbox.type` to be present AND match expected level.
    if (codexConfig.verification?.expectedSandboxType) {
      const actualSandboxType = threadRes?.sandbox?.type || null;
      if (actualSandboxType !== codexConfig.verification.expectedSandboxType) {
        throw new Error(
          `Refusing to start turn: Codex activated sandbox "${actualSandboxType || "missing"}" instead of expected "${codexConfig.verification.expectedSandboxType}". ` +
          `Check Codex's OS sandbox configuration with \`/codex setup --probe\`.`,
        );
      }
    }
    const threadObj = threadRes?.thread || threadRes;
    if (threadObj?.id) activeThreadId = normalizeThreadId(threadObj.id);
    actualModel = threadRes?.model || null;
    threadEffort = threadRes?.reasoningEffort || null;
    if (!activeThreadId) throw new Error("codex app-server did not return a thread id");
    hooks.onEvent?.({ kind: "thread", threadId: activeThreadId, model: actualModel });

    // 2. Assign human-readable title on newly created / forked threads (best-effort)
    if (threadName && (!threadId || forkFromThreadId) && !stopRequested) {
      const nameCap = stepTimeout(10000);
      if (nameCap > 0) {
        try {
          await client.request("thread/name/set", { threadId: activeThreadId, name: threadName }, { timeoutMs: nameCap });
        } catch {}
      }
    }

    // 3. Submit turn (preserving pending RPC through interrupt grace, retrying explicit -32001 on same thread)
    const submitTurn = async () => {
      const method = nativeReview ? "review/start" : "turn/start";
      const params = nativeReview
        ? { threadId: activeThreadId, delivery: "inline", target: nativeReview }
        : {
            threadId: activeThreadId,
            ...codexConfig.turnParams,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(outputSchema ? { outputSchema } : {}),
            input: [{ type: "text", text: prompt }],
          };
      // Keep the RPC pending entry alive across any interrupt grace window instead of cutting
      // it off right at deadlineMs so late turn.id responses can still trigger turn/interrupt.
      const submitTimeoutMs = 60000;

      for (let overloadAttempt = 0; overloadAttempt <= 1; overloadAttempt++) {
        if (stopRequested || (deadlineMs != null && performance.now() >= deadlineMs)) {
          if (deadlineMs != null && performance.now() >= deadlineMs) triggerStop("timeout");
          return false;
        }
        phase = "submitting";
        lastFailedMethod = method;
        sideEffectSubmitted = true;

        const submitPromise = client.request(method, params, { timeoutMs: submitTimeoutMs });
        let submitResult = null;
        let submitError = null;
        const outcome = await Promise.race([
          submitPromise.then((res) => ({ kind: "res", res }), (err) => ({ kind: "err", err })),
          turnDone.then(() => ({ kind: "done" })),
          client._closePromise.then(() => ({ kind: "closed" })),
        ]);

        if (outcome.kind === "err") {
          submitError = outcome.err;
          // Explicit server overload rejection (-32001): retry ONCE on the SAME thread without duplicating thread/start.
          if (
            overloadAttempt === 0 &&
            submitError instanceof RpcError &&
            submitError.code === OVERLOAD_CODE &&
            !turnStarted && !observedStart &&
            toolEvents.length === 0 &&
            !stopRequested
          ) {
            hooks.onEvent?.({ kind: "retry", attempt: 1, reason: `server overloaded (${OVERLOAD_CODE}); retrying ${method} on same thread` });
            const canContinue = await abortableSleep(1500, { shouldStop: () => stopRequested || Boolean(hooks.shouldStop?.()), deadlineMs });
            if (canContinue) { bufferedEvents.length = 0; continue; }
            triggerStop(hooks.shouldStop?.() ? "cancel" : "timeout");
            return false;
          }
          throw submitError;
        }
        if (outcome.kind === "res") {
          submitResult = outcome.res;
          activeTurnId = submitResult?.turn?.id;
          if (typeof activeTurnId !== "string" || !activeTurnId) throw new Error("Codex did not return a turn ID");
          phase = "running";
          for (const event of bufferedEvents.splice(0)) {
            if (event.turnId === activeTurnId) handleTurnEvent(event.method, event.params);
          }
          maybeSendInterrupt();
          return true;
        }
        // Grace timer or client close fired while submitPromise was still in flight; suppress unhandled rejection.
        submitPromise.catch(() => {});
        return false;
      }
      return false;
    };

    if (!stopRequested) {
      const submitted = await submitTurn();
      if (submitted) {
        await Promise.race([turnDone, client._closePromise]);
      }
    }
  } catch (err) {
    lastErrorIsRpc = err instanceof RpcError;
    lastErrorCode = err instanceof RpcError ? err.code : null;
    if (!turnError) turnError = err.message;
    if (!turnStatus) turnStatus = cancelled ? "interrupted" : "failed";
  } finally {
    phase = "closing";
    if (graceTimer) clearTimeout(graceTimer);
    if (backstop) clearTimeout(backstop);
    if (poller) clearInterval(poller);
    if (unregisterStop) try { unregisterStop(); } catch {}
  }

  const closeRes = await client.close({ graceMs: CLOSE_GRACE_MS });
  if (nativeReview && turnStatus === "completed" && !reviewText?.trim()) {
    turnStatus = "failed";
    turnError = "Codex completed native review without an exitedReviewMode review result.";
  }
  const text = (nativeReview ? reviewText || "" : finalMessages.at(-1) || streamedText).trim();
  const effectiveStatus = cancelled
    ? "cancelled"
    : timedOut
      ? "timed_out"
      : turnStatus || (turnError ? "failed" : "no_result");

  return {
    threadId: activeThreadId,
    actualModel,
    threadModel: actualModel,
    threadEffort,
    reroutedModel,
    text,
    status: effectiveStatus,
    error: turnError,
    errorCode: lastErrorCode,
    errorIsRpc: lastErrorIsRpc,
    failedMethod: lastFailedMethod,
    sideEffectSubmitted,
    denied,
    toolEvents,
    turnStarted,
    timedOut,
    cancelled,
    mainExited: closeRes.mainExited,
    treeConfirmed: closeRes.treeConfirmed,
    processExit: closeRes.processExit,
    stderr: client.stderr,
  };
}

/**
 * Execute one Codex turn with strict bounded retries:
 * - Never retries after work started, succeeded, cancelled, timed out, or after an
 *   ambiguous transport drop on a side-effecting request (`thread/start`, `thread/fork`,
 *   `turn/start`, `review/start`).
 * - Retries transient pre-side-effect startup failures or explicit `-32001` overload rejections.
 */
export async function runCodexTurn(exe, opts, hooks = {}, { retries = 1, delays = [1500] } = {}) {
  const deadlineMs = opts.deadline ?? (opts.timeoutSec ? performance.now() + Math.min(opts.timeoutSec, MAX_TIMEOUT_SEC) * 1000 : null);
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (hooks.shouldStop?.()) {
      return last ? { ...last, cancelled: true, status: "cancelled" } : {
        threadId: normalizeThreadId(opts.threadId), actualModel: opts.model || null, text: "", status: "cancelled",
        error: null, errorCode: null, errorIsRpc: false, failedMethod: null, sideEffectSubmitted: false,
        denied: [], toolEvents: [], turnStarted: false, timedOut: false, cancelled: true,
        mainExited: true, treeConfirmed: true, stderr: "",
      };
    }
    const leftMs = deadlineMs != null ? deadlineMs - performance.now() : null;
    const minNeededMs = (attempt === 0 ? 5 : MIN_ATTEMPT_SEC) * 1000;
    if (leftMs != null && leftMs < minNeededMs) {
      if (last) break;
      return {
        threadId: normalizeThreadId(opts.threadId), actualModel: opts.model || null, text: "", status: "not_started",
        error: "no time left before --timeout deadline", errorCode: null, errorIsRpc: false, failedMethod: null,
        sideEffectSubmitted: false, denied: [], toolEvents: [], turnStarted: false,
        timedOut: true, cancelled: false, mainExited: true, treeConfirmed: true, stderr: "",
      };
    }

    last = await runCodexTurnOnce(exe, { ...opts, deadline: deadlineMs }, hooks);

    // Hard invariants: never retry once work started, succeeded, cancelled, or timed out.
    if (last.status === "completed" || last.cancelled || last.timedOut || last.turnStarted || last.toolEvents.length > 0) break;
    if (attempt === retries) break;

    const preSideEffectTransient = !last.sideEffectSubmitted && isTransientStartupError({ message: last.error, code: last.errorCode });
    if (last.sideEffectSubmitted || !preSideEffectTransient) break;

    hooks.onEvent?.({ kind: "retry", attempt: attempt + 1, reason: last.error });
    const waitMs = (delays[attempt] ?? 1500) + Math.floor(Math.random() * 250);
    const okWait = await abortableSleep(waitMs, { shouldStop: hooks.shouldStop, deadlineMs });
    if (!okWait) return hooks.shouldStop?.()
      ? { ...last, cancelled: true, status: "cancelled" }
      : { ...last, timedOut: true, status: "timed_out" };
  }
  return last;
}
