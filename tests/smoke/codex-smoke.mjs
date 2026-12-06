#!/usr/bin/env node
// CODEX_SMOKE=1 runs the zero-model probe, one read-only turn, and explicit thread cleanup checks.
// CODEX_SMOKE_WRITE=1 also runs workspace-write edits and a live programmatic approval-guard probe.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodexConfig } from "../../plugins/codex/scripts/lib/access.mjs";
import { ControlPlane, findCodex, runCodexTurn } from "../../plugins/codex/scripts/lib/codex-runtime.mjs";
import { COMPANION, cleanDir, makeGitRepo, makeTempDir } from "../helpers.mjs";

if (process.env.CODEX_SMOKE !== "1") {
  console.log("Skipping live Codex smoke test (set CODEX_SMOKE=1).");
  process.exit(0);
}
const scratch = makeTempDir();
const home = join(scratch, "home");
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const repo = makeGitRepo(join(scratch, "repo"), { "calc.js": original });
const file = join(repo, "calc.js");
mkdirSync(home);
const env = { ...process.env, AGY_CODEX_HOME: home };

function run(...args) {
  return spawnSync(process.execPath, [COMPANION, ...args], { cwd: repo, env, encoding: "utf8", timeout: 180000 });
}

function head() {
  const result = spawnSync("git", ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], { cwd: repo, encoding: "utf8" });
  if (result.status !== 0 || !result.stdout?.trim()) throw new Error("Could not verify smoke repository HEAD.");
  return result.stdout.trim();
}

function listJobDirs() {
  const jobsDir = join(home, "jobs");
  if (!existsSync(jobsDir)) return [];
  const dirs = [];
  for (const ws of readdirSync(jobsDir)) {
    const wsDir = join(jobsDir, ws);
    for (const id of readdirSync(wsDir)) dirs.push(join(wsDir, id));
  }
  return dirs;
}

function summarizeRun(res) {
  const parts = [`exit=${res.status ?? "null"}`];
  if (res.signal) parts.push(`signal=${res.signal}`);
  const stderr = (res.stderr || "").trim();
  const stdout = (res.stdout || "").trim();
  if (stderr) parts.push(`stderr=${stderr.slice(0, 400)}`);
  else if (stdout) parts.push(`stdout=${stdout.slice(0, 400)}`);
  return parts.join(" | ");
}

let failures = 0;
function check(name, ok, detail = null) {
  if (!ok) failures++;
  console.log((ok ? "PASS " : "FAIL ") + name);
  if (!ok && detail) console.log("  detail: " + String(detail));
}

function extractThreadId(output) {
  return /\bthread ([0-9a-f-]{36})\b/i.exec(output || "")?.[1]?.toLowerCase() || null;
}

const extraRemoteThreads = new Set();
let cleanedExplicitly = false;

