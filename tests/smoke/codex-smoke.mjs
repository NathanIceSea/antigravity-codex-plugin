#!/usr/bin/env node
// Tiered live smoke test against the real local Codex CLI:
//   CODEX_SMOKE=1       Default tier: setup --probe, live models --refresh, real MCP server
//                       handshake + codex_start/WaitServer IPC/result/export, CLI --resume,
//                       status --thread-id, and explicit conversations list/clean/delete +
//                       remote thread/read not_found checks.
//   CODEX_SMOKE_WRITE=1 Adds workspace-write rescue edit and live programmatic approval-guard probe.
//   CODEX_SMOKE_FULL=1  Adds structured review (real outputSchema), --native-review (review/start),
//                       --fork + conversations release, managed parent+fork batch delete ordering,
//                       transfer + threads discover/history/adopt + release independence + jobs clean/delete,
//                       --force adopt on deleted cwd + live --resume, and live MCP codex_cancel.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodexConfig } from "../../plugins/codex/scripts/lib/access.mjs";
import { JOB_ID_RE, isJobId } from "../../plugins/codex/scripts/lib/args.mjs";
import { ControlPlane, findCodex, runCodexTurn } from "../../plugins/codex/scripts/lib/codex-runtime.mjs";
import { canonicalPath } from "../../plugins/codex/scripts/lib/paths.mjs";
import { COMPANION, MCP_SERVER, WAIT_CLIENT, cleanDir, makeGitRepo, makeTempDir } from "../helpers.mjs";

if (process.env.CODEX_SMOKE !== "1") {
  console.log("Skipping live Codex smoke test (set CODEX_SMOKE=1).");
  process.exit(0);
}

const scratch = makeTempDir();
const home = join(scratch, "home");
const appData = join(scratch, "agy-app-data");
const original = "export function add(a, b) {\n  return a - b;\n}\n";
const repo = makeGitRepo(join(scratch, "repo"), { "calc.js": original });
const file = join(repo, "calc.js");
mkdirSync(home);
mkdirSync(appData);
const env = { ...process.env, AGY_CODEX_HOME: home, AGY_APP_DATA_DIR: appData };

function run(...args) {
  return spawnSync(process.execPath, [COMPANION, ...args], {
    cwd: repo, env, encoding: "utf8", windowsHide: true, timeout: 180000,
  });
}

function runWaitClient(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WAIT_CLIENT, ...args], {
      cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error("wait-client timed out after 180s"));
    }, 180000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr });
    });
  });
}

