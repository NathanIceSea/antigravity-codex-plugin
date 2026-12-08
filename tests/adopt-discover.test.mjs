import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArgError } from "../plugins/codex/scripts/lib/args.mjs";
import { ControlPlane } from "../plugins/codex/scripts/lib/codex-runtime.mjs";
import { claimJob, createJob, finishJob, jobPaths, latestThreadJob, readJob, reserveJobId } from "../plugins/codex/scripts/lib/jobs.mjs";
import * as ledger from "../plugins/codex/scripts/lib/ledger.mjs";
import { canonicalPath } from "../plugins/codex/scripts/lib/paths.mjs";
import {
  conversationsCommand, executeJob, getJobResult, jobsCommand, prepareRun, statusCommand, threadsCommand,
} from "../plugins/codex/scripts/lib/service.mjs";
import { COMPANION, MCP_SERVER, cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function writeFakeThreads(stateFile, threads) {
  writeFileSync(stateFile, JSON.stringify({ threads }, null, 2), "utf8");
}

function readFakeThreads(stateFile) {
  return JSON.parse(readFileSync(stateFile, "utf8")).threads || {};
}

function startMcp(cwd, env) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  const request = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP timeout for ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  return {
    async init() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
      notify("notifications/initialized", {});
    },
    async callTool(name, args) {
      const msg = await request("tools/call", { name, arguments: args });
      return msg.result || msg;
    },
    async close() {
      try { child.stdin.end(); } catch {}
      await new Promise((r) => {
        const t = setTimeout(() => { try { child.kill(); } catch {} r(); }, 4000);
        child.once("exit", () => { clearTimeout(t); r(); });
      });
    },
  };
}

test("tri-state archived, ephemeral, createdAtMs normalization and annotate boolean projection", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tActive = "11111111-1111-4111-8111-111111111101";
    const tArch = "11111111-1111-4111-8111-111111111102";
    const tEph = "11111111-1111-4111-8111-111111111103";
    const createdSec = Math.floor(Date.parse("2026-01-15T10:00:00.000Z") / 1000);
    const updatedSec = Math.floor(Date.parse("2026-02-01T12:00:00.000Z") / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tActive]: { id: tActive, cwd: repo, model: "gpt-6.2-astra", name: "active", preview: "a", archived: false, ephemeral: false, createdAt: createdSec, updatedAt: updatedSec },
      [tArch]: { id: tArch, cwd: repo, model: "gpt-6.2-astra", name: "archived", preview: "b", archived: true, ephemeral: false, createdAt: createdSec, updatedAt: updatedSec },
      [tEph]: { id: tEph, cwd: repo, model: "gpt-6.2-astra", name: "eph", preview: "c", archived: false, ephemeral: true, createdAt: createdSec, updatedAt: updatedSec },
    });

    await withEnv(env, async () => {
      const cp = new ControlPlane({ idleMs: 0 });
      try {
        // thread/read omits `archived` in Codex 0.173/0.174 -> must normalize to `null` (not false!)
        const readArch = await cp.readThread(env.CODEX_BIN, tArch);
        assert.equal(readArch.state, "exists");
        assert.equal(readArch.thread.archived, null);
        assert.equal(readArch.thread.ephemeral, false);
        assert.equal(readArch.thread.createdAtMs, createdSec * 1000);

        const readEph = await cp.readThread(env.CODEX_BIN, tEph);
        assert.equal(readEph.state, "exists");
        assert.equal(readEph.thread.ephemeral, true);
        assert.equal(readEph.thread.archived, null);

        // Partitioned thread/list preserves explicit false / true
        const listActive = await cp.listThreads(env.CODEX_BIN, { archived: false });
        assert.equal(listActive.map.get(tActive)?.archived, false);
        assert.equal(listActive.map.has(tArch), false);

        const listArch = await cp.listThreads(env.CODEX_BIN, { archived: true });
        assert.equal(listArch.map.get(tArch)?.archived, true);

        // ledger.annotate() keeps boolean projection for list/clean compatibility
        const listAll = await cp.listThreads(env.CODEX_BIN, { archived: "all" });
        const annotated = ledger.annotate(
          [
            { id: tActive, createdAt: "2026-01-15T10:00:00.000Z", lastUsedAt: "2026-01-15T10:00:00.000Z", preview: "" },
            { id: tArch, createdAt: "2026-01-15T10:00:00.000Z", lastUsedAt: "2026-01-15T10:00:00.000Z", preview: "" },
          ],
          listAll,
        );
        assert.strictEqual(annotated[0].archived, false);
        assert.strictEqual(annotated[1].archived, true);
      } finally {
        await cp.close();
      }
    });
  } finally {
    cleanDir(dir);
  }
});

