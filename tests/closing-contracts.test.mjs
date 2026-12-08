import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { uptime } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ArgError, validateCancelArgs, validateRunFlags } from "../plugins/codex/scripts/lib/args.mjs";
import { claimJob, createJob, finishJob, jobPaths, listAllJobs, purgeStandaloneJobDir,
  readJob, reconcile, reconcileJobAsync, requestCancel, reserveJobId, withLock } from "../plugins/codex/scripts/lib/jobs.mjs";
import { syncJobOps, get, track } from "../plugins/codex/scripts/lib/ledger.mjs";
import { linuxStartTime, readProcessStartId } from "../plugins/codex/scripts/lib/process-identity.mjs";
import { UserError, cancelCommand, conversationsCommand, executeJob, exportJobResult, getJobReceipt, getJobResult, jobsCommand, modelCommand, prepareRun, resolveJobRecord, statusCommand } from "../plugins/codex/scripts/lib/service.mjs";
import { readConfig, writeConfig } from "../plugins/codex/scripts/lib/paths.mjs";
import { writeModelCache } from "../plugins/codex/scripts/lib/models.mjs";
import { CodexMcpServer } from "../plugins/codex/scripts/mcp-server.mjs";
import { WaitServer, expectedSocketPathsForRuntime } from "../plugins/codex/scripts/lib/wait-server.mjs";
import { renderFooter } from "../plugins/codex/scripts/lib/render.mjs";
import { cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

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
    const id = reserveJobId();
    createJob(repo, { id });
    claimJob(id, { pid: process.pid, nonce: "owner" });
    assert.throws(() => requestCancel(id, { force: true }), /stalled/);
    const paths = jobPaths(id);
    writeFileSync(paths.heartbeat, JSON.stringify({ version: 1, ownerNonce: "owner", uptimeSec: uptime() + 1000 }));
    assert.equal(reconcile(readJob(id)).status, "stalled");
    const closed = requestCancel(id, { force: true });
    assert.equal(closed.forcedClose, true);
    assert.equal(closed.treeKillUnconfirmed, true);
    assert.ok(existsSync(paths.cancel));
    assert.match(readFileSync(paths.log, "utf8"), /force-closed/);
    if (process.platform === "linux" && await readProcessStartId(process.pid)) {
      const reused = reserveJobId();
      createJob(repo, { id: reused });
      claimJob(reused, { pid: process.pid, nonce: "prior", startId: "linux:old:1" });
      writeFileSync(jobPaths(reused).heartbeat, "");
      assert.equal((await reconcileJobAsync(readJob(reused))).status, "failed");
    }
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});

it("uses field 22 after the final comm delimiter and validates native review and force", () => {
  assert.equal(linuxStartTime("22 (has closing ) paren) " + ["S", ...Array(18).fill("0"), "121325"].join(" ")), "121325");
  assert.throws(() => validateCancelArgs({ force: true, all: true, id: "20261230-000000-0123456789abcdef" }), /cannot be combined/);
  assert.throws(() => validateCancelArgs({ force: false, all: true, id: "20261230-000000-0123456789abcdef" }), /cannot be combined/);
  assert.throws(() => validateCancelArgs({ id: "20261230-000000-0123456789abcdef", all: false }), /cannot be combined/);
  assert.throws(() => validateCancelArgs({ id: "bad-id" }), /Invalid jobId/);
  assert.throws(() => validateCancelArgs({}), /Specify a jobId or pass --all/);
  assert.throws(() => validateRunFlags("review", { "review-mode": "codex", effort: "high" }), /--review-mode structured/);
  assert.throws(() => validateRunFlags("review", { "review-mode": "codex" }, "focus"), /--review-mode structured/);
});

