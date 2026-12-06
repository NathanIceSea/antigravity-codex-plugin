#!/usr/bin/env node
// Per-job owner worker process. Executes one prepared Codex job inside its own hermetic
// `codex app-server --stdio` child, maintains heartbeat and lock state, handles cancel
// requests (and `--attached` parent `stdin` EOF) via graceful `turn/interrupt`, and commits
// owner-staged output + terminal metadata atomically.
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertJobId, finishJob, jobPaths, readJob, requestCancel } from "./lib/jobs.mjs";
import { executeJob } from "./lib/service.mjs";

function parseArgs(argv) {
  const out = { cwd: process.cwd(), job: null, streamProgress: false, attached: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cwd") out.cwd = argv[++i];
    else if (a === "--job") out.job = argv[++i];
    else if (a === "--stream-progress") out.streamProgress = true;
    else if (a === "--attached") out.attached = true;
  }
  return out;
}

async function main() {
  const { cwd, job: rawId, streamProgress, attached } = parseArgs(process.argv.slice(2));
  const root = resolve(cwd || process.cwd());
  const id = assertJobId(rawId);
  const job = readJob(root, id);
  if (!job || job.status !== "queued" || !existsSync(jobPaths(root, id).spec)) {
    return 2;
  }

  let streamBroken = false;
  process.stdout.on("error", () => { streamBroken = true; });
  process.stderr.on("error", () => {});

  const onProgress = streamProgress
    ? (line) => {
        if (streamBroken || process.stdout.destroyed || !process.stdout.writable) return;
        try { process.stdout.write(JSON.stringify({ type: "progress", line }) + "\n"); } catch { streamBroken = true; }
      }
    : null;

  let parentWatcherActive = false;
  let parentGone = false;
  const stopTriggers = new Set();

  const onParentGone = () => {
    if (!parentWatcherActive || parentGone) return;
    parentGone = true;
    // Trigger in-memory cancellation immediately (zero poll latency), then persist cancel.request.
    for (const fn of stopTriggers) {
      try { fn(); } catch {}
    }
    try { requestCancel(root, id, { liveOwner: true }); } catch {}
  };

  if (attached) {
    parentWatcherActive = true;
    process.stdin.on("end", onParentGone);
    process.stdin.on("close", onParentGone);
    process.stdin.on("error", onParentGone);
    process.stdin.resume();
    process.stdin.unref?.();
  }

  const registerStopTrigger = (fn) => {
    stopTriggers.add(fn);
    if (parentGone) {
      try { fn(); } catch {}
    }
    return () => stopTriggers.delete(fn);
  };

  try {
    const res = await executeJob(root, id, {
      onProgress,
      externalStop: () => parentGone,
      registerStopTrigger,
    });
    return res.ok ? 0 : 1;
  } catch (e) {
    const cur = readJob(root, id);
    if (cur?.owner?.pid === process.pid && ["running", "stalled"].includes(cur.status)) {
      const p = jobPaths(root, id);
      const staged = p.stagedOut(cur.owner.nonce);
      const body = "The worker job failed: " + e.message + "\n";
      let stagedOutputPath = null;
      try {
        writeFileSync(staged, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
        stagedOutputPath = staged;
      } catch {}
      finishJob(root, id, cur.owner.nonce, {
        status: "failed",
        summary: e.message,
        terminationNote: "Worker failed before publishing a result.",
        treeKillUnconfirmed: true,
        ...(stagedOutputPath ? { outputBytes: Buffer.byteLength(body, "utf8"), outputLines: body.split(/\r?\n/).length - 1 } : {}),
      }, { stagedOutputPath });
    }
    return 1;
  } finally {
    // Detach listeners BEFORE destroying stdin so normal teardown never triggers onParentGone.
    if (attached) {
      parentWatcherActive = false;
      process.stdin.off("end", onParentGone);
      process.stdin.off("close", onParentGone);
      process.stdin.off("error", onParentGone);
      try { process.stdin.destroy(); } catch {}
    }
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    process.stderr.write(`job-worker error: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
