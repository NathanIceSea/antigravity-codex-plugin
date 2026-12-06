import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  LOCAL_GIT_COMMANDS,
  REMOTE_COMMANDS,
  buildCodexConfig,
  buildPolicy,
  evaluateApproval,
  extractInnerCommand,
  matchBlockedCommand,
  resolveLevel,
  resolveWebSearch,
  tomlBasicString,
} from "../plugins/codex/scripts/lib/access.mjs";
import { canonicalPath } from "../plugins/codex/scripts/lib/paths.mjs";
import { cleanDir, makeTempDir } from "./helpers.mjs";

describe("access levels & programmatic approval engine", () => {
  it("resolves levels and level-only web_search defaults decoupled from kind", () => {
    assert.equal(resolveLevel({}, "read"), "read");
    assert.equal(resolveLevel({ write: true }, "read"), "write");
    assert.equal(resolveLevel({ auto: true }, "write"), "auto");
    assert.equal(resolveWebSearch("read"), "cached");
    assert.equal(resolveWebSearch("write"), "cached");
    assert.equal(resolveWebSearch("auto"), "live");
    assert.equal(resolveWebSearch("read", "live"), "live");
    assert.equal(resolveWebSearch("read", "disabled"), "disabled");
    assert.equal(resolveWebSearch("auto", "cached"), "cached");
  });

  it("refuses all access levels (read, write, auto) when Codex OS sandbox is unavailable", () => {
    for (const level of ["read", "write", "auto"]) {
      assert.throws(
        () => buildCodexConfig({ level, root: process.cwd(), sandbox: false }),
        /OS sandbox is required/,
      );
    }
  });

  it("builds standard stable sandbox configs with zero permissions.* profiles and RHS TOML MCP disables", () => {
    const tmp = makeTempDir();
    try {
      const root = canonicalPath(tmp);

      // read
      const readCfg = buildCodexConfig({
        level: "read",
        root,
        sandbox: true,
        disabledMcpServers: ["github", "my.server", "eq=srv"],
      });
      assert.equal(readCfg.threadParams.sandbox, "read-only");
      assert.equal(readCfg.threadParams.permissions, undefined);
      assert.equal(readCfg.threadParams.approvalPolicy, "on-request");
      assert.equal(readCfg.threadParams.approvalsReviewer, "user");
      assert.deepEqual(readCfg.turnParams.sandboxPolicy, { type: "readOnly", networkAccess: false });
      assert.equal(readCfg.turnParams.permissions, undefined);
      assert.equal(readCfg.webSearch, "cached");
      assert.ok(!readCfg.cliOverrides.some((o) => o.includes("permissions")));
      const mcpOv = readCfg.cliOverrides.find((o) => o.startsWith("mcp_servers={"));
      assert.ok(mcpOv, "MCP disables must be encoded in an RHS inline table");
      assert.ok(mcpOv.includes('"github"={enabled=false}'));
      assert.ok(mcpOv.includes('"my.server"={enabled=false}'));
      assert.ok(mcpOv.includes('"eq=srv"={enabled=false}'));
      assert.deepEqual(readCfg.verification, { requireNoEnabledMcp: true, expectedSandboxType: "readOnly" });

      // write
      const writeCfg = buildCodexConfig({
        level: "write",
        root,
        sandbox: true,
        disabledMcpServers: ["github"],
      });
      assert.equal(writeCfg.threadParams.sandbox, "workspace-write");
      assert.equal(writeCfg.threadParams.permissions, undefined);
      assert.equal(writeCfg.threadParams.approvalPolicy, "untrusted");
      assert.equal(writeCfg.threadParams.approvalsReviewer, "user");
      assert.deepEqual(writeCfg.turnParams.sandboxPolicy, {
        type: "workspaceWrite",
        writableRoots: [root],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      });
      assert.equal(writeCfg.webSearch, "cached");
      assert.ok(!writeCfg.cliOverrides.some((o) => o.includes("permissions")));
      assert.deepEqual(writeCfg.verification, { requireNoEnabledMcp: true, expectedSandboxType: "workspaceWrite" });

      // auto
      const autoCfg = buildCodexConfig({
        level: "auto",
        root,
        sandbox: true,
        disabledMcpServers: ["github"],
      });
      assert.equal(autoCfg.threadParams.sandbox, "workspace-write");
      assert.equal(autoCfg.threadParams.approvalPolicy, "on-request");
      assert.equal(autoCfg.threadParams.approvalsReviewer, "auto_review");
      assert.equal(autoCfg.webSearch, "live");
      assert.ok(!autoCfg.cliOverrides.some((o) => o.startsWith("mcp_servers=")));
      assert.deepEqual(autoCfg.verification, { requireNoEnabledMcp: false, expectedSandboxType: "workspaceWrite" });

      assert.equal(tomlBasicString("a\x7fb\n"), '"a\\u007fb\\n"');
    } finally {
      cleanDir(tmp);
    }
  });

  it("matches direct, shell-wrapped (including bash -lc), Windows .exe, and git-flag-prefixed blocked commands", () => {
    assert.equal(extractInnerCommand('powershell.exe -Command "git push origin main"'), "git push origin main");
    assert.equal(extractInnerCommand('powershell.exe -NoProfile -Command "git commit -m x"'), "git commit -m x");
    assert.equal(extractInnerCommand('bash -lc "git commit -m test"'), "git commit -m test");
    assert.equal(extractInnerCommand("/bin/zsh -ilc 'git push origin main'"), "git push origin main");
    assert.equal(extractInnerCommand('cmd.exe /d /s /c "git reset --hard"'), "git reset --hard");
    assert.equal(extractInnerCommand('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "git push origin main"'), "git push origin main");
    assert.equal(matchBlockedCommand('bash -lc "git commit -m test"', LOCAL_GIT_COMMANDS), "git commit");
    assert.equal(matchBlockedCommand('bash -lc "npm test && git push origin main"', REMOTE_COMMANDS), "git push");
    assert.equal(matchBlockedCommand("/usr/bin/git commit -m abs", LOCAL_GIT_COMMANDS), "git commit");
    assert.equal(matchBlockedCommand("/usr/local/bin/gh pr create", REMOTE_COMMANDS), "gh");
    assert.equal(matchBlockedCommand("C:\\Git\\cmd\\git.exe push origin main", REMOTE_COMMANDS), "git push");
    assert.equal(matchBlockedCommand('"C:\\Program Files\\Git\\cmd\\git.exe" commit -m quoted', LOCAL_GIT_COMMANDS), "git commit");
    assert.equal(matchBlockedCommand('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "git push origin main"', REMOTE_COMMANDS), "git push");
    assert.equal(matchBlockedCommand("git push origin main", REMOTE_COMMANDS), "git push");
    assert.equal(matchBlockedCommand("git.exe -C sub commit -m test", LOCAL_GIT_COMMANDS), "git commit");
    assert.equal(matchBlockedCommand('bash -c "npm test && git reset --hard"', LOCAL_GIT_COMMANDS), "git reset");
    assert.equal(matchBlockedCommand("gh.exe pr create", REMOTE_COMMANDS), "gh");
    assert.equal(matchBlockedCommand("npm publish --access public", REMOTE_COMMANDS), "npm publish");
    assert.equal(matchBlockedCommand("npm test", [...LOCAL_GIT_COMMANDS, ...REMOTE_COMMANDS]), null);
    assert.equal(matchBlockedCommand("git status --short", [...LOCAL_GIT_COMMANDS, ...REMOTE_COMMANDS]), null);
    assert.equal(matchBlockedCommand("git diff --cached", [...LOCAL_GIT_COMMANDS, ...REMOTE_COMMANDS]), null);
  });

  it("declines forbidden actions cleanly across read, write, and auto without cancelling the turn", () => {
    const tmp = makeTempDir();
    try {
      const root = canonicalPath(tmp);
      const gitDir = join(root, ".git");

      const writeCfg = buildCodexConfig({ level: "write", root, sandbox: true });
      const rCommit = evaluateApproval("item/commandExecution/requestApproval", { command: 'bash -lc "git commit -m x"', cwd: root }, writeCfg.guard);
      assert.equal(rCommit.response.decision, "decline");
      assert.equal(rCommit.denied.display_name, "git commit");

      const rTest = evaluateApproval("item/commandExecution/requestApproval", { command: "npm test", cwd: root }, writeCfg.guard);
      assert.equal(rTest.response.decision, "accept");
      assert.equal(rTest.denied, null);

      const rRootWrite = evaluateApproval("item/fileChange/requestApproval", { grantRoot: root }, writeCfg.guard);
      assert.equal(rRootWrite.response.decision, "accept", "workspace root edits must be allowed at write level");
      assert.equal(rRootWrite.denied, null);

      const rGitWrite = evaluateApproval("item/fileChange/requestApproval", { grantRoot: gitDir }, writeCfg.guard);
      assert.equal(rGitWrite.response.decision, "decline");

      const rSubGitWrite = evaluateApproval("item/fileChange/requestApproval", { grantRoot: join(root, "sub", ".git") }, writeCfg.guard);
      assert.equal(rSubGitWrite.response.decision, "decline");

      const rRootAction = evaluateApproval("item/commandExecution/requestApproval", {
        command: "node script.mjs", cwd: root, commandActions: [{ type: "write", path: "." }],
      }, writeCfg.guard);
      assert.equal(rRootAction.response.decision, "accept");

      const rGitAction = evaluateApproval("item/commandExecution/requestApproval", {
        command: "node script.mjs", cwd: root, commandActions: [{ type: "write", path: ".git/config" }],
      }, writeCfg.guard);
      assert.equal(rGitAction.response.decision, "decline");

      const rMixedGitActions = evaluateApproval("item/commandExecution/requestApproval", {
        command: "node script.mjs",
        cwd: root,
        commandActions: [
          { type: "read", path: ".git/HEAD" },
          { type: "listFiles", path: ".git" },
          { type: "write", path: ".git/config" },
        ],
      }, writeCfg.guard);
      assert.equal(rMixedGitActions.response.decision, "decline", "a preceding .git read must not mask a later .git write");

      const rReadOnlyGitActions = evaluateApproval("item/commandExecution/requestApproval", {
        command: "node script.mjs",
        cwd: root,
        commandActions: [
          { type: "read", path: ".git/HEAD" },
          { type: "listFiles", path: ".git" },
        ],
      }, writeCfg.guard);
      assert.equal(rReadOnlyGitActions.response.decision, "accept");

      const rNetWrite = evaluateApproval("item/commandExecution/requestApproval", {
        command: "curl https://example.com", cwd: root, networkApprovalContext: { host: "example.com" },
      }, writeCfg.guard);
      assert.equal(rNetWrite.response.decision, "decline");

      const rEscWrite = evaluateApproval("item/commandExecution/requestApproval", {
        command: "npm test", cwd: root, additionalPermissions: { write: ["/tmp"] },
      }, writeCfg.guard);
      assert.equal(rEscWrite.response.decision, "decline");

      const rMcp = evaluateApproval("mcpServer/elicitation/request", { serverName: "github" }, writeCfg.guard);
      assert.equal(rMcp.response.action, "decline");

      const rInput = evaluateApproval("item/tool/requestUserInput", {}, writeCfg.guard);
      assert.deepEqual(rInput.response, { answers: {} });
      assert.ok(rInput.denied);

      const readCfg = buildCodexConfig({ level: "read", root, sandbox: true });
      assert.equal(evaluateApproval("item/fileChange/requestApproval", { grantRoot: root }, readCfg.guard).response.decision, "decline");
      assert.equal(evaluateApproval("item/commandExecution/requestApproval", { command: "ls", cwd: root }, readCfg.guard).response.decision, "decline");

      const autoCfg = buildCodexConfig({ level: "auto", root, sandbox: true });
      assert.equal(evaluateApproval("item/commandExecution/requestApproval", { command: "git push origin main", cwd: root }, autoCfg.guard).response.decision, "decline");
      assert.equal(evaluateApproval("item/commandExecution/requestApproval", { command: "git commit -m ok", cwd: root }, autoCfg.guard).response.decision, "accept");
      const rAutoPerm = evaluateApproval("item/permissions/requestApproval", { permissions: { network: true } }, autoCfg.guard);
      assert.deepEqual(rAutoPerm.response, { permissions: {}, scope: "turn" });
      assert.ok(rAutoPerm.denied, "auto level must not unconditionally approve permission expansion");
    } finally {
      cleanDir(tmp);
    }
  });

  it("produces honest, synchronized session policy text for every level and replacement case", () => {
    const pRead = buildPolicy({ level: "read", root: "/repo", sensitivePatterns: ".env, *.key", webSearch: "live" });
    assert.match(pRead, /READ-ONLY/);
    assert.match(pRead, /soft constraint/);
    assert.match(pRead, /\.env, \*\.key/);
    assert.match(pRead, /Web search is enabled \(live\)/);

    const pWrite = buildPolicy({ level: "write", root: "/repo", replaces: true, sensitivePatterns: ".env", webSearch: "cached" });
    assert.match(pWrite, /replaces any session policy/);
    assert.match(pWrite, /system temp dirs remain writable/);
    assert.match(pWrite, /Do not print, echo, commit, or leak secrets/);

    const pAuto = buildPolicy({ level: "auto", root: "/repo" });
    assert.match(pAuto, /Access level: AUTO/);
    assert.match(pAuto, /Web search is enabled \(live\)/);
    assert.match(pAuto, /git push/);
  });
});
