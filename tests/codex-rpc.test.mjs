import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCodexConfig } from "../scripts/lib/access.mjs";
import { codexCommand, resolveNpmCmdTarget, resolveWindowsCmdTarget } from "../scripts/lib/codex-rpc.mjs";
import { ControlPlane, runCodexTurn } from "../scripts/lib/codex-runtime.mjs";
import { FAKE_CODEX, cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

describe("codex app-server v2 RPC client & runtime", () => {
  it("resolves verified Windows .cmd shims to Node JS or native .exe and refuses unrecognized batch scripts", () => {
    const tmp = makeTempDir();
    try {
      const target = join(tmp, "node_modules", "@openai", "codex", "bin", "codex.js");
      mkdirSync(join(tmp, "node_modules", "@openai", "codex", "bin"), { recursive: true });
      writeFileSync(target, "// fake codex entry\n", "utf8");
      const shim = join(tmp, "codex.cmd");
      writeFileSync(
        shim,
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        "utf8",
      );
      assert.equal(resolveNpmCmdTarget(shim), target);
      assert.deepEqual(resolveWindowsCmdTarget(shim), { kind: "node", target });

      const exeTarget = join(tmp, "codex-native.exe");
      writeFileSync(exeTarget, "MZ", "utf8");
      const exeShim = join(tmp, "codex-exe.cmd");
      writeFileSync(exeShim, `@echo off\r\n"%~dp0codex-native.exe" %*\r\n`, "utf8");
      assert.deepEqual(resolveWindowsCmdTarget(exeShim), { kind: "exe", target: exeTarget });

      const nestedExeTarget = join(tmp, "vendor", "bin", "codex.exe");
      mkdirSync(join(tmp, "vendor", "bin"), { recursive: true });
      writeFileSync(nestedExeTarget, "MZ", "utf8");
      const nestedExeShim = join(tmp, "codex-nested-exe.cmd");
      writeFileSync(nestedExeShim, `@echo off\r\n"%~dp0\\vendor\\bin\\codex.exe" %*\r\n`, "utf8");
      assert.deepEqual(resolveWindowsCmdTarget(nestedExeShim), { kind: "exe", target: nestedExeTarget });

      const unknownShim = join(tmp, "custom.cmd");
      writeFileSync(unknownShim, "@echo off\r\necho custom\r\n", "utf8");
      assert.equal(resolveWindowsCmdTarget(unknownShim), null);
      if (process.platform === "win32") {
        assert.throws(() => codexCommand(unknownShim, ["--version"]), /Cannot safely launch Codex via unrecognized batch script/);
      }
      assert.equal(resolveNpmCmdTarget(join(tmp, "missing.cmd")), null);
    } finally {
      cleanDir(tmp);
    }
  });
  it("paginates model/list and thread/list cleanly through the warm ControlPlane", async () => {
    const tmp = makeTempDir();
    const env = makeFakeEnv(tmp);
    const prev = { home: process.env.AGY_CODEX_HOME, state: process.env.FAKE_CODEX_STATE };
    process.env.AGY_CODEX_HOME = env.AGY_CODEX_HOME;
    process.env.FAKE_CODEX_STATE = env.FAKE_CODEX_STATE;
    const cp = new ControlPlane({ idleMs: 0 });
    try {
      const acct = await cp.readAccount(FAKE_CODEX);
      assert.equal(acct.ok, true);
      assert.equal(acct.account.planType, "pro");

      const models = await cp.listModels(FAKE_CODEX, { force: true });
      assert.equal(models.state, "ok");
      assert.equal(models.models.length, 3, "must paginate all 3 models across 2 pages");

      const threads = await cp.listThreads(FAKE_CODEX);
      assert.equal(threads.ok, true);
      assert.equal(threads.complete, true);
    } finally {
      await cp.close();
      if (prev.home === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prev.home;
      if (prev.state === undefined) delete process.env.FAKE_CODEX_STATE; else process.env.FAKE_CODEX_STATE = prev.state;
      cleanDir(tmp);
    }
  });

  it("handles ServerRequest approvals, retries only explicit overload, and never replays accepted work", async () => {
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

      const r1 = await runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_CMD_COMMIT TRIGGER_CMD_TEST TRIGGER_MCP_ELICIT TRIGGER_USER_INPUT",
      });
      assert.equal(r1.status, "completed");
      assert.match(r1.text, /commit=decline/);
      assert.match(r1.text, /test=accept/);
      assert.match(r1.text, /mcp=decline/);
      assert.match(r1.text, /userInput=\{\}/);
      assert.ok(r1.denied.some((d) => d.display_name === "git commit"));
      const stateAfterR1 = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      assert.equal(stateAfterR1.calls[stateAfterR1.calls.length - 1].experimentalApiEnabled, false, "must never send experimentalApi");

      // Async error AFTER turn/start accepted MUST NOT retry (strict side-effect boundary: only 1 call)
      const callsBeforeAsync = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).calls.length;
      const rNoReplay = await runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_TRANSIENT_ONCE hello",
      }, {}, { retries: 1, delays: [50] });
      assert.equal(rNoReplay.status, "failed");
      assert.equal(
        JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).calls.length - callsBeforeAsync,
        1,
        "must not replay turn after turn/start was already accepted",
      );

      // Non-32001 error matching old message text ("temporarily unavailable") MUST NOT retry (zero text heuristics)
      process.env.FAKE_CODEX_PRE_START_TRANSIENT_ONCE = "1";
      try {
        const rNoTextRetry = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "hello should not retry -32000 text",
        }, {}, { retries: 1, delays: [20] });
        assert.equal(rNoTextRetry.status, "failed");
        assert.equal(rNoTextRetry.errorCode, -32000);
        assert.equal(rNoTextRetry.retries.length, 0, "must never retry non-32001 errors by message text");
      } finally {
        delete process.env.FAKE_CODEX_PRE_START_TRANSIENT_ONCE;
      }

      const readState = () => JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      const requestCount = (method) => (readState().requests || []).filter((value) => value === method).length;
      process.env.FAKE_CODEX_COUNT_REQUESTS = "1";

      // Explicit -32001 overload on initialize retries once and succeeds
      process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE = "1";
      try {
        const rInitRetry = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "hello after init overload retry",
        }, {}, { retries: 1, delays: [20] });
        assert.equal(rInitRetry.status, "completed");
        assert.equal(rInitRetry.retries.length, 1);
        assert.equal(rInitRetry.retries[0].method, "initialize");
        assert.equal(rInitRetry.retries[0].code, -32001);
      } finally {
        delete process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE;
      }

      const resetInit = readState();
      resetInit.initOverloadHits = 0;
      writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify(resetInit));
      process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE = "1";
      try {
        const initBefore = requestCount("initialize");
        const turnsBefore = requestCount("turn/start");
        const result = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "TRIGGER_OVERLOAD_ALWAYS" },
          {}, { delays: [0] });
        assert.equal(result.errorCode, -32001);
        assert.deepEqual(result.retries.map((retry) => retry.method), ["initialize"]);
        assert.equal(requestCount("initialize") - initBefore, 2);
        assert.equal(requestCount("turn/start") - turnsBefore, 1);
      } finally {
        delete process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE;
      }

      const failedSpawnState = readState();
      failedSpawnState.initOverloadHits = 0;
      writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify(failedSpawnState));
      const firstCwd = join(tmp, "init-cwd");
      mkdirSync(firstCwd);
      process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE = "1";
      try {
        const initBefore = requestCount("initialize");
        const result = await runCodexTurn(FAKE_CODEX, { cwd: firstCwd, codexConfig: cfg, prompt: "never sent" }, {
          onEvent: (event) => {
            if (event.kind === "retry_wait") renameSync(firstCwd, join(tmp, "old-init-cwd"));
          },
        }, { delays: [0] });
        assert.equal(result.status, "failed");
        assert.equal(result.retries.length, 0);
        assert.equal(requestCount("initialize") - initBefore, 1);
      } finally {
        delete process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE;
      }

      // Explicit -32001 overload on config/read retries once and succeeds
      process.env.FAKE_CODEX_CONFIG_OVERLOAD_ONCE = "1";
      try {
        const rCfgRetry = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "hello after config overload retry",
        }, {}, { retries: 1, delays: [20] });
        assert.equal(rCfgRetry.status, "completed");
        assert.equal(rCfgRetry.retries.length, 1);
        assert.equal(rCfgRetry.retries[0].method, "config/read");
      } finally {
        delete process.env.FAKE_CODEX_CONFIG_OVERLOAD_ONCE;
      }

      // Explicit -32001 overload on thread/start retries once without creating a second thread
      const threadsBeforeThreadOv = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      process.env.FAKE_CODEX_THREAD_OVERLOAD_ONCE = "1";
      try {
        const rThreadRetry = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "hello after thread/start overload retry",
        }, {}, { retries: 1, delays: [20] });
        assert.equal(rThreadRetry.status, "completed");
        assert.equal(rThreadRetry.retries.length, 1);
        assert.equal(rThreadRetry.retries[0].method, "thread/start");
        assert.equal(Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length, threadsBeforeThreadOv + 1);
      } finally {
        delete process.env.FAKE_CODEX_THREAD_OVERLOAD_ONCE;
      }

      // Single shared budget across stages (NO stacking): config/read -32001 spends the 1 retry, so turn/start -32001 does NOT retry again
      const stReset = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      stReset.configOverloadHits = 0;
      stReset.overloadHits = 0;
      writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify(stReset), "utf8");
      process.env.FAKE_CODEX_CONFIG_OVERLOAD_ONCE = "1";
      try {
        const rNoStack = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "TRIGGER_OVERLOAD_ONCE no stacking",
        }, {}, { retries: 2, delays: [20] });
        assert.equal(rNoStack.status, "failed");
        assert.equal(rNoStack.errorCode, -32001);
        assert.equal(rNoStack.retries.length, 1, "outer/pre-thread and turn retries must never stack past 1 total retry");
        assert.equal(rNoStack.retries[0].method, "config/read");
      } finally {
        delete process.env.FAKE_CODEX_CONFIG_OVERLOAD_ONCE;
      }

      // Explicit -32001 overload rejection on turn/start retries ONCE on the SAME thread (no duplicate thread)
      const stTurnOv = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8"));
      stTurnOv.overloadHits = 0;
      writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify(stTurnOv), "utf8");
      const threadsBeforeOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      const rOverload = await runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_OVERLOAD_ONCE hello",
      }, {}, { retries: 1, delays: [20] });
      assert.equal(rOverload.status, "completed");
      assert.equal(rOverload.retries.length, 1);
      assert.equal(rOverload.retries[0].method, "turn/start");
      const threadsAfterOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      assert.equal(threadsAfterOverload - threadsBeforeOverload, 1, "-32001 retry must reuse the same thread");

      const overload = { cwd: repo, codexConfig: cfg, prompt: "TRIGGER_OVERLOAD_ALWAYS" };
      let stopRetry;
      let before = requestCount("turn/start");
      const rCancelledBackoff = await runCodexTurn(FAKE_CODEX, overload, {
        registerStopTrigger: (stop) => { stopRetry = stop; return () => {}; },
        onEvent: (event) => { if (event.kind === "retry_wait") setTimeout(stopRetry, 5); },
      }, { delays: [1000] });
      assert.equal(rCancelledBackoff.status, "cancelled");
      assert.equal(rCancelledBackoff.timedOut, false);
      assert.equal(rCancelledBackoff.retries.length, 0);
      assert.equal(requestCount("turn/start") - before, 1);

      let now = 0;
      before = requestCount("turn/start");
      const rTimedOutBackoff = await runCodexTurn(FAKE_CODEX, { ...overload, deadline: 25000 }, {
        onEvent: (event) => { if (event.kind === "retry_wait") setTimeout(() => { now = 25001; }, 5); },
        shouldStop: () => false,
      }, { delays: [1000], now: () => now });
      assert.equal(rTimedOutBackoff.status, "timed_out");
      assert.equal(rTimedOutBackoff.cancelled, false);
      assert.equal(rTimedOutBackoff.retries.length, 0);
      assert.equal(requestCount("turn/start") - before, 1);

      before = requestCount("turn/start");
      const rTightDeadline = await runCodexTurn(FAKE_CODEX, { ...overload, deadline: 20010 }, {
        onEvent: (event) => { if (event.kind === "retry_wait") assert.fail("insufficient budget before backoff"); },
      }, { delays: [50], now: () => 0 });
      assert.equal(rTightDeadline.errorCode, -32001);
      assert.equal(rTightDeadline.retries.length, 0);
      assert.equal(requestCount("turn/start") - before, 1);

      now = 0;
      before = requestCount("turn/start");
      const rOverrun = await runCodexTurn(FAKE_CODEX, { ...overload, deadline: 20500 }, {
        onEvent: (event) => { if (event.kind === "retry_wait") now = 501; },
      }, { delays: [5], now: () => now });
      assert.equal(rOverrun.retries.length, 0);
      assert.equal(requestCount("turn/start") - before, 1);

      before = requestCount("turn/start");
      const lost = await runCodexTurn(FAKE_CODEX, { ...overload, prompt: "TRIGGER_DROP_AFTER_ACCEPT" });
      assert.equal(lost.status, "failed");
      assert.equal(lost.threadConfirmed, true);
      assert.equal(lost.turnAccepted, false);
      assert.equal(lost.retries.length, 0);
      assert.equal(readState().acceptedBeforeDrop, 1);
      assert.equal(requestCount("turn/start") - before, 1);

      const beforeRepeatedOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      const repeated = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg,
        prompt: "TRIGGER_OVERLOAD_ALWAYS" }, {}, { retries: 2, delays: [10] });
      assert.equal(repeated.errorCode, -32001);
      assert.equal(repeated.retries.length, 1, "total retries per run must be capped at 1");
      assert.equal(Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length, beforeRepeatedOverload + 1);

      const review = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg,
        nativeReview: { type: "uncommittedChanges" } });
      assert.match(review.text, /Native Codex review/);
      assert.equal(review.threadEffort, "high");
      const rerouted = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "TRIGGER_REROUTE" });
      assert.equal(rerouted.reroutedModel, "fake-rerouted-model");
      assert.equal(rerouted.reroutedFromModel, "gpt-6.2-astra");
      assert.equal(rerouted.turnAccepted, true);

      // Failure AFTER tool execution started MUST NOT retry (only 1 call recorded)
      const callsBefore = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).calls.length;
      const rNoRetry = await runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_FAIL_AFTER_TOOL",
      }, {}, { retries: 2, delays: [50] });
      assert.equal(rNoRetry.status, "failed");
      const callsAfter = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).calls.length;
      assert.equal(callsAfter - callsBefore, 1, "must not retry once work has started");

      // In-worker config/read read-back fails closed if an external MCP server remained enabled
      process.env.FAKE_CODEX_ROGUE_MCP = "1";
      try {
        const rRogue = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "hello" });
        assert.equal(rRogue.status, "failed");
        assert.match(rRogue.error, /external MCP server\(s\) remained enabled \(rogue\.mcp\)/);
      } finally {
        delete process.env.FAKE_CODEX_ROGUE_MCP;
      }

      // Unexpected sandbox downgrade (e.g. unconfigured Windows sandbox returning readOnly for write) fails closed
      process.env.FAKE_CODEX_FORCE_READONLY = "1";
      try {
        const rDowngraded = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "hello" });
        assert.equal(rDowngraded.status, "failed");
        assert.match(rDowngraded.error, /activated sandbox "readOnly" instead of expected "workspaceWrite"/);
      } finally {
        delete process.env.FAKE_CODEX_FORCE_READONLY;
      }
    } finally {
      if (prev.home === undefined) delete process.env.AGY_CODEX_HOME; else process.env.AGY_CODEX_HOME = prev.home;
      if (prev.state === undefined) delete process.env.FAKE_CODEX_STATE; else process.env.FAKE_CODEX_STATE = prev.state;
      delete process.env.FAKE_CODEX_COUNT_REQUESTS;
      cleanDir(tmp);
    }
  });
});
