import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { uptime } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { validateCancelArgs, validateRunFlags } from "../plugins/codex/scripts/lib/args.mjs";
import { claimJob, createJob, finishJob, jobPaths, listAllJobs, pruneJobs,
  readJob, reconcile, reconcileJobAsync, requestCancel, reserveJobId, withLock } from "../plugins/codex/scripts/lib/jobs.mjs";
import { syncJobOps, get } from "../plugins/codex/scripts/lib/ledger.mjs";
import { linuxStartTime, readProcessStartId } from "../plugins/codex/scripts/lib/process-identity.mjs";
import { getJobResult } from "../plugins/codex/scripts/lib/service.mjs";
import { CodexMcpServer } from "../plugins/codex/scripts/mcp-server.mjs";
import { WaitServer, expectedSocketPathsForRuntime } from "../plugins/codex/scripts/lib/wait-server.mjs";
import { renderFooter } from "../plugins/codex/scripts/lib/render.mjs";
import { cleanDir, makeGitRepo, makeTempDir } from "./helpers.mjs";

it("protects incomplete locks and reports the stale recovery guard", () => {
  const tmp = makeTempDir();
  try {
    const path = join(tmp, "test.lock");
    const stale = { pid: 99999999, token: "old", at: 1 };
    writeFileSync(path, "");
    assert.throws(() => withLock(path, () => assert.fail(), { timeoutMs: 5, staleMs: 0 }), /test\.lock/);
    assert.equal(readFileSync(path, "utf8"), "");
    writeFileSync(path, JSON.stringify(stale));
    writeFileSync(path + ".reclaim", "");
    assert.throws(() => withLock(path, () => assert.fail(), { timeoutMs: 5, staleMs: 0 }), /test\.lock\.reclaim/);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), stale);
  } finally { cleanDir(tmp); }
});

it("keeps a reversed or legacy heartbeat inconclusive and force-closes only a stalled job", async () => {
  const tmp = makeTempDir(), previous = process.env.AGY_CODEX_HOME;
  process.env.AGY_CODEX_HOME = join(tmp, "data");
  try {
    const repo = makeGitRepo(join(tmp, "repo"));
    const id = reserveJobId(repo);
    createJob(repo, { id });
    claimJob(repo, id, { pid: process.pid, nonce: "owner" });
    assert.throws(() => requestCancel(repo, id, { force: true }), /stalled/);
    const paths = jobPaths(repo, id);
    writeFileSync(paths.heartbeat, JSON.stringify({ version: 1, ownerNonce: "owner", uptimeSec: uptime() + 1000 }));
    assert.equal(reconcile(repo, readJob(repo, id)).status, "stalled");
    const closed = requestCancel(repo, id, { force: true });
    assert.equal(closed.forcedClose, true);
    assert.equal(closed.treeKillUnconfirmed, true);
    assert.ok(existsSync(paths.cancel));
    assert.match(readFileSync(paths.log, "utf8"), /force-closed/);
    if (process.platform === "linux" && await readProcessStartId(process.pid)) {
      const reused = reserveJobId(repo);
      createJob(repo, { id: reused });
      claimJob(repo, reused, { pid: process.pid, nonce: "prior", startId: "linux:old:1" });
      writeFileSync(jobPaths(repo, reused).heartbeat, "");
      assert.equal((await reconcileJobAsync(repo, readJob(repo, reused))).status, "failed");
    }
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});

it("uses field 22 after the final comm delimiter and validates native review and force", () => {
  assert.equal(linuxStartTime("22 (has closing ) paren) " + ["S", ...Array(18).fill("0"), "121325"].join(" ")), "121325");
  assert.throws(() => validateCancelArgs({ force: true, all: true, id: "20261230-000000-abcd" }), /one explicit/);
  assert.throws(() => validateRunFlags("review", { "native-review": true, effort: "high" }), /structured review/);
  assert.throws(() => validateRunFlags("review", { "native-review": true }, "focus"), /structured review/);
});

it("publishes immutable output, applies track before touch, and acknowledges both jobs", async () => {
  const tmp = makeTempDir(), previous = process.env.AGY_CODEX_HOME;
  process.env.AGY_CODEX_HOME = join(tmp, "data");
  try {
    const repo = makeGitRepo(join(tmp, "repo"));
    const threadId = "12345678-0000-0000-0000-000000000000";
    const jobs = [];
    for (const type of ["touch", "track"]) {
      const id = reserveJobId(repo);
      createJob(repo, { id, threadId });
      claimJob(repo, id, { pid: process.pid, nonce: type });
      const path = jobPaths(repo, id).stagedOut(type);
      writeFileSync(path, "first\nsecond\n", { flag: "wx" });
      jobs.push(finishJob(repo, id, type, { status: "done", outputLines: 2, outputBytes: 13,
        ledgerOp: { type, opId: type + ":" + id, jobId: id, workspace: repo, threadId } }, { stagedOutputPath: path }));
      assert.equal(existsSync(jobPaths(repo, id).out), false);
    }
    pruneJobs(repo, 0);
    assert.equal(listAllJobs().length, 2);
    assert.equal(syncJobOps(jobs), 2);
    assert.deepEqual(new Set(get(threadId).jobIds), new Set(jobs.map((job) => job.id)));
    assert.equal(syncJobOps(jobs), 0);
    assert.equal((await getJobResult({ cwd: repo, id: jobs[0].id, mode: "slice", startLine: 300 })).range, null);
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});

it("reports observed HEAD changes independently of workspace status", () => {
  assert.match(renderFooter({ gitHead: { before: { ref: "refs/heads/a", commit: "123" },
    after: { ref: "refs/heads/b", commit: "123" } } }), /git HEAD changed during the run/);
});

it("rejects malformed MCP frames, negotiates June 2025, and omits a cancelled response", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = new CodexMcpServer({ input, output, startWaitServer: false });
  let raw = "";
  output.on("data", (data) => { raw += data; });
  await server.start();
  try {
    const send = (id, method, params) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    input.write("{broken\n[]\n");
    send(1, "tools/list");
    send(2, "initialize", { protocolVersion: "2025-03-26" });
    send(undefined, "notifications/initialized");
    send(3, "tools/list");
    let receive;
    const cancelled = new Promise((resolve) => { receive = resolve; });
    server._callTool = async (_name, _args, signal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      receive(signal.reason);
      return { content: [] };
    };
    send(4, "tools/call", { name: "codex_status" });
    send(undefined, "notifications/cancelled", { requestId: 4 });
    assert.equal(await cancelled, "user_cancelled");
    send(5, "ping");
    const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.slice(0, 2).map((line) => [line.id, line.error.code]), [[null, -32700], [null, -32600]]);
    assert.equal(lines.find((line) => line.id === 1).error.code, -32600);
    assert.equal(lines.find((line) => line.id === 2).result.protocolVersion, "2025-06-18");
    assert.ok(lines.find((line) => line.id === 3).result.tools.length);
    assert.equal(lines.some((line) => line.id === 4), false);
    assert.deepEqual(lines.find((line) => line.id === 5).result, {});
  } finally { await server.shutdown(); }
});

