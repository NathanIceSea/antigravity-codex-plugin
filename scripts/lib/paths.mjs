// Locations, canonical paths, safe binary resolution, and read-only git helpers.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants as fsConstants, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const IS_WIN = process.platform === "win32";
export const GIT_TIMEOUT_MS = 30000;
export const POSIX_FALLBACK_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(LIB_DIR, "..", "..");

function realpathPhysical(abs) {
  return IS_WIN ? realpathSync.native(abs) : realpathSync(abs);
}

/**
 * Canonical physical on-disk path. Resolves symlinks (and Windows drive/path casing via
 * realpathSync.native) on both POSIX and Windows, walking up to the nearest existing
 * ancestor when the leaf does not exist yet.
 */
export function canonicalPath(p) {
  const abs = resolve(p);
  try {
    return realpathPhysical(abs);
  } catch {
    const parent = dirname(abs);
    if (parent !== abs) return join(canonicalPath(parent), basename(abs));
    return IS_WIN ? abs.replace(/^[a-z]:/, (m) => m.toUpperCase()) : abs;
  }
}

export function isRegularFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

/** Probe the PID in this OS namespace without sending a signal. */
export function probeProcessLiveness(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    if (err.code === "ESRCH") return "dead";
    if (err.code === "EPERM") return "alive";
    return "unknown";
  }
}

export function isProcessAlive(pid) { return probeProcessLiveness(pid) === "alive"; }

/** Canonical lowercase thread ID representation for consistent map/set occupancy matching. */
export function normalizeThreadId(id) {
  if (typeof id !== "string") return null;
  const s = id.trim().toLowerCase();
  return s || null;
}

/**
 * True only for fully qualified absolute paths: on POSIX starts with `/`; on Windows
 * requires a drive root (`C:\...` / `C:/...`) or UNC share (`\\server\share...`),
 * rejecting drive-relative paths such as `\Tools` or `/Tools`.
 */
export function isFullyAbsolute(p, { win = IS_WIN } = {}) {
  const s = String(p ?? "");
  if (!win) return posix.isAbsolute(s);
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(s);
}

