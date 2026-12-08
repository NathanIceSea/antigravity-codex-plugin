// Antigravity host session binding and transcript handling for `/codex transfer`.
//
// The SessionStart hook silently writes { conversationId, workspacePaths, transcriptPath,
// artifactDirectoryPath, cwd, updatedAt } into <dataDir>/sessions/<conversationId>.json.
// When picking a transcript automatically, we strictly verify that the recorded session's
// conversationId matches the active host conversationId so one session can never hand over
// another session's transcript.
import { chmodSync, copyFileSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { IS_WIN, canonicalPath, dataDir, ensureDir, readJson, writeJson } from "./paths.mjs";

const SESSION_ID_SAFE_RE = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const SESSION_SOURCES_HINT =
  "Pass `session` from Antigravity `<user_information>` (`Conversation ID`) in MCP, " +
  "or provide CLI `--session <id>`, `ANTIGRAVITY_CONVERSATION_ID`, or `AGY_CODEX_SESSION_ID`.";

export function isValidSessionId(id) {
  return typeof id === "string" && SESSION_ID_SAFE_RE.test(id);
}

export function sessionsDir() {
  return join(dataDir(), "sessions");
}

function sessionFile(conversationId) {
  if (!SESSION_ID_SAFE_RE.test(String(conversationId ?? ""))) return null;
  return join(sessionsDir(), `${conversationId}.json`);
}

/** Record host session metadata emitted by Antigravity's SessionStart hook. */
export function recordHostSession(payload) {
  const id = String(payload?.conversationId || "").trim();
  const file = sessionFile(id);
  if (!file) return null;
  ensureDir(sessionsDir());
  const record = {
    conversationId: id,
    workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths.map(String) : [],
    transcriptPath: payload.transcriptPath ? String(payload.transcriptPath) : null,
    artifactDirectoryPath: payload.artifactDirectoryPath ? String(payload.artifactDirectoryPath) : null,
    cwd: payload.cwd ? String(payload.cwd) : null,
    modelName: payload.modelName ? String(payload.modelName) : null,
    updatedAt: new Date().toISOString(),
  };
  writeJson(file, record);
  pruneOldSessions();
  return record;
}

export function readHostSession(conversationId) {
  const file = sessionFile(conversationId);
  if (!file) return null;
  const rec = readJson(file, null);
  if (!rec || rec.conversationId !== conversationId) return null;
  return rec;
}

function pruneOldSessions(now = Date.now()) {
  try {
    const dir = sessionsDir();
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const full = join(dir, name);
      try {
        if (now - statSync(full).mtimeMs > SESSION_TTL_MS) rmSync(full, { force: true });
      } catch {}
    }
  } catch {}
}

/** Resolve the current Antigravity host session ID and where it came from. */
export function resolveHostSession(explicitId = null) {
  const clean = explicitId && SESSION_ID_SAFE_RE.test(String(explicitId).trim()) ? String(explicitId).trim() : null;
  if (clean) return { id: clean, source: "session argument" };
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && SESSION_ID_SAFE_RE.test(process.env.ANTIGRAVITY_CONVERSATION_ID)) {
    return { id: process.env.ANTIGRAVITY_CONVERSATION_ID, source: "ANTIGRAVITY_CONVERSATION_ID" };
  }
  if (process.env.AGY_CODEX_SESSION_ID && SESSION_ID_SAFE_RE.test(process.env.AGY_CODEX_SESSION_ID)) {
    return { id: process.env.AGY_CODEX_SESSION_ID, source: "AGY_CODEX_SESSION_ID" };
  }
  return { id: null, source: null };
}

/** Known Antigravity app-data directories where transcripts live (App 2.0, IDE, CLI). */
export function allowedTranscriptRoots() {
  if (process.env.AGY_APP_DATA_DIR) {
    return [resolve(process.env.AGY_APP_DATA_DIR)];
  }
  const base = join(homedir(), ".gemini");
  return [
    join(base, "antigravity"),
    join(base, "antigravity-ide"),
    join(base, "antigravity-cli"),
  ];
}

function isInsideReal(rootDir, realFile) {
  const realRoot = realpathSync(rootDir);
  const a = IS_WIN ? realRoot.toLowerCase() : realRoot;
  const b = IS_WIN ? realFile.toLowerCase() : realFile;
  const rel = relative(a, b);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Validate an explicit `--source` transcript path: regular .jsonl file inside Antigravity app data (symlinks refused). */
export function validateSource(src) {
  const full = isAbsolute(src) ? src : resolve(src);
  if (!full.toLowerCase().endsWith(".jsonl")) throw new Error(`Not a .jsonl transcript: ${full}`);
  let st;
  try { st = lstatSync(full); } catch { throw new Error(`Transcript not found: ${full}`); }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`The transcript must be a regular file, not a link: ${full}`);
  const realFile = realpathSync(full);
  const roots = allowedTranscriptRoots().filter((r) => existsSync(r));
  if (!roots.length) throw new Error(`Antigravity data directory was not found (${allowedTranscriptRoots().join(", ")}).`);
  if (!roots.some((r) => isInsideReal(r, realFile))) {
    throw new Error(`The transcript must be inside an Antigravity data directory (${roots.join(", ")}).`);
  }
  return canonicalPath(full);
}

/**
 * Pick the transcript for `/codex transfer`:
 *   1. Explicit `--source` (validated; invalid path throws);
 *   2. SessionStart record strictly matching `session` (verified regular .jsonl file, non-symlink);
 *   3. Never guesses another session's transcript; returns `{ path: null, why }` to rely on the brief alone.
 */
export function pickTranscript({ source = null, session = null } = {}) {
  if (source) return { path: validateSource(source), how: "given with --source" };
  if (!session) {
    return { path: null, why: "no Antigravity session was provided" };
  }
  const rec = readHostSession(session);
  if (!rec) {
    return { path: null, why: "the plugin's SessionStart hook did not record this session's transcript" };
  }
  if (rec.conversationId !== session) {
    return { path: null, why: "recorded session id did not match the active session" };
  }
  const hookPath = rec.transcriptPath;
  if (!hookPath) {
    return { path: null, why: "SessionStart did not include a transcriptPath" };
  }
  let st = null;
  try { st = lstatSync(hookPath); } catch {}
  if (!st) return { path: null, why: `this session's transcript was not found at ${hookPath}` };
  if (!hookPath.toLowerCase().endsWith(".jsonl") || st.isSymbolicLink() || !st.isFile()) {
    return { path: null, why: `${hookPath} is not a regular .jsonl file` };
  }
  return { path: canonicalPath(hookPath), how: "this Antigravity session" };
}

/** Copy the transcript into a private per-job directory with mode 0600 (mounted read-only for Codex). */
export function copyTranscript(src, destDir) {
  ensureDir(destDir);
  const dest = join(destDir, basename(src));
  copyFileSync(src, dest);
  try { chmodSync(dest, 0o600); } catch {}
  return canonicalPath(dest);
}
