import { uptime } from "node:os";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isJobId, isThreadId } from "../plugins/codex/scripts/lib/args.mjs";
import {
  claimJob, createJob, findJobById, finishJob, jobCategory, jobPaths, latestThreadJob,
  listJobs, purgeJobDir, purgeStandaloneJobDir, readJob, reconcile,
  requestCancel, reserveJobId, sweepPurgingDirs,
} from "../plugins/codex/scripts/lib/jobs.mjs";
import * as ledger from "../plugins/codex/scripts/lib/ledger.mjs";
import { pickTranscript, readHostSession, recordHostSession, validateSource } from "../plugins/codex/scripts/lib/transcript.mjs";
import { SESSION_HOOK, cleanDir, makeFakeEnv, makeTempDir } from "./helpers.mjs";

describe("jobs state machine, ledger completeness, and host transcript binding", () => {
  it("enforces atomic claim, heartbeat stale reconciliation, cancellation, and session-scoped latestThreadJob", () => {
    const tmp = makeTempDir();
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = join(tmp, "data");
    try {
      const root = join(tmp, "ws");
      const otherRoot = join(tmp, "ws-other");
      const id1 = reserveJobId();
      assert.equal(id1.length, 32, "jobId uses YYYYMMDD-HHMMSS-<16-hex> (32 chars)");
      assert.equal(isJobId(id1), true);
      assert.equal(isThreadId(id1), false, "jobId must stay lexically disjoint from 36-char thread UUIDs");
      createJob(root, { id: id1, kind: "ask", level: "read", hostSession: "conv-A" });
      assert.equal(readJob(id1).instanceId, undefined, "single stateless jobId identity without instanceId");
      assert.ok(findJobById(id1, { workspace: root }));
      assert.equal(findJobById(id1, { workspace: otherRoot }), null, "explicit workspace must never fall back across workspaces");
      assert.ok(claimJob(id1, { pid: 100, nonce: "n1" }));
      // Second claim must fail
      assert.equal(claimJob(id1, { pid: 101, nonce: "n2" }), null);
      // Wrong nonce cannot finish
      assert.equal(finishJob(id1, "wrong-nonce", { status: "done" }), null);
      assert.ok(finishJob(id1, "n1", { status: "done", threadId: "11111111-1111-1111-1111-111111111111" }));

      // Parallel conversation B creates its own job
      const id2 = reserveJobId();
      createJob(root, { id: id2, kind: "ask", level: "read", hostSession: "conv-B" });
      claimJob(id2, { pid: 102, nonce: "n3" });
      finishJob(id2, "n3", { status: "done", threadId: "22222222-2222-2222-2222-222222222222" });

      assert.equal(latestThreadJob(root, { hostSession: "conv-A" })?.threadId, "11111111-1111-1111-1111-111111111111");
      assert.equal(latestThreadJob(root, { hostSession: "conv-B" })?.threadId, "22222222-2222-2222-2222-222222222222");
      assert.equal(latestThreadJob(root, { hostSession: "conv-C" }), null);

      // Bare --resume skips untracked residual jobs (e.g. thread A released while dir pending purge) and selects earlier tracked B
      const idReleased = reserveJobId();
      createJob(root, { id: idReleased, kind: "ask", level: "read", hostSession: "conv-A", createdAt: new Date(Date.now() + 10000).toISOString() });
      claimJob(idReleased, { pid: 103, nonce: "n-rel" });
      finishJob(idReleased, "n-rel", { status: "done", threadId: "33333333-3333-4333-8333-333333333333" });
      const trackedOnly = new Set(["11111111-1111-1111-1111-111111111111"]);
      assert.equal(latestThreadJob(root, { hostSession: "conv-A", trackedIds: trackedOnly })?.threadId, "11111111-1111-1111-1111-111111111111");

      // Queued job cancels immediately
      const idQ = reserveJobId();
      createJob(root, { id: idQ, kind: "ask", level: "read" });
      assert.equal(requestCancel(idQ)?.status, "cancelled");

      // Stale running job reconciles to failed
      const idStale = reserveJobId();
      createJob(root, { id: idStale, kind: "ask", level: "read" });
      claimJob(idStale, { pid: 99999999, nonce: "n4" });
      writeFileSync(jobPaths(idStale).heartbeat, "");
      assert.equal(reconcile(readJob(idStale), { nowUptime: uptime() + 61 })?.status, "failed");

      // Job lifecycle categorization partitions jobs cleanly into `thread` vs `standalone`
      const activeId = reserveJobId();
      createJob(root, { id: activeId, kind: "ask", level: "read" });
      claimJob(activeId, { pid: 105, nonce: "live" });
      const trackedSet = new Set(["11111111-1111-1111-1111-111111111111"]);
      assert.equal(jobCategory(readJob(activeId), trackedSet), "thread");
      assert.equal(jobCategory(readJob(id1), trackedSet), "thread");
      assert.equal(jobCategory(readJob(idStale), trackedSet), "standalone");
      const transferId = reserveJobId();
      createJob(root, { id: transferId, kind: "transfer", level: "read" });
      claimJob(transferId, { pid: 106, nonce: "tr" });
      finishJob(transferId, "tr", { status: "done", threadId: "44444444-4444-4444-8444-444444444444" });
      assert.equal(jobCategory(readJob(transferId), trackedSet), "standalone");

      // Atomic `.purging/` retirement: workspace mismatch, rename failure, deferred physical removal + sweep (45-char retired entry)
      const pJobId = reserveJobId();
      createJob(root, { id: pJobId, kind: "transfer", level: "read" });
      claimJob(pJobId, { pid: 107, nonce: "p" });
      finishJob(pJobId, "p", { status: "done" });
      const badWs = purgeStandaloneJobDir({ id: pJobId, workspace: otherRoot });
      assert.equal(badWs.status, "failed");
      assert.match(badWs.error, /workspace mismatch/);
      assert.equal(existsSync(jobPaths(pJobId).dir), true);

      const renameFail = purgeStandaloneJobDir({ id: pJobId, workspace: root }, {
        renameDir: () => { throw new Error("EBUSY simulated"); },
      });
      assert.equal(renameFail.status, "failed");
      assert.match(renameFail.error, /EBUSY/);
      assert.equal(existsSync(jobPaths(pJobId).dir), true, "failed rename must leave live dir intact");

      const deferredRm = purgeStandaloneJobDir({ id: pJobId, workspace: root }, {
        removeDir: () => { throw new Error("EPERM locked file"); },
      });
      assert.equal(deferredRm.status, "retired");
      assert.equal(existsSync(jobPaths(pJobId).dir), false, "retired job must vanish atomically from live jobs/");
      assert.equal(existsSync(deferredRm.retiredDir), true);
      assert.equal(deferredRm.retiredDir.split(/[\\/]/).pop().length, 45, "retired entry is 32-char jobId + '-' + 12-hex nonce");
      const swept = sweepPurgingDirs({ limit: 16 });
      assert.equal(swept.removed, 1);
      assert.equal(swept.remaining, 0);
      assert.equal(existsSync(deferredRm.retiredDir), false);

      // Live directory missing meta.json must fail closed rather than blindly deleting
      const orphanId = reserveJobId();
      const missingMeta = purgeJobDir({ id: orphanId, workspace: root, threadId: "11111111-1111-1111-1111-111111111111" });
      assert.equal(missingMeta.status, "failed");
      assert.match(missingMeta.error, /metadata is missing/);
      assert.equal(existsSync(jobPaths(orphanId).dir), true);
      assert.ok(listJobs(root).length >= 1);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("marks verified missing entries without mutating the ledger, guards NaN timestamps, and restricts resolveIds to tracked threads", () => {
    const tmp = makeTempDir();
    const prevHome = process.env.AGY_CODEX_HOME;
    process.env.AGY_CODEX_HOME = join(tmp, "data");
    try {
      const old = new Date(Date.now() - 86400000).toISOString();
      const idA = "aaaaaaaa-1111-1111-1111-111111111111";
      const idB = "bbbbbbbb-2222-2222-2222-222222222222";
      ledger.track({ id: idA, workspace: "/ws", kind: "ask", at: old });
      ledger.track({ id: idB, workspace: "/ws", kind: "plan", at: old });

      // Legacy tombstone fields on disk are ignored cleanly and not written back.
      const ledgerFile = join(tmp, "data", "conversations.json");
      const raw = JSON.parse(readFileSync(ledgerFile, "utf8"));
      raw.released = { "ffffffff-0000-4000-8000-000000000000": old };
      raw.deletedThreads = { "eeeeeeee-0000-4000-8000-000000000000": old };
      writeFileSync(ledgerFile, JSON.stringify(raw, null, 2));

      // Incomplete list must NOT mark any entry missing
      const partialList = { ok: true, complete: false, map: new Map([[idA, { updatedAtMs: Date.now() }]]) };
      const annPartial = ledger.annotate(ledger.list(), partialList, { queriedAt: Date.now() });
      assert.equal(annPartial.some((c) => c.missing), false);

      // Complete list WITHOUT per-ID thread/read verification must NOT mark absent entries missing
      const fullList = { ok: true, complete: true, map: new Map([[idA, { updatedAtMs: Date.now() }]]) };
      const annUnverified = ledger.annotate(ledger.list(), fullList, { queriedAt: Date.now() });
      assert.equal(annUnverified.some((c) => c.missing), false);

      // Individually thread/read-verified missing entry is marked missing WITHOUT mutating the ledger
      const annFull = ledger.annotate(ledger.list(), fullList, {
        queriedAt: Date.now(),
        verifiedMissingIds: new Set([idB]),
      });
      assert.equal(annFull.find((c) => c.id === idB).missing, true);
      assert.equal(ledger.list().length, 2, "read-only annotation must never drop entries");

      // Non-finite plugin lastUsedAt must not produce NaN and swallow a valid codex updatedAtMs
      const codexNow = Date.now() - 1000;
      const annBadTime = ledger.annotate(
        [{ id: idA, workspace: "/ws", kind: "ask", createdAt: old, lastUsedAt: null }],
        { ok: true, complete: true, map: new Map([[idA, { updatedAtMs: codexNow }]]) },
        { queriedAt: Date.now() },
      );
      assert.equal(annBadTime[0].lastActiveAt, codexNow);
      assert.equal(annBadTime[0].continuedOutside, false);

      const uuid = "deadbeef-1111-4111-8111-111111111111";
      const external = "cccccccc-3333-4333-8333-333333333333";
      ledger.track({ id: uuid, workspace: "/ws-a", kind: "ask", at: old });
      const persisted = JSON.parse(readFileSync(ledgerFile, "utf8"));
      assert.equal(persisted.released, undefined);
      assert.equal(persisted.deletedThreads, undefined);

      assert.deepEqual(ledger.resolveIds([uuid.toUpperCase(), uuid]).ids, [uuid]);
      for (const bad of ["deadbe", "deadbeef", "deadbeef1", "20261205-030743-0123456789abcdef", "deadbeef-1111"]) {
        assert.match(ledger.resolveIds([bad]).errors[0], /Use a full UUID/);
      }
      assert.match(ledger.resolveIds([external]).errors[0], /No tracked thread has id/);

      // Pure read-only snapshot overlays unacknowledged track ops without writing conversations.json or ledger.ack
      const beforeText = readFileSync(ledgerFile, "utf8");
      const pendingTid = "dddddddd-4444-4444-8444-444444444444";
      const pendingJid = reserveJobId();
      createJob(join(tmp, "ws-p"), { id: pendingJid, kind: "ask", level: "read", threadId: pendingTid });
      claimJob(pendingJid, { pid: process.pid, nonce: "ov" });
      finishJob(pendingJid, "ov", {
        status: "done",
        ledgerOp: { opId: "job:" + pendingJid + ":ov", type: "track", threadId: pendingTid, workspace: join(tmp, "ws-p"), kind: "ask", jobId: pendingJid, at: old },
      });
      const { data: snap, consistent } = ledger.readSnapshotWithPending();
      assert.equal(consistent, true);
      assert.ok(snap.conversations[pendingTid], "read-only snapshot must expose pending tracked thread");
      assert.equal(readFileSync(ledgerFile, "utf8"), beforeText, "read-only snapshot must not mutate conversations.json");
      assert.equal(existsSync(jobPaths(pendingJid).ledgerAck), false, "read-only snapshot must not write ledger.ack");
    } finally {
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      cleanDir(tmp);
    }
  });

  it("records Antigravity SessionStart payload silently and strictly matches conversationId for transfer transcripts", () => {
    const tmp = makeTempDir();
    const env = makeFakeEnv(tmp);
    const prevHome = process.env.AGY_CODEX_HOME;
    const prevApp = process.env.AGY_APP_DATA_DIR;
    process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
    process.env.AGY_APP_DATA_DIR = env.AGY_APP_DATA_DIR;
    try {
      const trDir = join(env.AGY_APP_DATA_DIR, "brain", "conv-123", ".system_generated", "logs");
      mkdirSync(trDir, { recursive: true });
      const trPath = join(trDir, "transcript.jsonl");
      writeFileSync(trPath, '{"role":"user","text":"hello"}\n', "utf8");

      const hookRes = spawnSync(process.execPath, [SESSION_HOOK], {
        env,
        input: JSON.stringify({
          conversationId: "conv-123",
          workspacePaths: [tmp],
          transcriptPath: trPath,
          artifactDirectoryPath: join(env.AGY_APP_DATA_DIR, "brain", "conv-123"),
          cwd: tmp,
        }),
        encoding: "utf8",
      });
      assert.equal(hookRes.status, 0);
      assert.equal(hookRes.stdout.trim(), "{}");

      const rec = readHostSession("conv-123");
      assert.equal(rec.transcriptPath, trPath);

      const picked = pickTranscript({ conversationId: "conv-123" });
      assert.ok(picked.path && picked.path.endsWith("transcript.jsonl"));

      // Different conversation MUST NOT pick conv-123's transcript
      const wrong = pickTranscript({ conversationId: "conv-other" });
      assert.equal(wrong.path, null);

      // Valid --source inside appData passes; outside fails
      assert.ok(validateSource(trPath));
      const outside = join(tmp, "outside.jsonl");
      writeFileSync(outside, "{}\n");
      assert.throws(() => validateSource(outside), /must be inside an Antigravity data directory/);
      recordHostSession({ conversationId: "conv-456", transcriptPath: null });
      assert.equal(pickTranscript({ conversationId: "conv-456" }).path, null);
    } finally {
      if (prevHome === undefined) delete process.env.AGY_CODEX_HOME;
      else process.env.AGY_CODEX_HOME = prevHome;
      if (prevApp === undefined) delete process.env.AGY_APP_DATA_DIR;
      else process.env.AGY_APP_DATA_DIR = prevApp;
      cleanDir(tmp);
    }
  });
});