test("discover filters tracked/archived/subagent/ephemeral, matches subdirectories, badges local transfers, and is strictly read-only", async () => {
  const dir = makeTempDir();
  try {
    const repoA = canonicalPath(makeGitRepo(join(dir, "repo-a")));
    const subA = join(repoA, "nested", "pkg");
    mkdirSync(subA, { recursive: true });
    const repoB = canonicalPath(makeGitRepo(join(dir, "repo-b")));
    const missingDir = join(dir, "deleted-dir");
    const env = makeFakeEnv(dir);

    const tTracked = "22222222-2222-4222-8222-222222222201";
    const tSubdir = "22222222-2222-4222-8222-222222222202";
    const tTransfer = "22222222-2222-4222-8222-222222222203";
    const tArchived = "22222222-2222-4222-8222-222222222204";
    const tSubagent1 = "22222222-2222-4222-8222-222222222205";
    const tSubagent2 = "22222222-2222-4222-8222-222222222206";
    const tEphemeral = "22222222-2222-4222-8222-222222222207";
    const tOtherWs = "22222222-2222-4222-8222-222222222208";
    const tDeletedCwd = "22222222-2222-4222-8222-222222222209";

    const t0 = Math.floor(Date.parse("2026-05-01T10:00:00.000Z") / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tTracked]: { id: tTracked, cwd: repoA, model: "gpt-6.2-astra", name: "already tracked", preview: "tracked", archived: false, createdAt: t0, updatedAt: t0 + 900 },
      [tSubdir]: { id: tSubdir, cwd: subA, model: "gpt-6.2-astra", name: "started in subdir", preview: "sub", archived: false, createdAt: t0, updatedAt: t0 + 300 },
      [tTransfer]: { id: tTransfer, cwd: repoA, model: "gpt-6.2-astra", name: "handoff thread", preview: "handoff", archived: false, createdAt: t0, updatedAt: t0 + 600 },
      [tArchived]: { id: tArchived, cwd: repoA, model: "gpt-6.2-astra", name: "archived thread", preview: "arch", archived: true, createdAt: t0, updatedAt: t0 + 700 },
      [tSubagent1]: { id: tSubagent1, cwd: repoA, model: "gpt-6.2-astra", name: "subagent parent", preview: "sa1", archived: false, parentThreadId: tSubdir, createdAt: t0, updatedAt: t0 + 800 },
      [tSubagent2]: { id: tSubagent2, cwd: repoA, model: "gpt-6.2-astra", name: "subagent source", preview: "sa2", archived: false, source: { subAgent: { review: {} } }, createdAt: t0, updatedAt: t0 + 810 },
      [tEphemeral]: { id: tEphemeral, cwd: repoA, model: "gpt-6.2-astra", name: "ephemeral", preview: "eph", archived: false, ephemeral: true, createdAt: t0, updatedAt: t0 + 820 },
      [tOtherWs]: { id: tOtherWs, cwd: repoB, model: "gpt-6.2-astra", name: "other repo", preview: "other", archived: false, createdAt: t0, updatedAt: t0 + 500 },
      [tDeletedCwd]: { id: tDeletedCwd, cwd: missingDir, model: "gpt-6.2-astra", name: "missing dir", preview: "gone", archived: false, createdAt: t0, updatedAt: t0 + 100 },
    });

    await withEnv(env, async () => {
      ledger.track({ id: tTracked, workspace: repoA, kind: "ask", preview: "already tracked" });
      const trJobId = reserveJobId();
      createJob(repoA, { id: trJobId, kind: "transfer", level: "read", threadId: tTransfer, preview: "handoff" });
      assert.ok(claimJob(trJobId, { pid: process.pid, nonce: "tr1" }));
      assert.ok(finishJob(trJobId, "tr1", { status: "done", threadId: tTransfer, outputFile: "output.md" }));

      const ledgerPath = join(env.AGY_CODEX_HOME, "conversations.json");
      const beforeText = readFileSync(ledgerPath, "utf8");
      const beforeMtime = statSync(ledgerPath).mtimeMs;

      const wsDiscover = await threadsCommand({ cwd: repoA, action: "discover" });
      assert.equal(wsDiscover.scope, "workspace");
      assert.equal(wsDiscover.complete, true);
      assert.equal(wsDiscover.sourceCoverageComplete, true);
      assert.deepEqual(wsDiscover.threads.map((t) => t.id), [tTransfer, tSubdir]);
      assert.equal(wsDiscover.threads[0].localTransfer, true);
      assert.equal(wsDiscover.threads[1].localTransfer, false);
      assert.match(wsDiscover.text, /\[local transfer\]/);

      // Pure read-only: ledger untouched
      assert.equal(readFileSync(ledgerPath, "utf8"), beforeText);
      assert.equal(statSync(ledgerPath).mtimeMs, beforeMtime);

      // Truncation with lines=1 preserves totalMatched and sorts by updatedAtMs desc first
      const truncated = await threadsCommand({ cwd: repoA, action: "discover", records: 1 });
      assert.equal(truncated.totalMatched, 2);
      assert.equal(truncated.truncated, true);
      assert.deepEqual(truncated.threads.map((t) => t.id), [tTransfer]);

      // scope=all includes other workspace and missing cwd without git calls
      const allDiscover = await threadsCommand({ cwd: repoA, action: "discover", scope: "all" });
      assert.deepEqual(allDiscover.threads.map((t) => t.id), [tTransfer, tOtherWs, tSubdir, tDeletedCwd]);
      assert.equal(allDiscover.threads[3].cwd, missingDir);

      // Incomplete source coverage is surfaced honestly
      await withEnv({ FAKE_CODEX_REJECT_SOURCE_KINDS: "1" }, async () => {
        const degraded = await threadsCommand({ cwd: repoA, action: "discover", scope: "all" });
        assert.equal(degraded.sourceCoverageComplete, false);
        assert.match(degraded.text, /discovery was incomplete/i);
      });
    });
  } finally {
    cleanDir(dir);
  }
});