it("a server shutdown ends an MCP wait without cancelling the detached task", async () => {
  const tmp = makeTempDir(), previous = process.env.AGY_CODEX_HOME;
  process.env.AGY_CODEX_HOME = join(tmp, "data");
  try {
    const repo = makeGitRepo(join(tmp, "repo"));
    const id = reserveJobId(repo);
    createJob(repo, { id, detach: true });
    claimJob(repo, id, { pid: process.pid, nonce: "detached" });
    const signal = new AbortController();
    const wait = new WaitServer().waitForJob(id, { workspace: repo, cancelOnAbort: true, signal: signal.signal });
    signal.abort("server_shutdown");
    await assert.rejects(wait, { code: "ABORT_ERR" });
    assert.equal(existsSync(jobPaths(repo, id).cancel), false);
    assert.equal(readJob(repo, id).status, "running");
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});

it("expires queued jobs across reboot/legacy timestamps and keeps already-acked track touches unblocked", () => {
  const tmp = makeTempDir(), previous = process.env.AGY_CODEX_HOME;
  process.env.AGY_CODEX_HOME = join(tmp, "data");
  try {
    const repo = makeGitRepo(join(tmp, "repo"));
    // 1. Queued job with uptime higher than current uptime (e.g. Windows reboot) + old createdAt expires cleanly
    const idReboot = reserveJobId(repo);
    createJob(repo, { id: idReboot, createdAt: new Date(Date.now() - 60000).toISOString() });
    const rebootMeta = readJob(repo, idReboot);
    rebootMeta.queuedUptimeSec = uptime() + 50000;
    writeFileSync(jobPaths(repo, idReboot).meta, JSON.stringify(rebootMeta));
    assert.equal(reconcile(repo, readJob(repo, idReboot)).status, "failed");

    // 2. Legacy queued job missing queuedUptimeSec also expires cleanly
    const idLegacy = reserveJobId(repo);
    createJob(repo, { id: idLegacy, createdAt: new Date(Date.now() - 60000).toISOString() });
    const legacyMeta = readJob(repo, idLegacy);
    delete legacyMeta.queuedUptimeSec;
    writeFileSync(jobPaths(repo, idLegacy).meta, JSON.stringify(legacyMeta));
    assert.equal(reconcile(repo, readJob(repo, idLegacy)).status, "failed");

    // 3. Touch job whose creator track job was already acknowledged does not stall un-acked if ledger was reset
    const threadId = "99999999-0000-4000-8000-000000000000";
    const idTrack = reserveJobId(repo);
    createJob(repo, { id: idTrack, threadId });
    claimJob(repo, idTrack, { pid: process.pid, nonce: "n-track" });
    const jTrack = finishJob(repo, idTrack, "n-track", {
      status: "done",
      ledgerOp: { type: "track", opId: "track:" + idTrack, jobId: idTrack, workspace: repo, threadId },
    });
    writeFileSync(jobPaths(repo, idTrack).ledgerAck, JSON.stringify({ opId: "track:" + idTrack }));

    const idTouch = reserveJobId(repo);
    createJob(repo, { id: idTouch, threadId });
    claimJob(repo, idTouch, { pid: process.pid, nonce: "n-touch" });
    const jTouch = finishJob(repo, idTouch, "n-touch", {
      status: "done",
      ledgerOp: { type: "touch", external: false, opId: "touch:" + idTouch, jobId: idTouch, workspace: repo, threadId },
    });
    assert.equal(syncJobOps([jTrack, jTouch]), 1);
    assert.ok(existsSync(jobPaths(repo, idTouch).ledgerAck));

    // 4. POSIX socket candidate derivation works even when invoked on Windows with { win: false }
    const candidates = expectedSocketPathsForRuntime(join(tmp, "runtime", "wait-server-1234-0123456789abcdef.json"), { win: false });
    assert.ok(candidates.length >= 1);
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});
