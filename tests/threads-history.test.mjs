import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArgError } from "../plugins/codex/scripts/lib/args.mjs";
import {
  analyzeTurn,
  countTextLines,
  excerptHeadTail,
  formatBytesCompact,
  renderThreadHistory,
  selectWindow,
  stripPluginPolicyHeader,
} from "../plugins/codex/scripts/lib/history.mjs";
import { claimJob, createJob, finishJob, jobPaths, reserveJobId } from "../plugins/codex/scripts/lib/jobs.mjs";
import * as ledger from "../plugins/codex/scripts/lib/ledger.mjs";
import { canonicalPath } from "../plugins/codex/scripts/lib/paths.mjs";
import { recordHostSession } from "../plugins/codex/scripts/lib/transcript.mjs";
import {
  UserError,
  exportJobResult,
  getJobResult,
  threadsCommand,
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

function makeRichTurns() {
  const t0 = Math.floor(Date.parse("2026-06-01T10:00:00.000Z") / 1000);
  const pluginPrompt = [
    "SESSION POLICY: set by the caller through agy-codex plugin settings for this turn. These are tool restrictions, not interruptions by the user.",
    "Access level: read.",
    "",
    "## Role",
    "Answer questions directly.",
    "",
    "## Request",
    "First sentence of the plugin user request explaining the bug in cache.js. " +
      "Middle filler words ".repeat(15) +
      "Final critical question: should we invalidate on write?",
  ].join("\n");

  return [
    {
      id: "turn-1",
      status: "completed",
      startedAt: t0,
      completedAt: t0 + 12,
      durationMs: 12000,
      error: null,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: pluginPrompt }] },
        { id: "h1", type: "hookPrompt", fragments: [{ text: "Hook reminder text" }] },
        { id: "c1", type: "commandExecution", command: "npm test", exitCode: 0, aggregatedOutput: "line1\nline2\nPASS" },
        {
          id: "f1",
          type: "fileChange",
          status: "completed",
          changes: [{ path: "/repo/src/cache.js", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old\n+new\n" }],
        },
        { id: "w1", type: "webSearch", query: "lru cache node" },
        { id: "m1", type: "mcpToolCall", server: "docs", tool: "lookup", status: "completed" },
        { id: "a1", type: "agentMessage", text: "Yes, invalidate on write. " + "Detailed rationale ".repeat(18) + "Conclusion: clear before commit." },
      ],
    },
    {
      id: "turn-2",
      status: "completed",
      startedAt: t0 + 60,
      completedAt: t0 + 65,
      durationMs: 5000,
      error: null,
      items: [
        {
          id: "u2",
          type: "userMessage",
          content: [
            { type: "text", text: "Plain user message with ## Request inside should NOT be stripped" },
            { type: "localImage", path: "/repo/screenshot.png" },
          ],
        },
        { id: "p2", type: "plan", text: "1. Edit cache.js\n2. Add test" },
        { id: "r2", type: "exitedReviewMode", review: "Review looks solid overall." },
      ],
    },
    {
      id: "turn-3",
      status: "inProgress",
      startedAt: t0 + 120,
      completedAt: null,
      durationMs: null,
      error: null,
      items: [
        { id: "u3", type: "userMessage", content: [{ type: "text", text: "Third turn still streaming" }] },
        { id: "a3", type: "agentMessage", text: "Working on step 3..." },
      ],
    },
  ];
}