test("adopt validates schema, rejects archived/subagent/ephemeral/not_found/incomplete/pending-purge, and --force rebinds cleanly", async () => {
  const dir = makeTempDir();
  try {
    const repoA = canonicalPath(makeGitRepo(join(dir, "repo-a")));
    const subA = join(repoA, "sub");
    mkdirSync(subA, { recursive: true });
    const repoB = canonicalPath(makeGitRepo(join(dir, "repo-b")));
    const missingDir = join(dir, "missing-cwd");
    const env = makeFakeEnv(dir);

    const tGood = "33333333-3333-4333-8333-333333333301";
    const tArchived = "33333333-3333-4333-8333-333333333302";
    const tSubagent = "33333333-3333-4333-8333-333333333303";
    const tEph = "33333333-3333-4333-8333-333333333304";
    const tOtherWs = "33333333-3333-4333-8333-333333333305";
    const tDeletedCwd = "33333333-3333-4333-8333-333333333306";
    const tNotFound = "33333333-3333-4333-8333-333333333307";
    const tOmitted = "33333333-3333-4333-8333-333333333308";
    const tForkOrigin = "33333333-3333-4333-8333-333333333309";
    const createdSec = Math.floor(Date.parse("2026-03-10T08:00:00.000Z") / 1000);
    const updatedSec = Math.floor(Date.parse("2026-03-11T09:00:00.000Z") / 1000);

    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tGood]: { id: tGood, cwd: subA, model: "gpt-6.2-astra", name: "good thread", preview: "good", forkedFromId: tForkOrigin, archived: false, createdAt: createdSec, updatedAt: updatedSec },
      [tArchived]: { id: tArchived, cwd: repoA, model: "gpt-6.2-astra", name: "arch", preview: "arch", archived: true, createdAt: createdSec, updatedAt: updatedSec },
      [tSubagent]: { id: tSubagent, cwd: repoA, model: "gpt-6.2-astra", name: "sa", preview: "sa", source: { subAgent: "review" }, archived: false, createdAt: createdSec, updatedAt: updatedSec },
      [tEph]: { id: tEph, cwd: repoA, model: "gpt-6.2-astra", name: "eph", preview: "eph", ephemeral: true, archived: false, createdAt: createdSec, updatedAt: updatedSec },
      [tOtherWs]: { id: tOtherWs, cwd: repoB, model: "gpt-6.2-astra", name: "other", preview: "other", archived: false, createdAt: createdSec, updatedAt: updatedSec },
      [tDeletedCwd]: { id: tDeletedCwd, cwd: missingDir, model: "gpt-6.2-astra", name: "deleted cwd", preview: "gone", archived: false, createdAt: createdSec, updatedAt: updatedSec },
      [tOmitted]: { id: tOmitted, cwd: repoA, model: "gpt-6.2-astra", name: "omitted", preview: "omitted", archived: false, createdAt: createdSec, updatedAt: updatedSec },
    });

    await withEnv(env, async () => {
      // Invalid UUID in batch rejects entire batch before any write
      await assert.rejects(
        () => threadsCommand({ cwd: repoA, action: "adopt", threadIds: [tGood, "not-a-uuid"] }),
        (e) => e instanceof ArgError,
      );
      assert.equal(ledger.isTracked(tGood), false);

      // Normal adopt without --force
      const res1 = await threadsCommand({
        cwd: repoA,
        action: "adopt",
        session: "conv-agy-1",
        threadIds: [tGood.toUpperCase(), tGood, tArchived, tSubagent, tEph, tOtherWs, tDeletedCwd, tNotFound],
      });
      assert.deepEqual(res1.adopted, [tGood]);
      assert.equal(res1.workspace, repoA);
      assert.equal(res1.hostSession, "conv-agy-1");
      assert.equal(res1.skipped.find((s) => s.id === tArchived)?.reason.includes("archived"), true);
      assert.equal(res1.skipped.find((s) => s.id === tSubagent)?.reason.includes("subagent"), true);
      assert.equal(res1.skipped.find((s) => s.id === tEph)?.reason.includes("ephemeral"), true);
      assert.equal(res1.skipped.find((s) => s.id === tOtherWs)?.reason.includes("--force"), true);
      assert.equal(res1.skipped.find((s) => s.id === tDeletedCwd)?.reason.includes("does not exist"), true);
      assert.equal(res1.failed.find((f) => f.id === tNotFound)?.error.includes("not_found"), true);

      // Zero extra persisted fields: exact 9 keys in conversations.json
      const rawLedger = JSON.parse(readFileSync(join(env.AGY_CODEX_HOME, "conversations.json"), "utf8"));
      const saved = rawLedger.conversations[tGood];
      assert.deepEqual(
        Object.keys(saved).sort(),
        ["createdAt", "forkedFrom", "hostSession", "id", "jobIds", "kind", "lastUsedAt", "preview", "workspace"],
      );
      assert.equal(saved.kind, "adopted");
      assert.equal(saved.workspace, repoA);
      assert.equal(saved.hostSession, "conv-agy-1");
      assert.equal(saved.forkedFrom, tForkOrigin);
      assert.equal(saved.createdAt, new Date(createdSec * 1000).toISOString());
      assert.deepEqual(saved.jobIds, []);

      // Already tracked stays idempotent even with --force and even if archived later in Codex
      const threads = readFakeThreads(env.FAKE_CODEX_STATE);
      threads[tGood].archived = true;
      writeFakeThreads(env.FAKE_CODEX_STATE, threads);

      const resAlready = await threadsCommand({
        cwd: repoB,
        action: "adopt",
        session: "conv-other",
        force: true,
        threadIds: [tGood],
      });
      assert.deepEqual(resAlready.alreadyTracked, [tGood]);
      assert.deepEqual(resAlready.adopted, []);
      assert.equal(ledger.get(tGood).workspace, repoA);
      assert.equal(ledger.get(tGood).hostSession, "conv-agy-1");

      // Post-adopt archival does not drop or block tracked threads in list/clean
      const listed = await conversationsCommand({ cwd: repoA, action: "list", scope: "all" });
      assert.equal(listed.entries.find((e) => e.id === tGood)?.archived, true);

      // --force adopts cross-workspace and deleted-cwd threads bound to current workspace,
      // while STILL rejecting archived, subagent, and ephemeral threads
      const resForce = await threadsCommand({
        cwd: repoA,
        action: "adopt",
        session: "conv-agy-2",
        force: true,
        threadIds: [tOtherWs, tDeletedCwd, tArchived, tSubagent, tEph],
      });
      assert.deepEqual(resForce.adopted, [tOtherWs, tDeletedCwd]);
      assert.equal(resForce.skipped.length, 3);
      assert.equal(ledger.get(tOtherWs).workspace, repoA);
      assert.equal(ledger.get(tOtherWs).hostSession, "conv-agy-2");
      assert.equal(ledger.get(tDeletedCwd).workspace, repoA);
      assert.match(resForce.text, /\[bound via --force\]/);

      // Codex regression #3: archived unknown + sourceKinds fallback fails closed as verification_unavailable
      await withEnv({ FAKE_CODEX_REJECT_SOURCE_KINDS: "1", FAKE_CODEX_OMIT_IDS: tOmitted }, async () => {
        const resDegraded = await threadsCommand({ cwd: repoA, action: "adopt", threadIds: [tOmitted] });
        assert.deepEqual(resDegraded.adopted, []);
        assert.equal(resDegraded.failed.length, 1);
        assert.match(resDegraded.failed[0].error, /verification_unavailable/);
        assert.equal(ledger.isTracked(tOmitted), false);
      });
    });
  } finally {
    cleanDir(dir);
  }
});