/** Pure lexical segment containment check (case-insensitive on Windows). */
export function isLexicallyInside(parent, child) {
  const a = IS_WIN ? resolve(parent).toLowerCase() : resolve(parent);
  const b = IS_WIN ? resolve(child).toLowerCase() : resolve(child);
  const rel = relative(a, b);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True when `child` is equal to or strictly inside `parent` after physical canonicalization. */
export function isInside(parent, child) {
  const a = IS_WIN ? canonicalPath(parent).toLowerCase() : canonicalPath(parent);
  const b = IS_WIN ? canonicalPath(child).toLowerCase() : canonicalPath(child);
  const rel = relative(a, b);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Search only fully qualified absolute directories in PATH (never cwd or drive-relative dirs). */
export function findOnPath(name, pathEnv = process.env.PATH || "", pathext = process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM") {
  const dirs = String(pathEnv)
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d && isFullyAbsolute(d));
  const exts = IS_WIN
    ? [...new Set(String(pathext).split(";").map((e) => e.trim().toLowerCase()).filter(Boolean))]
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, `${name}${ext}`);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

/** Resolve git from trusted absolute PATH entries only (prevents Windows CWD hijacking). */
export function findGit(pathEnv = process.env.PATH || "") {
  return findOnPath("git", pathEnv, IS_WIN ? ".EXE" : "");
}

/** Resolve Windows taskkill.exe from System32 or trusted absolute PATH entries only. */
export function findTaskkill(pathEnv = process.env.PATH || "") {
  const winRoot = process.env.SystemRoot || process.env.windir;
  if (winRoot && isFullyAbsolute(winRoot, { win: true })) {
    const sys = join(winRoot, "System32", "taskkill.exe");
    if (isRegularFile(sys)) return sys;
  }
  return findOnPath("taskkill", pathEnv, ".EXE");
}

/** Keep only fully qualified absolute directories from PATH (strips empty, ".", relative and drive-relative entries). */
export function sanitizedPath(pathEnv = process.env.PATH || "", { win = IS_WIN } = {}) {
  const p = win ? win32 : posix;
  return String(pathEnv)
    .split(p.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d && isFullyAbsolute(d, { win }))
    .join(p.delimiter);
}

/**
 * Shallow copy of env whose PATH contains only fully qualified absolute directories.
 * Never produces an empty PATH (which POSIX shells treat as ".").
 */
export function envWithSanitizedPath(env = process.env, { win = IS_WIN } = {}) {
  const out = { ...env };
  if (win) {
    const keys = Object.keys(out).filter((k) => k.toLowerCase() === "path");
    const raw = keys.map((k) => out[k]).find((v) => typeof v === "string" && v) || "";
    for (const k of keys.slice(1)) delete out[k];
    const key = keys[0] || "PATH";
    let clean = sanitizedPath(raw, { win: true });
    if (!clean) {
      const winRoot = out.SystemRoot || out.windir;
      if (winRoot && isFullyAbsolute(winRoot, { win: true })) {
        clean = [win32.join(winRoot, "System32"), win32.join(winRoot, "System32", "WindowsPowerShell", "v1.0")].join(win32.delimiter);
      } else {
        return null;
      }
    }
    out[key] = clean;
    return out;
  }
  const clean = sanitizedPath(out.PATH || "", { win: false });
  out.PATH = clean || POSIX_FALLBACK_PATH;
  return out;
}

/** Root directory of the installed plugin bundle. */
export function pluginRoot() {
  const explicit = process.env.AGY_CODEX_PLUGIN_ROOT || process.env.PLUGIN_ROOT;
  return canonicalPath(explicit || DEFAULT_PLUGIN_ROOT);
}

/** Wait-client shim command path for narrow-prefix Background Task execution. */
export function waitShimPath() {
  return join(pluginRoot(), "bin", IS_WIN ? "agy-codex-wait.cmd" : "agy-codex-wait");
}

/** Root of everything the plugin stores: config, model cache, sessions, jobs, ledger. */
export function dataDir() {
  const raw = process.env.AGY_CODEX_HOME || process.env.AGY_CODEX_DATA_DIR || process.env.PLUGIN_DATA || join(homedir(), ".agy-codex");
  return canonicalPath(raw);
}

/** Create a private directory (owner-only on POSIX; Windows ignores the mode). */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const PATHSPEC_ENV_KEYS = new Set([
  "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
]);
const LOCALE_ENV_KEYS = new Set(["LC_ALL", "LANGUAGE"]);
const HOOK_ENV_KEYS = new Set(["GIT_EXTERNAL_DIFF", "GIT_FSMONITOR_TEST"]);

export function gitChildEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const key = IS_WIN ? k.toUpperCase() : k;
    if (PATHSPEC_ENV_KEYS.has(key) || LOCALE_ENV_KEYS.has(key) || HOOK_ENV_KEYS.has(key)) continue;
    out[k] = v;
  }
  out.LC_ALL = "C";
  out.GIT_PAGER = "cat";
  return out;
}

/**
 * Run git directly (never through a shell). Uses `--no-optional-locks` so read-only
 * queries never refresh or lock the user's index, `core.quotepath=off` for literal UTF-8
 * paths, `core.fsmonitor=false` so untrusted repos cannot run fsmonitor hooks on the host,
 * `core.pager=cat`, `LC_ALL=C` for deterministic English diagnostics, and strips
 * `GIT_*_PATHSPECS` / `GIT_EXTERNAL_DIFF`.
 */
export function git(cwd, args, { maxBuffer = 64 * 1024 * 1024, timeout = GIT_TIMEOUT_MS, deadline = null } = {}) {
  const computeTimeout = () => {
    let eff = timeout;
    if (deadline != null) {
      const left = deadline - Date.now();
      if (left <= 0) return 0;
      eff = eff != null ? Math.min(eff, left) : left;
    } else if (eff != null && eff <= 0) {
      return 0;
    }
    return eff != null ? Math.max(1, Math.floor(eff)) : undefined;
  };
  if (computeTimeout() === 0) {
    const error = Object.assign(new Error("git timed out before starting"), { code: "ETIMEDOUT" });
    return { ok: false, status: null, stdout: "", stderr: error.message, error };
  }
  const gitExe = findGit();
  if (!gitExe) {
    const error = Object.assign(new Error("git executable not found on PATH"), { code: "ENOENT", gitMissing: true });
    return { ok: false, status: null, stdout: "", stderr: error.message, error };
  }
  const effTimeout = computeTimeout();
  if (effTimeout === 0) {
    const error = Object.assign(new Error("git timed out before starting"), { code: "ETIMEDOUT" });
    return { ok: false, status: null, stdout: "", stderr: error.message, error };
  }
  const r = spawnSync(
    gitExe,
    ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", ...args],
    { cwd, env: gitChildEnv(), encoding: "utf8", windowsHide: true, maxBuffer, timeout: effTimeout },
  );
  const ok = r.status === 0 && !r.error;
  return { ok, status: r.status, stdout: r.stdout || "", stderr: r.stderr || (r.error ? r.error.message : ""), error: r.error };
}

