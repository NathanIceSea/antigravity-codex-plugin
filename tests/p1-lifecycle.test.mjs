import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCodexConfig } from "../plugins/codex/scripts/lib/access.mjs";
import { ArgError, MAX_TIMEOUT_SEC, SPECS, validateRunFlags } from "../plugins/codex/scripts/lib/args.mjs";
import { ControlPlane, runCodexTurn } from "../plugins/codex/scripts/lib/codex-runtime.mjs";
import {
  appendLog, beat, claimJob, createJob, finishJob, jobPaths, listJobs, purgeStandaloneJobDir,
  readJob, reconcile, requestCancel, reserveJobId, updateJob, withLock, writeJobLedgerAck,
} from "../plugins/codex/scripts/lib/jobs.mjs";
import * as ledger from "../plugins/codex/scripts/lib/ledger.mjs";
import { writeTextAtomic } from "../plugins/codex/scripts/lib/paths.mjs";
import { conversationsCommand, getJobResult, jobsCommand, prepareRun, statusCommand } from "../plugins/codex/scripts/lib/service.mjs";
import { WaitServer } from "../plugins/codex/scripts/lib/wait-server.mjs";
import { FAKE_CODEX, MCP_SERVER, WAIT_CLIENT, cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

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
  const callTool = (name, args = {}) => request("tools/call", { name, arguments: args });
  let closed = false;
  const closedPromise = new Promise((r) => child.once("close", () => { closed = true; r(); }));
  const close = async () => {
    if (closed || child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin.end(); } catch {}
    await new Promise((r) => {
      const t = setTimeout(() => { try { child.kill(); } catch {} r(); }, 4000);
      closedPromise.then(() => { clearTimeout(t); r(); });
    });
  };
  return { child, request, callTool, close, closedPromise };
}

