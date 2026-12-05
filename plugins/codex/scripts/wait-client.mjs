#!/usr/bin/env node
// Narrow-purpose Background Task wait client invoked via `bin/agy-codex-wait(.cmd)`.
// Connects to the MCP Server's authenticated local IPC wait endpoint (Windows Named Pipe
// or POSIX Unix Domain Socket), validates runtime metadata strictly against the explicit
// `--runtime` path (without relying on terminal inheriting `AGY_CODEX_DATA_DIR`), streams
// compact progress lines, prints the completion receipt, and drops the connection on stop
// signals so the MCP Server interrupts Codex cleanly.
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync,
} from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { MAX_TIMEOUT_SEC } from "./lib/args.mjs";
import { assertJobId } from "./lib/jobs.mjs";
import { IS_WIN, dataDir, isProcessAlive } from "./lib/paths.mjs";
import { RUNTIME_DIRNAME, expectedSocketPathsForRuntime, parseRuntimeFilename, verifyPrivateSocketDir } from "./lib/wait-server.mjs";

const MAX_RUNTIME_BYTES = 65536;
const MAX_CLIENT_LINE_BUF = 262144;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;

function parseArgs(argv) {
  const opts = { runtime: null, jobId: null, workspace: null, noCancel: false, maxWaitSec: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runtime") opts.runtime = argv[++i];
    else if (a === "--workspace") opts.workspace = argv[++i];
    else if (a === "--no-cancel") opts.noCancel = true;
    else if (a === "--max-wait") opts.maxWaitSec = Number(argv[++i]);
    else if (!a.startsWith("-") && !opts.jobId) opts.jobId = a;
    else throw new Error(`Unknown or unexpected argument: ${a}`);
  }
  if (!opts.jobId) throw new Error("Usage: agy-codex-wait [--runtime <runtime.json>] [--workspace <dir>] [--no-cancel] <job-id>");
  assertJobId(opts.jobId);
  if (opts.maxWaitSec != null && (!Number.isFinite(opts.maxWaitSec) || opts.maxWaitSec <= 0 || opts.maxWaitSec > MAX_TIMEOUT_SEC)) {
    throw new Error(`Invalid --max-wait value (must be 1..${MAX_TIMEOUT_SEC}).`);
  }
  return opts;
}

function discoverDefaultRuntimeFile() {
  const dir = join(dataDir(), RUNTIME_DIRNAME);
  let names = [];
  try { names = readdirSync(dir); } catch {
    throw new Error(`Codex MCP wait server is not running (no runtime metadata in ${dir}). Pass --runtime <path> or enable the codex plugin MCP server.`);
  }
  const live = [];
  for (const name of names) {
    const full = join(dir, name);
    const parsed = parseRuntimeFilename(full);
    if (!parsed || !isProcessAlive(parsed.pid)) continue;
    try {
      const st = lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) live.push(full);
    } catch {}
  }
  if (!live.length) {
    throw new Error(`Codex MCP wait server is not running (no active runtime metadata in ${dir}).`);
  }
  if (live.length > 1) throw new Error("Multiple active wait servers; pass --runtime explicitly.");
  return live[0];
}

