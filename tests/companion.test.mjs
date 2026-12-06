import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMPANION, cleanDir, makeFakeEnv, makeGitRepo, makeTempDir } from "./helpers.mjs";

function runCompanion(args, env, cwd) {
  return spawnSync(process.execPath, [COMPANION, ...args], {
    cwd, env, encoding: "utf8", windowsHide: true, timeout: 30000,
  });
}

describe("CLI companion end-to-end", () => {
  it("runs ask, structured review, rescue with approval interception & change audit, and read unexpected-change warning", () => {
    const tmp = makeTempDir();
    const repo = makeGitRepo(join(tmp, "repo"));
    const env = makeFakeEnv(tmp);
    try {
      // 1. setup & models
      const setup = runCompanion(["setup"], env, repo);
      assert.equal(setup.status, 0, setup.stderr);
      assert.match(setup.stdout, /Ready: YES/);

      const models = runCompanion(["models"], env, repo);
      assert.equal(models.status, 0, models.stderr);
      assert.match(models.stdout, /gpt-6\.2-astra/);
      assert.match(models.stdout, /gpt-5\.4-codex/);

      // 2. review renders structured JSON findings sorted critical before minor
      writeFileSync(join(repo, "src/calc.js"), "export const add = (a, b) => a - b;\n");
      const rev = runCompanion(["review"], env, repo);
      assert.equal(rev.status, 0, rev.stderr);
      assert.match(rev.stdout, /\*\*Verdict:\*\* needs-changes/);
      const critIdx = rev.stdout.indexOf("[critical · correctness]");
      const minorIdx = rev.stdout.indexOf("[minor · style]");
      assert.ok(critIdx > 0 && minorIdx > critIdx, "critical finding must render before minor finding");

      // 3. rescue declines git commit, accepts npm test, and detects modified file
      const rescue = runCompanion(["rescue", "--prompt", "TRIGGER_CMD_COMMIT TRIGGER_CMD_TEST TRIGGER_MODIFY_FILE"], env, repo);
      assert.equal(rescue.status, 0, rescue.stderr);
      assert.match(rescue.stdout, /blocked by policy: git commit/);
      assert.match(rescue.stdout, /files changed during the run: codex-edited\.txt/);

      // 4. read run that unexpectedly mutates a file flags UNEXPECTED loudly
      const inp = runCompanion(["new-input"], env, repo).stdout.trim();
      writeFileSync(inp, "--prompt TRIGGER_MODIFY_FILE check something", "utf8");
      // Make file signature differ so snapshot sees change
      writeFileSync(join(repo, "codex-edited.txt"), "before\n");
      const readWarn = runCompanion(["ask", "--input", inp], env, repo);
      assert.equal(readWarn.status, 0, readWarn.stderr);
      assert.match(readWarn.stdout, /UNEXPECTED for a read-only run/);

      // 5. Merged input-file + argv conflicting levels must fail loudly
      const inpConflict = runCompanion(["new-input"], env, repo).stdout.trim();
      writeFileSync(inpConflict, "--write --prompt modify something", "utf8");
      const conflict = runCompanion(["ask", "--read", "--input", inpConflict], env, repo);
      assert.notEqual(conflict.status, 0);
      assert.match(conflict.stderr, /Choose one access level/);

      const literal = "  What's this?\r\n\t--cwd --resume '  \r\n";
      const promptPath = runCompanion(["new-input"], env, repo).stdout.trim();
      writeFileSync(promptPath, "--prompt\r\n" + literal);
      const exact = runCompanion(["ask", "--input", promptPath], env, repo);
      assert.equal(exact.status, 0, exact.stderr);
      assert.equal(existsSync(promptPath), false);
      const last = JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).calls.at(-1);
      assert.ok(last.prompt.endsWith("## Request\n" + literal));

      const dupPath = runCompanion(["new-input"], env, repo).stdout.trim();
      writeFileSync(dupPath, "--prompt ");
      const duplicate = runCompanion(["ask", "--input", dupPath, "--prompt", "cli"], env, repo);
      assert.notEqual(duplicate.status, 0);
      assert.match(duplicate.stderr, /--prompt was given more than once/);
      assert.equal(existsSync(dupPath), false);

      const jobId = /\bjob (\d{8}-\d{6}-[a-z0-9]{4})\b/.exec(exact.stdout)?.[1];
      assert.ok(jobId);
      const threadId = /\bthread ([0-9a-f-]{36})\b/i.exec(exact.stdout)?.[1];
      assert.ok(threadId);
      assert.notEqual(runCompanion(["result"], env, repo).status, 0);
      assert.notEqual(runCompanion(["result", "--save-to", "docs/missing.md"], env, repo).status, 0);
      const status = runCompanion(["status", jobId], env, repo);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /finished: done/);
      assert.doesNotMatch(status.stdout, /Fake Codex reply/);

      // CLI `result --save-to` matches MCP: refuses overwrite by default, succeeds with --overwrite
      const save1 = runCompanion(["result", jobId, "--save-to", "docs/cli-out.md"], env, repo);
      assert.equal(save1.status, 0, save1.stderr);
      const save2 = runCompanion(["result", jobId, "--save-to", "docs/cli-out.md"], env, repo);
      assert.notEqual(save2.status, 0);
      assert.match(save2.stderr, /Destination already exists/);
      const save3 = runCompanion(["result", jobId, "--save-to", "docs/cli-out.md", "--overwrite"], env, repo);
      assert.equal(save3.status, 0, save3.stderr);
      const deleted = runCompanion(["conversations", "delete", threadId.toUpperCase()], env, repo);
      assert.equal(deleted.status, 0, deleted.stderr);
      assert.ok(deleted.stdout.includes("Deleted: " + threadId));
      assert.equal(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads[threadId], undefined);
    } finally {
      cleanDir(tmp);
    }
  });
});