test("regression: historical pre-adopt orphan job stays standalone, never hijacks bare --resume, and survives release", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tAdopted = "44444444-4444-4444-8444-444444444401";
    const nowSec = Math.floor(Date.now() / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tAdopted]: { id: tAdopted, cwd: repo, model: "gpt-6.2-astra", name: "pre-adopt orphan", preview: "orphan", archived: false, createdAt: nowSec, updatedAt: nowSec },
    });

    await withEnv(env, async () => {
      // Historical terminal non-transfer job on disk with threadId recorded, no ledgerOp (worker died before ledger publish)
      const orphanJobId = reserveJobId();
      createJob(repo, { id: orphanJobId, kind: "ask", level: "read", hostSession: "conv-1", threadId: tAdopted, preview: "orphan run" });
      assert.ok(claimJob(orphanJobId, { pid: process.pid, nonce: "orp1" }));
      assert.ok(finishJob(orphanJobId, "orp1", { status: "done", threadId: tAdopted, outputFile: "output.md" }));

      const adoptRes = await threadsCommand({ cwd: repo, action: "adopt", session: "conv-1", threadIds: [tAdopted] });
      assert.deepEqual(adoptRes.adopted, [tAdopted]);

      // 1. Orphan stays standalone in status and jobs clean (and can now be queried with threadId + category=standalone!)
      const stStandalone = await statusCommand({ cwd: repo, category: "standalone" });
      assert.equal(stStandalone.jobs.some((j) => j.id === orphanJobId), true);
      const stOrphanByThread = await statusCommand({ cwd: repo, threadId: tAdopted, category: "standalone" });
      assert.equal(stOrphanByThread.jobs.some((j) => j.id === orphanJobId), true);
      const stConv = await statusCommand({ cwd: repo, category: "conversation" });
      assert.equal(stConv.jobs.some((j) => j.id === orphanJobId), false);
      const jClean = await jobsCommand({ cwd: repo, action: "clean", all: true });
      assert.equal(jClean.candidates.some((c) => c.jobId === orphanJobId), true);

      // 2. Bare --resume MUST NOT pick the historical orphan job
      const snap = ledger.readSnapshotWithPending().data;
      assert.equal(latestThreadJob(repo, { hostSession: "conv-1", trackedMap: snap.conversations }), null);
      await assert.rejects(
        () => prepareRun("ask", { cwd: repo, session: "conv-1", flags: { resume: true }, text: "hi" }),
        /no earlier Codex conversation/i,
      );

      // 3. Explicit --resume <uuid> runs cleanly, adds post-adopt job to entry.jobIds, and becomes conversation-owned
      const prep = await prepareRun("ask", { cwd: repo, session: "conv-1", flags: { resume: tAdopted }, text: "hello" });
      const execRes = await executeJob(prep.root, prep.id);
      assert.equal(execRes.ok, true);
      const postJobId = prep.id;

      const stAfter = await statusCommand({ cwd: repo, category: "conversation" });
      assert.equal(stAfter.jobs.some((j) => j.id === postJobId), true);
      assert.equal(stAfter.jobs.some((j) => j.id === orphanJobId), false);

      // 4. Releasing tAdopted purges ONLY postJobId and preserves historical orphanJobId
      const rel = await conversationsCommand({ cwd: repo, action: "release", ids: [tAdopted] });
      assert.deepEqual(rel.released, [tAdopted]);
      assert.equal(rel.purgedJobs, 1);
      assert.equal(existsSync(jobPaths(postJobId).dir), false);
      assert.equal(existsSync(jobPaths(orphanJobId).dir), true);
    });
  } finally {
    cleanDir(dir);
  }
});

