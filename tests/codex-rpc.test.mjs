import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCodexConfig } from "../plugins/codex/scripts/lib/access.mjs";
import { codexCommand, resolveNpmCmdTarget, resolveWindowsCmdTarget } from "../plugins/codex/scripts/lib/codex-rpc.mjs";
import { ControlPlane, runCodexTurn } from "../plugins/codex/scripts/lib/codex-runtime.mjs";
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

  it("handles ServerRequest approvals, retries transient startup failures, and NEVER retries after tool execution starts", async () => {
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

      // Genuine pre-side-effect transient error (config/read before thread/start) retries and succeeds
      process.env.FAKE_CODEX_PRE_START_TRANSIENT_ONCE = "1";
      try {
        const rRetry = await runCodexTurn(FAKE_CODEX, {
          cwd: repo,
          codexConfig: cfg,
          prompt: "hello after pre-start retry",
        }, {}, { retries: 1, delays: [50] });
        assert.equal(rRetry.status, "completed");
      } finally {
        delete process.env.FAKE_CODEX_PRE_START_TRANSIENT_ONCE;
      }

      // Explicit -32001 overload rejection on turn/start retries on the SAME thread (no duplicate thread)
      const threadsBeforeOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      const rOverload = await runCodexTurn(FAKE_CODEX, {
        cwd: repo,
        codexConfig: cfg,
        prompt: "TRIGGER_OVERLOAD_ONCE hello",
      }, {}, { retries: 1, delays: [50] });
      assert.equal(rOverload.status, "completed");
      const threadsAfterOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      assert.equal(threadsAfterOverload - threadsBeforeOverload, 1, "-32001 retry must reuse the same thread");

      const beforeRepeatedOverload = Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length;
      const repeated = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg,
        prompt: "TRIGGER_OVERLOAD_ALWAYS" }, {}, { retries: 2, delays: [10] });
      assert.equal(repeated.errorCode, -32001);
      assert.equal(Object.keys(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads).length, beforeRepeatedOverload + 1);

      const review = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg,
        nativeReview: { type: "uncommittedChanges" } });
      assert.match(review.text, /Native Codex review/);
      assert.equal(review.threadEffort, "high");
      const rerouted = await runCodexTurn(FAKE_CODEX, { cwd: repo, codexConfig: cfg, prompt: "TRIGGER_REROUTE" });
      assert.equal(rerouted.reroutedModel, "fake-rerouted-model");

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
      cleanDir(tmp);
    }
  });
});