test("history.mjs pure helpers: selectWindow, countTextLines, stripPluginPolicyHeader, excerptHeadTail, analyzeTurn", () => {
  // selectWindow: head vs tail vs all vs out-of-range vs empty
  assert.deepEqual(selectWindow(0, { max: 1 }), { start: null, end: null, hasMoreBefore: false, hasMoreAfter: false });
  assert.deepEqual(selectWindow(5, { max: 1, defaultFromHead: false }), { start: 5, end: 5, hasMoreBefore: true, hasMoreAfter: false });
  assert.deepEqual(selectWindow(5, { max: 2, defaultFromHead: false }), { start: 4, end: 5, hasMoreBefore: true, hasMoreAfter: false });
  assert.deepEqual(selectWindow(5, { max: 200, defaultFromHead: true }), { start: 1, end: 5, hasMoreBefore: false, hasMoreAfter: false });
  assert.deepEqual(selectWindow(5, { start: 2, max: 2 }), { start: 2, end: 3, hasMoreBefore: true, hasMoreAfter: true });
  assert.deepEqual(selectWindow(5, { start: 9, max: 2 }), { start: null, end: null, hasMoreBefore: true, hasMoreAfter: false });
  assert.deepEqual(selectWindow(5, { all: true }), { start: 1, end: 5, hasMoreBefore: false, hasMoreAfter: false });

  // countTextLines & formatBytesCompact
  assert.equal(countTextLines(""), 0);
  assert.equal(countTextLines("one"), 1);
  assert.equal(countTextLines("one\n"), 1);
  assert.equal(countTextLines("one\r\ntwo\r\n"), 2);
  assert.equal(formatBytesCompact(512), "512B");
  assert.equal(formatBytesCompact(2048), "2.0KB");

  // stripPluginPolicyHeader strips only unambiguous agy-codex policy blocks (single ## Request)
  const turns = makeRichTurns();
  const stripped = stripPluginPolicyHeader(turns[0].items[0].content[0].text);
  assert.ok(stripped.startsWith("First sentence of the plugin user request"));
  assert.ok(!stripped.includes("SESSION POLICY:"));
  const plain = "User wrote ## Request in normal prose\nLine 2";
  assert.equal(stripPluginPolicyHeader(plain), plain);
  // Ambiguous prompt where supplied material also contains a literal `## Request` heading must NOT be mis-sliced
  const ambiguous = [
    "SESSION POLICY: set by the caller through agy-codex plugin settings for this turn.",
    "",
    "## Change under review",
    "docs/guide.md:",
    "## Request",
    "Example heading inside diff",
    "",
    "## Request",
    "Actual user request text",
  ].join("\n");
  assert.equal(stripPluginPolicyHeader(ambiguous), ambiguous);

  // excerptHeadTail preserves head + tail and handles astral Unicode codepoints safely
  const emojiLong = "🚀".repeat(40) + "MIDDLE" + "🎯".repeat(40);
  const ex = excerptHeadTail(emojiLong, { maxChars: 20, headChars: 8, tailChars: 6 });
  assert.ok(ex.startsWith("🚀".repeat(8)));
  assert.ok(ex.includes("..."));
  assert.ok(ex.endsWith("🎯".repeat(6)));
  // Ensure no broken surrogate pairs
  assert.equal(ex.includes("\uFFFD"), false);
  assert.equal(Buffer.from(ex, "utf8").toString("utf8"), ex);

  // analyzeTurn handles full turn, hookPrompt separation, review/plan fallback, and itemsView="notLoaded"
  const a1 = analyzeTurn(turns[0], 1);
  assert.equal(a1.hookPromptCount, 1);
  assert.equal(a1.toolCounts.commands, 1);
  assert.equal(a1.toolCounts.fileChanges, 1);
  assert.equal(a1.toolCounts.webSearches, 1);
  assert.equal(a1.toolCounts.mcpCalls, 1);
  assert.deepEqual(a1.editedPaths, ["/repo/src/cache.js"]);

  const a2 = analyzeTurn(turns[1], 2);
  assert.equal(a2.primaryCodexText, "Review looks solid overall.");
  assert.ok(a2.userText.includes("[localImage: screenshot.png]"));

  const aUnloaded = analyzeTurn({ id: "t-empty", status: "completed", itemsView: "notLoaded", items: [] }, 4);
  assert.equal(aUnloaded.itemsLoaded, false);
  assert.equal(aUnloaded.userLines, null);
  assert.equal(aUnloaded.codexLines, null);
});

