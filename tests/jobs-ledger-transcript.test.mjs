import { uptime } from "node:os";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  claimJob, createJob, finishJob, jobCategory, jobPaths, latestThreadJob,
  listJobs, readJob, reconcile, requestCancel, reserveJobId,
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
      const id1 = reserveJobId(root);
      createJob(root, { id: id1, kind: "ask", level: "read", hostSession: "conv-A" });
      assert.ok(claimJob(root, id1, { pid: 100, nonce: "n1" }));
      // Second claim must fail
      assert.equal(claimJob(root, id1, { pid: 101, nonce: "n2" }), null);
      // Wrong nonce cannot finish
      assert.equal(finishJob(root, id1, "wrong-nonce", { status: "done" }), null);
      assert.ok(finishJob(root, id1, "n1", { status: "done", threadId: "11111111-1111-1111-1111-111111111111" }));

      // Parallel conversation B creates its own job
      const id2 = reserveJobId(root);
      createJob(root, { id: id2, kind: "ask", level: "read", hostSession: "conv-B" });
      claimJob(root, id2, { pid: 102, nonce: "n3" });
      finishJob(root, id2, "n3", { status: "done", threadId: "22222222-2222-2222-2222-222222222222" });

      assert.equal(latestThreadJob(root, { hostSession: "conv-A" })?.threadId, "11111111-1111-1111-1111-111111111111");
      assert.equal(latestThreadJob(root, { hostSession: "conv-B" })?.threadId, "22222222-2222-2222-2222-222222222222");
      assert.equal(latestThreadJob(root, { hostSession: "conv-C" }), null);

      // Queued job cancels immediately
      const idQ = reserveJobId(root);
      createJob(root, { id: idQ, kind: "ask", level: "read" });
      assert.equal(requestCancel(root, idQ)?.status, "cancelled");

      // Stale running job reconciles to failed
      const idStale = reserveJobId(root);
      createJob(root, { id: idStale, kind: "ask", level: "read" });
      claimJob(root, idStale, { pid: 99999999, nonce: "n4" });
      writeFileSync(jobPaths(root, idStale).heartbeat, "");
      assert.equal(reconcile(root, readJob(root, idStale), { nowUptime: uptime() + 61 })?.status, "failed");

      // Job lifecycle categorization partitions jobs cleanly into `thread` vs `standalone`
      const activeId = reserveJobId(root);
      createJob(root, { id: activeId, kind: "ask", level: "read" });
      claimJob(root, activeId, { pid: 105, nonce: "live" });
      const trackedSet = new Set(["11111111-1111-1111-1111-111111111111"]);
      assert.equal(jobCategory(readJob(root, activeId), trackedSet), "thread");
      assert.equal(jobCategory(readJob(root, id1), trackedSet), "thread");
      assert.equal(jobCategory(readJob(root, idStale), trackedSet), "standalone");
      const transferId = reserveJobId(root);
      createJob(root, { id: transferId, kind: "transfer", level: "read" });
      claimJob(root, transferId, { pid: 106, nonce: "tr" });
      finishJob(root, transferId, "tr", { status: "done", threadId: "44444444-4444-4444-8444-444444444444" });
      assert.equal(jobCategory(readJob(root, transferId), trackedSet), "standalone");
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
      for (const bad of ["deadbe", "deadbeef", "deadbeef1", "20261205-030743-bktl", "deadbeef-1111"]) {
        assert.match(ledger.resolveIds([bad]).errors[0], /Use a full UUID/);
      }
      assert.match(ledger.resolveIds([external]).errors[0], /No tracked thread has id/);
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
