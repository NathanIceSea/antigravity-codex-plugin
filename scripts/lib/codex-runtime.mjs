// Codex runtime management:
//   - Binary discovery, version/fingerprint, doctor diagnostics
//   - Sandbox readiness check & probe cache (tied to Codex binary fingerprint)
//   - Warm per-generation ControlPlane app-server (in-flight refcount, dual-partition
//     thread listing with cursor validation, thread/read verification, cascade-aware delete)
//   - Hermetic per-job execution (`runCodexTurn`) with single absolute deadline,
//     separate stop reason and interrupt dispatch, strict side-effect retry boundary,
//     explicit `-32001` overload handling, and strict sandbox/MCP verification.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir, release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve as resolvePath } from "node:path";
import { evaluateApproval } from "./access.mjs";
import { isThreadId, MAX_TIMEOUT_SEC } from "./args.mjs";
import { CodexRpcClient, RpcError, codexCommand } from "./codex-rpc.mjs";
import { selectWindow } from "./history.mjs";
import { cacheIsFresh, modelSlug, normalizeModelEntry, readModelCache, validateModelEffort, writeModelCache } from "./models.mjs";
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
const MAX_TOTAL_RETRIES = 1;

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

function parseTimestampMs(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : null;
  }
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeTurnRecord(turn) {
  if (!turn || typeof turn !== "object" || typeof turn.id !== "string" || !turn.id) return null;
  const rawView = typeof turn.itemsView === "string" ? turn.itemsView : null;
  const itemsView = ["full", "summary", "notLoaded"].includes(rawView) ? rawView : "full";
  const errMsg = turn.error?.message || (typeof turn.error === "string" ? turn.error : null);
  return {
    id: turn.id,
    status: typeof turn.status === "string" ? turn.status : "unknown",
    startedAtMs: parseTimestampMs(turn.startedAt),
    completedAtMs: parseTimestampMs(turn.completedAt),
    durationMs: typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) ? turn.durationMs : null,
    error: errMsg,
    itemsView,
    items: Array.isArray(turn.items) ? turn.items : [],
  };
}