test("regression: adopted transfer thread keeps original transfer job and transcript copy intact across release and delete", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const transcriptDir = join(env.AGY_APP_DATA_DIR, "brain", "conv-tr", ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = join(transcriptDir, "transcript.jsonl");
    writeFileSync(transcriptFile, '{"role":"user","text":"handoff context"}\n', "utf8");

    await withEnv(env, async () => {
      const prepTr = await prepareRun("transfer", {
        cwd: repo,
        session: "conv-tr",
        flags: { source: transcriptFile },
        text: "Hand off to Codex",
      });
      const resTr = await executeJob(prepTr.root, prepTr.id);
      assert.equal(resTr.ok, true);
      const trJobId = prepTr.id;
      const trTid = readJob(trJobId)?.threadId;
      assert.ok(trTid);
      assert.equal(existsSync(jobPaths(trJobId).transcriptDir), true);

      // Adopt the transfer thread
      const adopt1 = await threadsCommand({ cwd: repo, action: "adopt", session: "conv-tr", threadIds: [trTid] });
      assert.deepEqual(adopt1.adopted, [trTid]);

      // status --thread-id shows transfer job as standalone (also with category=standalone); category=conversation excludes it; show has Jobs: (none)
      const stByThread = await statusCommand({ cwd: repo, threadId: trTid });
      assert.equal(stByThread.data.jobs.find((j) => j.jobId === trJobId)?.category, "standalone");
      const stByThreadStandalone = await statusCommand({ cwd: repo, threadId: trTid, category: "standalone" });
      assert.equal(stByThreadStandalone.data.jobs.some((j) => j.jobId === trJobId), true);
      const stConvOnly = await statusCommand({ cwd: repo, category: "conversation" });
      assert.equal(stConvOnly.jobs.some((j) => j.id === trJobId), false);
      const shown = await conversationsCommand({ cwd: repo, action: "show", id: trTid });
      assert.match(shown.text, /Jobs: \(none\)/);

      // Release keeps transfer job + transcript readable
      const rel = await conversationsCommand({ cwd: repo, action: "release", ids: [trTid] });
      assert.deepEqual(rel.released, [trTid]);
      assert.equal(rel.purgedJobs, 0);
      assert.equal(existsSync(jobPaths(trJobId).dir), true);
      assert.equal(existsSync(jobPaths(trJobId).transcriptDir), true);
      const readable1 = await getJobResult({ cwd: repo, id: trJobId });
      assert.equal(readable1.ready, true);

      // Re-adopt, run one managed ask turn, then delete the thread:
      // managed ask job IS purged, while original transfer job + transcript copy STILL survive!
      const adopt2 = await threadsCommand({ cwd: repo, action: "adopt", session: "conv-tr", threadIds: [trTid] });
      assert.deepEqual(adopt2.adopted, [trTid]);
      const prepAsk = await prepareRun("ask", { cwd: repo, session: "conv-tr", flags: { resume: trTid }, text: "follow up" });
      const resAsk = await executeJob(prepAsk.root, prepAsk.id);
      assert.equal(resAsk.ok, true);

      const del = await conversationsCommand({ cwd: repo, action: "delete", ids: [trTid] });
      assert.deepEqual(del.deleted, [trTid]);
      assert.equal(del.purgedJobs, 1);
      assert.equal(existsSync(jobPaths(prepAsk.id).dir), false);
      assert.equal(existsSync(jobPaths(trJobId).dir), true);
      assert.equal(existsSync(jobPaths(trJobId).transcriptDir), true);
      const readable2 = await getJobResult({ cwd: repo, id: trJobId });
      assert.equal(readable2.ready, true);

      // Standalone jobs delete removes the transfer job explicitly
      const jDel = await jobsCommand({ cwd: repo, action: "delete", jobIds: [trJobId] });
      assert.deepEqual(jDel.deleted, [trJobId]);
      assert.equal(existsSync(jobPaths(trJobId).dir), false);
    });
  } finally {
    cleanDir(dir);
  }
});

