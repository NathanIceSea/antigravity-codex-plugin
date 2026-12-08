import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { jobPaths } from "../plugins/codex/scripts/lib/jobs.mjs";
import { formatWaitCommand } from "../plugins/codex/scripts/lib/service.mjs";
import { MCP_SERVER, PLUGIN_ROOT, SESSION_HOOK, WAIT_CLIENT, cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

function startMcpClient(env) {
  const child = spawn(process.execPath, [MCP_SERVER], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let nextId = 1;
  let buf = "";
  const pending = new Map();
  child.stdout.setEncoding("utf8");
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
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });
  const request = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  const callTool = (name, args = {}) => request("tools/call", { name, arguments: args });
  const close = async () => {
    try { child.stdin.end(); } catch {}
    await new Promise((r) => {
      child.once("close", r);
      setTimeout(() => { try { child.kill(); } catch {} r(); }, 2000).unref?.();
    });
  };
  return { child, request, notify, callTool, close };
}

function runWaitClient(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WAIT_CLIENT, ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("MCP Server + Background Task WaitServer + decoupled result APIs E2E", () => {
  it("runs full attached flow: codex_start -> wait-client receipt -> codex_result (info/summary/content) -> codex_export_result", async () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    const mcp = startMcpClient(env);
    try {
      const init = await mcp.request("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } });
      assert.equal(init.serverInfo.name, "agy-codex");
      assert.equal(init.protocolVersion, "2025-06-18");
      mcp.notify("notifications/initialized", {});

      // Verify mcp_config.json uses non-colliding server name "agy-codex"
      const mcpCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "mcp_config.json"), "utf8"));
      assert.ok(mcpCfg.mcpServers["agy-codex"], "mcp_config.json must register server under agy-codex");
      assert.equal(mcpCfg.mcpServers.codex, undefined, "generic codex server name must not be used");

      const list = await mcp.request("tools/list");
      assert.ok(list.tools.some((t) => t.name === "codex_start"));
      assert.ok(list.tools.some((t) => t.name === "codex_export_result"));
      assert.ok(list.tools.some((t) => t.name === "codex_threads"));
      const jobsTool = list.tools.find((t) => t.name === "codex_jobs");
      assert.match(jobsTool.description, /after user confirmation/);

      const setup = await mcp.callTool("codex_setup", { session: "conv-e2e", probe: true });
      assert.deepEqual(setup.structuredContent.probe, { ok: true, exitCode: 0, error: null });
      assert.equal(setup.structuredContent.ready, true);
      assert.match(setup.content[0].text, /Model list: OK \(3 models, live\)/);
      // codex_setup takes no workspace parameter
      const setupWithWs = await mcp.callTool("codex_setup", { workspace: repo });
      assert.equal(setupWithWs.isError, true);
      assert.match(setupWithWs.content[0].text, /Unknown argument "workspace"/);

      const started = await mcp.callTool("codex_start", {
        kind: "ask",
        workspace: repo,
        session: "conv-e2e",
        prompt: "Explain cache invalidation",
      });
      assert.equal(started.isError, undefined);
      const { id: jobId, waitCommand, runtimeFile } = started.structuredContent;
      assert.ok(jobId);
      assert.ok(runtimeFile);
      assert.ok(waitCommand.includes(jobId));
      // PowerShell rejects a bare double-quoted executable without `&`; plain paths stay unquoted
      if (process.platform === "win32") {
        assert.ok(!waitCommand.startsWith('"'), `waitCommand must be PowerShell-runnable, got: ${waitCommand}`);
      }

      // Simulate Antigravity Background Task running wait-client (even without inheriting AGY_CODEX_HOME)
      const waited = await runWaitClient(["--runtime", runtimeFile, jobId], env);
      assert.equal(waited.code, 0, waited.stderr);
      assert.match(waited.stdout, /finished: done/);
      assert.match(waited.stdout, /codex_result/);
      // Verify decoupled wait does NOT dump the full body text
      assert.ok(!waited.stdout.includes("Overrides:"));
      assert.ok(!waited.stdout.includes("Fake Codex reply"));
      assert.ok(!waited.stdout.includes("[codex] preview:"));
      const waitedMcp = await mcp.callTool("codex_wait", { jobId });
      const terminal = await mcp.callTool("codex_status", { jobId, workspace: repo });
      assert.equal(terminal.content[0].text, waitedMcp.content[0].text);
      const ipcReceipt = waited.stdout.slice(waited.stdout.indexOf("[codex] job " + jobId + " finished:")).trimEnd();
      assert.equal(ipcReceipt.replace(/\r\n/g, "\n"), terminal.content[0].text);
      assert.deepEqual(terminal.structuredContent, waitedMcp.structuredContent);
      assert.equal(terminal.structuredContent.terminal, true);
      assert.equal(terminal.structuredContent.waitTimedOut, false);
      assert.ok(!JSON.stringify(terminal.structuredContent).includes("Fake Codex reply"));
      assert.equal(terminal.structuredContent.preview, undefined);
      assert.equal((await mcp.callTool("codex_wait", { jobId, workspace: repo })).isError, true);
      assert.equal((await mcp.callTool("codex_result", { jobId, workspace: repo })).isError, true);
      assert.equal((await mcp.callTool("codex_status", { jobId, records: 1 })).isError, true);
      assert.equal((await mcp.callTool("codex_status", { jobId, state: "finished" })).isError, true);
      assert.equal((await mcp.callTool("codex_status", { wait: true })).isError, true);
      assert.equal((await mcp.callTool("codex_status", { wait: false })).isError, true);
      assert.equal((await mcp.callTool("codex_result", {})).isError, true);
      assert.equal((await mcp.callTool("codex_export_result", { workspace: repo, dest: "missing.md" })).isError, true);

      // Now read info, summary (default), and content (window + all) via codex_result
      const info = await mcp.callTool("codex_result", { jobId, mode: "info" });
      assert.equal(info.isError, undefined);
      assert.equal(info.structuredContent.mode, "info");
      assert.equal(info.structuredContent.status, "done");
      assert.ok(info.structuredContent.threadId);
      assert.match(info.content[0].text, /finished: done/);
      assert.ok(!info.content[0].text.includes("Fake Codex reply"));

      const summary = await mcp.callTool("codex_result", { jobId });
      assert.equal(summary.isError, undefined);
      assert.equal(summary.structuredContent.mode, "summary");
      assert.match(summary.content[0].text, /finished: done/);

      const full = await mcp.callTool("codex_result", { jobId, mode: "content", all: true });
      assert.equal(full.isError, undefined);
      assert.equal(full.structuredContent.mode, "content");
      assert.match(full.content[0].text, /Fake Codex reply/);
      assert.match(full.content[0].text, /\[codex\] thread confirmed/);

      const slice = await mcp.callTool("codex_result", { jobId, mode: "content", startLine: 1, maxLines: 2 });
      assert.deepEqual(slice.structuredContent.range, { startLine: 1, endLine: 2 });
      const empty = await mcp.callTool("codex_result", { jobId, mode: "content", startLine: 50000 });
      assert.equal(empty.structuredContent.range, null);
      assert.equal(empty.content[0].text, "");

      // Reject window flags outside content and conflicting all + startLine/maxLines
      assert.equal((await mcp.callTool("codex_result", { jobId, mode: "summary", startLine: 1 })).isError, true);
      assert.equal((await mcp.callTool("codex_result", { jobId, mode: "info", all: false })).isError, true);
      assert.equal((await mcp.callTool("codex_result", { jobId, mode: "content", all: true, maxLines: 2 })).isError, true);

      // Export directly to workspace file
      const exported = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "docs/codex-out.md" });
      assert.equal(exported.isError, undefined);
      assert.ok(existsSync(join(repo, "docs/codex-out.md")));
      assert.match(readFileSync(join(repo, "docs/codex-out.md"), "utf8"), /Fake Codex reply/);

      // Path traversal outside workspace must be rejected
      const badExport = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: join(tmp, "escaped.md") });
      assert.equal(badExport.isError, true);
      assert.match(badExport.content[0].text, /Refusing to export outside/);
    } finally {
      await mcp.close();
      cleanDir(tmp);
    }
  });

  it("leaves running Codex job active on default wait-client disconnect (cancelOnAbort=false) and cancels when --cancel-on-abort is set", async () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    const mcp = startMcpClient(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18" });
      mcp.notify("notifications/initialized", {});

      // 1. Default wait-client disconnect (cancelOnAbort=false) leaves job running to completion
      const keepStart = await mcp.callTool("codex_start", {
        kind: "ask",
        workspace: repo,
        session: "conv-keep",
        prompt: "TRIGGER_SLOW_TURN keep running",
      });
      const keepId = keepStart.structuredContent.id;
      const keepRt = keepStart.structuredContent.runtimeFile;
      const keepWaiter = spawn(process.execPath, [WAIT_CLIENT, "--runtime", keepRt, keepId], {
        env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      let keepExited = false;
      const keepClosed = new Promise((r) => keepWaiter.once("close", () => { keepExited = true; r(); }));
      await new Promise((resolve) => {
        let seen = "";
        keepWaiter.stdout.setEncoding("utf8");
        keepWaiter.stdout.on("data", (d) => {
          seen += d;
          if (seen.includes("turn started") || seen.includes("commandExecution")) resolve();
        });
        keepWaiter.once("close", resolve);
        setTimeout(resolve, 2000).unref?.();
      });
      if (!keepExited) keepWaiter.kill("SIGKILL");
      await keepClosed;
      const keepDone = await mcp.callTool("codex_wait", { jobId: keepId });
      assert.match(keepDone.content[0].text, /finished: done/, "stopping default wait must NOT cancel the running Codex job");

      // 2. Explicit --cancel-on-abort cancels running Codex job immediately on disconnect
      const started = await mcp.callTool("codex_start", {
        kind: "ask",
        workspace: repo,
        session: "conv-kill",
        prompt: "TRIGGER_SLOW_TURN wait for kill",
      });
      const jobId = started.structuredContent.id;
      const runtimeFile = started.structuredContent.runtimeFile;

      const waiter = spawn(process.execPath, [WAIT_CLIENT, "--runtime", runtimeFile, "--cancel-on-abort", jobId], {
        env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      let waiterExited = false;
      const waiterClosed = new Promise((r) => waiter.once("close", () => { waiterExited = true; r(); }));

      // Wait until first progress line proves wait-client is connected and turn started
      await new Promise((resolve) => {
        let seen = "";
        waiter.stdout.setEncoding("utf8");
        waiter.stdout.on("data", (d) => {
          seen += d;
          if (seen.includes("turn started") || seen.includes("commandExecution")) resolve();
        });
        waiter.once("close", resolve);
        setTimeout(resolve, 2000).unref?.();
      });

      // Simulate Background Task kill (force kill!)
      if (!waiterExited) waiter.kill("SIGKILL");
      await waiterClosed;

      // Wait briefly for worker to process cancel.request + turn/interrupt
      let finalStatus = null;
      for (let i = 0; i < 30; i++) {
        const st = await mcp.callTool("codex_status", { jobId, workspace: repo });
        if (st.content[0].text.includes("cancelled")) { finalStatus = st.content[0].text; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(finalStatus, "job should transition to cancelled on wait socket disconnect");
      const res = await mcp.callTool("codex_result", { jobId });
      assert.match(res.content[0].text, /Partial analysis before stop/);
    } finally {
      await mcp.close();
      cleanDir(tmp);
    }
  });

  it("supports --resume (session-scoped + full UUID), --fork, --detach, transfer (not in ledger), and two-step cleanup", async () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);

    // Simulate SessionStart hook writing transcript path for conv-hand
    const trDir = join(env.AGY_APP_DATA_DIR, "brain", "conv-hand", ".system_generated", "logs");
    mkdirSync(trDir, { recursive: true });
    const trPath = join(trDir, "transcript.jsonl");
    writeFileSync(trPath, '{"role":"user","text":"design context"}\n', "utf8");
    const hook = spawn(process.execPath, [SESSION_HOOK], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    hook.stdin.end(JSON.stringify({ conversationId: "conv-hand", workspacePaths: [repo], transcriptPath: trPath, cwd: repo }));
    await new Promise((r) => hook.once("close", r));

    const mcp = startMcpClient(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18" });
      mcp.notify("notifications/initialized", {});

      // 1. Detached job in conv-hand
      const det = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, session: "conv-hand", detach: true, prompt: "first question",
      });
      assert.equal(det.structuredContent.mode, "detached");
      const wait1 = await mcp.callTool("codex_wait", { jobId: det.structuredContent.id });
      assert.match(wait1.content[0].text, /finished: done/);
      const thread1 = wait1.structuredContent.threadId;
      assert.ok(thread1);

      // 2. Bare resume in another session MUST fail (session isolation), and unbound bare resume lists all sources
      const unboundBare = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, resume: true, prompt: "follow up",
      });
      assert.equal(unboundBare.isError, true);
      assert.match(unboundBare.content[0].text, /ANTIGRAVITY_CONVERSATION_ID/);
      assert.match(unboundBare.content[0].text, /AGY_CODEX_SESSION_ID/);
      const crossFail = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, session: "conv-other", resume: true, prompt: "follow up",
      });
      assert.equal(crossFail.isError, true);
      assert.match(crossFail.content[0].text, /no earlier Codex conversation to resume/);

      for (const id of [thread1.slice(0, 6), thread1.slice(0, 8), "019abcde1", "20261205-030743-bktl"]) {
        const invalid = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, fork: id, prompt: "invalid" });
        assert.equal(invalid.isError, true);
        assert.match(invalid.content[0].text, /full UUID/);
        const clean = await mcp.callTool("codex_conversations", { workspace: repo, action: "clean", ids: [id] });
        assert.equal(clean.isError, true);
        assert.match(clean.content[0].text, /full conversation UUID/);
      }
      // A case-insensitive full UUID forks into a separate thread.
      const forked = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, session: "conv-other", fork: thread1.toUpperCase(), sync: true, prompt: "try alternative",
      });
      const waitFork = await mcp.callTool("codex_wait", { jobId: forked.structuredContent.id });
      const threadFork = waitFork.structuredContent.threadId;
      assert.ok(threadFork && threadFork !== thread1);

      // 4. Transfer copies transcript read-only, outputs `codex resume`, and does NOT enter ledger
      const trStart = await mcp.callTool("codex_start", {
        kind: "transfer", workspace: repo, session: "conv-hand", sync: true, prompt: "Handoff brief: continue refactor",
      });
      const trWait = await mcp.callTool("codex_wait", { jobId: trStart.structuredContent.id });
      assert.match(trWait.content[0].text, /finished: done/);
      const trRes = await mcp.callTool("codex_result", { jobId: trStart.structuredContent.id, mode: "content", all: true });
      assert.match(trRes.content[0].text, /codex resume /);
      const transferThread = trWait.structuredContent.threadId;

      // Untracked full UUIDs (including transfer handoff threads) are rejected for --resume and --fork
      const untrackedResume = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, session: "conv-other", resume: transferThread, prompt: "should fail",
      });
      assert.equal(untrackedResume.isError, true);
      assert.match(untrackedResume.content[0].text, /No tracked conversation has id/);

      // 5. Conversations list shows thread1 & threadFork (with structuredContent), NEVER transferThread; ambient session is ignored on workspace/all
      const convs = await mcp.callTool("codex_conversations", { workspace: repo, scope: "all", session: "conv-hand" });
      assert.equal(convs.isError, undefined);
      assert.equal(convs.structuredContent.scope, "all");
      assert.ok(convs.structuredContent.entries.some((e) => e.id === thread1));
      assert.ok(convs.structuredContent.entries.some((e) => e.id === threadFork));
      assert.ok(!convs.structuredContent.entries.some((e) => e.id === transferThread));
      assert.ok(convs.content[0].text.includes(thread1));
      assert.ok(convs.content[0].text.includes(threadFork));
      assert.ok(!convs.content[0].text.includes(transferThread));

      // Explicit scope=session without bound session must fail loudly with source hints
      const unboundList = await mcp.callTool("codex_conversations", { workspace: repo, scope: "session" });
      assert.equal(unboundList.isError, true);
      assert.match(unboundList.content[0].text, /ANTIGRAVITY_CONVERSATION_ID/);

      const preview = await mcp.callTool("codex_conversations", { workspace: repo, action: "clean", all: true, session: "conv-hand" });
      const candidates = preview.structuredContent.candidates.map((entry) => entry.id);
      assert.deepEqual(new Set(candidates), new Set([thread1, threadFork]));
      assert.equal(preview.structuredContent.scope, "workspace");
      assert.equal(preview.structuredContent.sourceCoverageComplete, true);
      // Standalone transfer job appears in codex_status(category="standalone") and codex_status(threadId=..., category="standalone")
      const stStandalone = await mcp.callTool("codex_status", { workspace: repo, category: "standalone" });
      assert.ok(stStandalone.structuredContent.jobs.some((j) => j.jobId === trStart.structuredContent.id && j.category === "standalone"));
      const stTransferByThread = await mcp.callTool("codex_status", { threadId: transferThread, category: "standalone" });
      assert.equal(stTransferByThread.isError, undefined);
      assert.ok(stTransferByThread.structuredContent.jobs.some((j) => j.jobId === trStart.structuredContent.id));
      const stConv = await mcp.callTool("codex_status", { workspace: repo, category: "conversation" });
      assert.equal(stConv.isError, undefined);
      assert.ok(stConv.structuredContent.jobs.every((j) => j.category === "conversation"));
      assert.equal((await mcp.callTool("codex_status", { workspace: repo, category: "thread" })).isError, true);
      assert.equal((await mcp.callTool("codex_status", { workspace: repo, threadId: thread1, scope: "workspace" })).isError, true);

      const jobsPreview = await mcp.callTool("codex_jobs", { workspace: repo, action: "clean", all: true });
      assert.ok(jobsPreview.structuredContent.candidates.some((c) => c.jobId === trStart.structuredContent.id && c.hasTranscript === true));
      // Presence-based validation on codex_jobs rejects all:false where inapplicable
      assert.equal((await mcp.callTool("codex_jobs", { workspace: repo, action: "clean", jobIds: [trStart.structuredContent.id], all: false })).isError, true);
      assert.equal((await mcp.callTool("codex_jobs", { workspace: repo, action: "delete", jobIds: [trStart.structuredContent.id], all: false })).isError, true);
      const jobsDel = await mcp.callTool("codex_jobs", { workspace: repo, action: "delete", jobIds: [trStart.structuredContent.id] });
      assert.deepEqual(jobsDel.structuredContent.deleted, [trStart.structuredContent.id]);
      const trGone = await mcp.callTool("codex_result", { jobId: trStart.structuredContent.id });
      assert.equal(trGone.isError, true);
      const mixed = await mcp.callTool("codex_conversations", { workspace: repo, action: "delete", ids: [thread1, "deadbeef"] });
      assert.equal(mixed.isError, true);
      assert.match(mixed.content[0].text, /full conversation UUID/);
      // conversations show uses singular `id`, returns structuredContent, and rejects `ids`
      const stillThere = await mcp.callTool("codex_conversations", { workspace: repo, action: "show", id: thread1, session: "conv-hand" });
      assert.equal(stillThere.isError, undefined);
      assert.equal(stillThere.structuredContent.entry.id, thread1);
      const showWithIds = await mcp.callTool("codex_conversations", { workspace: repo, action: "show", ids: [thread1] });
      assert.equal(showWithIds.isError, true);
      assert.match(showWithIds.content[0].text, /uses id, not ids/);
      const listWithId = await mcp.callTool("codex_conversations", { workspace: repo, action: "list", id: thread1 });
      assert.equal(listWithId.isError, true);
      assert.match(listWithId.content[0].text, /id applies only to conversations show/);
      // Presence-based validation on codex_conversations rejects all:false where inapplicable
      assert.equal((await mcp.callTool("codex_conversations", { workspace: repo, action: "list", all: false })).isError, true);
      assert.equal((await mcp.callTool("codex_conversations", { workspace: repo, action: "show", id: thread1, all: false })).isError, true);
      assert.equal((await mcp.callTool("codex_conversations", { workspace: repo, action: "clean", ids: [thread1], all: false })).isError, true);
      // Real Codex refuses deleting a parent thread while a forked child still references its history
      const blockedParentDel = await mcp.callTool("codex_conversations", { workspace: repo, action: "delete", ids: [thread1] });
      assert.deepEqual(blockedParentDel.structuredContent.deleted, []);
      assert.match(blockedParentDel.structuredContent.failed[0].error, /forked history still references it/);
      // Releasing parent removes it from plugin management and purges its local jobs while keeping it in Codex
      const released = await mcp.callTool("codex_conversations", { workspace: repo, action: "release", ids: [thread1] });
      assert.deepEqual(released.structuredContent.released, [thread1]);
      assert.ok(released.structuredContent.purgedJobs >= 1);
      // Deleting the forked child removes it remotely and purges its local job
      const deletedFork = await mcp.callTool("codex_conversations", { workspace: repo, action: "delete", ids: [threadFork] });
      assert.deepEqual(deletedFork.structuredContent.deleted, [threadFork]);
      assert.equal(deletedFork.structuredContent.purgedJobs, 1);
      // Purged job result is no longer accessible after deletion
      const purgedResult = await mcp.callTool("codex_result", { jobId: forked.structuredContent.id });
      assert.equal(purgedResult.isError, true);

    } finally {
      await mcp.close();
      cleanDir(tmp);
    }
  });

  it("cancels an active job when MCP client sends notifications/cancelled on codex_wait(cancelOnAbort=true)", async () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    const mcp = startMcpClient(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18" });
      mcp.notify("notifications/initialized", {});
      const started = await mcp.callTool("codex_start", {
        kind: "ask", workspace: repo, session: "conv-mcp-cancel", sync: true, prompt: "TRIGGER_SLOW_TURN mcp cancel",
      });
      const jobId = started.structuredContent.id;
      const waitReqId = 999;
      const messages = [];
      const collect = (chunk) => messages.push(chunk);
      mcp.child.stdout.on("data", collect);
      const send = (message) => mcp.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      send({ id: waitReqId, method: "tools/call",
        params: { name: "codex_wait", arguments: { jobId, cancelOnAbort: true } } });
      mcp.notify("notifications/cancelled", { requestId: waitReqId, reason: "user stopped" });
      await mcp.request("ping", {});
      let finalStatus = null;
      for (let i = 0; i < 30; i++) {
        const st = await mcp.callTool("codex_status", { jobId, workspace: repo });
        if (st.content[0].text.includes("cancelled")) { finalStatus = st.content[0].text; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(finalStatus, "job should transition to cancelled on MCP notifications/cancelled");
      assert.ok(!messages.join("").includes('"id":' + waitReqId));
      mcp.child.stdout.off("data", collect);
    } finally {
      await mcp.close();
      cleanDir(tmp);
    }
  });

  it("enforces strict MCP schema validation, config/read fail-closed, safe export, and literal waitCommand quoting", async () => {
    // 1. formatWaitCommand preserves $ and quotes literally on Windows PowerShell and POSIX
    assert.equal(
      formatWaitCommand("K:\\tools\\agy-codex-wait.cmd", "C:\\data\\wait.json", "20261203-010203-0123456789abcdef", { win: true }),
      "K:\\tools\\agy-codex-wait.cmd --runtime C:\\data\\wait.json 20261203-010203-0123456789abcdef",
    );
    assert.equal(
      formatWaitCommand("C:\\My $Dir\\O'Brien\\agy-codex-wait.cmd", "C:\\a $env:PATH\\wait.json", "20261203-010203-0123456789abcdef", { win: true }),
      "& 'C:\\My $Dir\\O''Brien\\agy-codex-wait.cmd' --runtime 'C:\\a $env:PATH\\wait.json' 20261203-010203-0123456789abcdef",
    );
    assert.equal(
      formatWaitCommand("/opt/my $dir/o'brien/agy-codex-wait", "/tmp/$HOME/wait.json", "20261203-010203-0123456789abcdef", { win: false }),
      "'/opt/my $dir/o'\\''brien/agy-codex-wait' --runtime '/tmp/$HOME/wait.json' 20261203-010203-0123456789abcdef",
    );
    assert.throws(() => formatWaitCommand("a\nb", null, "20261203-010203-0123456789abcdef", { win: true }), /Unsafe control character/);

    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const outsideDir = join(tmp, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const env = makeFakeEnv(tmp);
    const mcp = startMcpClient(env);
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18" });
      mcp.notify("notifications/initialized", {});

      // 1b. Tool catalog exposes codex_jobs and no longer exposes removed codex_cleanup
      const listedTools = await mcp.request("tools/list", {});
      const toolNames = listedTools.tools.map((t) => t.name);
      assert.ok(toolNames.includes("codex_jobs"), "codex_jobs must be registered");
      assert.ok(!toolNames.includes("codex_cleanup"), "codex_cleanup must be removed");
      const removedCleanup = await mcp.callTool("codex_cleanup", {});
      assert.equal(removedCleanup.isError, true);
      assert.match(removedCleanup.content[0].text, /Unknown tool/);

      // 1c. Strict empty-string, empty-array, bare-cancel, and presence-based validation across cancel, conversations, and jobs
      const bareCancel = await mcp.callTool("codex_cancel", { workspace: repo });
      assert.equal(bareCancel.isError, true);
      assert.match(bareCancel.content[0].text, /Specify a jobId or pass --all/);

      const emptyCancel = await mcp.callTool("codex_cancel", { workspace: repo, jobId: "" });
      assert.equal(emptyCancel.isError, true);
      assert.match(emptyCancel.content[0].text, /Invalid jobId/);

      const cancelAllFalse = await mcp.callTool("codex_cancel", { workspace: repo, jobId: "20261205-000000-0123456789abcdef", all: false });
      assert.equal(cancelAllFalse.isError, true);
      assert.match(cancelAllFalse.content[0].text, /cannot be combined/);

      const cancelForceWithAll = await mcp.callTool("codex_cancel", { workspace: repo, all: true, force: false });
      assert.equal(cancelForceWithAll.isError, true);
      assert.match(cancelForceWithAll.content[0].text, /--force requires one explicit job ID/);

      const emptyConvIds = await mcp.callTool("codex_conversations", { workspace: repo, action: "clean", ids: [] });
      assert.equal(emptyConvIds.isError, true);
      assert.match(emptyConvIds.content[0].text, /full conversation UUID/);

      const emptySessionList = await mcp.callTool("codex_conversations", { workspace: repo, action: "list", scope: "workspace", session: "" });
      assert.equal(emptySessionList.isError, true);
      assert.match(emptySessionList.content[0].text, /session cannot be empty/);

      const removedConvIdArg = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", conversationId: "conv-old" });
      assert.equal(removedConvIdArg.isError, true);
      assert.match(removedConvIdArg.content[0].text, /Unknown argument "conversationId"/);

      const emptyJobIds = await mcp.callTool("codex_jobs", { workspace: repo, action: "clean", jobIds: [] });
      assert.equal(emptyJobIds.isError, true);
      assert.match(emptyJobIds.content[0].text, /valid job ID/);

      // 2. Reject string "false" boolean coercion, invalid level enum, removed/unknown args, and cross-kind flags
      const badBool = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", detach: "false" });
      assert.equal(badBool.isError, true);
      assert.match(badBool.content[0].text, /Invalid argument "detach"/);

      const removedFlag = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", allowSensitive: true });
      assert.equal(removedFlag.isError, true);
      assert.match(removedFlag.content[0].text, /Unknown argument "allowSensitive"/);

      const badLevel = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", level: "admin" });
      assert.equal(badLevel.isError, true);
      assert.match(badLevel.content[0].text, /Invalid argument "level"/);

      const unknownArg = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", bogus: 123 });
      assert.equal(unknownArg.isError, true);
      assert.match(unknownArg.content[0].text, /Unknown argument "bogus"/);

      const wrongKindFlag = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi", target: "dirty" });
      assert.equal(wrongKindFlag.isError, true);
      assert.match(wrongKindFlag.content[0].text, /not allowed for ask/);

      const removedBase = await mcp.callTool("codex_start", { kind: "review", workspace: repo, base: "main" });
      assert.equal(removedBase.isError, true);
      assert.match(removedBase.content[0].text, /Unknown argument "base"/);

      const commitsWithoutTarget = await mcp.callTool("codex_start", { kind: "review", workspace: repo, commits: "HEAD" });
      assert.equal(commitsWithoutTarget.isError, true);
      assert.match(commitsWithoutTarget.content[0].text, /commits requires target="commits"/);

      const targetCommitsNoCommits = await mcp.callTool("codex_start", { kind: "review", workspace: repo, target: "commits" });
      assert.equal(targetCommitsNoCommits.isError, true);
      assert.match(targetCommitsNoCommits.content[0].text, /target="commits" requires commits/);

      const advReviewMode = await mcp.callTool("codex_start", { kind: "adversarial-review", workspace: repo, reviewMode: "structured" });
      assert.equal(advReviewMode.isError, true);
      assert.match(advReviewMode.content[0].text, /not allowed for adversarial-review/);

      const transferResume = await mcp.callTool("codex_start", { kind: "transfer", workspace: repo, prompt: "handoff", resume: true });
      assert.equal(transferResume.isError, true);
      assert.match(transferResume.content[0].text, /not allowed for transfer/);

      // 2a. Strict MCP workspace discipline (zero silent process.cwd() fallback) & uniform presence-based false rejection on codex_start
      const missingStartWs = await mcp.callTool("codex_start", { kind: "ask", prompt: "hi" });
      assert.equal(missingStartWs.isError, true);
      assert.match(missingStartWs.content[0].text, /Missing required argument "workspace"/);
      const blankStartWs = await mcp.callTool("codex_start", { kind: "ask", workspace: "   ", prompt: "hi" });
      assert.equal(blankStartWs.isError, true);
      assert.match(blankStartWs.content[0].text, /workspace cannot be empty/);
      assert.equal((await mcp.callTool("codex_status", {})).isError, true);
      assert.equal((await mcp.callTool("codex_status", { scope: "all" })).isError, undefined);
      assert.equal((await mcp.callTool("codex_cancel", { all: true })).isError, true);
      assert.equal((await mcp.callTool("codex_conversations", { action: "list", scope: "workspace" })).isError, true);
      assert.equal((await mcp.callTool("codex_conversations", { action: "clean" })).isError, true);
      assert.equal((await mcp.callTool("codex_threads", { action: "discover" })).isError, true);
      assert.equal((await mcp.callTool("codex_threads", { action: "discover", scope: "all" })).isError, undefined);
      assert.equal((await mcp.callTool("codex_threads", { action: "adopt", threadIds: ["11111111-1111-4111-8111-111111111111"] })).isError, true);
      assert.equal((await mcp.callTool("codex_jobs", { action: "clean" })).isError, true);
      assert.equal((await mcp.callTool("codex_jobs", { action: "clean", scope: "all" })).isError, undefined);
      const transferResumeFalse = await mcp.callTool("codex_start", { kind: "transfer", workspace: repo, prompt: "handoff", resume: false });
      assert.equal(transferResumeFalse.isError, true);
      assert.match(transferResumeFalse.content[0].text, /not allowed for transfer/);

      // 2b. Verify level & kind are completely decoupled: ask, plan, research, review, and transfer
      // at level="read" produce identical codexConfig (including identical default web_search="cached")
      writeFileSync(join(repo, "dirty.txt"), "review me\n", "utf8");
      const prevHome = process.env.AGY_CODEX_HOME;
      process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
      try {
        const readSpecs = [];
        for (const [k, prompt] of [
          ["ask", "q"],
          ["plan", "brief"],
          ["research", "topic"],
          ["review", "focus"],
          ["transfer", "handoff"],
        ]) {
          const st = await mcp.callTool("codex_start", { kind: k, workspace: repo, sync: true, prompt });
          assert.equal(st.isError, undefined, `${k} failed: ${st.content?.[0]?.text}`);
          await mcp.callTool("codex_wait", { jobId: st.structuredContent.id });
          const spec = JSON.parse(readFileSync(jobPaths(st.structuredContent.id).spec, "utf8"));
          readSpecs.push({ kind: k, codexConfig: spec.codexConfig });
        }
        for (const s of readSpecs.slice(1)) {
          assert.deepEqual(
            s.codexConfig,
            readSpecs[0].codexConfig,
            `${s.kind} at level=read must produce identical codexConfig to ask`,
          );
        }
      } finally {
        if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
        else process.env.AGY_CODEX_HOME = prevHome;
      }

      // 3. Complete one real job to test safe export semantics (including applicable false boolean + cross-workspace export)
      const okStart = await mcp.callTool("codex_start", { kind: "ask", workspace: repo, detach: false, sync: true, prompt: "export test" });
      assert.equal(okStart.isError, undefined);
      assert.ok(Array.isArray(okStart.structuredContent.waitArgv));
      assert.ok(!okStart.structuredContent.waitCommand.includes("--workspace"), "waitCommand should omit --workspace for globally unique jobId");
      const jobId = okStart.structuredContent.id;
      await mcp.callTool("codex_wait", { jobId });

      const otherRepo = makeGitRepo(join(tmp, "repo-other"));
      const crossStatus = await mcp.callTool("codex_status", { jobId, workspace: otherRepo });
      assert.equal(crossStatus.isError, undefined);
      assert.equal(crossStatus.structuredContent.jobId, jobId);
      const crossExport = await mcp.callTool("codex_export_result", { jobId, workspace: otherRepo, dest: "cross/out.md" });
      assert.equal(crossExport.isError, undefined);
      assert.ok(existsSync(join(otherRepo, "cross/out.md")));

      // Export rejects overwrite="false" string (type error) and refuses existing file when overwrite=false
      const badOverwriteType = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "out.md", overwrite: "false" });
      assert.equal(badOverwriteType.isError, true);
      assert.match(badOverwriteType.content[0].text, /Invalid argument "overwrite"/);

      const exp1 = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "out.md" });
      assert.equal(exp1.isError, undefined);
      const expDup = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "out.md", overwrite: false });
      assert.equal(expDup.isError, true);
      assert.match(expDup.content[0].text, /Destination already exists/);
      const expOv = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "out.md", overwrite: true });
      assert.equal(expOv.isError, undefined);

      // Export rejects parent directory symlink escape & leaf symlink (when OS allows creating links)
      const linkParent = join(repo, "escaped-dir");
      let parentLinked = false;
      try {
        symlinkSync(outsideDir, linkParent, process.platform === "win32" ? "junction" : "dir");
        parentLinked = true;
      } catch {}
      if (parentLinked) {
        const expParentLink = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "escaped-dir/leak.md" });
        assert.equal(expParentLink.isError, true);
        assert.match(expParentLink.content[0].text, /symlink|redirected/i);
        assert.equal(existsSync(join(outsideDir, "leak.md")), false);
      }

      const insideTarget = join(repo, "important.txt");
      writeFileSync(insideTarget, "KEEP_ME\n", "utf8");
      const leafLink = join(repo, "leaf-link.md");
      let leafLinked = false;
      try {
        symlinkSync(insideTarget, leafLink, "file");
        leafLinked = true;
      } catch {}
      if (leafLinked) {
        const expLeafLink = await mcp.callTool("codex_export_result", { jobId, workspace: repo, dest: "leaf-link.md", overwrite: true });
        assert.equal(expLeafLink.isError, true);
        assert.match(expLeafLink.content[0].text, /symlink/i);
        assert.equal(readFileSync(insideTarget, "utf8"), "KEEP_ME\n");
      }
    } finally {
      await mcp.close();
    }

    // 4. config/read failure MUST fail closed on read/write, while auto still starts
    const failCfgMcp = startMcpClient({ ...env, FAKE_CODEX_FAIL_CONFIG: "1" });
    try {
      await failCfgMcp.request("initialize", { protocolVersion: "2025-06-18" });
      failCfgMcp.notify("notifications/initialized", {});
      const blockedRead = await failCfgMcp.callTool("codex_start", { kind: "ask", workspace: repo, prompt: "hi" });
      assert.equal(blockedRead.isError, true);
      assert.match(blockedRead.content[0].text, /Refusing to start read run without verified MCP isolation/);

      const blockedWrite = await failCfgMcp.callTool("codex_start", { kind: "rescue", workspace: repo, prompt: "fix" });
      assert.equal(blockedWrite.isError, true);
      assert.match(blockedWrite.content[0].text, /Refusing to start write run without verified MCP isolation/);

      const autoStart = await failCfgMcp.callTool("codex_start", { kind: "ask", level: "auto", workspace: repo, sync: true, prompt: "ok" });
      assert.equal(autoStart.isError, undefined, autoStart.content?.[0]?.text);
    } finally {
      await failCfgMcp.close();
    }

    // 5. Mandatory OS sandbox: without sandbox, codex_setup reports ready=false and ALL levels refuse startup
    const noSbMcp = startMcpClient({ ...env, AGY_CODEX_SANDBOX: "0" });
    try {
      await noSbMcp.request("initialize", { protocolVersion: "2025-06-18" });
      noSbMcp.notify("notifications/initialized", {});
      const setupNoSb = await noSbMcp.callTool("codex_setup", {});
      assert.equal(setupNoSb.structuredContent.ready, false);
      assert.match(setupNoSb.content[0].text, /Sandbox: UNAVAILABLE/);
      assert.match(setupNoSb.content[0].text, /Ready: NO/);

      for (const level of ["read", "write", "auto"]) {
        const res = await noSbMcp.callTool("codex_start", { kind: "ask", level, workspace: repo, prompt: "hi" });
        assert.equal(res.isError, true, `level=${level} must fail closed without sandbox`);
        assert.match(res.content[0].text, /OS sandbox is unavailable/);
      }
    } finally {
      await noSbMcp.close();
      cleanDir(tmp);
    }
  });
});
