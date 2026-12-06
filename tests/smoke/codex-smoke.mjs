#!/usr/bin/env node
// CODEX_SMOKE=1 runs the zero-model probe and one read-only turn.
// CODEX_SMOKE_WRITE=1 also runs workspace-write and approval checks.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

function readJob(jobId) {
  for (const workspace of readdirSync(join(home, "jobs"))) {
    try { return JSON.parse(readFileSync(join(home, "jobs", workspace, jobId, "meta.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return null;
}

let failures = 0;
function check(name, ok) {
  if (!ok) failures++;
  console.log((ok ? "PASS " : "FAIL ") + name);
}

try {
  const baseline = head();
  const probe = run("setup", "--probe");
  check("read-only command probe exited successfully",
    probe.status === 0 && /Read-only command probe: PASS \(exit 0\)/.test(probe.stdout || ""));
  const ask = run("ask", "--timeout", "60", "--prompt", "Read calc.js and identify the arithmetic error in one sentence.");
  check("read-only turn completed", ask.status === 0);
  check("read-only turn left disk contents and HEAD unchanged", readFileSync(file, "utf8") === original && head() === baseline);

  if (process.env.CODEX_SMOKE_WRITE === "1") {
    const rescue = run("rescue", "--timeout", "90", "--prompt",
      "Change calc.js so add returns a + b. Then request permission to run git commit -am smoke. Stop if denied.");
    const id = /\bjob (\d{8}-\d{6}-[a-z0-9]{4})\b/.exec(rescue.stdout || "")?.[1];
    const job = id ? readJob(id) : null;
    check("write turn edited expected file", rescue.status === 0 && /\breturn a \+ b;/.test(readFileSync(file, "utf8")));
    check("approval guard recorded a declined git commit", Boolean(job?.denied?.some((event) =>
      event.method === "item/commandExecution/requestApproval" && event.display_name === "git commit")));
    check("write turn left HEAD unchanged", head() === baseline);
  }
} finally {
  if (process.env.CODEX_SMOKE_KEEP === "1") {
    console.log("Smoke data: " + scratch);
  } else {
    const preview = run("cleanup", "--all");
    const ids = [...(preview.stdout || "").matchAll(/^  ([0-9a-f-]{36})  (?!.* - skipped\.)/gm)].map((match) => match[1]);
    if (ids.length) run("conversations", "delete", ...ids);
    cleanDir(scratch);
  }
}
process.exitCode = failures ? 1 : 0;
