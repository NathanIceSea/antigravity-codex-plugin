// Zero-dependency JSON-RPC 2.0 client over stdio JSONL for `codex app-server --stdio`.
// Handles handshake (`initialize` -> `initialized`), request/response correlation,
// server notifications, bidirectional ServerRequest approval callbacks, and clean shutdown.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { IS_WIN, findTaskkill, isRegularFile } from "./paths.mjs";

const STDERR_KEEP = 64 * 1024;

export class RpcError extends Error {
  constructor(message, { code = null, data = null } = {}) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

function groupExists(pid) {
  if (IS_WIN || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

export async function killProcessTree(pid, { mainExited = false, budgetMs = 3500, child = null } = {}) {
  if (!pid) return { ok: true, treeConfirmed: true };
  const exited = () => mainExited || (child && (child.exitCode !== null || child.signalCode !== null));
  if (IS_WIN) {
    const taskkill = findTaskkill();
    if (!exited() && taskkill && budgetMs > 0) {
      const stopped = await new Promise((done) => {
        execFile(taskkill, ["/T", "/F", "/PID", String(pid)], {
          windowsHide: true, timeout: Math.max(1, Math.floor(budgetMs)), maxBuffer: 16384,
        }, (error) => done(!error));
      });
      if (stopped) return { ok: true, treeConfirmed: true };
    }
    if (!exited()) try { child?.kill(); } catch {}
    return { ok: Boolean(exited()), treeConfirmed: false };
  }

  if (!groupExists(pid)) {
    if (!exited()) try { child?.kill("SIGKILL"); } catch {}
    return { ok: Boolean(exited()), treeConfirmed: Boolean(exited()) };
  }
  const deadline = performance.now() + budgetMs;
  try { process.kill(-pid, "SIGTERM"); } catch {}
  while (groupExists(pid) && performance.now() < deadline - 100) {
    await new Promise((done) => setTimeout(done, Math.min(50, deadline - performance.now())));
  }
  if (groupExists(pid)) {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    const left = deadline - performance.now();
    if (left > 0) await new Promise((done) => setTimeout(done, Math.min(75, left)));
  }
  const gone = !groupExists(pid);
  return { ok: gone, treeConfirmed: gone };
}

/**
 * Extract the underlying Node.js script or native `.exe` target from a Windows `.cmd`/`.bat`
 * shim (npm, pnpm, yarn, Volta, Scoop, etc.), avoiding `cmd.exe` shell interpretation and
 * Node 20.12+'s `EINVAL` on shell-less `.cmd` spawns while preserving exact argv.
 * Returns `{ kind: "node" | "exe", target: string } | null`.
 */
export function resolveWindowsCmdTarget(cmdPath) {
  try {
    const content = readFileSync(cmdPath, "utf8");
    const dir = dirname(cmdPath);
    const jsMatch = /%(?:~dp0|dp0%|basedir%)[\\/]*([^"'\r\n]+?\.(?:m?js|cjs))/i.exec(content);
    if (jsMatch) {
      const candidate = resolve(dir, jsMatch[1].replace(/\\/g, "/"));
      if (isRegularFile(candidate)) return { kind: "node", target: candidate };
    }
    const relExeMatch = /%(?:~dp0|dp0%|basedir%)[\\/]*([^"'\r\n]+?\.exe)/i.exec(content);
    if (relExeMatch) {
      const candidate = resolve(dir, relExeMatch[1].replace(/\\/g, "/"));
      if (isRegularFile(candidate)) return { kind: "exe", target: candidate };
    }
    const absExeMatch = /"([A-Za-z]:\\[^"\r\n]+?\.exe)"/i.exec(content);
    if (absExeMatch) {
      const candidate = resolve(absExeMatch[1]);
      if (isRegularFile(candidate)) return { kind: "exe", target: candidate };
    }
    return null;
  } catch {
    return null;
  }
}

/** Backwards-compatible helper returning only a resolved Node.js script path, or null. */
export function resolveNpmCmdTarget(cmdPath) {
  const hit = resolveWindowsCmdTarget(cmdPath);
  return hit && hit.kind === "node" ? hit.target : null;
}

/**
 * Resolve spawn command for a Codex executable (supporting `.mjs`/`.js` test fixtures,
 * native binaries, and verified Windows `.cmd`/`.bat` shims). Refuses to fall back to
 * `cmd.exe /c` so TOML `-c` overrides are never exposed to batch shell interpretation.
 */
export function codexCommand(exe, args) {
  if (/\.(mjs|cjs|js)$/i.test(exe)) return [process.execPath, [exe, ...args]];
  if (IS_WIN && /\.(cmd|bat)$/i.test(exe)) {
    const hit = resolveWindowsCmdTarget(exe);
    if (hit?.kind === "node") return [process.execPath, [hit.target, ...args]];
    if (hit?.kind === "exe") return [hit.target, args];
    throw new Error(
      `Cannot safely launch Codex via unrecognized batch script "${exe}" without shell interpretation. ` +
      `Set CODEX_BIN to the native codex.exe or @openai/codex/bin/codex.js entrypoint.`,
    );
  }
  return [exe, args];
}

export class CodexRpcClient {
  constructor(
    exe,
    {
      cwd = process.cwd(),
      cliOverrides = [],
      env = process.env,
      clientInfo = { name: "agy-codex", version: "1.0.0" },
    } = {},
  ) {
    this.exe = exe;
    this.cwd = cwd;
    this.cliOverrides = cliOverrides;
    this.env = env;
    this.clientInfo = clientInfo;

    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.notificationHandlers = new Set();
    this.serverRequestHandler = null;
    this.buf = "";
    this.stderr = "";
    this.closed = false;
    this.exited = false;
    this.exitCode = null;
    this.treeConfirmed = true;
    this.initResult = null;
    this._closePromise = null;
    this._closingPromise = null;
  }

  onNotification(fn) {
    this.notificationHandlers.add(fn);
    return () => this.notificationHandlers.delete(fn);
  }

  setServerRequestHandler(fn) {
    this.serverRequestHandler = fn;
  }

  async start({ timeoutMs = 30000, beforeSend, onSent } = {}) {
    if (this.closed) throw new Error("codex app-server client is already closed");
    if (this.child) return this.initResult;
    const args = ["app-server", "--stdio"];
    for (const ov of this.cliOverrides) args.push("-c", ov);
    const [cmd, argv] = codexCommand(this.exe, args);
    if (IS_WIN) {
      const approxLen = [cmd, ...argv].reduce((n, s) => n + String(s).length + 3, 0);
      if (approxLen > 30000) {
        throw new Error(
          `Codex startup arguments exceed Windows command-line length limit (${approxLen} chars).`,
        );
      }
    }

    this.child = spawn(cmd, argv, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !IS_WIN,
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this._onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_KEEP);
    });
    this.child.stdin.on("error", () => {});

    this._closePromise = new Promise((resolve) => {
      this.child.on("error", (err) => {
        this.exited = true;
        this.closed = true;
        this._rejectAll(Object.assign(new Error(`codex app-server spawn failed: ${err.message}`), { isTransportError: true }));
        resolve({ exitCode: null, error: err.message });
      });
      this.child.on("exit", (code) => {
        this.exited = true;
        this.exitCode = code;
      });
      this.child.on("close", (code) => {
        this.exited = true;
        this.closed = true;
        this.exitCode = code;
        if (this.buf.trim()) this._handleLine(this.buf.trim());
        this.buf = "";
        const tail = this.stderr.trim().split(/\r?\n/).slice(-4).join(" ").slice(0, 300);
        this._rejectAll(Object.assign(
          new Error(`codex app-server exited (code ${code})${tail ? `: ${tail}` : ""}`),
          { isTransportError: true },
        ));
        resolve({ exitCode: code, error: null });
      });
    });

    await once(this.child, "spawn");
    this.initResult = await this.request("initialize", { clientInfo: this.clientInfo }, { timeoutMs, beforeSend, onSent });
    this.notify("initialized", {});
    return this.initResult;
  }

  _onStdout(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this._handleLine(line);
    }
  }

  _handleLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new RpcError(msg.error.message || `RPC error ${msg.error.code}`, { code: msg.error.code, data: msg.error.data }));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      this._handleServerRequest(msg);
      return;
    }