test("regression: per-thread lock serializes in-flight delete and concurrent adopt without resurrecting or wiping entries", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tid = "55555555-5555-4555-8555-555555555501";
    const nowSec = Math.floor(Date.now() / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tid]: { id: tid, cwd: repo, model: "gpt-6.2-astra", name: "race target", preview: "race", archived: false, createdAt: nowSec, updatedAt: nowSec },
    });

    await withEnv(env, async () => {
      ledger.track({ id: tid, workspace: repo, kind: "ask", preview: "race target" });
      const cp = new ControlPlane({ idleMs: 0 });
      const origDelete = cp.deleteThread.bind(cp);
      let enteredDeleteRpc;
      let releaseDeleteRpc;
      const deleteStarted = new Promise((r) => { enteredDeleteRpc = r; });
      const allowDeleteFinish = new Promise((r) => { releaseDeleteRpc = r; });
      cp.deleteThread = async (exe, id, opts) => {
        const skipReason = opts?.beforeDispatch?.();
        if (skipReason) return { ok: false, outcome: "skipped", reason: skipReason };
        enteredDeleteRpc();
        await allowDeleteFinish;
        return origDelete(exe, id, { ...opts, beforeDispatch: undefined });
      };

      try {
        // Start delete; pause mid-RPC while per-thread lock is held
        const deletePromise = conversationsCommand({ cwd: repo, action: "delete", ids: [tid] }, { controlPlane: cp });
        await deleteStarted;

        // Concurrently fire release + adopt on the same UUID; both MUST wait behind the thread lock!
        let adoptDone = false;
        const adoptPromise = threadsCommand({ cwd: repo, action: "adopt", threadIds: [tid] }).then((r) => {
          adoptDone = true;
          return r;
        });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(adoptDone, false, "adopt must wait while delete holds the per-thread lock");

        // Let delete complete -> thread deleted remotely and removed from ledger -> adopt then runs and sees not_found!
        releaseDeleteRpc();
        const [delRes, adoptRes] = await Promise.all([deletePromise, adoptPromise]);
        assert.deepEqual(delRes.deleted, [tid]);
        assert.deepEqual(adoptRes.adopted, []);
        assert.equal(adoptRes.failed.length, 1);
        assert.match(adoptRes.failed[0].error, /not_found/);
        assert.equal(ledger.isTracked(tid), false);
      } finally {
        await cp.close();
      }
    });
  } finally {
    cleanDir(dir);
  }
});