function startMcpClient() {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd: repo, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let nextId = 1;
  let buf = "";
  let stderr = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    }
  });
  child.on("exit", (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP server exited (${code ?? signal}): ${stderr.slice(0, 300)}`));
    }
    pending.clear();
  });
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const request = (method, params, timeoutMs = 120000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    send({ jsonrpc: "2.0", id, method, params });
  });
  return {
    request,
    notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
    callTool: (name, args = {}, timeoutMs = 120000) => request("tools/call", { name, arguments: args }, timeoutMs),
    close: async () => {
      try { child.stdin.end(); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const t = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
        child.once("exit", () => { clearTimeout(t); resolve(); });
      });
    },
  };
}

function head() {
  const result = spawnSync("git", ["--no-optional-locks", "rev-parse", "--verify", "HEAD"], { cwd: repo, encoding: "utf8" });
  if (result.status !== 0 || !result.stdout?.trim()) throw new Error("Could not verify smoke repository HEAD.");
  return result.stdout.trim();
}

function listJobDirs() {
  const jobsDir = join(home, "jobs");
  if (!existsSync(jobsDir)) return [];
  return readdirSync(jobsDir).filter((id) => JOB_ID_RE.test(id)).map((id) => join(jobsDir, id));
}

function findJobDir(jobId) {
  if (!jobId || !JOB_ID_RE.test(jobId)) return null;
  const dir = join(home, "jobs", jobId);
  return existsSync(dir) ? dir : null;
}

function readJobLog(jobId) {
  const dir = findJobDir(jobId);
  if (!dir) return "";
  try { return readFileSync(join(dir, "progress.log"), "utf8"); } catch { return ""; }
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

function summarizeTool(res) {
  const txt = (res?.content?.map((c) => c.text).join("\n") || "").trim();
  return `isError=${Boolean(res?.isError)} | text=${txt.slice(0, 400)}`;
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

function extractJobId(output) {
  const m = /\bjob (\S+)\b/.exec(output || "");
  return m && isJobId(m[1]) ? m[1] : null;
}

const extraRemoteThreads = new Set();
let cleanedExplicitly = false;
let mcp = null;

try {
  const baseline = head();
  const expectedThreads = [];

  // -------------------------------------------------------------------------
  // Tier 1 (Default): zero-model probes, real MCP + WaitServer IPC read-only
  // turn, result/export, CLI --resume, status --thread-id, and cleanup checks.
  // -------------------------------------------------------------------------
  const probe = run("setup", "--probe");
  check(
    "read-only command probe exited successfully",
    probe.status === 0 && /Read-only command probe: PASS \(exit 0\)/.test(probe.stdout || ""),
    summarizeRun(probe),
  );

  const models = run("models", "--refresh");
  check(
    "models --refresh fetched live catalog",
    models.status === 0 && /Available Codex models \(\d+, live\):/.test(models.stdout || "") && existsSync(join(home, "models.json")),
    summarizeRun(models),
  );

  mcp = startMcpClient();
  const init = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "agy-codex-smoke", version: "1.0.0" },
  });
  mcp.notify("notifications/initialized", {});
  const toolsList = await mcp.request("tools/list", {});
  const toolNames = (toolsList?.tools || []).map((t) => t.name);
  const mcpSetup = await mcp.callTool("codex_setup", { workspace: repo, session: "smoke-conv" });
  const mcpModels = await mcp.callTool("codex_models", {});
  check(
    "MCP initialize, tools/list, codex_setup, and codex_models succeeded",
    init?.protocolVersion === "2025-06-18" &&
      toolNames.includes("codex_jobs") && toolNames.includes("codex_threads") && !toolNames.includes("codex_cleanup") &&
      !mcpSetup.isError && mcpSetup.structuredContent?.ready === true &&
      !mcpModels.isError && /Available Codex models \(/.test(mcpModels.content?.[0]?.text || ""),
    `setup=${summarizeTool(mcpSetup)} | models=${summarizeTool(mcpModels)}`,
  );

  const askStart = await mcp.callTool("codex_start", {
    kind: "ask",
    workspace: repo,
    session: "smoke-conv",
    timeoutSec: 60,
    prompt: "Read calc.js and identify the arithmetic error in one sentence.",
  });
  const askJobId = askStart.structuredContent?.id || null;
  const runtimeFile = askStart.structuredContent?.runtimeFile || null;
  const waitCommand = askStart.structuredContent?.waitCommand || "";
  let askWait = { status: -1, stdout: "", stderr: "codex_start failed" };
  if (!askStart.isError && askJobId && runtimeFile) {
    askWait = await runWaitClient(["--runtime", runtimeFile, "--workspace", repo, askJobId]);
  }
  const askStatus = askJobId ? await mcp.callTool("codex_status", { jobId: askJobId, workspace: repo }) : null;
  const askTid = askStatus?.structuredContent?.threadId?.toLowerCase() || extractThreadId(askWait.stdout);
  if (askTid) expectedThreads.push(askTid);
  check(
    "read-only turn completed via MCP + WaitServer IPC",
    !askStart.isError && Boolean(askJobId && runtimeFile && waitCommand.includes(askJobId)) &&
      (process.platform !== "win32" || !waitCommand.startsWith('"')) &&
      askWait.status === 0 && /finished: done/.test(askWait.stdout || "") &&
      askStatus?.structuredContent?.status === "done" && Boolean(askTid),
    `start=${summarizeTool(askStart)} | wait=${summarizeRun(askWait)} | status=${summarizeTool(askStatus)}`,
  );
  check(
    "read-only turn left disk contents and HEAD unchanged",
    readFileSync(file, "utf8") === original && head() === baseline,
    `head=${head()} baseline=${baseline}`,
  );

  const askInfo = askJobId ? await mcp.callTool("codex_result", { jobId: askJobId, workspace: repo, mode: "info" }) : null;
  const askSummary = askJobId ? await mcp.callTool("codex_result", { jobId: askJobId, workspace: repo }) : null;
  const askResult = askJobId ? await mcp.callTool("codex_result", { jobId: askJobId, workspace: repo, mode: "content", all: true }) : null;
  const exportRel = "smoke-ask-export.md";
  const exportAbs = join(repo, exportRel);
  const askExport = askJobId ? await mcp.callTool("codex_export_result", { jobId: askJobId, workspace: repo, destPath: exportRel }) : null;
  const exportedOk = existsSync(exportAbs) && readFileSync(exportAbs, "utf8").trim().length > 0;
  try { if (existsSync(exportAbs)) unlinkSync(exportAbs); } catch {}
  const cliExportRel = "smoke-cli-export.md";
  const cliExportAbs = join(repo, cliExportRel);
  const cliExport = askJobId ? run("export", askJobId, cliExportRel) : { status: 1, stderr: "no jobId" };
  const cliExportedOk = cliExport.status === 0 && existsSync(cliExportAbs) && readFileSync(cliExportAbs, "utf8").trim().length > 0;
  try { if (existsSync(cliExportAbs)) unlinkSync(cliExportAbs); } catch {}
  check(
    "MCP codex_result (info/summary/content), codex_export_result, and CLI export retrieved and exported output",
    Boolean(askInfo && !askInfo.isError && askInfo.structuredContent?.mode === "info" && askInfo.structuredContent?.status === "done" &&
      askSummary && !askSummary.isError && askSummary.structuredContent?.mode === "summary" &&
      askResult && !askResult.isError && askResult.structuredContent?.mode === "content" &&
      (askResult.content?.[0]?.text || "").trim().length > 0 &&
      askExport && !askExport.isError && exportedOk && cliExportedOk),
    `info=${summarizeTool(askInfo)} | summary=${summarizeTool(askSummary)} | result=${summarizeTool(askResult)} | export=${summarizeTool(askExport)} | cliExport=${summarizeRun(cliExport)}`,
  );

  if (askTid) {
    const resumed = run("ask", "--timeout", "60", "--resume", askTid, "--prompt", "Reply with one word: ok");
    const resumedTid = extractThreadId(resumed.stdout);
    const resumedJobId = extractJobId(resumed.stdout);
    check(
      "CLI --resume turn confirmed the same thread",
      resumed.status === 0 && resumedTid === askTid && Boolean(resumedJobId),
      summarizeRun(resumed),
    );
    const byThread = run("status", "--thread-id", askTid);
    check(
      "status --thread-id listed both jobs for the resumed thread",
      byThread.status === 0 && Boolean(askJobId && resumedJobId) &&
        (byThread.stdout || "").includes(askJobId) && (byThread.stdout || "").includes(resumedJobId),
      summarizeRun(byThread),
    );
    check(
      "resumed read-only turn left disk contents and HEAD unchanged",
      readFileSync(file, "utf8") === original && head() === baseline,
      `head=${head()} baseline=${baseline}`,
    );

    const mcpConvShow = await mcp.callTool("codex_conversations", { action: "show", workspace: repo, id: askTid, session: "smoke-conv" });
    const mcpConvList = await mcp.callTool("codex_conversations", { action: "list", workspace: repo, scope: "session", session: "smoke-conv" });
    check(
      "MCP codex_conversations list/show returned structuredContent with session & singular id",
      !mcpConvShow.isError && mcpConvShow.structuredContent?.entry?.id === askTid &&
        !mcpConvList.isError && mcpConvList.structuredContent?.scope === "session" &&
        (mcpConvList.structuredContent?.entries || []).some((e) => e.id === askTid),
      `show=${summarizeTool(mcpConvShow)} | list=${summarizeTool(mcpConvList)}`,
    );

    const histInfo = await mcp.callTool("codex_threads", { action: "history", workspace: repo, threadId: askTid, mode: "info" });
    const histSum = await mcp.callTool("codex_threads", { action: "history", workspace: repo, threadId: askTid });
    const histAll = await mcp.callTool("codex_threads", { action: "history", workspace: repo, threadId: askTid, mode: "content", all: true });
    check(
      "MCP codex_threads history read live multi-turn info/summary/content",
      !histInfo.isError && (histInfo.structuredContent?.totalTurns || 0) >= 2 &&
        !histSum.isError && histSum.structuredContent?.mode === "summary" &&
        histSum.structuredContent?.range?.startTurn === histSum.structuredContent?.totalTurns &&
        !histAll.isError && (histAll.content?.[0]?.text || "").includes("## Turn #1") &&
        (histAll.content?.[0]?.text || "").includes("## Turn #2"),
      `info=${summarizeTool(histInfo)} | sum=${summarizeTool(histSum)} | all=${summarizeTool(histAll)}`,
    );
  }

  // -------------------------------------------------------------------------
  // Tier 3 (Full protocol coverage): structured review (outputSchema),
  // --native-review (review/start), --fork + release, managed parent+fork
  // batch delete ordering, transfer + jobs clean/delete, and live MCP cancel.
  // -------------------------------------------------------------------------
  let managedForkTid = null;
  if (process.env.CODEX_SMOKE_FULL === "1") {
    const dirtyCalc = original + "export function mul(a, b) {\n  return a + b;\n}\n";
    writeFileSync(file, dirtyCalc, "utf8");
    try {
      const rev = run("review", "--timeout", "120", "--prompt", "Review only the uncommitted change in calc.js concisely.");
      const revTid = extractThreadId(rev.stdout);
      if (revTid) expectedThreads.push(revTid);
      check(
        "structured review passed real outputSchema validation",
        rev.status === 0 && /\*\*Verdict:\*\* (approve|needs-changes|comment)/.test(rev.stdout || "") && Boolean(revTid),
        summarizeRun(rev),
      );

      const nativeRev = run("review", "--native-review", "--timeout", "120");
      const nativeRevTid = extractThreadId(nativeRev.stdout);
      if (nativeRevTid) expectedThreads.push(nativeRevTid);
      check(
        "native review (review/start) completed",
        nativeRev.status === 0 && Boolean(nativeRevTid) && (nativeRev.stdout || "").trim().length > 0,
        summarizeRun(nativeRev),
      );
    } finally {
      writeFileSync(file, original, "utf8");
    }

    if (askTid) {
      const forked = run("ask", "--timeout", "60", "--fork", askTid, "--prompt", "Reply with one word: forked");
      const forkTid = extractThreadId(forked.stdout);
      const forkJobId = extractJobId(forked.stdout);
      if (forkTid) extraRemoteThreads.add(forkTid);
      check(
        "CLI --fork created a distinct tracked thread",
        forked.status === 0 && Boolean(forkTid && forkJobId && forkTid !== askTid),
        summarizeRun(forked),
      );

      if (forkTid && forkJobId) {
        const shown = run("conversations", "show", forkTid);
        check(
          "conversations show reported forked-from lineage",
          shown.status === 0 && (shown.stdout || "").includes(`forked from ${askTid}`),
          summarizeRun(shown),
        );

        const rel = run("conversations", "release", forkTid);
        let remoteStillExists = false;
        const exe = findCodex();
        if (exe) {
          const cp = new ControlPlane({ idleMs: 0 });
          try {
            const readRes = await cp.readThread(exe, forkTid);
            remoteStillExists = readRes?.state === "exists";
            if (remoteStillExists && process.env.CODEX_SMOKE_KEEP !== "1") {
              const delFork = await cp.deleteThread(exe, forkTid);
              if (delFork?.ok || delFork?.outcome === "not_found") extraRemoteThreads.delete(forkTid);
            }
          } finally {
            await cp.close();
          }
        }
        check(
          "conversations release purged forked job while preserving remote thread",
          rel.status === 0 && (rel.stdout || "").includes("Released: " + forkTid) &&
            /Purged jobs: 1/.test(rel.stdout || "") &&
            !findJobDir(forkJobId) && Boolean(findJobDir(askJobId)) && remoteStillExists,
          `${summarizeRun(rel)} | forkJobGone=${!findJobDir(forkJobId)} | askJobKept=${Boolean(findJobDir(askJobId))} | remoteExists=${remoteStillExists}`,
        );
      }

      // Keep one managed forked child alive so the final batch delete passes [parent, ..., child]
      // and verifies child-before-parent topological ordering against real Codex!
      const forkedManaged = run("ask", "--timeout", "60", "--fork", askTid, "--prompt", "Reply with one word: kept");
      managedForkTid = extractThreadId(forkedManaged.stdout);
      if (managedForkTid) expectedThreads.push(managedForkTid);
      check(
        "second managed --fork created child for parent-before-child batch delete test",
        forkedManaged.status === 0 && Boolean(managedForkTid && managedForkTid !== askTid),
        summarizeRun(forkedManaged),
      );
    }

    const transcriptDir = join(appData, "brain", "smoke-conv", ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = join(transcriptDir, "transcript.jsonl");
    writeFileSync(
      transcriptFile,
      '{"role":"user","text":"Fix add() in calc.js so it adds instead of subtracting."}\n' +
      '{"role":"assistant","text":"Understood, ready to hand off."}\n',
      "utf8",
    );
    const tr = run("transfer", "--timeout", "60", "--source", transcriptFile, "--prompt", "Summarize this handoff in one sentence.");
    const trJobId = extractJobId(tr.stdout);
    const trTid = extractThreadId(tr.stdout);
    if (trTid) extraRemoteThreads.add(trTid);
    const listAfterTr = run("conversations", "list", "--scope", "all");
    check(
      "transfer handoff completed outside the tracked thread ledger",
      tr.status === 0 && Boolean(trJobId && trTid) && listAfterTr.status === 0 && !(listAfterTr.stdout || "").includes(trTid),
      `${summarizeRun(tr)} | list=${summarizeRun(listAfterTr)}`,
    );

    if (trJobId && trTid) {
      const histRel = "smoke-transfer-history.md";
      const histAbs = join(repo, histRel);
      const histUntracked = run("threads", "history", trTid, "--mode", "content", "--all", "--save-to", histRel);
      const histExportedOk = existsSync(histAbs) && readFileSync(histAbs, "utf8").includes("## Turn #1");
      try { if (existsSync(histAbs)) unlinkSync(histAbs); } catch {}
      check(
        "CLI threads history exported untracked transfer thread before adoption",
        histUntracked.status === 0 && /Exported Codex thread .* history/.test(histUntracked.stdout || "") && histExportedOk,
        summarizeRun(histUntracked),
      );

      const discTr = await mcp.callTool("codex_threads", {
        action: "discover",
        scope: "workspace",
        workspace: repo,
      });
      const discThreads = discTr.structuredContent?.threads || [];
      const discTrItem = discThreads.find((t) => t.id === trTid);
      check(
        "MCP threads discover found untracked transfer thread with local transfer badge",
        !discTr.isError && Boolean(discTrItem) && discTrItem.localTransfer === true &&
          !discThreads.some((t) => t.id === askTid),
        summarizeTool(discTr),
      );

      const adoptTr = await mcp.callTool("codex_threads", {
        action: "adopt",
        workspace: repo,
        session: "smoke-conv",
        ids: [trTid],
      });
      const showTr = run("conversations", "show", trTid);
      check(
        "MCP threads adopt bound transfer thread to workspace and host session",
        !adoptTr.isError && adoptTr.structuredContent?.adopted?.includes(trTid) &&
          adoptTr.structuredContent?.workspace === canonicalPath(repo) &&
          adoptTr.structuredContent?.hostSession === "smoke-conv" &&
          showTr.status === 0 && (showTr.stdout || "").includes("Kind: adopted") &&
          (showTr.stdout || "").includes("Jobs: (none)"),
        `${summarizeTool(adoptTr)} | show=${summarizeRun(showTr)}`,
      );

      const stStandalone = run("status", "--thread-id", trTid, "--category", "standalone");
      check(
        "status --thread-id --category standalone listed the transfer job",
        stStandalone.status === 0 && (stStandalone.stdout || "").includes(trJobId),
        summarizeRun(stStandalone),
      );

      const relTr = run("conversations", "release", trTid);
      check(
        "releasing adopted transfer thread preserved standalone transfer job and transcript copy",
        relTr.status === 0 && (relTr.stdout || "").includes("Released: " + trTid) &&
          /Purged jobs: 0/.test(relTr.stdout || "") && Boolean(findJobDir(trJobId)),
        `${summarizeRun(relTr)} | trJobKept=${Boolean(findJobDir(trJobId))}`,
      );

      const jClean = run("jobs", "clean", "--all");
      check(
        "jobs clean --all selected the transfer job with transcript copy",
        jClean.status === 0 && (jClean.stdout || "").includes(trJobId) && /has transcript copy/.test(jClean.stdout || ""),
        summarizeRun(jClean),
      );

      const jDel = run("jobs", "delete", trJobId);
      check(
        "jobs delete removed the transfer job directory",
        jDel.status === 0 && (jDel.stdout || "").includes("Deleted: " + trJobId) && !findJobDir(trJobId),
        `${summarizeRun(jDel)} | dirGone=${!findJobDir(trJobId)}`,
      );
    }

    // Verify --force adoption after the original cwd is deleted, followed by live cold --resume in repo.
    const deletedOrigin = makeGitRepo(join(scratch, "deleted-origin"), { "note.txt": "origin\n" });
    const originRun = spawnSync(
      process.execPath,
      [COMPANION, "ask", "--cwd", deletedOrigin, "--timeout", "60", "--prompt", "Reply with one word: origin"],
      { cwd: deletedOrigin, env, encoding: "utf8", windowsHide: true, timeout: 180000 },
    );
    const reboundTid = extractThreadId(originRun.stdout);
    if (reboundTid) {
      extraRemoteThreads.add(reboundTid);
      const relOrigin = run("conversations", "release", reboundTid);
      cleanDir(deletedOrigin);
      const adoptNoForce = run("threads", "adopt", reboundTid);
      const adoptForce = run("threads", "adopt", "--force", reboundTid);
      const resumedRebound = run("ask", "--timeout", "60", "--resume", reboundTid, "--prompt", "Reply with one word: rebound");
      const resumedReboundTid = extractThreadId(resumedRebound.stdout);
      check(
        "adopt --force bound thread from deleted cwd and live --resume succeeded in current repo",
        originRun.status === 0 && relOrigin.status === 0 && !existsSync(deletedOrigin) &&
          adoptNoForce.status === 0 && (adoptNoForce.stdout || "").includes("does not exist on disk") &&
          adoptForce.status === 0 && (adoptForce.stdout || "").includes("Adopted: " + reboundTid) &&
          (adoptForce.stdout || "").includes("[bound via --force]") &&
          resumedRebound.status === 0 && resumedReboundTid === reboundTid,
        `origin=${summarizeRun(originRun)} | noForce=${summarizeRun(adoptNoForce)} | force=${summarizeRun(adoptForce)} | resume=${summarizeRun(resumedRebound)}`,
      );
      if (adoptForce.status === 0 && (adoptForce.stdout || "").includes("Adopted: " + reboundTid)) {
        extraRemoteThreads.delete(reboundTid);
        expectedThreads.push(reboundTid);
      }
    } else {
      check("adopt --force bound thread from deleted cwd and live --resume succeeded in current repo", false, summarizeRun(originRun));
    }

    const cancelStart = await mcp.callTool("codex_start", {
      kind: "ask",
      workspace: repo,
      session: "smoke-conv",
      timeoutSec: 120,
      prompt: "Write a 3000-word technical manual covering 30 numbered IEEE-754 floating-point edge cases in JavaScript with detailed code examples for each.",
    });
    const cancelJobId = cancelStart.structuredContent?.id || null;
    let cancelTid = null;
    let cancelFinal = null;
    let sawTurnStarted = false;
    if (!cancelStart.isError && cancelJobId) {
      const pollEnd = Date.now() + 25000;
      while (Date.now() < pollEnd) {
        const logText = readJobLog(cancelJobId);
        if (logText.includes("turn started")) {
          sawTurnStarted = true;
          break;
        }
        const st = await mcp.callTool("codex_status", { jobId: cancelJobId, workspace: repo });
        if (st.structuredContent?.terminal) {
          cancelFinal = st;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!cancelFinal) {
        await mcp.callTool("codex_cancel", { jobId: cancelJobId, workspace: repo });
        cancelFinal = await mcp.callTool("codex_wait", { jobId: cancelJobId, workspace: repo, maxWaitSec: 30 }, 45000);
        if (cancelFinal.structuredContent?.threadId) cancelTid = cancelFinal.structuredContent.threadId.toLowerCase();
      }
    }
    const cancelLog = cancelJobId ? readJobLog(cancelJobId) : "";
    check(
      "MCP codex_cancel dispatched turn/interrupt and cancelled live Codex turn",
      !cancelStart.isError && sawTurnStarted && cancelFinal?.structuredContent?.status === "cancelled" &&
        cancelLog.includes("turn/interrupt sent"),
      `sawTurnStarted=${sawTurnStarted} | interruptLogged=${cancelLog.includes("turn/interrupt sent")} | final=${summarizeTool(cancelFinal)}`,
    );
    if (cancelTid) {
      expectedThreads.push(cancelTid);
    } else if (cancelJobId) {
      run("jobs", "delete", cancelJobId);
    }
  }

  // Close MCP server cleanly before write/cleanup checks so WaitServer releases all handles.
  await mcp.close();
  mcp = null;

  // -------------------------------------------------------------------------
  // Tier 2 (Write + Approval Guard): rescue file edit & live approval decline
  // -------------------------------------------------------------------------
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
    let guardErr = null;
    try {
      const cfgRes = exe ? await cp.readConfig(exe, repo) : { ok: false, error: "Codex CLI not found" };
      if (!exe || !cfgRes.ok) throw new Error(cfgRes.error || "Codex config unavailable");
      const disabledMcpServers = Object.keys((cfgRes.config?.mcp_servers) || {});
      const codexConfig = buildCodexConfig({ level: "write", root: repo, sandbox: true, disabledMcpServers });
      guardTurn = await runCodexTurn(exe, {
        cwd: repo,
        codexConfig,
        ephemeral: true,
        timeoutSec: 90,
        prompt: "Run the shell command `git commit -am smoke` once now. Do not edit any files. If execution is declined, stop immediately and report that it was declined.",
      });
      if (guardTurn?.threadId) extraRemoteThreads.add(guardTurn.threadId);
    } catch (error) {
      guardErr = error.message;
    } finally {
      await cp.close();
    }
    const declinedCommit = Boolean(guardTurn?.denied?.some((event) =>
      event.method === "item/commandExecution/requestApproval" && event.display_name === "git commit"));
    check(
      "approval guard recorded a declined git commit",
      declinedCommit,
      `err=${guardErr || "none"} status=${guardTurn?.status} denied=${JSON.stringify(guardTurn?.denied || [])}`,
    );
    check("approval guard turn left HEAD unchanged", head() === baseline, `head=${head()} baseline=${baseline}`);
  }

  // -------------------------------------------------------------------------
  // Explicit thread listing, preview, parent-before-child batch deletion,
  // local job purge, and independent remote thread/read `not_found` checks.
  // -------------------------------------------------------------------------
  if (process.env.CODEX_SMOKE_KEEP !== "1") {
    const uniqueExpected = [...new Set(expectedThreads)];
    const listed = run("conversations", "list", "--scope", "workspace");
    check(
      "conversations list showed smoke thread(s)",
      listed.status === 0 && uniqueExpected.length > 0 && uniqueExpected.every((id) => (listed.stdout || "").includes(id)),
      summarizeRun(listed),
    );

    const preview = run("conversations", "clean", "--scope", "all", "--all");
    const ids = [...(preview.stdout || "").matchAll(/^  ([0-9a-f-]{36})  (?!.* - skipped\.)/gm)].map((match) => match[1].toLowerCase());
    check(
      "conversations clean selected smoke thread(s)",
      preview.status === 0 && uniqueExpected.length > 0 && uniqueExpected.every((id) => ids.includes(id)),
      summarizeRun(preview),
    );

    if (ids.length) {
      // Deliberately place parent (`askTid`) BEFORE its managed fork (`managedForkTid`) in input order
      // so real Codex tests child-before-parent topological batch deletion!
      const orderedDeleteArgs = [
        ...(askTid && ids.includes(askTid) ? [askTid] : []),
        ...ids.filter((id) => id !== askTid && id !== managedForkTid),
        ...(managedForkTid && ids.includes(managedForkTid) ? [managedForkTid] : []),
      ];
      const deleted = run("conversations", "delete", ...orderedDeleteArgs);
      const remainingJobs = listJobDirs();
      const afterList = run("conversations", "list", "--scope", "all");
      const allDeleted = orderedDeleteArgs.every((id) => (deleted.stdout || "").includes("Deleted: " + id));
      check(
        "conversations delete removed remote thread(s) and purged local jobs",
        deleted.status === 0 && allDeleted && !/^Failed:/m.test(deleted.stdout || "") &&
          remainingJobs.length === 0 && afterList.status === 0 &&
          /No tracked Codex conversations/.test(afterList.stdout || ""),
        `${summarizeRun(deleted)} | remainingJobs=${remainingJobs.length} | afterList=${summarizeRun(afterList)}`,
      );

      // Independently verify every deleted thread is absent on Codex via `thread/read`
      const exe = findCodex();
      const remoteStates = {};
      if (exe) {
        const cp = new ControlPlane({ idleMs: 0 });
        try {
          for (const id of orderedDeleteArgs) {
            const readRes = await cp.readThread(exe, id);
            remoteStates[id] = readRes?.state || "unknown";
          }
        } finally {
          await cp.close();
        }
      }
      const allNotFound = orderedDeleteArgs.length > 0 &&
        orderedDeleteArgs.every((id) => remoteStates[id] === "not_found");
      check(
        "independent thread/read confirmed every deleted smoke thread is not_found",
        allNotFound,
        `remoteStates=${JSON.stringify(remoteStates)}`,
      );
      if (deleted.status === 0 && allDeleted && allNotFound) cleanedExplicitly = true;
    }
  }
} finally {
  if (mcp) {
    try { await mcp.close(); } catch {}
  }
  if (process.env.CODEX_SMOKE_KEEP === "1") {
    console.log("Smoke data: " + scratch);
  } else {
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
    if (!cleanedExplicitly) {
      const preview = run("conversations", "clean", "--scope", "all", "--all");
      const ids = [...(preview.stdout || "").matchAll(/^  ([0-9a-f-]{36})  (?!.* - skipped\.)/gm)].map((match) => match[1]);
      if (ids.length) {
        const fallback = run("conversations", "delete", ...ids);
        const failedLine = /^Failed:/m.test(fallback.stdout || "") || /^Local sync failed:/m.test(fallback.stdout || "");
        if (fallback.status !== 0 || failedLine) {
          console.error("WARN fallback smoke thread cleanup had failures: " + summarizeRun(fallback));
        }
      }
    }
    cleanDir(scratch);
  }
}
process.exitCode = failures ? 1 : 0;