function normalizeThreadRecord(t, forcedArchived = null, { includeTurns = false } = {}) {
  if (!isThreadId(t?.id)) return null;
  const id = normalizeThreadId(t.id);
  if (!id) return null;
  const createdAtMs = parseTimestampMs(t.createdAt);
  const updatedAtMs = parseTimestampMs(t.updatedAt);
  const parentFromSource = t.source?.subAgent?.thread_spawn?.parent_thread_id
    || t.source?.subAgent?.threadSpawn?.parentThreadId
    || null;
  const out = {
    id,
    name: t.name || null,
    preview: t.preview || "",
    cwd: t.cwd || null,
    model: t.model || null,
    effort: t.reasoningEffort || null,
    archived: forcedArchived !== null ? Boolean(forcedArchived) : (typeof t.archived === "boolean" ? t.archived : null),
    ephemeral: typeof t.ephemeral === "boolean" ? t.ephemeral : null,
    parentThreadId: normalizeThreadId(t.parentThreadId || parentFromSource),
    forkedFromId: normalizeThreadId(t.forkedFromId),
    attachedToThreadId: normalizeThreadId(t.attachedToThreadId),
    source: t.source || null,
    createdAtMs,
    updatedAtMs,
    status: t.status || null,
  };
  if (includeTurns) {
    out.turns = Array.isArray(t.turns) ? t.turns.map(normalizeTurnRecord).filter(Boolean) : [];
  }
  return out;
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
   * Codex rejects `includedThreadIds` or newer `sourceKinds`), tagging each entry's `archived`
   * status explicitly.
   */
  async listThreads(exe, { cwd = null, archived = "all", includedThreadIds = null, timeoutMs = 20000, totalTimeoutMs = 45000, maxPages = 50, signal } = {}) {
    const partitions = archived === "all" ? [false, true] : [archived];
    const targetIds = Array.isArray(includedThreadIds) && includedThreadIds.length && includedThreadIds.length <= 100
      ? [...new Set(includedThreadIds.map(normalizeThreadId).filter(Boolean))]
      : null;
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
          let useIncludedIds = Boolean(targetIds);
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
            if (useIncludedIds) params.includedThreadIds = targetIds;
            if (useSourceKinds) params.sourceKinds = ALL_SOURCE_KINDS;

            let res;
            try {
              res = await c.request("thread/list", params, { timeoutMs: Math.min(timeoutMs, left), signal });
            } catch (err) {
              if (cursor === null && err instanceof RpcError && err.code === -32602) {
                if (useIncludedIds) {
                  useIncludedIds = false;
                  continue;
                }
                if (useSourceKinds) {
                  useSourceKinds = false;
                  sourceCoverageComplete = false;
                  continue;
                }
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
  async readThread(exe, threadId, { includeTurns = false, timeoutMs = 15000, signal } = {}) {
    const tid = normalizeThreadId(threadId);
    if (!tid) return { state: "unknown", thread: null, error: "invalid thread id" };
    try {
      return await this._withClient(exe, async (c) => {
        const res = await c.request("thread/read", { threadId: tid, includeTurns: Boolean(includeTurns) }, { timeoutMs, signal });
        const raw = res?.thread || res;
        const norm = normalizeThreadRecord(raw, null, { includeTurns: Boolean(includeTurns) });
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

  /**
   * Paginate `thread/turns/list` to completion with strict turn validation, deduplication,
   * optional per-page filtering/reduction, per-RPC timeout, and duplicate cursor detection.
   * Returns `{ ok, unsupported, turns, error }`.
   */
  async listThreadTurns(
    exe,
    threadId,
    {
      itemsView = "notLoaded",
      sortDirection = "asc",
      limit = 100,
      filterIds = null,
      transformTurn = null,
      timeoutMs = 20000,
      signal,
    } = {},
  ) {
    const tid = normalizeThreadId(threadId);
    if (!tid) return { ok: false, unsupported: false, turns: [], error: "invalid thread id" };
    try {
      ensureRequestActive(signal);
      return await this._withClient(exe, async (c) => {
        const turns = [];
        const seenIds = new Set();
        const seenCursors = new Set();
        let cursor = null;
        let seenIndex = 0;
        for (;;) {
          ensureRequestActive(signal);
          const params = { threadId: tid, itemsView, sortDirection, limit };
          if (cursor !== null) params.cursor = cursor;
          let res;
          try {
            res = await c.request("thread/turns/list", params, { timeoutMs, signal });
          } catch (err) {
            if (cursor === null && err instanceof RpcError && (err.code === -32601 || err.code === -32602)) {
              return { ok: false, unsupported: true, turns: [], error: err.message };
            }
            if (isNotFoundThreadError(err, tid)) {
              return { ok: false, notFound: true, unsupported: false, turns: [], error: err.message };
            }
            throw err;
          }
          if (!res || !Array.isArray(res.data)) {
            return { ok: false, unsupported: false, turns: [], error: "thread/turns/list returned an unrecognized payload" };
          }
          for (const rawTurn of res.data) {
            const norm = normalizeTurnRecord(rawTurn);
            if (!norm) {
              return { ok: false, unsupported: false, turns: [], error: "thread/turns/list returned an invalid turn record" };
            }
            if (seenIds.has(norm.id)) continue;
            seenIds.add(norm.id);
            const idx = seenIndex++;
            if (filterIds && !filterIds.has(norm.id)) continue;
            turns.push(transformTurn ? transformTurn(norm, idx) : norm);
          }
          if (res.nextCursor === null || res.nextCursor === undefined) {
            break;
          }
          if (filterIds && turns.length >= filterIds.size) {
            break;
          }
          if (typeof res.nextCursor !== "string" || !res.nextCursor || seenCursors.has(res.nextCursor)) {
            return { ok: false, unsupported: false, turns: [], error: "thread/turns/list returned an invalid or duplicate nextCursor" };
          }
          seenCursors.add(res.nextCursor);
          cursor = res.nextCursor;
        }
        return { ok: true, unsupported: false, turns, error: null };
      }, signal);
    } catch (e) {
      if (e?.code === "ABORT_ERR") throw e;
      return { ok: false, unsupported: false, turns: [], error: e.message };
    }
  }

  /**
   * Paginate `thread/items/list` for a single `turnId` to completion with envelope validation,
   * turn ownership verification, item deduplication, per-RPC timeout, and duplicate cursor detection.
   * Returns `{ ok, unsupported, items, outputDeferredCount, error }`.
   */
  async listTurnItems(
    exe,
    threadId,
    turnId,
    {
      sortDirection = "asc",
      limit = 200,
      timeoutMs = 20000,
      signal,
    } = {},
  ) {
    const tid = normalizeThreadId(threadId);
    if (!tid || !turnId) {
      return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: "invalid thread or turn id" };
    }
    try {
      ensureRequestActive(signal);
      return await this._withClient(exe, async (c) => {
        const items = [];
        const seenItemIds = new Set();
        let outputDeferredCount = 0;
        const seenCursors = new Set();
        let cursor = null;
        for (;;) {
          ensureRequestActive(signal);
          const params = { threadId: tid, turnId, sortDirection, limit };
          if (cursor !== null) params.cursor = cursor;
          let res;
          try {
            res = await c.request("thread/items/list", params, { timeoutMs, signal });
          } catch (err) {
            if (cursor === null && err instanceof RpcError && (err.code === -32601 || err.code === -32602)) {
              return { ok: false, unsupported: true, items: [], outputDeferredCount: 0, error: err.message };
            }
            throw err;
          }
          if (!res || !Array.isArray(res.data)) {
            return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: "thread/items/list returned an unrecognized payload" };
          }
          for (const entry of res.data) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: "thread/items/list returned an invalid item entry" };
            }
            if (entry.turnId !== undefined && entry.turnId !== null && String(entry.turnId) !== String(turnId)) {
              return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: `thread/items/list returned an item belonging to turn ${entry.turnId} instead of ${turnId}` };
            }
            const item = Object.hasOwn(entry, "item") ? entry.item : entry;
            if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.type !== "string" || !item.type) {
              return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: "thread/items/list returned a malformed item payload" };
            }
            if (typeof item.id === "string" && item.id) {
              if (seenItemIds.has(item.id)) continue;
              seenItemIds.add(item.id);
            }
            items.push(item);
            if (entry.outputDeferred) outputDeferredCount++;
          }
          if (res.nextCursor === null || res.nextCursor === undefined) {
            break;
          }
          if (typeof res.nextCursor !== "string" || !res.nextCursor || seenCursors.has(res.nextCursor)) {
            return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: "thread/items/list returned an invalid or duplicate nextCursor" };
          }
          seenCursors.add(res.nextCursor);
          cursor = res.nextCursor;
        }
        return { ok: true, unsupported: false, items, outputDeferredCount, error: null };
      }, signal);
    } catch (e) {
      if (e?.code === "ABORT_ERR") throw e;
      return { ok: false, unsupported: false, items: [], outputDeferredCount: 0, error: e.message };
    }
  }

  /**
   * Read thread metadata and selected turn history using Codex 0.173+ paginated
   * `thread/turns/list` + `thread/items/list`, hydrating ONLY requested turns.
   * Falls back to `thread/read(includeTurns: true)` ONLY when paginated methods
   * return `-32601`/`-32602`.
   */
  async readThreadHistory(
    exe,
    threadId,
    {
      mode = "summary",
      startTurn = null,
      maxTurns = 1,
      all = false,
      transformInfoTurn = null,
      timeoutMs = 20000,
      signal,
    } = {},
  ) {
    const tid = normalizeThreadId(threadId);
    if (!tid) return { state: "unknown", thread: null, turns: [], totalTurns: 0, error: "invalid thread id" };
    const needAllItems = mode === "info" || all === true;

    const metaRes = await this.readThread(exe, tid, { includeTurns: false, timeoutMs: Math.min(15000, timeoutMs), signal });
    if (metaRes.state !== "exists") {
      return { state: metaRes.state, thread: null, turns: [], totalTurns: 0, error: metaRes.error };
    }
    const thread = metaRes.thread;

    const fallbackFullRead = async () => {
      const fullRes = await this.readThread(exe, tid, { includeTurns: true, timeoutMs: Math.max(30000, timeoutMs), signal });
      if (fullRes.state !== "exists") {
        return { state: fullRes.state, thread: null, turns: [], totalTurns: 0, error: fullRes.error };
      }
      const allTurns = fullRes.thread.turns || [];
      const totalTurns = allTurns.length;
      const win = mode === "info"
        ? selectWindow(totalTurns, { all: true })
        : selectWindow(totalTurns, { start: startTurn, max: maxTurns, all, defaultFromHead: false });
      const sliced = win.start != null && win.end != null ? allTurns.slice(win.start - 1, win.end) : [];
      const turns = mode === "info" && transformInfoTurn
        ? sliced.map((t, i) => transformInfoTurn(t, i))
        : sliced;
      return {
        state: "exists",
        thread: fullRes.thread,
        turns,
        totalTurns,
        range: win.start != null && win.end != null ? { startTurn: win.start, endTurn: win.end } : null,
        hasMoreBefore: win.hasMoreBefore,
        hasMoreAfter: win.hasMoreAfter,
        paginated: false,
        error: null,
      };
    };

    if (needAllItems) {
      const fullPages = await this.listThreadTurns(exe, tid, {
        itemsView: "full",
        sortDirection: "asc",
        limit: 20,
        transformTurn: mode === "info" ? transformInfoTurn : null,
        timeoutMs,
        signal,
      });
      if (fullPages.unsupported) return fallbackFullRead();
      if (fullPages.notFound) return { state: "not_found", thread: null, turns: [], totalTurns: 0, error: fullPages.error };
      if (!fullPages.ok) return { state: "unknown", thread: null, turns: [], totalTurns: 0, error: fullPages.error };
      const count = fullPages.turns.length;
      return {
        state: "exists",
        thread,
        turns: fullPages.turns,
        totalTurns: count,
        range: count > 0 ? { startTurn: 1, endTurn: count } : null,
        hasMoreBefore: false,
        hasMoreAfter: false,
        paginated: true,
        error: null,
      };
    }

    // Windowed summary/content: fetch lightweight notLoaded turn index first.
    const indexRes = await this.listThreadTurns(exe, tid, {
      itemsView: "notLoaded",
      sortDirection: "asc",
      limit: 100,
      timeoutMs,
      signal,
    });
    if (indexRes.unsupported) return fallbackFullRead();
    if (indexRes.notFound) return { state: "not_found", thread: null, turns: [], totalTurns: 0, error: indexRes.error };
    if (!indexRes.ok) return { state: "unknown", thread: null, turns: [], totalTurns: 0, error: indexRes.error };

    const totalTurns = indexRes.turns.length;
    const win = selectWindow(totalTurns, { start: startTurn, max: maxTurns, all: false, defaultFromHead: false });
    let selectedTurns = win.start != null && win.end != null ? indexRes.turns.slice(win.start - 1, win.end) : [];
    const range = win.start != null && win.end != null ? { startTurn: win.start, endTurn: win.end } : null;

    if (!selectedTurns.length) {
      return {
        state: "exists",
        thread,
        turns: [],
        totalTurns,
        range,
        hasMoreBefore: win.hasMoreBefore,
        hasMoreAfter: win.hasMoreAfter,
        paginated: true,
        error: null,
      };
    }

    // Hydrate ONLY the selected turns via thread/items/list (never re-fetching unselected turns).
    for (const turn of selectedTurns) {
      const itemRes = await this.listTurnItems(exe, tid, turn.id, {
        sortDirection: "asc",
        limit: 200,
        timeoutMs,
        signal,
      });
      if (itemRes.unsupported) {
        const wantIds = new Set(selectedTurns.map((t) => t.id));
        const fullFallback = await this.listThreadTurns(exe, tid, {
          itemsView: "full",
          sortDirection: "asc",
          limit: 20,
          filterIds: wantIds,
          timeoutMs,
          signal,
        });
        if (fullFallback.unsupported) return fallbackFullRead();
        if (!fullFallback.ok) {
          return { state: "unknown", thread: null, turns: [], totalTurns: 0, error: fullFallback.error };
        }
        const byId = new Map(fullFallback.turns.map((t) => [t.id, t]));
        selectedTurns = selectedTurns.map((t) => byId.get(t.id) || t);
        break;
      }
      if (!itemRes.ok) {
        return { state: "unknown", thread: null, turns: [], totalTurns: 0, error: itemRes.error };
      }
      turn.items = itemRes.items;
      turn.itemsView = itemRes.outputDeferredCount === 0 ? "full" : "summary";
    }

    return {
      state: "exists",
      thread,
      turns: selectedTurns,
      totalTurns,
      range,
      hasMoreBefore: win.hasMoreBefore,
      hasMoreAfter: win.hasMoreAfter,
      paginated: true,
      error: null,
    };
  }

  async deleteThread(exe, threadId, { timeoutMs = 20000, signal, beforeDispatch } = {}) {
    const tid = normalizeThreadId(threadId);
    try {
      return await this._withClient(exe, async (client) => {
        ensureRequestActive(signal);
        const reason = beforeDispatch?.();
        if (reason) return { ok: false, outcome: "skipped", reason };
        ensureRequestActive(signal);
        await client.request("thread/delete", { threadId: tid }, { timeoutMs });
        return { ok: true, outcome: "deleted" };
      }, signal);
    } catch (error) {
      if (error?.code === "ABORT_ERR") throw error;
      return { ok: false, outcome: isNotFoundThreadError(error, tid) ? "not_found" : "unknown", error: error.message };
    }
  }

}