export function gitOrThrow(cwd, args, opts) {
  const r = git(cwd, args, opts);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || "").trim().split("\n")[0] || `exit ${r.status}`}`);
  return r.stdout;
}

/**
 * Parse a single LF-terminated record from `git rev-parse`. Strips only the trailing LF
 * and rejects embedded CR/LF/NUL characters.
 */
export function parseGitLine(stdout) {
  if (!stdout) return { value: "", error: null };
  if (!stdout.endsWith("\n")) return { value: "", error: "git output missing trailing LF terminator" };
  const value = stdout.slice(0, -1);
  if (/[\r\n\0]/.test(value)) return { value: "", error: "git metadata path contains an unsupported CR/LF/NUL character" };
  return { value, error: null };
}

export function gitRoot(cwd, opts) {
  let st;
  try { st = statSync(cwd); } catch (e) { throw new Error(`Workspace directory does not exist: ${resolve(cwd)} (${e.code || e.message})`); }
  if (!st.isDirectory()) throw new Error(`Workspace path is not a directory: ${resolve(cwd)}`);
  const r = git(cwd, ["rev-parse", "--show-toplevel"], opts);
  if (r.ok) {
    const parsed = parseGitLine(r.stdout);
    if (parsed.error) throw new Error(`Could not determine git workspace root: ${parsed.error}`);
    if (parsed.value) return canonicalPath(parsed.value);
  }
  if (r.error) {
    if (r.error.gitMissing) return null;
    const detail = (r.error.message || r.stderr || "git execution failed").trim().split("\n")[0];
    throw new Error(`Could not determine git workspace root: ${detail}`);
  }
  if (r.status !== null && /not a git repository/i.test(r.stderr)) return null;
  const detail = (r.stderr || `git rev-parse exited ${r.status}`).trim().split("\n")[0];
  throw new Error(`Could not determine git workspace root: ${detail}`);
}

/** The directory Codex runs in: the git top level when there is one, else cwd. */
export function workspaceRoot(cwd = process.cwd(), opts) {
  return gitRoot(cwd, opts) || canonicalPath(cwd);
}

/** Stable, readable key for a workspace (used for job directories). */
export function workspaceKey(root) {
  const norm = IS_WIN ? root.toLowerCase() : root;
  const slug = basename(root).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Strictly read a JSON file, distinguishing ENOENT (`{ exists: false, data: null }`)
 * from unreadable/corrupted files (which throw instead of silently returning empty state).
 */
export function readJsonStrict(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { exists: false, data: null };
    throw new Error(`Could not read ${file}: ${e.message}`);
  }
  try {
    return { exists: true, data: JSON.parse(raw) };
  } catch (e) {
    throw new Error(`Corrupted JSON in ${file}: ${e.message}`);
  }
}

/** Write UTF-8 text atomically (exclusive temp file + rename) with owner-only mode 0600. */
export function writeTextAtomic(file, text, { createDir = true } = {}) {
  if (createDir) ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  const buf = Buffer.from(String(text), "utf8");
  const noFollow = fsConstants.O_NOFOLLOW || 0;
  let fd = null;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
    let offset = 0;
    while (offset < buf.length) {
      const n = writeSync(fd, buf, offset, buf.length - offset);
      if (n <= 0) throw new Error(`Short write while saving ${file}`);
      offset += n;
    }
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { closeSync(fd); } catch {} }
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** Write JSON atomically (exclusive temp file + rename) with owner-only mode 0600. */
export function writeJson(file, value, opts) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + "\n", opts);
}

export function configFile() { return join(dataDir(), "config.json"); }
export function readConfig() { return readJson(configFile(), {}) || {}; }
export function writeConfig(cfg) { ensureDir(dataDir()); writeJson(configFile(), cfg); }

export function stateFile() { return join(dataDir(), "state.json"); }
export function readState() { return readJson(stateFile(), {}) || {}; }
export function writeState(state) { ensureDir(dataDir()); writeJson(stateFile(), state); }