it("publishes immutable output, applies track before touch, and acknowledges both jobs", async () => {
  const tmp = makeTempDir(), previous = process.env.AGY_CODEX_HOME;
  process.env.AGY_CODEX_HOME = join(tmp, "data");
  try {
    const repo = makeGitRepo(join(tmp, "repo"));
    const threadId = "12345678-0000-0000-0000-000000000000";
    const jobs = [];
    for (const type of ["touch", "track"]) {
      const id = reserveJobId();
      createJob(repo, { id, threadId, createdAt: "2020-01-01T00:00:00.000Z" });
      claimJob(id, { pid: process.pid, nonce: type });
      const path = jobPaths(id).stagedOut(type);
      writeFileSync(path, "first\nsecond\n", { flag: "wx" });
      jobs.push(finishJob(id, type, { status: "done", outputLines: 2, outputBytes: 13,
        ledgerOp: { type, opId: type + ":" + id, jobId: id, workspace: repo, threadId } }, { stagedOutputPath: path }));
      assert.equal(existsSync(jobPaths(id).out), false);
    }
    assert.equal(listAllJobs().length, 2);
    assert.equal(syncJobOps(jobs), 2);
    assert.deepEqual(new Set(get(threadId).jobIds), new Set(jobs.map((job) => job.id)));
    assert.equal(syncJobOps(jobs), 0);
    assert.equal((await getJobResult({ cwd: repo, id: jobs[0].id, mode: "content", startLine: 300 })).range, null);

    const id = reserveJobId();
    createJob(repo, { id });
    claimJob(id, { pid: process.pid, nonce: "late-cancel" });
    requestCancel(id, { liveOwner: true });
    const cancelled = finishJob(id, "late-cancel", {
      status: "failed", turnStatus: "timed_out", turnStopReason: "timeout", timedOut: true,
      changesStatus: "checked", changedFiles: ["existing.txt"], changesCount: 1,
    });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.turnStopReason, "timeout");
    assert.equal(cancelled.timedOut, true);
    assert.match(cancelled.cancelNotice, /cancelled after the Codex turn timed out/);
    const receipt = getJobReceipt(repo, id);
    assert.match(receipt.receipt, /hit --timeout limit; no output saved/);
    assert.match(receipt.receipt, /changes \(1 files\).*existing.txt/);
    assert.deepEqual(receipt.data.changedFiles, ["existing.txt"]);
    const active = reserveJobId();
    createJob(repo, { id: active, kind: "ask", level: "read", preview: "request only" });
    const finished = await statusCommand({ cwd: repo, state: "finished", records: 1 });
    assert.equal(finished.data.jobs[0].jobId, id);
    await assert.rejects(() => statusCommand({ cwd: repo, records: 2001 }), (e) => e instanceof ArgError);
    const timedWait = await statusCommand({ cwd: repo, id: active, wait: true, timeout: 1 });
    assert.equal(timedWait.data.waitTimedOut, true);
    assert.equal(timedWait.data.timedOut, false);
    assert.equal(timedWait.data.terminal, false);
    const cancelTimer = setTimeout(() => requestCancel(active), 10);
    try {
      const finalStatus = await statusCommand({ cwd: repo, id: active, wait: true });
      assert.equal(finalStatus.data.terminal, true);
      assert.equal(finalStatus.data.waitTimedOut, false);
      assert.equal(finalStatus.text, getJobReceipt(repo, active).receipt);
    } finally {
      clearTimeout(cancelTimer);
    }
    await assert.rejects(() => getJobResult({ cwd: repo }), /jobId is required/);
    assert.throws(() => exportJobResult({ cwd: repo, dest: "out.md" }), /jobId is required/);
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
    const id = reserveJobId();
    createJob(repo, { id, detach: true });
    claimJob(id, { pid: process.pid, nonce: "detached" });
    const signal = new AbortController();
    const wait = new WaitServer().waitForJob(id, { workspace: repo, cancelOnAbort: true, signal: signal.signal });
    signal.abort("server_shutdown");
    await assert.rejects(wait, { code: "ABORT_ERR" });
    assert.equal(existsSync(jobPaths(id).cancel), false);
    assert.equal(readJob(id).status, "running");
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
    const idReboot = reserveJobId();
    createJob(repo, { id: idReboot, createdAt: new Date(Date.now() - 60000).toISOString() });
    const rebootMeta = readJob(idReboot);
    rebootMeta.queuedUptimeSec = uptime() + 50000;
    writeFileSync(jobPaths(idReboot).meta, JSON.stringify(rebootMeta));
    assert.equal(reconcile(readJob(idReboot)).status, "failed");

    // 2. Legacy queued job missing queuedUptimeSec also expires cleanly
    const idLegacy = reserveJobId();
    createJob(repo, { id: idLegacy, createdAt: new Date(Date.now() - 60000).toISOString() });
    const legacyMeta = readJob(idLegacy);
    delete legacyMeta.queuedUptimeSec;
    writeFileSync(jobPaths(idLegacy).meta, JSON.stringify(legacyMeta));
    assert.equal(reconcile(readJob(idLegacy)).status, "failed");

    // 3. Touch job whose creator track job was already acknowledged does not stall un-acked if ledger was reset
    const threadId = "99999999-0000-4000-8000-000000000000";
    const idTrack = reserveJobId();
    createJob(repo, { id: idTrack, threadId });
    claimJob(idTrack, { pid: process.pid, nonce: "n-track" });
    const jTrack = finishJob(idTrack, "n-track", {
      status: "done",
      ledgerOp: { type: "track", opId: "track:" + idTrack, jobId: idTrack, workspace: repo, threadId },
    });
    writeFileSync(jobPaths(idTrack).ledgerAck, JSON.stringify({ opId: "track:" + idTrack }));

    const idTouch = reserveJobId();
    createJob(repo, { id: idTouch, threadId });
    claimJob(idTouch, { pid: process.pid, nonce: "n-touch" });
    const jTouch = finishJob(idTouch, "n-touch", {
      status: "done",
      ledgerOp: { type: "touch", opId: "touch:" + idTouch, jobId: idTouch, workspace: repo, threadId },
    });
    assert.equal(syncJobOps([jTrack, jTouch]), 1);
    assert.ok(existsSync(jobPaths(idTouch).ledgerAck));

    // 4. POSIX socket candidate derivation works even when invoked on Windows with { win: false }
    const candidates = expectedSocketPathsForRuntime(join(tmp, "runtime", "wait-server-1234-0123456789abcdef.json"), { win: false });
    assert.ok(candidates.length >= 1);
  } finally {
    if (previous == null) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = previous;
    cleanDir(tmp);
  }
});