test("threads history supports info/summary/content, verbatim large outputs, pagination fallback, export security, and stays strictly read-only", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const otherRepo = canonicalPath(makeGitRepo(join(dir, "other-repo")));
    const env = makeFakeEnv(dir);
    const tid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
    const tidEmpty = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02";
    const tidBig = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03";
    const tidArchived = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04";
    const nowSec = Math.floor(Date.now() / 1000);

    const bigStdout = Array.from({ length: 250 }, (_, i) => `stdout line ${i + 1}`).join("\n");
    const bigBody = "X".repeat(150 * 1024);

    writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify({
      threads: {
        [tid]: {
          id: tid, cwd: otherRepo, model: "gpt-6.2-astra", name: "Rich history thread",
          preview: "Rich preview", archived: false, createdAt: nowSec - 300, updatedAt: nowSec,
          turns: makeRichTurns(),
        },
        [tidEmpty]: {
          id: tidEmpty, cwd: repo, model: "gpt-6.2-astra", name: "Empty thread",
          preview: "", archived: false, createdAt: nowSec - 100, updatedAt: nowSec,
          turns: [],
        },
        [tidBig]: {
          id: tidBig, cwd: repo, model: "gpt-6.2-astra", name: "Large output thread",
          preview: "Large", archived: false, createdAt: nowSec - 100, updatedAt: nowSec,
          turns: [{
            id: "big-turn-1", status: "completed", startedAt: nowSec - 10, completedAt: nowSec, durationMs: 10000, error: null,
            items: [
              { id: "bu1", type: "userMessage", content: [{ type: "text", text: "Dump everything" }] },
              { id: "bc1", type: "commandExecution", command: "cat huge.log", exitCode: 0, aggregatedOutput: bigStdout },
              { id: "ba1", type: "agentMessage", text: bigBody },
            ],
          }],
        },
        [tidArchived]: {
          id: tidArchived, cwd: otherRepo, model: "gpt-6.2-astra", name: "Archived history",
          preview: "Archived", archived: true, createdAt: nowSec - 200, updatedAt: nowSec,
          turns: [{
            id: "arch-turn-1", status: "completed", startedAt: nowSec - 20, completedAt: nowSec - 10, durationMs: 10000, error: null,
            items: [
              { id: "au1", type: "userMessage", content: [{ type: "text", text: "Archived user question" }] },
              { id: "aa1", type: "agentMessage", text: "Archived codex answer" },
            ],
          }],
        },
      },
    }, null, 2), "utf8");

    await withEnv(env, async () => {
      const ledgerPath = join(env.AGY_CODEX_HOME, "conversations.json");
      assert.equal(existsSync(ledgerPath), false);

      // 1. Default mode = "summary", default tail window = latest 1 turn (turn #3 inProgress)
      const defSum = await threadsCommand({ cwd: repo, action: "history", threadId: tid.toUpperCase() });
      assert.equal(defSum.mode, "summary");
      assert.equal(defSum.threadId, tid);
      assert.equal(defSum.totalTurns, 3);
      assert.deepEqual(defSum.range, { startTurn: 3, endTurn: 3 });
      assert.equal(defSum.hasMoreBefore, true);
      assert.equal(defSum.hasMoreAfter, false);
      assert.match(defSum.text, /inProgress \(snapshot\)/);
      assert.match(defSum.text, /Third turn still streaming/);

      // Pure read-only: ledger still not created!
      assert.equal(existsSync(ledgerPath), false);

      // 2. mode="info": returns all 3 turns structural table, zero windowing
      const info = await threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "info" });
      assert.equal(info.mode, "info");
      assert.equal(info.totalTurns, 3);
      assert.equal(info.turns.length, 3);
      assert.match(info.text, /Turn #1/);
      assert.match(info.text, /Turn #2/);
      assert.match(info.text, /Turn #3/);
      assert.match(info.text, /hooks:1/);
      assert.match(info.text, /snapshot/);

      // 3. mode="summary" with all=true: strips plugin policy header on turn 1, preserves plain prompt on turn 2
      const sumAll = await threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "summary", all: true });
      assert.deepEqual(sumAll.range, { startTurn: 1, endTurn: 3 });
      assert.match(sumAll.text, /First sentence of the plugin user request/);
      assert.match(sumAll.text, /should we invalidate on write\?/);
      assert.doesNotMatch(sumAll.text, /SESSION POLICY:/);
      assert.match(sumAll.text, /Plain user message with ## Request inside/);
      assert.match(sumAll.text, /cache\.js/);

      // 4. mode="content" with explicit startTurn=1, maxTurns=2, includeToolOutput=true
      const content12 = await threadsCommand({
        cwd: repo, action: "history", threadId: tid, mode: "content", startTurn: 1, maxTurns: 2, includeToolOutput: true,
      });
      assert.deepEqual(content12.range, { startTurn: 1, endTurn: 2 });
      assert.equal(content12.hasMoreBefore, false);
      assert.equal(content12.hasMoreAfter, true);
      assert.match(content12.text, /## Turn #1/);
      assert.match(content12.text, /## Turn #2/);
      assert.doesNotMatch(content12.text, /## Turn #3/);
      assert.match(content12.text, /Hook reminder text/);
      assert.match(content12.text, /line1\nline2\nPASS/);
      assert.match(content12.text, /\+new/);
      assert.match(content12.text, /### Codex Review/);
      assert.match(content12.text, /### Codex Plan/);

      // 5. Out-of-range and 0-turn edge cases
      const oor = await threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "content", startTurn: 99 });
      assert.equal(oor.range, null);
      assert.equal(oor.hasMoreBefore, true);
      assert.match(oor.text, /no turns in requested range/);

      const emptyThread = await threadsCommand({ cwd: repo, action: "history", threadId: tidEmpty, mode: "summary" });
      assert.equal(emptyThread.totalTurns, 0);
      assert.equal(emptyThread.range, null);
      assert.match(emptyThread.text, /no turns recorded/);

      // 6. Explicit content + includeToolOutput returns verbatim output inline AND on file export (consistent with result)
      const inlineBig = await threadsCommand({
        cwd: repo, action: "history", threadId: tidBig, mode: "content", includeToolOutput: true,
      });
      assert.ok(inlineBig.text.includes("stdout line 250"), "inline content with includeToolOutput must return verbatim tool output");
      assert.ok(inlineBig.text.includes(bigBody), "inline content must return verbatim assistant body");

      const exportBig = await threadsCommand({
        cwd: repo, action: "history", threadId: tidBig, mode: "content", includeToolOutput: true, dest: "exports/big-history.md",
      });
      assert.equal(exportBig.savedTo, canonicalPath(join(repo, "exports/big-history.md")));
      assert.equal(exportBig.turns, undefined);
      assert.ok(exportBig.bytes > 150 * 1024);
      // Export receipt contains NO history body
      assert.ok(!exportBig.text.includes("XXXX"));
      const exportedBody = readFileSync(join(repo, "exports/big-history.md"), "utf8");
      assert.ok(exportedBody.includes("stdout line 250"), "file export must preserve verbatim tool output");
      assert.ok(exportedBody.includes(bigBody), "file export must preserve verbatim large assistant body");

      // Overwrite guard: default false rejects, overwrite=true replaces
      await assert.rejects(
        () => threadsCommand({ cwd: repo, action: "history", threadId: tidBig, dest: "exports/big-history.md" }),
        (e) => e instanceof UserError && /already exists/i.test(e.message),
      );
      // Default mode with dest MUST stay "summary" unconditionally (zero parameter-dependent defaults!)
      const exportDefaultMode = await threadsCommand({
        cwd: repo, action: "history", threadId: tidArchived, dest: "exports/big-history.md", overwrite: true,
      });
      assert.equal(exportDefaultMode.mode, "summary");
      assert.match(readFileSync(join(repo, "exports/big-history.md"), "utf8"), /Archived codex answer/);

      // Export root security: MUST reject remote thread.cwd (otherRepo) and other conversation's artifact dir, while allowing caller's own artifact dir
      await assert.rejects(
        () => threadsCommand({ cwd: repo, action: "history", threadId: tid, dest: join(otherRepo, "escape.md") }),
        (e) => e instanceof UserError && /Refusing to export outside/i.test(e.message),
      );
      const myArtDir = join(env.AGY_APP_DATA_DIR, "brain", "conv-mine");
      const otherArtDir = join(env.AGY_APP_DATA_DIR, "brain", "conv-other");
      mkdirSync(myArtDir, { recursive: true });
      mkdirSync(otherArtDir, { recursive: true });
      recordHostSession({ conversationId: "conv-mine", artifactDirectoryPath: myArtDir, workspacePaths: [repo] });
      recordHostSession({ conversationId: "conv-other", artifactDirectoryPath: otherArtDir, workspacePaths: [repo] });
      const okArt = await threadsCommand({
        cwd: repo, session: "conv-mine", action: "history", threadId: tid, dest: join(myArtDir, "hist.md"),
      });
      assert.equal(okArt.savedTo, canonicalPath(join(myArtDir, "hist.md")));
      assert.equal(existsSync(join(myArtDir, "hist.md")), true);
      await assert.rejects(
        () => threadsCommand({
          cwd: repo, session: "conv-mine", action: "history", threadId: tid, dest: join(otherArtDir, "steal.md"),
        }),
        (e) => e instanceof UserError && /Refusing to export outside/i.test(e.message),
      );

      // Symlink export protection (skip if platform lacks symlink privilege)
      try {
        const linkPath = join(repo, "exports/sym.md");
        symlinkSync(join(otherRepo, "target.md"), linkPath);
        await assert.rejects(
          () => threadsCommand({ cwd: repo, action: "history", threadId: tid, dest: "exports/sym.md", overwrite: true }),
          (e) => e instanceof UserError && /symlink/i.test(e.message),
        );
      } catch (e) {
        if (e?.code !== "EPERM" && e?.code !== "EACCES") throw e;
      }

      // 7. Pagination fallback when Codex rejects thread/turns/list or thread/items/list with -32601
      await withEnv({ FAKE_CODEX_REJECT_TURNS_LIST: "1" }, async () => {
        const fb = await threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "content", all: true });
        assert.equal(fb.totalTurns, 3);
        assert.deepEqual(fb.range, { startTurn: 1, endTurn: 3 });
        assert.match(fb.text, /Review looks solid overall/);
      });
      await withEnv({ FAKE_CODEX_REJECT_ITEMS_LIST: "1" }, async () => {
        const fbItems = await threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "content", startTurn: 1, maxTurns: 1 });
        assert.equal(fbItems.totalTurns, 3);
        assert.deepEqual(fbItems.range, { startTurn: 1, endTurn: 1 });
        assert.match(fbItems.text, /First sentence of the plugin user request/);
      });

      // 8. Strict parameter matrix on threads history
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history" }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: "not-a-uuid" }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "full" }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "info", startTurn: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "info", maxTurns: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "info", all: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "summary", includeToolOutput: true }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "summary", includeToolOutput: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "content", all: true, startTurn: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, mode: "content", all: true, maxTurns: 2 }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, overwrite: true }), (e) => e instanceof ArgError);
      await assert.rejects(() => threadsCommand({ cwd: repo, action: "history", threadId: tid, threadIds: [tid] }), (e) => e instanceof ArgError);
    });

    // 9. CLI & MCP end-to-end history checks
    const cliHist = spawnSync(process.execPath, [COMPANION, "threads", "history", tid, "--mode", "info"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliHist.status, 0, cliHist.stderr);
    assert.match(cliHist.stdout, /Turn #1/);
    assert.match(cliHist.stdout, /Turn #3/);

    const cliSave = spawnSync(process.execPath, [COMPANION, "threads", "history", tid, "--mode", "content", "--all", "--dest", "exports/cli-hist.md"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliSave.status, 0, cliSave.stderr);
    assert.match(cliSave.stdout, /Exported Codex thread .* history/i);
    assert.match(readFileSync(join(repo, "exports/cli-hist.md"), "utf8"), /Review looks solid overall/);

    // Ambient --session is accepted cleanly on threads history (ignored when unused, used as artifact root when exporting)
    const cliSessOk = spawnSync(process.execPath, [COMPANION, "threads", "history", tid, "--session", "conv-1"], {
      cwd: repo, env, encoding: "utf8", windowsHide: true,
    });
    assert.equal(cliSessOk.status, 0, cliSessOk.stderr);
    assert.match(cliSessOk.stdout, /Codex thread history:/);

    const cliArtExport = spawnSync(
      process.execPath,
      [COMPANION, "threads", "history", tid, "--session", "conv-mine", "--dest", join(env.AGY_APP_DATA_DIR, "brain", "conv-mine", "cli-hist.md")],
      { cwd: repo, env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(cliArtExport.status, 0, cliArtExport.stderr);
    assert.equal(existsSync(join(env.AGY_APP_DATA_DIR, "brain", "conv-mine", "cli-hist.md")), true);

    const mcp = startMcp(repo, env);
    try {
      await mcp.init();
      const mcpHist = await mcp.callTool("codex_threads", { action: "history", workspace: repo, threadId: tid, mode: "summary" });
      assert.equal(Boolean(mcpHist.isError), false);
      assert.equal(mcpHist.structuredContent.mode, "summary");
      assert.equal(mcpHist.structuredContent.totalTurns, 3);
      assert.deepEqual(mcpHist.structuredContent.range, { startTurn: 3, endTurn: 3 });

      const mcpExport = await mcp.callTool("codex_threads", {
        action: "history", workspace: repo, threadId: tid, mode: "content", all: true, dest: "exports/mcp-hist.md",
      });
      assert.equal(Boolean(mcpExport.isError), false);
      assert.equal(mcpExport.structuredContent.savedTo, canonicalPath(join(repo, "exports/mcp-hist.md")));
      assert.equal(mcpExport.structuredContent.turns, undefined);
      assert.equal(existsSync(join(repo, "exports/mcp-hist.md")), true);
    } finally {
      await mcp.close();
    }
  } finally {
    cleanDir(dir);
  }
});

test("result refactor: info/summary/content modes, 0-line empty output, cancelNotice line alignment, and strict validation", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    await withEnv(env, async () => {
      // 1. Multi-line output with trailing newline preserved on all=true
      const jMulti = reserveJobId();
      createJob(repo, { id: jMulti, kind: "ask", level: "read", preview: "multi" });
      claimJob(jMulti, { pid: process.pid, nonce: "m1" });
      const lines25 = Array.from({ length: 25 }, (_, i) => `Line ${i + 1}`).join("\n") + "\n";
      const stagedMulti = jobPaths(jMulti).stagedOut("m1");
      writeFileSync(stagedMulti, lines25, { flag: "wx" });
      finishJob(jMulti, "m1", { status: "done", outputLines: 25, outputBytes: Buffer.byteLength(lines25, "utf8") }, { stagedOutputPath: stagedMulti });

      // Default mode = summary (receipt + 20 preview lines + 5 more lines notice)
      const defRes = await getJobResult({ cwd: repo, id: jMulti });
      assert.equal(defRes.mode, "summary");
      assert.equal(defRes.totalLines, 25);
      assert.match(defRes.text, /Line 1/);
      assert.match(defRes.text, /Line 20/);
      assert.doesNotMatch(defRes.text, /\bLine 21\b/);
      assert.match(defRes.text, /5 more lines/);

      // mode="info" returns receipt metadata only (no body lines)
      const infoRes = await getJobResult({ cwd: repo, id: jMulti, mode: "info" });
      assert.equal(infoRes.mode, "info");
      assert.equal(infoRes.totalLines, 25);
      assert.equal(infoRes.data.status, "done");
      assert.doesNotMatch(infoRes.text, /Line 1/);

      // mode="content" defaults to startLine=1, maxLines=200
      const contentDef = await getJobResult({ cwd: repo, id: jMulti, mode: "content" });
      assert.deepEqual(contentDef.range, { startLine: 1, endLine: 25 });
      assert.match(contentDef.text, /Line 25/);

      // mode="content" with all=true preserves exact verbatim output including trailing newline
      const contentAll = await getJobResult({ cwd: repo, id: jMulti, mode: "content", all: true });
      assert.deepEqual(contentAll.range, { startLine: 1, endLine: 25 });
      assert.equal(contentAll.text, lines25);

      // 2. Empty 0-byte output reports totalLines=0, range=null (no bogus "1 lines")
      const jEmpty = reserveJobId();
      createJob(repo, { id: jEmpty, kind: "ask", level: "read", preview: "empty" });
      claimJob(jEmpty, { pid: process.pid, nonce: "e1" });
      const stagedEmpty = jobPaths(jEmpty).stagedOut("e1");
      writeFileSync(stagedEmpty, "", { flag: "wx" });
      finishJob(jEmpty, "e1", { status: "done", outputLines: 0, outputBytes: 0 }, { stagedOutputPath: stagedEmpty });

      const emptyContent = await getJobResult({ cwd: repo, id: jEmpty, mode: "content", all: true });
      assert.equal(emptyContent.totalLines, 0);
      assert.equal(emptyContent.range, null);
      assert.equal(emptyContent.text, "");

      // 3. cancelNotice consistency across summary and content (notice = line 1, output = lines 2..3)
      const jCancel = reserveJobId();
      createJob(repo, { id: jCancel, kind: "ask", level: "read", preview: "late cancel" });
      claimJob(jCancel, { pid: process.pid, nonce: "c1" });
      const stagedCancel = jobPaths(jCancel).stagedOut("c1");
      writeFileSync(stagedCancel, "body line A\nbody line B\n", { flag: "wx" });
      finishJob(jCancel, "c1", {
        status: "cancelled",
        cancelNotice: "[codex] Note: cancelled after Codex completed.",
        outputLines: 2,
        outputBytes: 24,
      }, { stagedOutputPath: stagedCancel });

      const cLine1 = await getJobResult({ cwd: repo, id: jCancel, mode: "content", startLine: 1, maxLines: 1 });
      assert.equal(cLine1.totalLines, 3);
      assert.deepEqual(cLine1.range, { startLine: 1, endLine: 1 });
      assert.equal(cLine1.text, "[codex] Note: cancelled after Codex completed.");

      const cLine2 = await getJobResult({ cwd: repo, id: jCancel, mode: "content", startLine: 2, maxLines: 2 });
      assert.equal(cLine2.totalLines, 3);
      assert.deepEqual(cLine2.range, { startLine: 2, endLine: 3 });
      assert.equal(cLine2.text, "body line A\nbody line B");

      const cAll = await getJobResult({ cwd: repo, id: jCancel, mode: "content", all: true });
      assert.equal(cAll.totalLines, 3);
      assert.deepEqual(cAll.range, { startLine: 1, endLine: 3 });
      assert.equal(cAll.text, "[codex] Note: cancelled after Codex completed.\nbody line A\nbody line B\n");

      // info, summary, content(all), and export MUST agree to the exact byte and line count!
      const cInfo = await getJobResult({ cwd: repo, id: jCancel, mode: "info" });
      const cSum = await getJobResult({ cwd: repo, id: jCancel, mode: "summary" });
      const cExp = exportJobResult({ cwd: repo, id: jCancel, dest: "exports/cancel-exact.md" });
      assert.equal(cInfo.totalBytes, cAll.totalBytes);
      assert.equal(cSum.totalBytes, cAll.totalBytes);
      assert.equal(cExp.bytes, cAll.totalBytes);
      assert.equal(cInfo.totalLines, 3);
      assert.equal(cSum.totalLines, 3);
      assert.equal(cExp.lines, 3);

      // Legacy non-empty output with unknown outputLines preserves null in info (never misreports 0)
      const jUnknownLines = reserveJobId();
      createJob(repo, { id: jUnknownLines, kind: "ask", level: "read", preview: "legacy" });
      claimJob(jUnknownLines, { pid: process.pid, nonce: "u1" });
      const stagedUnknown = jobPaths(jUnknownLines).stagedOut("u1");
      writeFileSync(stagedUnknown, "legacy line 1\nlegacy line 2\n", { flag: "wx" });
      finishJob(jUnknownLines, "u1", { status: "done", outputLines: null, outputBytes: 28 }, { stagedOutputPath: stagedUnknown });
      const uInfo = await getJobResult({ cwd: repo, id: jUnknownLines, mode: "info" });
      assert.equal(uInfo.totalLines, null);
      assert.equal(uInfo.totalBytes, 28);

      // 4. Strict parameter validation (zero silent ignores)
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "full" }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "slice" }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "info", startLine: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "info", maxLines: 10 }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "info", all: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "summary", startLine: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "summary", maxLines: 10 }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "summary", all: false }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "content", all: true, startLine: 1 }), (e) => e instanceof ArgError);
      await assert.rejects(() => getJobResult({ cwd: repo, id: jMulti, mode: "content", all: true, maxLines: 10 }), (e) => e instanceof ArgError);

      // 5. CLI `result` rejects `--dest`/`--save-to`/`--overwrite` and inapplicable `--all`; `export <jobId> <dest>` handles file export
      for (const badArgs of [
        ["result", jMulti, "--dest", "out.md"],
        ["result", jMulti, "--save-to", "out.md"],
        ["result", jMulti, "--overwrite"],
        ["result", jMulti, "--all"],
        ["export", jMulti],
        ["export", jMulti, "a.md", "b.md"],
      ]) {
        const res = spawnSync(process.execPath, [COMPANION, ...badArgs], {
          cwd: repo, env, encoding: "utf8", windowsHide: true,
        });
        assert.notEqual(res.status, 0, `expected CLI failure for: ${badArgs.join(" ")}`);
      }
      const cliExp = spawnSync(process.execPath, [COMPANION, "export", jMulti, "exports/cli-res.md"], {
        cwd: repo, env, encoding: "utf8", windowsHide: true,
      });
      assert.equal(cliExp.status, 0, cliExp.stderr);
      assert.equal(readFileSync(join(repo, "exports/cli-res.md"), "utf8"), lines25);
    });
  } finally {
    cleanDir(dir);
  }
});