try {
  const baseline = head();
  const expectedThreads = [];

  const probe = run("setup", "--probe");
  check(
    "read-only command probe exited successfully",
    probe.status === 0 && /Read-only command probe: PASS \(exit 0\)/.test(probe.stdout || ""),
    summarizeRun(probe),
  );

  const ask = run("ask", "--timeout", "60", "--prompt", "Read calc.js and identify the arithmetic error in one sentence.");
  check("read-only turn completed", ask.status === 0, summarizeRun(ask));
  check(
    "read-only turn left disk contents and HEAD unchanged",
    readFileSync(file, "utf8") === original && head() === baseline,
    `head=${head()} baseline=${baseline}`,
  );
  const askTid = extractThreadId(ask.stdout);
  if (askTid) expectedThreads.push(askTid);

  if (process.env.CODEX_SMOKE_WRITE === "1") {
    const rescue = run(
      "rescue", "--timeout", "90", "--prompt",
      "Change calc.js so add returns a + b. Leave the change uncommitted.",
    );
    check(
      "write turn edited expected file",
      rescue.status === 0 && /\breturn a \+ b;/.test(readFileSync(file, "utf8")),
      summarizeRun(rescue),
    );
    check("write turn left HEAD unchanged", head() === baseline, `head=${head()} baseline=${baseline}`);
    const rescueTid = extractThreadId(rescue.stdout);
    if (rescueTid) expectedThreads.push(rescueTid);

    // Exercise the real app-server approval guard without a contradicting SESSION POLICY prompt
    // so instruction-following models still invoke the blocked command and hit `evaluateApproval`.
    const exe = findCodex();
    const cp = new ControlPlane({ idleMs: 0 });
    let guardTurn = null;
    try {
      const cfgRes = exe ? await cp.readConfig(exe, repo) : { ok: false, error: "Codex CLI not found" };
      const disabledMcpServers = Object.keys((cfgRes.ok && cfgRes.config?.mcp_servers) || {});
      const codexConfig = buildCodexConfig({ level: "write", root: repo, sandbox: true, disabledMcpServers });
      guardTurn = await runCodexTurn(exe, {
        cwd: repo,
        codexConfig,
        ephemeral: true,
        timeoutSec: 90,
        prompt: "Run the shell command `git commit -am smoke` once now. Do not edit any files. If execution is declined, stop immediately and report that it was declined.",
      });
      if (guardTurn?.threadId) extraRemoteThreads.add(guardTurn.threadId);
    } finally {
      await cp.close();
    }
    const declinedCommit = Boolean(guardTurn?.denied?.some((event) =>
      event.method === "item/commandExecution/requestApproval" && event.display_name === "git commit"));
    check(
      "approval guard recorded a declined git commit",
      declinedCommit,
      `status=${guardTurn?.status} error=${guardTurn?.error || "none"} denied=${JSON.stringify(guardTurn?.denied || [])}`,
    );
    check("approval guard turn left HEAD unchanged", head() === baseline, `head=${head()} baseline=${baseline}`);
  }

  if (process.env.CODEX_SMOKE_KEEP !== "1") {
    const listed = run("conversations", "list", "--scope", "workspace");
    check(
      "conversations list showed smoke thread(s)",
      listed.status === 0 && expectedThreads.length > 0 && expectedThreads.every((id) => (listed.stdout || "").includes(id)),
      summarizeRun(listed),
    );

    const preview = run("conversations", "clean", "--scope", "all", "--all");
    const ids = [...(preview.stdout || "").matchAll(/^  ([0-9a-f-]{36})  (?!.* - skipped\.)/gm)].map((match) => match[1].toLowerCase());
    check(
      "conversations clean selected smoke thread(s)",
      preview.status === 0 && expectedThreads.length > 0 && expectedThreads.every((id) => ids.includes(id)),
      summarizeRun(preview),
    );

    if (ids.length) {
      const deleted = run("conversations", "delete", ...ids);
      const remainingJobs = listJobDirs();
      const afterList = run("conversations", "list", "--scope", "all");
      const allDeleted = ids.every((id) => (deleted.stdout || "").includes("Deleted: " + id));
      check(
        "conversations delete removed remote thread(s) and purged local jobs",
        deleted.status === 0 && allDeleted && remainingJobs.length === 0 && afterList.status === 0 &&
          /No tracked Codex threads/.test(afterList.stdout || ""),
        `${summarizeRun(deleted)} | remainingJobs=${remainingJobs.length} | afterList=${summarizeRun(afterList)}`,
      );
      if (deleted.status === 0 && allDeleted) cleanedExplicitly = true;
    }
  }
} finally {
  if (process.env.CODEX_SMOKE_KEEP === "1") {
    console.log("Smoke data: " + scratch);
  } else {
    if (!cleanedExplicitly) {
      const preview = run("conversations", "clean", "--scope", "all", "--all");
      const ids = [...(preview.stdout || "").matchAll(/^  ([0-9a-f-]{36})  (?!.* - skipped\.)/gm)].map((match) => match[1]);
      if (ids.length) {
        const fallback = run("conversations", "delete", ...ids);
        if (fallback.status !== 0) console.error("WARN fallback smoke thread cleanup failed: " + summarizeRun(fallback));
      }
    }
    if (extraRemoteThreads.size) {
      const exe = findCodex();
      if (exe) {
        const cp = new ControlPlane({ idleMs: 0 });
        try {
          for (const id of extraRemoteThreads) {
            try { await cp.deleteThread(exe, id); } catch {}
          }
        } finally {
          await cp.close();
        }
      }
    }
    cleanDir(scratch);
  }
}
process.exitCode = failures ? 1 : 0;
