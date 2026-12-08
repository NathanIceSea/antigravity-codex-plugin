// Shared test utilities: isolated temp directories, git repositories, and fake Codex env.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const PLUGIN_ROOT = REPO_ROOT;
export const FAKE_CODEX = join(HERE, "fixtures", "fake-codex.mjs");
export const MCP_SERVER = join(PLUGIN_ROOT, "scripts", "mcp-server.mjs");
export const COMPANION = join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
export const WAIT_CLIENT = join(PLUGIN_ROOT, "scripts", "wait-client.mjs");
export const SESSION_HOOK = join(PLUGIN_ROOT, "scripts", "session-hook.mjs");

export function makeTempDir(prefix = "agy-codex-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return process.platform === "win32" ? realpathSync.native(dir) : realpathSync(dir);
}

export function cleanDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}

export function runGit(cwd, args, extraEnv = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      LC_ALL: "C",
      ...extraEnv,
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

export function makeGitRepo(dir, files = { "src/calc.js": "export const add = (a, b) => a + b;\n" }) {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

export function makeFakeEnv(baseDir, extra = {}) {
  const home = join(baseDir, "plugin-data");
  const fakeState = join(baseDir, "fake-codex-state.json");
  const appData = join(baseDir, "agy-app-data");
  mkdirSync(home, { recursive: true });
  mkdirSync(appData, { recursive: true });
  const base = { ...process.env };
  delete base.ANTIGRAVITY_CONVERSATION_ID;
  delete base.AGY_CODEX_SESSION_ID;
  return {
    ...base,
    AGY_CODEX_HOME: home,
    AGY_CODEX_DATA_DIR: home,
    AGY_CODEX_PLUGIN_ROOT: PLUGIN_ROOT,
    AGY_APP_DATA_DIR: appData,
    AGY_CODEX_SANDBOX: "1",
    CODEX_BIN: FAKE_CODEX,
    FAKE_CODEX_STATE: fakeState,
    ...extra,
  };
}