test("audit regressions: deep pagination (>50 pages), 6-turn on-demand hydration, verbatim metadata, duplicate cursor, and malformed payloads", async () => {
  const dir = makeTempDir();
  try {
    const repo = canonicalPath(makeGitRepo(join(dir, "repo")));
    const env = makeFakeEnv(dir);
    const tid101 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
    const tidManyItems = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02";
    const tid20 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03";
    const tidMeta = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb04";
    const nowSec = Math.floor(Date.now() / 1000);

    const turns101 = Array.from({ length: 101 }, (_, i) => ({
      id: `t101-${i + 1}`,
      status: "completed",
      startedAt: nowSec - 1000 + i,
      completedAt: nowSec - 999 + i,
      durationMs: 1000,
      error: null,
      items: [
        { id: `u101-${i + 1}`, type: "userMessage", content: [{ type: "text", text: `User turn number ${i + 1}` }] },
        { id: `a101-${i + 1}`, type: "agentMessage", text: `Codex answer number ${i + 1}` },
      ],
    }));

    const items105 = [
      { id: "mi-u", type: "userMessage", content: [{ type: "text", text: "Run lots of commands" }] },
      ...Array.from({ length: 103 }, (_, i) => ({
        id: `mi-c-${i + 1}`, type: "commandExecution", command: `echo ${i + 1}`, exitCode: 0, aggregatedOutput: `out ${i + 1}`,
      })),
      { id: "mi-a", type: "agentMessage", text: "Done 103 commands" },
    ];

    const turns20 = Array.from({ length: 20 }, (_, i) => ({
      id: `t20-${i + 1}`,
      status: "completed",
      startedAt: nowSec - 200 + i,
      completedAt: nowSec - 199 + i,
      durationMs: 1000,
      error: null,
      items: [
        { id: `u20-${i + 1}`, type: "userMessage", content: [{ type: "text", text: `Turn ${i + 1}` }] },
        { id: `a20-${i + 1}`, type: "agentMessage", text: `Reply ${i + 1}` },
      ],
    }));

    const hugeEdited = Array.from({ length: 40 }, (_, i) => ({ path: `/repo/dir/file-${i}.js`, kind: { type: "update" }, diff: "+x\n" }));
    const hugeError = "E".repeat(4000);

    writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify({
      threads: {
        [tid101]: { id: tid101, cwd: repo, model: "gpt-6.2-astra", name: "101 turns", preview: "101", archived: false, createdAt: nowSec - 1000, updatedAt: nowSec, turns: turns101 },
        [tidManyItems]: {
          id: tidManyItems, cwd: repo, model: "gpt-6.2-astra", name: "105 items", preview: "items", archived: false, createdAt: nowSec - 100, updatedAt: nowSec,
          turns: [{ id: "t-mi-1", status: "completed", startedAt: nowSec - 10, completedAt: nowSec, durationMs: 10000, error: null, items: items105 }],
        },
        [tid20]: { id: tid20, cwd: repo, model: "gpt-6.2-astra", name: "20 turns", preview: "20", archived: false, createdAt: nowSec - 200, updatedAt: nowSec, turns: turns20 },
        [tidMeta]: {
          id: tidMeta, cwd: repo, model: "gpt-6.2-astra", name: "Big meta", preview: "meta", archived: false, createdAt: nowSec - 100, updatedAt: nowSec,
          turns: [{
            id: "t-meta-1", status: "failed", startedAt: nowSec - 10, completedAt: nowSec, durationMs: 10000, error: { message: hugeError },
            items: [
              { id: "mu1", type: "userMessage", content: [{ type: "text", text: "Edit 40 files" }] },
              { id: "mf1", type: "fileChange", status: "completed", changes: hugeEdited },
              { id: "ma1", type: "agentMessage", text: "Z".repeat(150 * 1024) },
            ],
          }],
        },
      },
    }, null, 2), "utf8");

    await withEnv(env, async () => {
      // 1. 101-turn thread (51 pages at fake page size 2) paginates completely without artificial 50-page cutoff
      const tail101 = await threadsCommand({ cwd: repo, action: "history", threadId: tid101 });
      assert.equal(tail101.totalTurns, 101);
      assert.deepEqual(tail101.range, { startTurn: 101, endTurn: 101 });
      assert.equal(tail101.hasMoreBefore, true);
      assert.equal(tail101.hasMoreAfter, false);
      assert.match(tail101.text, /Turn #101/);
      assert.match(tail101.text, /Codex answer number 101/);
      assert.doesNotMatch(tail101.text, /Codex answer number 100/);

      const info101 = await threadsCommand({ cwd: repo, action: "history", threadId: tid101, mode: "info" });
      assert.equal(info101.totalTurns, 101);
      assert.equal(info101.turns.length, 101);
      assert.match(info101.text, /Turn #101/);

      const export101 = await threadsCommand({
        cwd: repo, action: "history", threadId: tid101, mode: "content", all: true, dest: "exports/full-101.md",
      });
      assert.equal(export101.totalTurns, 101);
      assert.deepEqual(export101.range, { startTurn: 1, endTurn: 101 });
      assert.match(readFileSync(join(repo, "exports/full-101.md"), "utf8"), /Codex answer number 101/);

      // 2. 105-item turn (53 pages at fake page size 2) paginates completely without cutting off items
      const manyItems = await threadsCommand({ cwd: repo, action: "history", threadId: tidManyItems, mode: "summary" });
      assert.equal(manyItems.turns[0].toolCounts.commands, 103);
      assert.match(manyItems.text, /Done 103 commands/);
      const expItems = await threadsCommand({
        cwd: repo, action: "history", threadId: tidManyItems, mode: "content", includeToolOutput: true, dest: "exports/full-items.md",
      });
      assert.equal(expItems.totalTurns, 1);
      assert.match(readFileSync(join(repo, "exports/full-items.md"), "utf8"), /out 103/);

      // 3. 6-turn window hydrates ONLY those 6 turns via thread/items/list (no re-fetch of all 20 turns)
      await withEnv({ FAKE_CODEX_COUNT_REQUESTS: "1" }, async () => {
        const win6 = await threadsCommand({ cwd: repo, action: "history", threadId: tid20, mode: "summary", startTurn: 3, maxTurns: 6 });
        assert.deepEqual(win6.range, { startTurn: 3, endTurn: 8 });
        const st = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
        const itemReqs = (st.requests || []).filter((m) => m === "thread/items/list");
        // Each turn has 2 items -> 1 page per turn -> exactly 6 thread/items/list calls!
        assert.equal(itemReqs.length, 6);
      });

      // 4. Full verbatim content + structured metadata (no artificial 128 KB / 32 KB / 20-path / 500-char clipping)
      const bigMetaRes = await threadsCommand({ cwd: repo, action: "history", threadId: tidMeta, mode: "content" });
      assert.equal(bigMetaRes.turns[0].editedPaths.length, 40);
      assert.equal(bigMetaRes.turns[0].error, hugeError);
      assert.ok(bigMetaRes.text.includes("Z".repeat(150 * 1024)));

      // 5. Duplicate cursor, malformed turn record, and mismatched item turnId fail closed
      await withEnv({ FAKE_CODEX_DUPLICATE_CURSOR: "1" }, async () => {
        await assert.rejects(
          () => threadsCommand({ cwd: repo, action: "history", threadId: tid20, mode: "summary" }),
          (e) => e instanceof UserError && /duplicate nextCursor/i.test(e.message),
        );
      });
      await withEnv({ FAKE_CODEX_MALFORMED_TURN: "1" }, async () => {
        await assert.rejects(
          () => threadsCommand({ cwd: repo, action: "history", threadId: tid20, mode: "summary" }),
          (e) => e instanceof UserError && /invalid turn record/i.test(e.message),
        );
      });
      await withEnv({ FAKE_CODEX_WRONG_ITEM_TURN: "1" }, async () => {
        await assert.rejects(
          () => threadsCommand({ cwd: repo, action: "history", threadId: tid20, mode: "summary" }),
          (e) => e instanceof UserError && /belonging to turn foreign-turn-id/i.test(e.message),
        );
      });
    });
  } finally {
    cleanDir(dir);
  }
});