// ---------------------------------------------------------------------------
// Hermetic Per-Job Turn Execution
// ---------------------------------------------------------------------------

function isOverloadRpcError(err) {
  return err instanceof RpcError && err.code === OVERLOAD_CODE;
}

/**
 * Read back Codex's effective parsed config inside the actual worker app-server before
 * starting any thread or turn. Fails closed if an external MCP server remained enabled
 * in a restricted level (`read` or `write`).
 */
async function verifyEffectiveConfig(client, cwd, verification, requestOptions) {
  if (!verification?.requireNoEnabledMcp) return;
  const res = await client.request("config/read", { cwd, includeLayers: false }, requestOptions);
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

function observeStop(deadline, hooks, now) {
  const controller = new AbortController();
  const cancel = () => controller.abort("cancel");
  const unregister = hooks.registerStopTrigger?.(cancel);
  const remaining = () => deadline == null ? Infinity : deadline - now();
  const refresh = () => {
    if (!controller.signal.aborted) {
      if (hooks.shouldStop?.()) cancel();
      else if (remaining() <= 0) controller.abort("timeout");
    }
    return controller.signal.reason ?? null;
  };
  const timer = deadline == null ? null : setTimeout(() => controller.abort("timeout"), Math.max(0, remaining()));
  const poller = hooks.shouldStop ? setInterval(refresh, 100) : null;
  timer?.unref?.();
  poller?.unref?.();
  return {
    signal: controller.signal,
    refresh,
    remaining,
    close() {
      clearTimeout(timer);
      clearInterval(poller);
      unregister?.();
    },
  };
}

async function prepareOverloadRetry(method, error, budget, stop, hooks) {
  if (!isOverloadRpcError(error) || budget.used >= budget.max || stop.refresh()) return null;
  const base = budget.delays[budget.used] ?? 1500;
  const jitter = base > 0 ? Math.floor(Math.random() * Math.min(250, base)) : 0;
  const waitMs = base + jitter;
  if (stop.remaining() - waitMs < budget.minAttemptMs) return null;
  hooks.onEvent?.({ kind: "retry_wait", method, waitMs });
  try {
    await sleep(waitMs, undefined, { signal: stop.signal });
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
  if (stop.refresh() || stop.remaining() < budget.minAttemptMs) return null;
  return {
    beforeSend() {
      if (stop.refresh()) throw new Error("Run stopped before retry dispatch.");
      if (stop.remaining() < budget.minAttemptMs) throw new Error("Too little time left to retry " + method + ".");
    },
    onSent() {
      const attempt = ++budget.used;
      budget.records.push({ method, attempt, code: OVERLOAD_CODE, reason: error.message });
      hooks.onEvent?.({
        kind: "retry", attempt, method, code: OVERLOAD_CODE,
        reason: `server overloaded (${OVERLOAD_CODE}); sent retry for ${method}`,
      });
    },
  };
}

async function runCodexTurnOnce(exe, opts, hooks, budget, stop, initializeRetry = null) {
  const {
    cwd,
    codexConfig,
    model = null,
    effort = null,
    effortCatalog = null,
    threadId = null,
    forkFromThreadId = null,
    threadName = null,
    prompt,
    outputSchema = null,
    nativeReview = null,
    ephemeral = false,
  } = opts;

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
  let threadConfirmed = false;
  let turnAccepted = false;
  let reroutedModel = null;
  let reroutedFromModel = null;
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
  let stopReason = null;
  let interruptSent = false;
  let phase = "pre_submit"; // "pre_submit" | "submitting" | "running" | "closing"
  let graceTimer = null;

  client.setServerRequestHandler((method, params) => {
    if (stopReason || phase === "closing") {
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
    if (!stopReason || interruptSent) return;
    const turnId = activeTurnId || observedStart;
    if (!activeThreadId || !turnId || client.closed) return;
    interruptSent = true;
    hooks.onEvent?.({ kind: "interrupt", turnId });
    client.request("turn/interrupt", { threadId: activeThreadId, turnId }, { timeoutMs: INTERRUPT_GRACE_MS })
      .catch(() => {});
  };

  const triggerStop = () => {
    if (stopReason || phase === "closing") return;
    stopReason = stop.signal.reason;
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
      reroutedFromModel = typeof params.fromModel === "string" ? params.fromModel : null;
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
    if (stop.refresh()) throw new Error("Run stopped before the next RPC.");
    return Math.max(1, Math.min(capMs, stop.remaining()));
  };
  const beforeSend = () => {
    if (stop.refresh()) throw new Error("Run stopped before RPC dispatch.");
  };
  const getRetry = (method, error) => prepareOverloadRetry(method, error, budget, stop, hooks);
  stop.signal.addEventListener("abort", triggerStop);
  if (stop.signal.aborted) triggerStop();
  try {
    lastFailedMethod = "initialize";
    await client.start({ timeoutMs: stepTimeout(30000), beforeSend, ...initializeRetry });

    // 0. Verify effective parsed config in this app-server before opening any thread or turn.
    let configRetry = null;
    for (;;) {
      lastFailedMethod = "config/read";
      try {
        await verifyEffectiveConfig(client, cwd, codexConfig.verification, {
          timeoutMs: stepTimeout(15000), beforeSend, ...configRetry,
        });
        break;
      } catch (error) {
        configRetry = await getRetry("config/read", error);
        if (!configRetry) throw error;
      }
    }

    // 1. Open, resume, or fork thread (side effect begins once accepted; -32001 rejects at ingress before execution)
    const baseThreadParams = {
      ...codexConfig.threadParams,
      ...(model ? { model } : {}),
      ...(ephemeral ? { ephemeral: true } : { ephemeral: false }),
    };
    const threadMethod = forkFromThreadId ? "thread/fork" : threadId ? "thread/resume" : "thread/start";
    const threadParams = forkFromThreadId
      ? { ...baseThreadParams, threadId: forkFromThreadId }
      : threadId
        ? { ...baseThreadParams, threadId }
        : baseThreadParams;
    let threadRes;
    let threadRetry = null;
    lastFailedMethod = threadMethod;
    for (;;) {
      try {
        threadRes = await client.request(threadMethod, threadParams, {
          timeoutMs: stepTimeout(30000), beforeSend, ...threadRetry,
        });
        sideEffectSubmitted = true;
        break;
      } catch (error) {
        if (!isOverloadRpcError(error)) sideEffectSubmitted = true;
        threadRetry = await getRetry(threadMethod, error);
        if (!threadRetry) throw error;
      }
    }

    const returnedId = (threadRes?.thread || threadRes)?.id;
    if (!isThreadId(returnedId)) throw new Error("Codex app-server did not return a full thread UUID.");
    if (threadMethod === "thread/resume" && normalizeThreadId(returnedId) !== activeThreadId) {
      throw new Error("Codex app-server confirmed a different thread than the requested UUID.");
    }
    activeThreadId = normalizeThreadId(returnedId);
    actualModel = threadRes?.model || null;
    threadEffort = threadRes?.reasoningEffort || null;
    threadConfirmed = true;
    hooks.onEvent?.({ kind: "thread", threadId: activeThreadId, model: actualModel });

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
    if (effort && !model && !nativeReview && effortCatalog && (threadId || forkFromThreadId)) {
      const confirmedSlug = modelSlug(actualModel, effortCatalog);
      const entry = effortCatalog.find((candidate) => candidate.slug === confirmedSlug);
      if (entry) validateModelEffort(effort, entry);
    }

    // 2. Assign human-readable title on newly created / forked threads (best-effort)
    if (threadName && (!threadId || forkFromThreadId) && !stopReason) {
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

      let retry = null;
      for (;;) {
        if (stop.refresh()) return false;
        phase = "submitting";
        lastFailedMethod = method;
        sideEffectSubmitted = true;

        const submitPromise = client.request(method, params, { timeoutMs: submitTimeoutMs, beforeSend, ...retry });
        const outcome = await Promise.race([
          submitPromise.then((res) => ({ kind: "res", res }), (err) => ({ kind: "err", err })),
          turnDone.then(() => ({ kind: "done" })),
          client._closePromise.then(() => ({ kind: "closed" })),
        ]);

        if (outcome.kind === "err") {
          if (!turnStarted && !observedStart && !toolEvents.length) {
            if (isOverloadRpcError(outcome.err)) phase = "pre_submit";
            retry = await getRetry(method, outcome.err);
            if (retry) {
              bufferedEvents.length = 0;
              continue;
            }
          }
          throw outcome.err;
        }
        if (outcome.kind === "res") {
          activeTurnId = outcome.res?.turn?.id;
          if (typeof activeTurnId !== "string" || !activeTurnId) throw new Error("Codex did not return a turn ID");
          turnAccepted = true;
          phase = "running";
          for (const event of bufferedEvents.splice(0)) {
            if (event.turnId === activeTurnId) handleTurnEvent(event.method, event.params);
          }
          maybeSendInterrupt();
          return true;
        }
        // Stop or transport close won the race. The request may have reached Codex.
        if (outcome.kind === "closed" && !stopReason) throw new Error("Codex transport closed before confirming the turn.");
        return false;
      }
    };

    if (!stopReason) {
      const submitted = await submitTurn();
      if (submitted) {
        await Promise.race([turnDone, client._closePromise]);
      }
    }
  } catch (err) {
    lastErrorIsRpc = err instanceof RpcError;
    lastErrorCode = err instanceof RpcError ? err.code : null;
    if (!turnError) turnError = err.message;
    if (!turnStatus) turnStatus = stopReason === "cancel" ? "interrupted" : "failed";
  } finally {
    phase = "closing";
    if (graceTimer) clearTimeout(graceTimer);
    stop.signal.removeEventListener("abort", triggerStop);
  }

  const closeRes = await client.close({ graceMs: CLOSE_GRACE_MS });
  if (nativeReview && turnStatus === "completed" && !reviewText?.trim()) {
    turnStatus = "failed";
    turnError = "Codex completed native review without an exitedReviewMode review result.";
  }
  const text = (nativeReview ? reviewText || "" : finalMessages.at(-1) || streamedText).trim();
  const effectiveStatus = stopReason === "cancel" ? "cancelled"
    : stopReason === "timeout" ? "timed_out" : turnStatus || (turnError ? "failed" : "no_result");

  return {
    threadId: activeThreadId,
    actualModel,
    threadModel: actualModel,
    threadEffort,
    threadConfirmed,
    turnAccepted,
    reroutedFromModel,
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
    stopReason,
    timedOut: stopReason === "timeout",
    cancelled: stopReason === "cancel",
    mainExited: closeRes.mainExited,
    treeConfirmed: closeRes.treeConfirmed,
    processExit: closeRes.processExit,
    retries: [...budget.records],
    stderr: client.stderr,
  };
}

/**
 * Execute one Codex turn under the strict retry contract documented in docs/design.md:
 * - Only explicit JSON-RPC error code `-32001` (ingress queue overload before execution)
 *   is ever retried. Zero message-text heuristics are used.
 * - One shared retry budget across the entire run (`maxRetries <= 1`, i.e., at most 2 total
 *   attempts; outer `initialize` and inner RPC retries never stack).
 * - Once any thread is created or opened, no second app-server or thread is ever created.
 * - Backoff respects `--timeout` and cancellation; every retry is recorded in `result.retries`.
 */
export async function runCodexTurn(exe, opts, hooks = {}, {
  retries = MAX_TOTAL_RETRIES, delays = [1500], minAttemptMs = MIN_ATTEMPT_SEC * 1000, now = () => performance.now(),
} = {}) {
  const deadline = opts.deadline ?? (opts.timeoutSec ? now() + Math.min(opts.timeoutSec, MAX_TIMEOUT_SEC) * 1000 : null);
  const max = Math.min(Math.max(0, Math.floor(Number(retries) || 0)), MAX_TOTAL_RETRIES);
  const budget = { used: 0, max, delays, minAttemptMs, records: [] };
  const stop = observeStop(deadline, hooks, now);
  const stopped = (last, reason) => ({
    ...last,
    status: reason === "cancel" ? "cancelled" : "timed_out",
    stopReason: reason,
    cancelled: reason === "cancel",
    timedOut: reason === "timeout",
    retries: [...budget.records],
  });
  try {
    const reason = stop.refresh();
    if (reason || stop.remaining() < Math.min(5000, minAttemptMs)) {
      const early = stopped({
        threadId: normalizeThreadId(opts.threadId), threadConfirmed: false, turnAccepted: false, text: "",
        error: reason === "cancel" ? null : "no time left before --timeout deadline",
        errorCode: null, errorIsRpc: false, failedMethod: null, sideEffectSubmitted: false,
        denied: [], toolEvents: [], turnStarted: false, mainExited: true, treeConfirmed: true, stderr: "",
      }, reason ?? "timeout");
      if (!reason) early.status = "not_started";
      return early;
    }
    const last = await runCodexTurnOnce(exe, opts, hooks, budget, stop);
    if (last.stopReason || last.sideEffectSubmitted || last.failedMethod !== "initialize" ||
        !last.errorIsRpc || last.errorCode !== OVERLOAD_CODE) return last;
    const retry = await prepareOverloadRetry("initialize", new RpcError(last.error, { code: last.errorCode }), budget, stop, hooks);
    const retryStop = stop.refresh();
    if (retryStop) return stopped(last, retryStop);
    if (!retry) return last;
    return await runCodexTurnOnce(exe, opts, hooks, budget, stop, retry);
  } finally {
    stop.close();
  }
}