function httpOnSocket(socketPath, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "GET", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("P1 lifecycle, locking, IPC isolation, retry safety, and global thread consistency", () => {
  it("protects live lock holders from eviction, reclaims confirmed-dead locks safely, and rejects corrupted ledger JSON", () => {
    const tmp = makeTempDir();
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = join(tmp, "data");
    try {
      const lockPath = join(tmp, "test.lock");

      // 1. Live PID lock MUST NOT be evicted even when older than staleMs
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "live-tok", at: Date.now() - 120000 }), "utf8");
      assert.throws(
        () => withLock(lockPath, () => "stolen", { timeoutMs: 120, staleMs: 50 }),
        /Timed out waiting for lock/,
      );
      assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "live-tok");

      // 2. Confirmed-dead stale lock IS reclaimed safely via serialized .reclaim guard
      writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: "dead-tok", at: Date.now() - 120000 }), "utf8");
      const val = withLock(lockPath, () => "acquired", { timeoutMs: 500, staleMs: 50 });
      assert.equal(val, "acquired");
      assert.equal(existsSync(lockPath), false);

      // 3. Corrupted conversations.json MUST throw instead of silently returning empty ledger
      mkdirSync(join(tmp, "data"), { recursive: true });
      writeFileSync(join(tmp, "data", "conversations.json"), "{not-valid-json", "utf8");
      assert.throws(() => ledger.list(), /Corrupted JSON/);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("enforces stalled state, write-once terminal states, owner-staged output, and tombstone-free ledger ops", () => {
    const tmp = makeTempDir();
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = join(tmp, "data");
    try {
      const root = join(tmp, "ws");
      mkdirSync(root, { recursive: true });

      // 1. Stale heartbeat with LIVE worker PID transitions to non-terminal `stalled`
      const idLive = reserveJobId(root);
      createJob(root, { id: idLive, kind: "ask", level: "read" });
      claimJob(root, idLive, { pid: process.pid, nonce: "n-live" });
      writeFileSync(jobPaths(root, idLive).heartbeat, "");

      const stalled = reconcile(root, readJob(root, idLive));
      assert.equal(stalled.status, "stalled");
      assert.ok(stalled.stalledAt);

      // Cancelling a stalled job with a live PID keeps it active (cancelRequested=true)
      const afterCancel = requestCancel(root, idLive);
      assert.equal(afterCancel.status, "stalled");
      assert.equal(afterCancel.cancelRequested, true);
      assert.ok(afterCancel.cancelRequestedAt);

      // Fresh heartbeat recovers stalled -> running
      beat(root, idLive);
      const recovered = reconcile(root, readJob(root, idLive));
      assert.equal(recovered.status, "running");

      // Owner committing staged output sees cancelRequested and commits terminal `cancelled`
      const pLive = jobPaths(root, idLive);
      const stagedGood = pLive.stagedOut("n-live");
      writeTextAtomic(stagedGood, "FINAL GOOD OUTPUT\n");
      const finished = finishJob(root, idLive, "n-live", { status: "done" }, { stagedOutputPath: stagedGood });
      assert.equal(finished.status, "cancelled");
      assert.equal(readFileSync(stagedGood, "utf8"), "FINAL GOOD OUTPUT\n");

      // Late/duplicate worker trying to overwrite terminal job MUST be rejected and NEVER touch output.md
      const stagedBad = pLive.stagedOut("other-owner");
      writeTextAtomic(stagedBad, "CORRUPTED LATE OVERWRITE\n");
      const late = finishJob(root, idLive, "other-owner", { status: "done" }, { stagedOutputPath: stagedBad });
      assert.equal(late, null, "terminal state must be strictly write-once");
      assert.equal(existsSync(stagedBad), false, "rejected staged output must be cleaned up");
      assert.equal(readFileSync(stagedGood, "utf8"), "FINAL GOOD OUTPUT\n", "the published result must stay intact");

      // 2. Stale heartbeat with DEAD worker PID transitions to failed + treeKillUnconfirmed=true
      const idDead = reserveJobId(root);
      createJob(root, { id: idDead, kind: "ask", level: "read" });
      claimJob(root, idDead, { pid: 99999999, nonce: "n-dead" });
      writeFileSync(jobPaths(root, idDead).heartbeat, "");
      const deadRec = reconcile(root, readJob(root, idDead));
      assert.equal(deadRec.status, "failed");
      assert.equal(deadRec.treeKillUnconfirmed, true);

      // 3. Idempotent ledgerOp replay keeps monotonic lastUsedAt and touch on untracked threads is a safe no-op
      const tid = "cccccccc-3333-3333-3333-333333333333";
      const t1 = "2026-12-01T10:00:00.000Z";
      const t2 = "2026-12-02T10:00:00.000Z";
      assert.equal(ledger.applyJobOp({ opId: "job:1", type: "track", threadId: tid, workspace: root, kind: "ask", at: t1 }), true);
      assert.equal(ledger.applyJobOp({ opId: "job:2", type: "touch", threadId: tid, jobId: "20261202-000000-aaaa", at: t2 }), true);
      // Replaying an older touch op MUST NOT move lastUsedAt backwards
      assert.equal(ledger.applyJobOp({ opId: "job:old", type: "touch", threadId: tid, jobId: "20261201-000000-bbbb", at: t1 }), true);
      assert.equal(ledger.get(tid).lastUsedAt, t2);
      // Removing drops the thread cleanly without writing permanent tombstones, and late touch ops do not resurrect it
      ledger.remove([tid]);
      assert.equal(ledger.isTracked(tid), false);
      assert.equal(ledger.applyJobOp({ opId: "job:late-touch", type: "touch", threadId: tid, jobId: "20261203-000000-cccc", at: t2 }), true);
      assert.equal(ledger.isTracked(tid), false);
      const rawLedger = JSON.parse(readFileSync(join(tmp, "data", "conversations.json"), "utf8"));
      assert.equal(rawLedger.released, undefined);
      assert.equal(rawLedger.deletedThreads, undefined);
      assert.deepEqual(rawLedger.pendingJobPurges, []);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("isolates multiple WaitServer instances, validates runtime without inherited env, and rejects malformed requests", async () => {
    const tmp = makeTempDir();
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = join(tmp, "data");
    const s1 = new WaitServer();
    const s2 = new WaitServer();
    try {
      const i1 = await s1.start();
      const i2 = await s2.start();
      assert.notEqual(i1.runtimeFile, i2.runtimeFile);
      assert.ok(existsSync(i1.runtimeFile));
      assert.ok(existsSync(i2.runtimeFile));

      // Closing s1 deletes ONLY s1's runtime file; s2 stays healthy
      await s1.close();
      assert.equal(existsSync(i1.runtimeFile), false);
      assert.equal(existsSync(i2.runtimeFile), true);

      // Malformed percent encoding & out-of-range maxWaitSec return 400 cleanly (no unhandled throw)
      const h = { Authorization: `Bearer ${s2.token}` };
      const badPct = await httpOnSocket(i2.socketPath, "/jobs/%E0%A4%A/wait", h);
      assert.equal(badPct.statusCode, 400);
      const badMax = await httpOnSocket(i2.socketPath, `/jobs/20261204-010203-abcd/wait?maxWaitSec=${MAX_TIMEOUT_SEC + 1}`, h);
      assert.equal(badMax.statusCode, 400);

      // wait-client works with explicit --runtime even when AGY_CODEX_HOME/AGY_CODEX_DATA_DIR are NOT inherited
      const repo = join(tmp, "ws");
      mkdirSync(repo, { recursive: true });
      const jid = reserveJobId(repo);
      createJob(repo, { id: jid, kind: "ask", level: "read" });
      claimJob(repo, jid, { pid: process.pid, nonce: "done-n" });
      finishJob(repo, jid, "done-n", { status: "done", summary: "ok" });

      const cleanEnv = { ...process.env };
      delete cleanEnv.AGY_CODEX_HOME;
      delete cleanEnv.AGY_CODEX_DATA_DIR;
      delete cleanEnv.PLUGIN_DATA;
      const clientRes = await new Promise((resolve) => {
        const c = spawn(process.execPath, [WAIT_CLIENT, "--runtime", i2.runtimeFile, "--workspace", repo, jid], {
          env: cleanEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        });
        let stdout = "", stderr = "";
        c.stdout.setEncoding("utf8"); c.stdout.on("data", (d) => { stdout += d; });
        c.stderr.setEncoding("utf8"); c.stderr.on("data", (d) => { stderr += d; });
        c.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(clientRes.code, 0, clientRes.stderr);
      assert.match(clientRes.stdout, /finished: done/);
    } finally {
      await s1.close();
      await s2.close();
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("cancels attached worker on MCP parent force-kill (stdin EOF) and drains detached waits cleanly on shutdown", async () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;

    // 1. Force-killing MCP parent closes attached worker's stdin pipe -> worker interrupts Codex -> cancelled
    const mcp1 = startMcpClient(env);
    try {
      await mcp1.request("initialize", { protocolVersion: "2025-06-18" });
      mcp1.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const started = await mcp1.callTool("codex_start", {
        kind: "ask", workspace: repo, conversationId: "conv-parent-kill", prompt: "TRIGGER_SLOW_TURN parent kill",
      });
      const jobId = started.structuredContent.id;
      // Wait briefly until worker claims job as running
      for (let i = 0; i < 30; i++) {
        if (readJob(repo, jobId)?.status === "running") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(readJob(repo, jobId)?.status, "running");

      // Hard-kill the MCP server parent process!
      mcp1.child.kill("SIGKILL");
      await mcp1.closedPromise;

      // Attached worker must observe stdin EOF and transition to cancelled on its own
      let finalJob = null;
      for (let i = 0; i < 50; i++) {
        const cur = readJob(repo, jobId);
        if (cur?.status === "cancelled") { finalJob = cur; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(finalJob, `attached worker did not cancel after MCP parent SIGKILL; last status=${readJob(repo, jobId)?.status}`);
    } finally {
      await mcp1.close();
    }

    // 2. Clean MCP shutdown drains an active wait stream on a DETACHED job WITHOUT cancelling the detached job
    const mcp2 = startMcpClient(env);
    try {
      await mcp2.request("initialize", { protocolVersion: "2025-06-18" });
      mcp2.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const det = await mcp2.callTool("codex_start", {
        kind: "ask", workspace: repo, detach: true, prompt: "TRIGGER_SLOW_TURN detached survive shutdown",
      });
      const detId = det.structuredContent.id;
      const runtimeFile = det.structuredContent.runtimeFile;
      for (let i = 0; i < 30; i++) {
        if (readJob(repo, detId)?.status === "running") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // Attach a wait client to the detached job (even with default cancelOnAbort=1)
      const watcher = spawn(process.execPath, [WAIT_CLIENT, "--runtime", runtimeFile, "--workspace", repo, detId], {
        env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      const watcherClosed = new Promise((r) => watcher.once("close", (code) => r(code)));
      await new Promise((r) => setTimeout(r, 250));

      // Gracefully shut down MCP server -> must NOT hang and must NOT cancel the detached job!
      await mcp2.close();
      await watcherClosed;
      const afterDrain = readJob(repo, detId);
      assert.equal(afterDrain.cancelRequested, undefined, "server drain must NOT cancel a detached job");
      // Clean up the detached slow job so temp dir can be removed promptly
      requestCancel(repo, detId);
      for (let i = 0; i < 40; i++) {
        if (readJob(repo, detId)?.status === "cancelled") break;
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      await mcp2.close();
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("sends turn/interrupt when cancelled mid-turn/start, rejects missing sandbox, bounds timeout, and protects ControlPlane in-flight RPCs", async () => {
    // Timeout upper bound enforced identically in args validator
    assert.throws(() => validateRunFlags("ask", { timeout: MAX_TIMEOUT_SEC + 1 }), ArgError);
    assert.doesNotThrow(() => validateRunFlags("ask", { timeout: MAX_TIMEOUT_SEC }));

    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    const prev = { home: process.env.AGY_CODEX_HOME, state: process.env.FAKE_CODEX_STATE };
    process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
    process.env.FAKE_CODEX_STATE = env.FAKE_CODEX_STATE;
    try {
      const cfg = buildCodexConfig({
        level: "write",
        root: repo,
        sandbox: true,
        disabledMcpServers: ["github", "slack.prod"],
      });

      // 1. Cancel triggered BEFORE delayed turn/start response returns -> must still send turn/interrupt once turn.id arrives
      let triggerStop = null;
      const turnPromise = runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_DELAYED_START_RESP TRIGGER_APPROVAL_DURING_STOP",
      }, {
        onEvent: (e) => {
          if (e.kind === "thread") {
            // Fire cancel 80ms after thread opens (while turn/start response is delayed 350ms!)
            setTimeout(() => triggerStop?.(), 80);
          }
        },
        registerStopTrigger: (fn) => { triggerStop = fn; return () => {}; },
      }, { retries: 0 });
      const res = await turnPromise;
      assert.equal(res.cancelled, true);
      const st = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      assert.ok((st.interrupts || []).length >= 1, "turn/interrupt must be sent once delayed turn/start returns turn.id");
      assert.equal(st.stopApproval, "decline");

      // 2. Missing sandbox object fails closed (cannot silently skip verification)
      process.env.FAKE_CODEX_MISSING_SANDBOX = "1";
      try {
        const rMiss = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "hello" }, {}, { retries: 0 });
        assert.equal(rMiss.status, "failed");
        assert.match(rMiss.error, /activated sandbox "missing" instead of expected "workspaceWrite"/);
      } finally {
        delete process.env.FAKE_CODEX_MISSING_SANDBOX;
      }

      // 3. ControlPlane with aggressive idleMs does NOT reap client while RPC is in-flight
      const cp = new ControlPlane({ idleMs: 25 });
      try {
        const [a, m, t] = await Promise.all([
          cp.readAccount(FAKE_CODEX),
          cp.listModels(FAKE_CODEX, { force: true }),
          cp.listThreads(FAKE_CODEX),
        ]);
        assert.equal(a.ok, true);
        assert.equal(m.state, "ok");
        assert.equal(t.ok, true);
      } finally {
        await cp.close();
      }
    } finally {
      if (prev.home === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prev.home;
      if (prev.state === undefined) delete process.env.FAKE_CODEX_STATE; else process.env.FAKE_CODEX_STATE = prev.state;
      cleanDir(tmp);
    }
  });

  it("preserves archived threads, checks cross-workspace occupancy & subagent cascades, and retains the ledger after an uncertain delete", async () => {
    const tmp = makeTempDir();
    const repoA = makeGitRepo(join(tmp, "repo-a"));
    const repoB = makeGitRepo(join(tmp, "repo-b"));
    const env = makeFakeEnv(tmp);
    const prev = {
      home: process.env.AGY_CODEX_HOME,
      state: process.env.FAKE_CODEX_STATE,
      bin: process.env.CODEX_BIN,
      sb: process.env.AGY_CODEX_SANDBOX,
    };
    process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
    process.env.FAKE_CODEX_STATE = env.FAKE_CODEX_STATE;
    process.env.CODEX_BIN = FAKE_CODEX;
    process.env.AGY_CODEX_SANDBOX = "1";
    const cp = new ControlPlane({ idleMs: 0 });
    try {
      const oldSec = Math.floor((Date.now() - 10 * 86400000) / 1000);
      const oldIso = new Date(Date.now() - 10 * 86400000).toISOString();
      const tArchived = "11111111-aaaa-4111-8111-111111111111";
      const tCrossWs = "22222222-bbbb-4222-8222-222222222222";
      const tParent = "33333333-cccc-4333-8333-333333333333";
      const tSubagent = "44444444-dddd-4444-8444-444444444444";
      const tUnknown = "55555555-eeee-4555-8555-555555555555";
      const tUnknownChild = "66666666-aaaa-4666-8666-666666666666";

      // Seed fake Codex store with archived thread, cross-workspace thread, parent+subagent, and unknown-delete target
      writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify({
        threads: {
          [tArchived]: { id: tArchived, cwd: repoA, model: "gpt-6.2-astra", name: "archived-one", preview: "arch", archived: true, createdAt: oldSec, updatedAt: oldSec },
          [tCrossWs]: { id: tCrossWs, cwd: repoA, model: "gpt-6.2-astra", name: "cross-ws", preview: "xws", archived: false, createdAt: oldSec, updatedAt: oldSec },
          [tParent]: { id: tParent, cwd: repoA, model: "gpt-6.2-astra", name: "parent", preview: "par", archived: false, createdAt: oldSec, updatedAt: oldSec },
          [tSubagent]: { id: tSubagent, cwd: repoA, model: "gpt-6.2-astra", name: "sub", preview: "sub", parentThreadId: tParent, archived: true, createdAt: oldSec, updatedAt: oldSec },
          [tUnknownChild]: { id: tUnknownChild, cwd: repoA, parentThreadId: tUnknown, updatedAt: oldSec },
          [tUnknown]: { id: tUnknown, cwd: repoA, model: "gpt-6.2-astra", name: "unk", preview: "unk", archived: false, createdAt: oldSec, updatedAt: oldSec },
        },
        calls: [],
        transientHits: 0,
      }, null, 2));

      for (const tid of [tArchived, tCrossWs, tParent, tUnknown]) {
        ledger.track({ id: tid, workspace: repoA, kind: "ask", preview: tid.slice(0, 8), at: oldIso });
      }

      // 1. Archived thread is discovered by dual-partition thread/list and NEVER dropped as missing
      const listed = await conversationsCommand({ cwd: repoA, scope: "all" }, { controlPlane: cp });
      assert.ok(listed.entries.some((e) => e.id === tArchived && e.archived === true), "archived thread must be preserved & tagged");

      // 2. Queued resume in repoB protects tCrossWs from cleanup invoked in repoA
      const qCross = reserveJobId(repoB);
      createJob(repoB, { id: qCross, kind: "ask", level: "read", threadId: tCrossWs });

      // 3. Active job on subagent descendant in repoB protects tParent from deletion in repoA
      const qSub = reserveJobId(repoB);
      createJob(repoB, { id: qSub, kind: "ask", level: "read", threadId: tSubagent });

      const preview1 = await conversationsCommand({ cwd: repoA, action: "clean", scope: "all", all: true }, { controlPlane: cp });
      const candIds1 = preview1.candidates.map((c) => c.id);
      assert.equal(candIds1.includes(tCrossWs), false, "cross-workspace queued job must protect thread");
      assert.equal(candIds1.includes(tParent), false, "active subagent descendant must protect parent thread");
      assert.equal(candIds1.includes(tArchived), true, "idle archived thread qualifies");
      // Default conversations clean scope is workspace (repoB sees none of repoA's threads)
      const previewRepoB = await conversationsCommand({ cwd: repoB, action: "clean", all: true }, { controlPlane: cp });
      assert.equal(previewRepoB.scope, "workspace");
      assert.equal(previewRepoB.candidates.length, 0);

      // Once the subagent job finishes, the preview describes the cascade and deletion removes both threads.
      claimJob(repoB, qSub, { pid: process.pid, nonce: "sub-done" });
      finishJob(repoB, qSub, "sub-done", { status: "done" });
      const prevParent = await conversationsCommand({ cwd: repoA, action: "clean", ids: [tParent] }, { controlPlane: cp });
      assert.match(prevParent.text, /subagent descendant/);
      assert.deepEqual(prevParent.candidates[0].descendants, [tSubagent]);
      const confParent = await conversationsCommand({ cwd: repoA, action: "delete", ids: [tParent] }, { controlPlane: cp });
      assert.deepEqual(confParent.deleted, [tParent]);
      const stAfterCascade = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      assert.equal(stAfterCascade.threads[tParent], undefined);
      assert.equal(stAfterCascade.threads[tSubagent], undefined, "cascade subagent descendant deleted");
      assert.equal(existsSync(jobPaths(repoB, qSub).dir), false, "descendant job dir must be purged on cascade delete");

      const boundary = await conversationsCommand({ cwd: repoA, action: "clean", ids: [tArchived] }, { controlPlane: cp });
      assert.equal(boundary.candidates[0].id, tArchived);
      const archivedJob = reserveJobId(repoB);
      createJob(repoB, { id: archivedJob, kind: "ask", threadId: tArchived });
      const guardedRel = await conversationsCommand({ cwd: repoA, action: "release", ids: [tArchived] });
      assert.equal(guardedRel.released.length, 0);
      assert.match(guardedRel.skipped[0].reason, new RegExp(archivedJob));
      const guarded = await conversationsCommand({ cwd: repoA, action: "delete", ids: [tArchived] }, { controlPlane: cp });
      assert.equal(guarded.deleted.length, 0);
      assert.match(guarded.skipped[0].reason, /queued/);
      requestCancel(repoB, archivedJob);

      // An uncertain remote deletion keeps its root in the ledger.
      // Spawn a fresh ControlPlane after setting env so the child fake-codex inherits FAKE_CODEX_DELETE_UNKNOWN=1
      await cp.close();
      const cpFail = new ControlPlane({ idleMs: 0 });
      process.env.FAKE_CODEX_DELETE_UNKNOWN = "1";
      try {
        const confUnk = await conversationsCommand({ cwd: repoA, action: "delete", ids: [tUnknown] }, { controlPlane: cpFail });
        assert.equal(confUnk.deleted.length, 0);
        assert.match(confUnk.failed[0].error, /partial delete/);
        assert.ok(ledger.isTracked(tUnknown), "failed delete retains the tracked thread");
        const afterPartial = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
        assert.ok(afterPartial.threads[tUnknown]);
        assert.equal(afterPartial.threads[tUnknownChild], undefined);
      } finally {
        delete process.env.FAKE_CODEX_DELETE_UNKNOWN;
        await cpFail.close();
      }

      const cpAfter = new ControlPlane({ idleMs: 0 });
      try {
        const [first, second] = await Promise.allSettled([1, 2].map(() =>
          prepareRun("ask", { cwd: repoA, flags: { resume: tUnknown }, text: "continue" }, { controlPlane: cpAfter })));
        assert.equal([first, second].filter((result) => result.status === "fulfilled").length, 1);
        assert.match([first, second].find((result) => result.status === "rejected").reason.message, /queued|running/);
      } finally {
        await cpAfter.close();
      }
    } finally {
      await cp.close();
      if (prev.home === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prev.home;
      if (prev.state === undefined) delete process.env.FAKE_CODEX_STATE; else process.env.FAKE_CODEX_STATE = prev.state;
      if (prev.bin === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = prev.bin;
      if (prev.sb === undefined) delete process.env.AGY_CODEX_SANDBOX; else process.env.AGY_CODEX_SANDBOX = prev.sb;
      cleanDir(tmp);
    }
  });
});

it("fails closed on incomplete delete coverage and records dispatched outcomes through cancellation", async () => {
  const tmp = makeTempDir();
  const repo = makeGitRepo(join(tmp, "repo"));
  const prevHome = process.env.AGY_CODEX_HOME;
  const prevBin = process.env.CODEX_BIN;
  process.env.AGY_CODEX_HOME = join(tmp, "agy");
  process.env.CODEX_BIN = FAKE_CODEX;
  try {
    const [root, gone, uncertain, local, child, external] = Array.from({ length: 6 }, (_, i) =>
      "00000000-0000-4000-8000-00000000000" + i);
    for (const id of [root, gone, uncertain, local]) ledger.track({ id, workspace: repo, kind: "ask" });
    const rootThread = { id: root, parentThreadId: null };
    const list = { ok: true, complete: true, sourceCoverageComplete: true, map: new Map([[root, rootThread]]), threads: [rootThread] };
    const calls = [];
    const controlPlane = {
      listThreads: async () => list,
      readThread: async () => ({ state: "unknown" }),
      deleteThread: async (_exe, id, { beforeDispatch }) => {
        const reason = beforeDispatch();
        if (reason) return { outcome: "skipped", reason };
        calls.push(id);
        if (id === gone) return { ok: false, outcome: "not_found" };
        if (id === uncertain) return { ok: false, outcome: "unknown", error: "storage error" };
        return { ok: true };
      },
    };
    const run = (ids, signal) => conversationsCommand({ cwd: repo, action: "delete", ids }, { controlPlane, signal });

    await assert.rejects(() => run([root, "deadbeef"]), /full thread UUID/);
    list.sourceCoverageComplete = false;
    await assert.rejects(() => run([root]), /source coverage/);
    list.sourceCoverageComplete = true;
    const active = reserveJobId(repo);
    createJob(repo, { id: active, kind: "ask", level: "read", threadId: child });
    await assert.rejects(() => run([root]), /unverified ancestry/);
    controlPlane.readThread = async () => ({ state: "exists", thread: { id: child, parentThreadId: root } });
    const occupied = await run([root]);
    assert.equal(occupied.skipped[0].id, root);
    assert.match(occupied.skipped[0].reason, new RegExp(active));
    assert.deepEqual(calls, []);
    requestCancel(repo, active);

    const mixed = await run([external, gone.toUpperCase(), gone, uncertain]);
    assert.deepEqual(mixed.already_absent, [gone]);
    assert.equal(mixed.skipped[0].id, external);
    assert.deepEqual(mixed.failed, [{ id: uncertain, error: "storage error" }]);
    assert.equal(ledger.isTracked(uncertain), true);
    assert.deepEqual(calls, [gone, uncertain]);

    const abort = new AbortController();
    controlPlane.deleteThread = async (_exe, id) => {
      assert.equal(id, root);
      await Promise.resolve();
      abort.abort();
      return { ok: true };
    };
    const cancelled = await run([root, local], abort.signal);
    assert.deepEqual(cancelled.deleted, [root]);
    assert.equal(cancelled.cancelled, true);
    assert.equal(ledger.isTracked(root), false);
    assert.equal(ledger.isTracked(local), true);

    // Release enforces active occupancy (including active fork), purges only target thread jobs,
    // preserves forked child jobs, and retries deferred/failed purges via pendingJobPurges without recreating deleted dirs.
    const [relRoot, relChild, relMissing] = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    const oldIso = new Date(Date.now() - 60000).toISOString();
    for (const id of [relRoot, relChild, relMissing]) ledger.track({ id, workspace: repo, kind: "ask", at: oldIso });
    const rootJob = reserveJobId(repo);
    createJob(repo, { id: rootJob, kind: "ask", level: "read", threadId: relRoot });
    claimJob(repo, rootJob, { pid: process.pid, nonce: "rj" });
    finishJob(repo, rootJob, "rj", { status: "done" });

    const forkJob = reserveJobId(repo);
    createJob(repo, { id: forkJob, kind: "ask", level: "read", forkedFromThreadId: relRoot });
    const blockedRel = await conversationsCommand({ cwd: repo, action: "release", ids: [relRoot, external] });
    assert.deepEqual(blockedRel.released, []);
    assert.equal(blockedRel.skipped.length, 2);
    assert.match(blockedRel.skipped.find((s) => s.id === relRoot).reason, new RegExp(forkJob));
    assert.match(blockedRel.skipped.find((s) => s.id === external).reason, /not tracked/);
    assert.equal(ledger.isTracked(relRoot), true);
    assert.equal(existsSync(jobPaths(repo, rootJob).dir), true);

    claimJob(repo, forkJob, { pid: process.pid, nonce: "fj" });
    finishJob(repo, forkJob, "fj", { status: "done", threadId: relChild });

    const doneRel = await conversationsCommand({ cwd: repo, action: "release", ids: [relRoot] });
    assert.deepEqual(doneRel.released, [relRoot]);
    assert.equal(doneRel.purgedJobs, 1);
    assert.equal(ledger.isTracked(relRoot), false);
    assert.equal(existsSync(jobPaths(repo, rootJob).dir), false, "released thread job dir must be purged");
    assert.equal(existsSync(jobPaths(repo, forkJob).dir), true, "forked child thread job dir must be preserved");
    assert.equal(ledger.hasPendingJobPurges(), false);

    // Late writes to a purged job directory must never recreate it
    appendLog(repo, rootJob, "late log");
    beat(repo, rootJob, "rj");
    assert.equal(requestCancel(repo, rootJob), null);
    assert.equal(finishJob(repo, rootJob, "rj", { status: "done" }, { stagedOutputPath: jobPaths(repo, rootJob).stagedOut("rj") }), null);
    assert.equal(writeJobLedgerAck(repo, rootJob, "late:op"), false);
    assert.equal(updateJob(repo, rootJob, { summary: "late" }), null);
    assert.equal(existsSync(jobPaths(repo, rootJob).dir), false);

    // Read-only list / cleanup mark verified missing threads without mutating the ledger
    const readMissingCp = {
      listThreads: async () => ({ ok: true, complete: true, sourceCoverageComplete: true, map: new Map([[relChild, { id: relChild, updatedAtMs: Date.now() }]]), threads: [{ id: relChild, updatedAtMs: Date.now() }] }),
      readThread: async (_exe, id) => id === relMissing ? { state: "not_found" } : { state: "exists", thread: { id } },
    };
    const listed = await conversationsCommand({ cwd: repo, action: "list", scope: "all" }, { controlPlane: readMissingCp });
    assert.ok(listed.entries.some((e) => e.id === relMissing && e.missing));
    assert.match(listed.text, /\[missing in Codex\]/);
    assert.equal(ledger.isTracked(relMissing), true, "read-only list must keep missing entry in ledger");
    const previewMissing = await conversationsCommand({ cwd: repo, action: "clean", olderThan: "7d" }, { controlPlane: readMissingCp });
    assert.ok(previewMissing.candidates.some((c) => c.id === relMissing && c.missing));
    assert.equal(ledger.isTracked(relMissing), true, "read-only clean preview must keep missing entry in ledger");

    // Concurrent active job during delete RPC window is queued in pendingJobPurges and purged once terminal
    const concJob = reserveJobId(repo);
    controlPlane.deleteThread = async () => {
      createJob(repo, { id: concJob, kind: "ask", level: "read", threadId: relChild });
      return { ok: true };
    };
    const delDeferred = await run([relChild]);
    assert.equal(delDeferred.localSyncFailed[0].id, relChild);
    assert.match(delDeferred.localSyncFailed[0].errors[0], /deferred/);
    assert.equal(ledger.isTracked(relChild), false);
    assert.equal(ledger.hasPendingJobPurges(), true);
    assert.equal(existsSync(jobPaths(repo, concJob).dir), true);
    assert.equal(existsSync(jobPaths(repo, forkJob).dir), false, "already-terminal job dir purged immediately");
    requestCancel(repo, concJob);
    // Read-only commands must NEVER drain pendingJobPurges or purge queued dirs
    await statusCommand({ cwd: repo, scope: "all" });
    await conversationsCommand({ cwd: repo, action: "list", scope: "all" }, { controlPlane: readMissingCp });
    await conversationsCommand({ cwd: repo, action: "clean", all: true }, { controlPlane: readMissingCp });
    await jobsCommand({ cwd: repo, action: "clean", all: true });
    await getJobResult({ cwd: repo, id: concJob });
    assert.equal(ledger.hasPendingJobPurges(), true, "read-only commands must preserve pendingJobPurges");
    assert.equal(existsSync(jobPaths(repo, concJob).dir), true, "read-only commands must not purge queued dirs");

    // Purge helpers defer cleanly when meta.lock is held by a live holder
    writeFileSync(jobPaths(repo, concJob).lock, JSON.stringify({ pid: process.pid, token: "busy", at: Date.now() }));
    const lockedRes = purgeStandaloneJobDir(repo, concJob);
    assert.equal(lockedRes.status, "deferred");
    assert.match(lockedRes.reason, /locked/);
    assert.equal(existsSync(jobPaths(repo, concJob).dir), true);
    unlinkSync(jobPaths(repo, concJob).lock);

    // Explicit `jobs delete` deletes the unattached job and clears its pendingJobPurges entry
    const manualDel = await jobsCommand({ cwd: repo, action: "delete", ids: [concJob] });
    assert.deepEqual(manualDel.deleted, [concJob]);
    assert.equal(existsSync(jobPaths(repo, concJob).dir), false);
    assert.equal(ledger.hasPendingJobPurges(), false);

    // Automatic draining of pendingJobPurges on write action (`conversations release`)
    const drainThread = "44444444-4444-4444-8444-444444444444";
    ledger.track({ id: drainThread, workspace: repo, kind: "ask", at: oldIso });
    const drainJob = reserveJobId(repo);
    controlPlane.deleteThread = async () => {
      createJob(repo, { id: drainJob, kind: "ask", level: "read", threadId: drainThread });
      return { ok: true };
    };
    await run([drainThread]);
    assert.equal(ledger.hasPendingJobPurges(), true);
    requestCancel(repo, drainJob);
    const relDrain = await conversationsCommand({ cwd: repo, action: "release", ids: [relMissing] });
    assert.deepEqual(relDrain.released, [relMissing]);
    assert.equal(existsSync(jobPaths(repo, drainJob).dir), false, "write command must drain prior pendingJobPurges");
    assert.equal(ledger.hasPendingJobPurges(), false);

    const terminal = reserveJobId(repo);
    createJob(repo, { id: terminal, kind: "ask", level: "read", threadId: local });
    claimJob(repo, terminal, { pid: process.pid, nonce: "terminal" });
    finishJob(repo, terminal, "terminal", { status: "done" });
    controlPlane.deleteThread = async () => {
      writeFileSync(jobPaths(repo, terminal).meta, "{broken");
      return { ok: true };
    };
    const sync = await run([local]);
    assert.equal(sync.localSyncFailed[0].id, local);
    assert.equal(sync.localSyncFailed[0].outcome, "deleted");
    assert.match(sync.localSyncFailed[0].errors[0], /jobs/);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prevHome;
    if (prevBin === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = prevBin;
    cleanDir(tmp);
  }
});