it("enforces model slug rules on saved defaults and records overload retries in progress log and footer", async () => {
  const tmp = makeTempDir();
  const repo = makeGitRepo(join(tmp, "repo"));
  const env = makeFakeEnv(tmp);
  const prev = {
    home: process.env.AGY_CODEX_HOME,
    bin: process.env.CODEX_BIN,
    state: process.env.FAKE_CODEX_STATE,
    sb: process.env.AGY_CODEX_SANDBOX,
  };
  process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
  process.env.CODEX_BIN = env.CODEX_BIN;
  process.env.FAKE_CODEX_STATE = env.FAKE_CODEX_STATE;
  process.env.AGY_CODEX_SANDBOX = env.AGY_CODEX_SANDBOX;
  try {
    writeModelCache({
      fingerprint: "cached",
      fetchedAt: new Date().toISOString(),
      models: [{ id: "gpt-5.4-codex", slug: "gpt-5.4-codex", label: "GPT-5.4 Codex", supportedEfforts: ["low", "medium", "high"] }],
    });

    // Reject display name when saving default model, suggesting its slug
    await assert.rejects(() => modelCommand({ model: "GPT-5.4 Codex" }), /Use gpt-5\.4-codex/);

    // Reject display name already saved in config.json on both modelCommand and prepareRun
    writeConfig({ defaultModel: "GPT-5.4 Codex" });
    assert.match((await modelCommand({})).text, /Saved plugin default is invalid\..*Use gpt-5\.4-codex/);
    await assert.rejects(() => prepareRun("ask", { cwd: repo, text: "hello" }), /Saved plugin default model is invalid:.*Use gpt-5\.4-codex/);

    writeConfig({ defaultModel: "gpt-6.2-astra", defaultEffort: "xhigh" });
    const lowered = await modelCommand({ model: "mini" });
    assert.match(lowered.text, /Adjusted saved effort from xhigh to medium.*Supported: low, medium/);
    assert.equal(readConfig().defaultModel, "mini");
    assert.equal(readConfig().defaultEffort, "medium");
    await assert.rejects(() => modelCommand({ effort: "xhigh" }), /does not support/);
    assert.equal(readConfig().defaultEffort, "medium");
    // modelCommand validates saved models against the live catalog (rejecting unknown slugs like "future-model", "reset", "none")
    await assert.rejects(() => modelCommand({ model: "future-model" }), /Unknown model/);
    await assert.rejects(() => modelCommand({ model: "reset" }), /Unknown model/);
    await assert.rejects(() => modelCommand({ model: "none" }), /Unknown model/);

    // Single-run prepareRun inherits saved defaultEffort even when explicit model is passed, rejecting incompatible model,
    // while reviewMode="codex" ignores saved defaultEffort (still rejecting explicit --effort).
    writeConfig({ defaultModel: "gpt-6.2-astra", defaultEffort: "xhigh" });
    await assert.rejects(
      () => prepareRun("ask", { cwd: repo, flags: { model: "mini" }, text: "hello" }),
      /does not support --effort "xhigh"/,
    );
    writeFileSync(join(repo, "review-effort-check.txt"), "dirty\n");
    const codexRevPrep = await prepareRun("review", { cwd: repo, flags: { "review-mode": "codex" }, text: "" });
    assert.equal(codexRevPrep.level, "read");
    await assert.rejects(
      () => prepareRun("review", { cwd: repo, flags: { "review-mode": "codex", effort: "high" }, text: "" }),
      /--review-mode codex requires a fresh review/,
    );

    process.env.FAKE_CODEX_DEFAULT_MODEL = "gpt-5.4-mini";
    try {
      await assert.rejects(() => modelCommand({ model: "default", effort: "xhigh" }), /gpt-5.4-mini.*does not support/);
      const reset = await modelCommand({ model: "default", effort: "medium" });
      assert.equal(reset.config.defaultModel, undefined);
      assert.equal(reset.config.defaultEffort, "medium");
    } finally {
      delete process.env.FAKE_CODEX_DEFAULT_MODEL;
    }

    // Valid saved default passes and is labeled "(plugin default)"
    writeConfig({ defaultModel: "gpt-5.4-codex", defaultEffort: "medium" });
    const prep = await prepareRun("ask", { cwd: repo, text: "TRIGGER_OVERLOAD_ONCE check retry footer" });
    assert.match(prep.startLine, /starting ask · gpt-5\.4-codex-medium \(plugin default\) · read/);

    const execRes = await executeJob(prep.root, prep.id);
    assert.equal(execRes.ok, true);
    assert.match(readFileSync(jobPaths(prep.id).log, "utf8"), /retry 1:.*-32001/);
    assert.match(execRes.fullText, /\[codex\] retried turn\/start once after Codex overload \(-32001\)/);
    assert.match(execRes.fullText, /\[codex\] thread confirmed · gpt-5\.4-codex-medium \(plugin default\)/);
    assert.match(execRes.receipt, /retried turn\/start once after Codex overload/);
    assert.doesNotMatch(execRes.receipt, /Fake Codex reply/);
    assert.equal(execRes.job.summary, undefined);

    async function run(kind, text, flags = {}) {
      const prep = await prepareRun(kind, { cwd: repo, text, flags });
      return executeJob(prep.root, prep.id);
    }
    const changes = await run("ask", "TRIGGER_MANY_CHANGES", { write: true });
    assert.equal(changes.job.changesStatus, "checked");
    assert.equal(changes.job.changedFiles.length, 24);
    assert.match(changes.receipt, /\(\+14 more; see full result\)/);
    assert.doesNotMatch(changes.receipt, /change-11.txt/);
    assert.match(changes.fullText, /change-23.txt/);
    const review = await run("review", "");
    assert.deepEqual(review.job.reviewSummary, {
      valid: true, verdict: "needs-changes", total: 2, counts: { critical: 1, major: 0, minor: 1, nit: 0 },
    });
    assert.match(review.receipt, /needs-changes · 2 findings/);
    assert.doesNotMatch(review.receipt, /Found two issues|Subtraction instead/);
    const malformed = await run("review", "TRIGGER_INVALID_REVIEW");
    assert.deepEqual(malformed.job.reviewSummary, { valid: false });
    assert.match(malformed.receipt, /structured summary unavailable/);
    const native = await run("review", "", { "review-mode": "codex" });
    assert.equal(native.job.reviewSummary, null);
    assert.doesNotMatch(native.receipt, /Native Codex review/);
    const waiting = await prepareRun("ask", { cwd: repo, text: "TRIGGER_SLOW_TURN" });
    const stopped = await executeJob(waiting.root, waiting.id, { onProgress: (line) => {
      if (line.startsWith("thread ")) requestCancel(waiting.id, { liveOwner: true });
    } });
    assert.equal(stopped.job.changesStatus, "skipped_cancelled");
    assert.match(stopped.receipt, /unchecked \(run cancelled\)/);
    writeConfig({});
    const oldThread = execRes.job.threadId;
    await assert.rejects(
      () => prepareRun("ask", { cwd: repo, flags: { resume: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, text: "external" }),
      /No tracked conversation has id/,
    );
    await assert.rejects(
      () => prepareRun("ask", { cwd: repo, flags: { fork: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, text: "external" }),
      /No tracked conversation has id/,
    );
    const rejected = await prepareRun("ask", { cwd: repo, flags: { resume: oldThread, effort: "xhigh" }, text: "continue" });
    const result = await executeJob(rejected.root, rejected.id);
    assert.equal(result.ok, false);
    assert.equal(result.job.modelReceipt.threadConfirmed, true);
    assert.equal(result.job.modelReceipt.turnAccepted, false);
    assert.match(result.fullText, /gpt-5.4-codex.*does not support --effort "xhigh"/);

    // Unified 7-day soft nudges (threshold >= 1, workspace vs other-workspace wording, no self-nudge on resumed thread)
    assert.doesNotMatch(execRes.fullText, /over a week|older than a week/, "fresh state should emit no 7-day nudge");
    const repoOther = makeGitRepo(join(tmp, "repo-other"));
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString();
    const staleHereTid = "44444444-4444-4444-8444-444444444444";
    track({ id: staleHereTid, workspace: repo, kind: "ask", at: tenDaysAgo });
    const hereOnlyNudge = await run("ask", "check here-only thread nudge");
    assert.match(hereOnlyNudge.fullText, /tracked Codex conversation\(s\) in this workspace have not been used through the plugin for over a week; run `\/codex conversations clean` to review/);
    assert.doesNotMatch(hereOnlyNudge.fullText, /conversations clean --scope all/);

    // Resuming the sole stale thread must NOT warn about itself before its touch ledgerOp commits
    const resumeStalePrep = await prepareRun("ask", { cwd: repo, flags: { resume: staleHereTid }, text: "wake up" });
    const resumeStaleRes = await executeJob(resumeStalePrep.root, resumeStalePrep.id);
    assert.doesNotMatch(resumeStaleRes.fullText, /not been used through the plugin for over a week/, "resumed thread must not trigger stale nudge for itself");

    track({ id: "55555555-5555-4555-8555-555555555555", workspace: repoOther, kind: "ask", at: tenDaysAgo });
    const oldStandaloneOther = reserveJobId();
    createJob(repoOther, { id: oldStandaloneOther, kind: "transfer", level: "read", createdAt: tenDaysAgo });
    claimJob(oldStandaloneOther, { pid: process.pid, nonce: "so" });
    finishJob(oldStandaloneOther, "so", { status: "done", endedAt: tenDaysAgo });
    const metaSoPath = jobPaths(oldStandaloneOther).meta;
    const metaSo = JSON.parse(readFileSync(metaSoPath, "utf8"));
    metaSo.updatedAt = tenDaysAgo;
    writeFileSync(metaSoPath, JSON.stringify(metaSo));

    const otherNudge = await run("ask", "check other-workspace nudges");
    assert.match(otherNudge.fullText, /conversations clean --scope all/);
    assert.match(otherNudge.fullText, /jobs clean --scope all/);

    const oldStandaloneHere = reserveJobId();
    createJob(repo, { id: oldStandaloneHere, kind: "ask", level: "read", createdAt: tenDaysAgo });
    claimJob(oldStandaloneHere, { pid: process.pid, nonce: "sh" });
    finishJob(oldStandaloneHere, "sh", { status: "failed", endedAt: tenDaysAgo });
    const metaShPath = jobPaths(oldStandaloneHere).meta;
    const metaSh = JSON.parse(readFileSync(metaShPath, "utf8"));
    metaSh.updatedAt = tenDaysAgo;
    writeFileSync(metaShPath, JSON.stringify(metaSh));

    const mixedNudge = await run("ask", "check mixed nudges");
    assert.match(mixedNudge.fullText, /jobs clean` \(or add `--scope all`\)/);

    // Status orthogonal filters (category, threadId, scope, updatedAt desc sort before lines slice) and mutual exclusions
    const stStandaloneHere = await statusCommand({ cwd: repo, category: "standalone" });
    assert.ok(stStandaloneHere.data.jobs.some((j) => j.jobId === oldStandaloneHere && j.category === "standalone"));
    assert.ok(!stStandaloneHere.data.jobs.some((j) => j.jobId === oldStandaloneOther));
    const stConvHere = await statusCommand({ cwd: repo, category: "conversation" });
    assert.ok(stConvHere.data.jobs.length >= 1 && stConvHere.data.jobs.every((j) => j.category === "conversation"));
    assert.ok(!stConvHere.data.jobs.some((j) => j.jobId === oldStandaloneHere));
    await assert.rejects(() => statusCommand({ cwd: repo, category: "thread" }), /category must be all, conversation, or standalone/);
    await assert.rejects(() => statusCommand({ cwd: repo, wait: false }), /wait requires a jobId/);
    // Older-created job with newer updatedAt must sort ahead before slicing `records: 1`
    const bumpedJob = reserveJobId();
    const futureIso = new Date(Date.now() + 60000).toISOString();
    createJob(repo, { id: bumpedJob, kind: "ask", level: "read", createdAt: tenDaysAgo });
    claimJob(bumpedJob, { pid: process.pid, nonce: "bump" });
    finishJob(bumpedJob, "bump", { status: "failed", endedAt: futureIso });
    const bumpMetaPath = jobPaths(bumpedJob).meta;
    const bumpMeta = JSON.parse(readFileSync(bumpMetaPath, "utf8"));
    bumpMeta.updatedAt = futureIso;
    writeFileSync(bumpMetaPath, JSON.stringify(bumpMeta));
    const topOne = await statusCommand({ cwd: repo, records: 1 });
    assert.equal(topOne.data.jobs[0].jobId, bumpedJob, "updatedAt desc sort must run before records slice");

    const stStandaloneAll = await statusCommand({ cwd: repo, category: "standalone", scope: "all", records: 50 });
    assert.ok(stStandaloneAll.data.jobs.some((j) => j.jobId === oldStandaloneOther));
    const stByThread = await statusCommand({ cwd: repoOther, threadId: oldThread });
    assert.equal(stByThread.data.scope, "all");
    assert.ok(stByThread.data.jobs.length >= 1 && stByThread.data.jobs.every((j) => j.threadId === oldThread));
    // threadId is mutually exclusive with scope, and compatible with category=standalone
    await assert.rejects(() => statusCommand({ cwd: repoOther, threadId: oldThread, scope: "workspace" }), /threadId cannot be combined with scope/);
    await assert.rejects(() => statusCommand({ cwd: repoOther, threadId: oldThread, scope: "all" }), /threadId cannot be combined with scope/);
    const stThreadStandalone = await statusCommand({ cwd: repo, category: "standalone", threadId: oldThread });
    assert.equal(stThreadStandalone.data.scope, "all");
    assert.equal(stThreadStandalone.data.jobs.length, 0);
    await assert.rejects(() => statusCommand({ cwd: repo, id: oldStandaloneHere, category: "standalone" }), /only when jobId is omitted/);

    // Standalone jobs clean & delete: age-before-eligibility, explicit ids, unacked ledgerOp, strict workspace scoping
    const freshActiveTransfer = reserveJobId();
    createJob(repo, { id: freshActiveTransfer, kind: "transfer", level: "read" });
    claimJob(freshActiveTransfer, { pid: process.pid, nonce: "tr" });
    const jCleanLocal = await jobsCommand({ cwd: repo, action: "clean" });
    assert.deepEqual(jCleanLocal.candidates.map((c) => c.jobId), [oldStandaloneHere]);
    assert.equal(jCleanLocal.skipped.length, 0, "fresh active transfer must be excluded by 7d age filter, not clutter skipped");
    const jCleanLocalAll = await jobsCommand({ cwd: repo, action: "clean", all: true });
    assert.ok(jCleanLocalAll.skipped.some((s) => s.id === freshActiveTransfer && /running/.test(s.reason)));
    finishJob(freshActiveTransfer, "tr", { status: "done" });

    // Unacknowledged ledgerOp standalone job is deferred by purgeStandaloneJobDir until synced
    const unackedJob = reserveJobId();
    createJob(repo, { id: unackedJob, kind: "ask", level: "read", createdAt: tenDaysAgo });
    claimJob(unackedJob, { pid: process.pid, nonce: "ua" });
    finishJob(unackedJob, "ua", {
      status: "failed",
      endedAt: tenDaysAgo,
      ledgerOp: { opId: "job:unacked:ua", type: "touch", threadId: "99999999-9999-4999-8999-999999999999", at: tenDaysAgo },
    });
    const unackedPurge = purgeStandaloneJobDir(unackedJob);
    assert.equal(unackedPurge.status, "deferred");
    assert.match(unackedPurge.reason, /not yet acknowledged/);
    assert.equal(existsSync(jobPaths(unackedJob).dir), true);

    // MCP codex_start hitting server shutdown right after prepareRun must cleanly cancel the queued job (1-arg failQueuedJob)
    const mcpIn = new PassThrough();
    const mcpOut = new PassThrough();
    const mcpSrv = new CodexMcpServer({ input: mcpIn, output: mcpOut, startWaitServer: false });
    const origReadConfig = mcpSrv.controlPlane.readConfig.bind(mcpSrv.controlPlane);
    mcpSrv.controlPlane.readConfig = async (...args) => {
      const res = await origReadConfig(...args);
      mcpSrv.closing = true;
      return res;
    };
    const jobsBeforeShutdown = new Set(listAllJobs().map((j) => j.id));
    await assert.rejects(
      () => mcpSrv._callTool("codex_start", { kind: "ask", workspace: repo, prompt: "shutdown mid-start" }),
      /shutting down; cancelled queued job/,
    );
    const createdDuringShutdown = listAllJobs().filter((j) => !jobsBeforeShutdown.has(j.id));
    assert.equal(createdDuringShutdown.length, 1);
    assert.equal(createdDuringShutdown[0].status, "cancelled", "queued job cancelled cleanly before worker started");
    await mcpSrv.shutdown();

    const missingId = "20260101-000000-0000000000000000";
    const jCleanExplicit = await jobsCommand({ cwd: repo, action: "clean", jobIds: [oldStandaloneHere, execRes.job.id, missingId] });
    assert.equal(jCleanExplicit.scope, null);
    assert.deepEqual(jCleanExplicit.candidates.map((c) => c.jobId), [oldStandaloneHere]);
    assert.ok(jCleanExplicit.skipped.some((s) => s.id === execRes.job.id && /belongs to tracked conversation/.test(s.reason)));
    assert.ok(jCleanExplicit.skipped.some((s) => s.id === missingId && /not found/.test(s.reason)));

    // Global unique jobId lookup: explicit jobId/jobIds resolve across workspaces regardless of caller cwd,
    // and exportJobResult shares strict caller-only export roots (no fallback to job.workspace or job.hostSession).
    const crossResolved = resolveJobRecord(repo, oldStandaloneOther);
    assert.equal(crossResolved.job.id, oldStandaloneOther);
    const crossClean = await jobsCommand({ cwd: repo, action: "clean", jobIds: [oldStandaloneOther] });
    assert.deepEqual(crossClean.candidates.map((c) => c.jobId), [oldStandaloneOther]);
    const crossExport = exportJobResult({ cwd: repoOther, id: execRes.job.id, dest: "cross-export.md" });
    assert.equal(existsSync(join(repoOther, "cross-export.md")), true);
    assert.equal(crossExport.jobId, execRes.job.id);
    assert.throws(() => exportJobResult({ id: execRes.job.id, dest: "no-cwd-rel.md" }), (e) => e instanceof ArgError && /workspace is required/.test(e.message));
    assert.throws(() => exportJobResult({ id: execRes.job.id, dest: join(repo, "no-fallback-ws.md") }), (e) => e instanceof UserError && /No allowed export root|Refusing to export outside/.test(e.message));

    const jCleanAll = await jobsCommand({ cwd: repo, action: "clean", scope: "all" });
    assert.deepEqual(new Set(jCleanAll.candidates.map((c) => c.jobId)), new Set([oldStandaloneHere, oldStandaloneOther]));
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "clean", all: true, olderThan: "7d" }), /not both/);
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "clean", jobIds: [oldStandaloneHere], scope: "all" }), /Cannot combine/);
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "clean", jobIds: [oldStandaloneHere], all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "delete", jobIds: [oldStandaloneHere], all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "clean", jobIds: [] }), (e) => e instanceof ArgError);
    await assert.rejects(() => jobsCommand({ cwd: repo, action: "clean", jobIds: [], scope: "all" }), (e) => e instanceof ArgError);
    // Explicit-ID delete removes standalone jobs across workspaces even when caller cwd is passed, while skipping tracked jobs
    const jDel = await jobsCommand({ cwd: repo, action: "delete", jobIds: [oldStandaloneHere, oldStandaloneOther, execRes.job.id, missingId] });
    assert.deepEqual(new Set(jDel.deleted), new Set([oldStandaloneHere, oldStandaloneOther]));
    assert.equal(jDel.skipped.length, 2);
    assert.ok(jDel.skipped.some((s) => s.id === execRes.job.id && /belongs to tracked conversation/.test(s.reason)));
    assert.ok(jDel.skipped.some((s) => s.id === missingId && /not found/.test(s.reason)));
    assert.equal(existsSync(jobPaths(oldStandaloneHere).dir), false);
    assert.equal(existsSync(jobPaths(oldStandaloneOther).dir), false);
    assert.equal(existsSync(jobPaths(execRes.job.id).dir), true);

    // cancelCommand requires explicit jobId or all=true and rejects bare cancel / empty id / inapplicable flags
    await assert.rejects(() => cancelCommand({ cwd: repo }), (e) => e instanceof ArgError && /Specify a jobId or pass --all/.test(e.message));
    await assert.rejects(() => cancelCommand({ cwd: repo, all: false }), (e) => e instanceof ArgError && /Specify a jobId or pass --all/.test(e.message));
    await assert.rejects(() => cancelCommand({ cwd: repo, id: "" }), (e) => e instanceof ArgError && /Invalid jobId/.test(e.message));
    await assert.rejects(() => cancelCommand({ cwd: repo, id: "", all: true }), (e) => e instanceof ArgError);
    await assert.rejects(() => cancelCommand({ cwd: repo, id: execRes.job.id, all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => cancelCommand({ cwd: repo, all: true, force: false }), (e) => e instanceof ArgError);

    // conversations clean/list/show validation, presence-based all:false rejection, ambient session & continuedOutside 7-day boundary
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", scope: "session" }), /workspace or all/);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", all: true, olderThan: "7d" }), /not both/);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", ids: [oldThread], scope: "all" }), /Cannot combine/);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", ids: [oldThread], all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", ids: [] }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "clean", ids: [], scope: "all" }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", ids: [] }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", id: oldThread }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", all: true }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", olderThan: "7d" }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "show", ids: [oldThread] }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "show", id: oldThread, all: false }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", scope: "workspace", session: "" }), (e) => e instanceof ArgError);
    await assert.rejects(() => conversationsCommand({ cwd: repo, action: "list", session: "" }), (e) => e instanceof ArgError);
    // Both explicit scope=session and omitted scope (default session, no fallback to workspace) hard-error when unbound;
    // bound scope=session lists purely by hostSession across workspaces (Plan A, ignoring cwd).
    const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
    const prevAgySess = process.env.AGY_CODEX_SESSION_ID;
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    delete process.env.AGY_CODEX_SESSION_ID;
    try {
      await assert.rejects(
        () => conversationsCommand({ cwd: repo, action: "list", scope: "session" }),
        (e) => e instanceof UserError && /ANTIGRAVITY_CONVERSATION_ID/.test(e.message) && /AGY_CODEX_SESSION_ID/.test(e.message),
      );
      await assert.rejects(
        () => conversationsCommand({ cwd: repo, action: "list" }),
        (e) => e instanceof UserError && /ANTIGRAVITY_CONVERSATION_ID/.test(e.message),
      );
      const sessTidA = "77777777-7777-4777-8777-777777777701";
      const sessTidB = "77777777-7777-4777-8777-777777777702";
      track({ id: sessTidA, workspace: repo, hostSession: "conv-multi-ws", kind: "ask" });
      track({ id: sessTidB, workspace: repoOther, hostSession: "conv-multi-ws", kind: "ask" });
      const sessList = await conversationsCommand({ cwd: repo, action: "list", session: "conv-multi-ws" });
      assert.equal(sessList.scope, "session");
      assert.deepEqual(new Set(sessList.entries.map((e) => e.id)), new Set([sessTidA, sessTidB]));
    } finally {
      if (prevAgyConv !== undefined) process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv;
      if (prevAgySess !== undefined) process.env.AGY_CODEX_SESSION_ID = prevAgySess;
    }

    // Thread with old plugin lastUsedAt (>7d) but recent Codex updatedAtMs stays excluded by default 7d clean
    const outsideTid = "66666666-6666-4666-8666-666666666666";
    track({ id: outsideTid, workspace: repo, kind: "ask", at: tenDaysAgo });
    const recentOutsideCp = {
      listThreads: async () => ({
        ok: true,
        complete: true,
        sourceCoverageComplete: true,
        map: new Map([[outsideTid, { id: outsideTid, updatedAtMs: Date.now() }]]),
        threads: [{ id: outsideTid, updatedAtMs: Date.now() }],
      }),
      readThread: async (_exe, id) => ({ state: "exists", thread: { id, updatedAtMs: Date.now() } }),
    };
    const outsideClean = await conversationsCommand({ cwd: repo, action: "clean" }, { controlPlane: recentOutsideCp });
    assert.equal(outsideClean.candidates.some((c) => c.id === outsideTid), false, "recent Codex activity must protect thread from 7d clean");
  } finally {
    if (prev.home === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prev.home;
    if (prev.bin === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = prev.bin;
    if (prev.state === undefined) delete process.env.FAKE_CODEX_STATE; else process.env.FAKE_CODEX_STATE = prev.state;
    if (prev.sb === undefined) delete process.env.AGY_CODEX_SANDBOX; else process.env.AGY_CODEX_SANDBOX = prev.sb;
    cleanDir(tmp);
  }
});