function readRuntimeInfo(runtimePath) {
  const file = resolve(runtimePath || discoverDefaultRuntimeFile());
  const parsed = parseRuntimeFilename(file);
  if (!parsed) {
    throw new Error(`Invalid wait-server runtime filename (expected wait-server-<pid>-<nonce>.json): ${file}`);
  }

  // Single-handle open + fstat + read prevents TOCTOU swaps between validation and reading.
  const noFollow = fsConstants.O_NOFOLLOW || 0;
  let fd = null;
  let raw;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | noFollow);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Invalid runtime file (must be a regular file): ${file}`);
    }
    if (st.size > MAX_RUNTIME_BYTES) {
      throw new Error(`Runtime metadata file is unexpectedly large (${st.size} bytes): ${file}`);
    }
    if (!IS_WIN && typeof process.getuid === "function") {
      if (st.uid !== process.getuid()) {
        throw new Error(`Refusing to trust runtime metadata owned by uid ${st.uid}: ${file}`);
      }
      if ((st.mode & 0o077) !== 0) {
        throw new Error(`Refusing to trust group/world-accessible runtime metadata (mode ${(st.mode & 0o777).toString(8)}): ${file}`);
      }
    }
    raw = readFileSync(fd, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") {
      throw new Error(`Codex MCP wait server is not running (missing ${file}). Ensure the codex plugin MCP server is enabled.`);
    }
    if (e?.code === "ELOOP") {
      throw new Error(`Invalid runtime file (refusing symlink): ${file}`);
    }
    throw e;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch {} }
  }

  let info;
  try { info = JSON.parse(raw); } catch {
    throw new Error(`Corrupted wait-server runtime metadata in ${file}`);
  }
  if (!info || typeof info.socketPath !== "string" || typeof info.token !== "string" || !TOKEN_HEX_RE.test(info.token)) {
    throw new Error(`Invalid wait-server runtime metadata in ${file}`);
  }
  if (info.pid !== parsed.pid) {
    throw new Error(`Runtime metadata pid mismatch in ${file}`);
  }

  // Validate socketPath strictly against paths derived from the runtime file itself.
  const allowedSockets = expectedSocketPathsForRuntime(file);
  if (!allowedSockets.includes(info.socketPath)) {
    throw new Error(`Refusing unexpected wait-server IPC endpoint "${info.socketPath}" from ${file}`);
  }
  if (!IS_WIN) {
    const dir = dirname(info.socketPath);
    if (dir === "/tmp/agy-codex-" + process.getuid()) verifyPrivateSocketDir(dir);
    let sst;
    try { sst = lstatSync(info.socketPath); } catch (e) {
      throw new Error(`Wait-server Unix socket is unavailable (${info.socketPath}): ${e.message}`);
    }
    if (!sst.isSocket()) {
      throw new Error(`Wait-server endpoint is not a Unix socket: ${info.socketPath}`);
    }
    if (typeof process.getuid === "function") {
      if (sst.uid !== process.getuid()) {
        throw new Error(`Refusing to connect to Unix socket owned by uid ${sst.uid}: ${info.socketPath}`);
      }
      if ((sst.mode & 0o022) !== 0) {
        throw new Error(`Refusing to connect to group/world-writable Unix socket: ${info.socketPath}`);
      }
    }
  }
  return info;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const info = readRuntimeInfo(opts.runtime);
  const qs = new URLSearchParams();
  if (opts.workspace) qs.set("workspace", opts.workspace);
  if (opts.noCancel) qs.set("cancelOnAbort", "0");
  if (opts.maxWaitSec != null && Number.isFinite(opts.maxWaitSec) && opts.maxWaitSec > 0) {
    qs.set("maxWaitSec", String(Math.floor(opts.maxWaitSec)));
  }
  const path = `/jobs/${encodeURIComponent(opts.jobId)}/wait${qs.toString() ? `?${qs.toString()}` : ""}`;

  return await new Promise((resolveExit) => {
    let settled = false;
    let buf = "";
    let finalCode = 1;
    let sawTerminal = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      for (const s of stopSignals) process.off(s, onStop);
      resolveExit(code);
    };

    const req = http.request({
      socketPath: info.socketPath,
      path,
      method: "GET",
      headers: { Authorization: `Bearer ${info.token}` },
    }, (res) => {
      if (res.statusCode !== 200) {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { if (body.length < 4096) body += d; });
        res.on("end", () => {
          process.stderr.write(`[codex] wait server returned HTTP ${res.statusCode}: ${body.trim()}\n`);
          finish(1);
        });
        return;
      }
      res.setEncoding("utf8");
      const handleLine = (raw) => {
        const line = raw.trim();
        if (!line) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (ev.type === "progress" && ev.line) {
          process.stdout.write(`[codex] ${ev.line}\n`);
        } else if (ev.type === "done") {
          sawTerminal = true;
          finalCode = typeof ev.exitCode === "number" ? ev.exitCode : (ev.status === "done" ? 0 : 1);
          if (ev.receipt) process.stdout.write(`${ev.receipt.trimEnd()}\n`);
        } else if (ev.type === "error") {
          sawTerminal = true;
          finalCode = 1;
          process.stderr.write(`[codex] wait error: ${ev.message || "unknown error"}\n`);
        }
      };
      res.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
        if (buf.length > MAX_CLIENT_LINE_BUF) {
          process.stderr.write("[codex] wait stream frame exceeded maximum line size; aborting stream.\n");
          try { req.destroy(); } catch {}
          finish(1);
        }
      });
      res.on("end", () => {
        if (buf.trim()) handleLine(buf);
        if (!sawTerminal) {
          process.stderr.write("[codex] wait stream ended before the job reached a terminal state (MCP server may have restarted). Check `/codex status`.\n");
          finish(1);
          return;
        }
        finish(finalCode);
      });
      res.on("error", (err) => {
        process.stderr.write(`[codex] wait connection error: ${err.message}\n`);
        finish(1);
      });
    });

    req.on("error", (err) => {
      process.stderr.write(`[codex] could not connect to wait server (${info.socketPath}): ${err.message}\n`);
      finish(1);
    });

    const stopSignals = ["SIGINT", "SIGTERM", "SIGHUP", ...(IS_WIN ? ["SIGBREAK"] : [])];
    const onStop = (sig) => {
      try { req.destroy(); } catch {}
      process.stderr.write(`[codex] wait interrupted by ${sig}\n`);
      finish(130);
    };
    for (const s of stopSignals) process.on(s, onStop);

    req.end();
  });
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    process.stderr.write(`[codex] ${err.message}\n`);
    process.exitCode = 1;
  });