test("CLI and MCP enforce strict discover/adopt parameter matrices and ambient session handling", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tid = "66666666-6666-4666-8666-666666666601";
    const nowSec = Math.floor(Date.now() / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tid]: { id: tid, cwd: repo, model: "gpt-6.2-astra", name: "cli target", preview: "cli", archived: false, createdAt: nowSec, updatedAt: nowSec },
    });

    await withEnv(env, async () => {
      // Purified conversationsCommand must reject moved discover/adopt actions
      await assert.rejects(() => conversationsCommand({ cwd: repo, action: "discover" }), (e) => e instanceof ArgError);
      await assert.rejects(() => conversationsCommand({ cwd: repo, action: "adopt", ids: [tid] }), (e) => e instanceof ArgError);

      // Service-level parameter matrix on threadsCommand
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", scope: "session" }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", threadIds: [] }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", threadId: tid }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", all: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", force: true }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", records: 0 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "discover", records: 101 }), (e) => e instanceof ArgError);

      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: [] }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: [tid], scope: "workspace" }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: [tid], records: 5 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: [tid], all: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: [tid], mode: "summary" }), (e) => e instanceof ArgError);
      // Batch cap (> 100 unique UUIDs)
      const overCap = Array.from({ length: 101 }, (_, i) => `77777777-7777-4777-8777-${String(i + 1).padStart(12, "0")}`);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "adopt", threadIds: overCap }), (e) => e instanceof ArgError && /at most 100/i.test(e.message));
    });

    // Ambient CLI transport `--session` is ignored on threads discover, bound as host session on threads adopt;
    // conversations rejects moved discover/adopt actions.
    const cliOldDiscover = spawnSync(process.execPath, [COMPANION, "conversations", "discover"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.notEqual(cliOldDiscover.status, 0);
    assert.match(cliOldDiscover.stderr, /Unknown conversations action/i);

    const cliDiscoverSess = spawnSync(process.execPath, [COMPANION, "threads", "discover", "--session", "conv-1"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliDiscoverSess.status, 0, cliDiscoverSess.stderr);
    assert.ok(cliDiscoverSess.stdout.includes(tid));

    const cliAdoptSess = spawnSync(process.execPath, [COMPANION, "threads", "adopt", tid, "--session", "conv-1"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliAdoptSess.status, 0, cliAdoptSess.stderr);
    assert.match(cliAdoptSess.stdout, /Host session: conv-1/);

    // Release so MCP end-to-end discover + adopt sees tid again
    const cliRel = spawnSync(process.execPath, [COMPANION, "conversations", "release", tid], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliRel.status, 0, cliRel.stderr);

    // MCP end-to-end discover + adopt via codex_threads with host session
    const mcp = startMcp(repo, env);
    try {
      await mcp.init();
      const oldConvDisc = await mcp.callTool("codex_conversations", { action: "discover", workspace: repo });
      assert.equal(oldConvDisc.isError, true);

      const disc = await mcp.callTool("codex_threads", { action: "discover", workspace: repo, records: 10, session: "mcp-conv-9" });
      assert.equal(Boolean(disc.isError), false);
      assert.deepEqual(disc.structuredContent.threads.map((t) => t.id), [tid]);

      const adopt = await mcp.callTool("codex_threads", {
        action: "adopt",
        workspace: repo,
        session: "mcp-conv-9",
        threadIds: [tid],
      });
      assert.equal(Boolean(adopt.isError), false);
      assert.deepEqual(adopt.structuredContent.adopted, [tid]);
      assert.equal(adopt.structuredContent.hostSession, "mcp-conv-9");
    } finally {
      await mcp.close();
    }
  } finally {
    cleanDir(dir);
  }
});

test("regression: mid-batch archive race, absent-from-both fail-closed, includedThreadIds fallback, and pendingJobPurges gate", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tA = "88888888-8888-4888-8888-888888888801";
    const tB = "88888888-8888-4888-8888-888888888802";
    const tAbsentBoth = "88888888-8888-4888-8888-888888888803";
    const tFallback = "88888888-8888-4888-8888-888888888804";
    const tPurgeBlocked = "88888888-8888-4888-8888-888888888805";
    const nowSec = Math.floor(Date.now() / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tA]: { id: tA, cwd: repo, model: "gpt-6.2-astra", name: "A", preview: "A", archived: false, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
      [tB]: { id: tB, cwd: repo, model: "gpt-6.2-astra", name: "B", preview: "B", archived: true, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
      [tAbsentBoth]: { id: tAbsentBoth, cwd: repo, model: "gpt-6.2-astra", name: "absent", preview: "absent", archived: false, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
      [tFallback]: { id: tFallback, cwd: repo, model: "gpt-6.2-astra", name: "fallback", preview: "fb", archived: false, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
      [tPurgeBlocked]: { id: tPurgeBlocked, cwd: repo, model: "gpt-6.2-astra", name: "purge", preview: "purge", archived: false, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
    });

    await withEnv(env, async () => {
      // 1. Mid-batch archive race: A is seen in archived=false, then archived before archived=true query -> MUST reject A!
      const cp = new ControlPlane({ idleMs: 0 });
      const origList = cp.listThreads.bind(cp);
      cp.listThreads = async (exe, opts) => {
        const res = await origList(exe, opts);
        if (opts?.archived === false) {
          const st = readFakeThreads(env.FAKE_CODEX_STATE);
          st[tA].archived = true;
          writeFakeThreads(env.FAKE_CODEX_STATE, st);
        }
        return res;
      };
      try {
        const raceRes = await threadsCommand({ cwd: repo, action: "adopt", threadIds: [tA, tB] }, { controlPlane: cp });
        assert.deepEqual(raceRes.adopted, []);
        assert.equal(raceRes.skipped.some((s) => s.id === tA && /archived/i.test(s.reason)), true);
        assert.equal(raceRes.skipped.some((s) => s.id === tB && /archived/i.test(s.reason)), true);
        assert.equal(ledger.isTracked(tA), false);
      } finally {
        await cp.close();
      }

      // 2. Absent from BOTH complete partitions while thread/read returns exists (archived: null) -> verification_unavailable (not falsely "archived")
      await withEnv({ FAKE_CODEX_OMIT_IDS: tAbsentBoth }, async () => {
        const absentRes = await threadsCommand({ cwd: repo, action: "adopt", threadIds: [tAbsentBoth] });
        assert.deepEqual(absentRes.adopted, []);
        assert.deepEqual(absentRes.skipped, []);
        assert.equal(absentRes.failed.length, 1);
        assert.match(absentRes.failed[0].error, /verification_unavailable/);
        assert.equal(ledger.isTracked(tAbsentBoth), false);
      });

      // 3. includedThreadIds rejected with -32602 falls back cleanly to full partition pagination
      await withEnv({ FAKE_CODEX_REJECT_INCLUDED_IDS: "1" }, async () => {
        const fbRes = await threadsCommand({ cwd: repo, action: "adopt", threadIds: [tFallback] });
        assert.deepEqual(fbRes.adopted, [tFallback]);
        assert.equal(ledger.isTracked(tFallback), true);
      });

      // 4. pendingJobPurges gate: a thread with an unpurged pending job directory is blocked until drained
      ledger.track({ id: tPurgeBlocked, workspace: repo, kind: "ask", preview: "purge" });
      const stuckJobId = reserveJobId();
      createJob(repo, { id: stuckJobId, kind: "ask", level: "read", threadId: tPurgeBlocked, preview: "stuck" });
      assert.ok(claimJob(stuckJobId, { pid: process.pid, nonce: "stk1" }));
      assert.ok(finishJob(stuckJobId, "stk1", { status: "done", threadId: tPurgeBlocked, outputFile: "output.md" }));
      const commitRem = ledger.commitThreadRemoval(tPurgeBlocked);
      assert.equal(commitRem.ok, true);
      assert.equal(commitRem.queued.length, 1);
      // Force purgeJobDir to fail closed (workspace mismatch) while keeping meta.json strictly valid
      const ledgerFile = join(env.AGY_CODEX_HOME, "conversations.json");
      const rawBefore = JSON.parse(readFileSync(ledgerFile, "utf8"));
      rawBefore.pendingJobPurges[0].workspace = join(dir, "mismatch-workspace");
      writeFileSync(ledgerFile, JSON.stringify(rawBefore, null, 2), "utf8");

      const blockedAdopt = await threadsCommand({ cwd: repo, action: "adopt", threadIds: [tPurgeBlocked] });
      assert.deepEqual(blockedAdopt.adopted, []);
      assert.equal(blockedAdopt.skipped.some((s) => s.id === tPurgeBlocked && /cleanup is still pending/i.test(s.reason)), true);
      assert.equal(ledger.listPendingJobPurges().some((e) => e.id === stuckJobId), true);

      // Restore matching workspace -> adopt drains pendingJobPurges automatically and succeeds!
      const rawFix = JSON.parse(readFileSync(ledgerFile, "utf8"));
      rawFix.pendingJobPurges[0].workspace = repo;
      writeFileSync(ledgerFile, JSON.stringify(rawFix, null, 2), "utf8");
      const unblockedAdopt = await threadsCommand({ cwd: repo, action: "adopt", threadIds: [tPurgeBlocked] });
      assert.deepEqual(unblockedAdopt.adopted, [tPurgeBlocked]);
      assert.equal(ledger.listPendingJobPurges().some((e) => e.id === stuckJobId), false);
      assert.equal(existsSync(jobPaths(stuckJobId).dir), false);
    });
  } finally {
    cleanDir(dir);
  }
});

test("regression: cross-process thread lock serializes release/adopt and AbortSignal cancels waiter without breaking holder", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tid = "99999999-9999-4999-8999-999999999901";
    const nowSec = Math.floor(Date.now() / 1000);
    writeFakeThreads(env.FAKE_CODEX_STATE, {
      [tid]: { id: tid, cwd: repo, model: "gpt-6.2-astra", name: "xproc", preview: "xproc", archived: false, ephemeral: false, createdAt: nowSec, updatedAt: nowSec },
    });

    await withEnv(env, async () => {
      ledger.track({ id: tid, workspace: repo, kind: "ask", preview: "xproc" });

      let releaseHolder;
      let holderEntered;
      const enteredP = new Promise((r) => { holderEntered = r; });
      const holdP = new Promise((r) => { releaseHolder = r; });

      // Hold the per-thread lock in parent process
      const holderTask = ledger.withThreadLock(tid, async () => {
        holderEntered();
        await holdP;
      });
      await enteredP;

      // 1. Cancelled waiter aborts cleanly and does NOT remove parent's lock
      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 80);
      await assert.rejects(
        () => ledger.withThreadLock(tid, async () => {}, { timeoutMs: 5000, signal: ac.signal }),
        (err) => err?.code === "ABORT_ERR",
      );
      clearTimeout(abortTimer);

      // 2. Spawn a second real OS process trying `conversations release <tid>`: it must block behind our held lock!
      let childExited = false;
      const child = spawn(process.execPath, [COMPANION, "conversations", "release", tid], {
        cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      let childOut = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => { childOut += d; });
      const childExitP = new Promise((resolve) => child.once("exit", (code) => { childExited = true; resolve(code); }));

      await new Promise((r) => setTimeout(r, 200));
      assert.equal(childExited, false, "child process release must wait behind parent's cross-process thread lock");
      assert.equal(ledger.isTracked(tid), true);

      // Release parent lock -> child completes release -> subsequent adopt succeeds cleanly!
      releaseHolder();
      await holderTask;
      const code = await childExitP;
      assert.equal(code, 0);
      assert.match(childOut, new RegExp(`Released: ${tid}`));
      assert.equal(ledger.isTracked(tid), false);

      const reAdopt = await threadsCommand({ cwd: repo, action: "adopt", force: true, threadIds: [tid] });
      assert.deepEqual(reAdopt.adopted, [tid]);
      assert.equal(ledger.isTracked(tid), true);
    });
  } finally {
    cleanDir(dir);
  }
});