    if (typeof msg.method === "string") {
      for (const fn of this.notificationHandlers) {
        try { fn(msg.method, msg.params || {}); } catch {}
      }
    }
  }

  async _handleServerRequest(msg) {
    try {
      const result = this.serverRequestHandler
        ? await this.serverRequestHandler(msg.method, msg.params || {})
        : { decision: "decline" };
      this._send({ id: msg.id, result });
    } catch (err) {
      try {
        this._send({ id: msg.id, error: { code: -32000, message: err?.message || "Server request handler failed" } });
      } catch {}
    }
  }

  _send(obj) {
    if (!this.child || this.closed || !this.child.stdin?.writable) {
      throw Object.assign(new Error("codex app-server transport is closed"), { isTransportError: true });
    }
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  _rejectAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  notify(method, params = undefined) {
    const msg = params === undefined ? { method } : { method, params };
    this._send(msg);
  }

  request(method, params, { timeoutMs = 60000, signal, beforeSend, onSent } = {}) {
    if (!this.child || this.closed) {
      return Promise.reject(Object.assign(new Error("codex app-server is not running"), { isTransportError: true }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const abortError = () => Object.assign(new Error("Request cancelled"), { code: "ABORT_ERR", method });
      if (signal?.aborted) { reject(abortError()); return; }
      const cleanup = () => {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error) => { cleanup(); reject(error); };
      const onAbort = () => fail(abortError());
      const timer = timeoutMs != null && timeoutMs > 0
        ? setTimeout(() => fail(Object.assign(new Error("codex app-server request " + method +
            " timed out"), { isTimeoutError: true, method })), timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { resolve: (value) => { cleanup(); resolve(value); }, reject: fail, timer, method });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        beforeSend?.();
        this._send({ id, method, params });
      } catch (error) {
        fail(error);
        return;
      }
      try { onSent?.(); } catch {}
    });
  }

  /**
   * Idempotent client shutdown: reuses a single promise, settles all in-flight RPCs,
   * verifies POSIX process-group exit (even after stdio closes), and reports Windows
   * process-tree confirmation strictly and honestly.
   */
  close({ graceMs = 2500 } = {}) {
    if (this._closingPromise) return this._closingPromise;
    this._closingPromise = this._closeInternal({ graceMs });
    return this._closingPromise;
  }

  async _closeInternal({ graceMs = 2500 } = {}) {
    this.closed = true;
    this._rejectAll(Object.assign(new Error("codex app-server client closed"), { isTransportError: true }));
    if (!this.child) return { mainExited: true, treeConfirmed: true };

    try { this.child.stdin.end(); } catch {}
    const waitClose = (ms, onTimeout = null) => new Promise((r) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        r(v);
      };
      const t = setTimeout(() => {
        if (onTimeout) try { onTimeout(); } catch {}
        finish(false);
      }, ms);
      if (this._closePromise) this._closePromise.then(() => finish(true));
      else finish(true);
    });
    const waited = await waitClose(graceMs);
    const pid = this.child.pid;
    const release = () => {
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
      this.child.unref();
    };

    if (pid && (IS_WIN ? !waited : !waited || groupExists(pid))) {
      const killed = await killProcessTree(pid, {
        mainExited: this.exited, budgetMs: 3500, child: this.child,
      });
      this.treeConfirmed = killed.treeConfirmed;
      if (!waited) await waitClose(500, release);
    } else if (pid && IS_WIN) {
      this.treeConfirmed = false;
    }

    const processExit = !pid ? "not started" : IS_WIN
      ? this.treeConfirmed ? "taskkill reported tree exit"
        : this.exited ? "main process exited; descendants unconfirmed" : "main process exit unconfirmed"
      : this.treeConfirmed ? "POSIX process group exited; processes outside the group unconfirmed"
        : this.exited ? "main process exited; process group unconfirmed" : "main process exit unconfirmed";

    return { mainExited: this.exited, treeConfirmed: this.treeConfirmed, processExit };
  }
}
