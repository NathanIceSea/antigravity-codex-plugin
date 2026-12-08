import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { isJobId } from "../plugins/codex/scripts/lib/args.mjs";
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

      const jobId = /\bjob (\S+)\b/.exec(exact.stdout)?.[1];
      assert.ok(isJobId(jobId), `expected valid jobId, got: ${jobId}`);
      const threadId = /\bthread ([0-9a-f-]{36})\b/i.exec(exact.stdout)?.[1];
      assert.ok(threadId);
      assert.notEqual(runCompanion(["result"], env, repo).status, 0);
      assert.notEqual(runCompanion(["result", jobId, "--dest", "docs/missing.md"], env, repo).status, 0);
      assert.match(runCompanion(["result", jobId, "--dest", "docs/missing.md"], env, repo).stderr, /Unknown option --dest/);
      assert.match(runCompanion(["result", jobId, "--overwrite"], env, repo).stderr, /Unknown option --overwrite/);
      const status = runCompanion(["status", jobId], env, repo);
      assert.equal(status.status, 0, status.stderr);
      assert.match(status.stdout, /finished: done/);
      assert.doesNotMatch(status.stdout, /Fake Codex reply/);

      // CLI `export <jobId> <path> [--overwrite]` matches MCP: refuses overwrite by default, succeeds with --overwrite
      const save1 = runCompanion(["export", jobId, "docs/cli-out.md"], env, repo);
      assert.equal(save1.status, 0, save1.stderr);
      const save2 = runCompanion(["export", jobId, "docs/cli-out.md"], env, repo);
      assert.notEqual(save2.status, 0);
      assert.match(save2.stderr, /Destination already exists/);
      const save3 = runCompanion(["export", jobId, "docs/cli-out.md", "--overwrite"], env, repo);
      assert.equal(save3.status, 0, save3.stderr);
      assert.match(runCompanion(["export", jobId], env, repo).stderr, /Usage: export <jobId> <dest>/);
      assert.match(runCompanion(["export", jobId, "a.md", "b.md"], env, repo).stderr, /Unexpected argument/);

      // Dead transport flags --job / --runtime fail loudly on both run and admin commands
      assert.match(runCompanion(["ask", "--job", jobId, "--prompt", "hi"], env, repo).stderr, /Unknown option --job/);
      assert.match(runCompanion(["status", "--runtime", "rt.json"], env, repo).stderr, /Unknown option --runtime/);

      // CLI status numeric parsing rejects scientific/float forms via parseSeconds
      assert.match(runCompanion(["status", "--records", "1e1"], env, repo).stderr, /--records must be a whole number/);
      assert.match(runCompanion(["status", jobId, "--wait", "--timeout", "1.5"], env, repo).stderr, /--timeout must be a whole number/);

      const badConvAction = runCompanion(["conversations", "relase", threadId], env, repo);
      assert.notEqual(badConvAction.status, 0);
      assert.match(badConvAction.stderr, /Unknown conversations action/);
      const badConvFlags = runCompanion(["conversations", "release", "--all", threadId], env, repo);
      assert.notEqual(badConvFlags.status, 0);
      assert.match(badConvFlags.stderr, /do not apply to conversations release/);
      const cliShow = runCompanion(["conversations", "show", threadId, "--session", "conv-ignored"], env, repo);
      assert.equal(cliShow.status, 0, cliShow.stderr);
      assert.match(cliShow.stdout, new RegExp(`Conversation: ${threadId}`));
      assert.match(cliShow.stdout, /Host session: /);
      assert.match(runCompanion(["conversations", "show", threadId, threadId], env, repo).stderr, /exactly one full conversation UUID/);
      // Both explicit --scope session and omitted --scope (default session, no fallback) must hard-error when unbound
      const unboundSessionList = runCompanion(["conversations", "list", "--scope", "session"], env, repo);
      assert.notEqual(unboundSessionList.status, 0);
      assert.match(unboundSessionList.stderr, /ANTIGRAVITY_CONVERSATION_ID/);
      assert.match(unboundSessionList.stderr, /AGY_CODEX_SESSION_ID/);
      const bareUnboundList = runCompanion(["conversations", "list"], env, repo);
      assert.notEqual(bareUnboundList.status, 0);
      assert.match(bareUnboundList.stderr, /ANTIGRAVITY_CONVERSATION_ID/);
      // Ambient --session is ignored on workspace scope and clean
      const cliClean = runCompanion(["conversations", "clean", "--all", "--session", "conv-ignored"], env, repo);
      assert.equal(cliClean.status, 0, cliClean.stderr);
      assert.ok(cliClean.stdout.includes(threadId));
      const cliStatusFiltered = runCompanion(["status", "--category", "conversation", "--scope", "workspace"], env, repo);
      assert.equal(cliStatusFiltered.status, 0, cliStatusFiltered.stderr);
      assert.ok(cliStatusFiltered.stdout.includes(jobId));
      assert.match(runCompanion(["status", "--category", "thread"], env, repo).stderr, /category must be all, conversation, or standalone/);
      assert.match(runCompanion(["status", "--thread-id", threadId, "--scope", "workspace"], env, repo).stderr, /threadId cannot be combined with scope/);
      const removedCleanupCli = runCompanion(["cleanup"], env, repo);
      assert.notEqual(removedCleanupCli.status, 0);
      assert.match(removedCleanupCli.stderr, /Unknown command: cleanup/);
      const badJobsMissing = runCompanion(["jobs"], env, repo);
      assert.notEqual(badJobsMissing.status, 0);
      assert.match(badJobsMissing.stderr, /Specify a jobs action/);
      const badJobsAction = runCompanion(["jobs", "purge"], env, repo);
      assert.notEqual(badJobsAction.status, 0);
      assert.match(badJobsAction.stderr, /Specify a jobs action/);
      const bareCancelCli = runCompanion(["cancel"], env, repo);
      assert.notEqual(bareCancelCli.status, 0);
      assert.match(bareCancelCli.stderr, /Specify a jobId or pass --all/);
      const emptyCancelCli = runCompanion(["cancel", ""], env, repo);
      assert.notEqual(emptyCancelCli.status, 0);
      assert.match(emptyCancelCli.stderr, /Invalid jobId/);

      const cliJobsClean = runCompanion(["jobs", "clean", "--all"], env, repo);
      assert.equal(cliJobsClean.status, 0, cliJobsClean.stderr);
      assert.match(cliJobsClean.stdout, /Preview: 0 standalone Codex job/);

      // Transfer standalone job lifecycle through CLI `jobs clean <id>` and `jobs delete <id>`
      const transfer = runCompanion(["transfer", "--prompt", "handoff summary"], env, repo);
      assert.equal(transfer.status, 0, transfer.stderr);
      const transferJobId = /\bjob (\S+)\b/.exec(transfer.stdout)?.[1];
      assert.ok(isJobId(transferJobId), `expected valid transfer jobId, got: ${transferJobId}`);
      const cliJobsCleanOne = runCompanion(["jobs", "clean", transferJobId], env, repo);
      assert.equal(cliJobsCleanOne.status, 0, cliJobsCleanOne.stderr);
      assert.ok(cliJobsCleanOne.stdout.includes(transferJobId));
      const cliJobsDelete = runCompanion(["jobs", "delete", transferJobId], env, repo);
      assert.equal(cliJobsDelete.status, 0, cliJobsDelete.stderr);
      assert.ok(cliJobsDelete.stdout.includes("Deleted: " + transferJobId));
      assert.notEqual(runCompanion(["result", transferJobId], env, repo).status, 0, "deleted standalone job must be gone");

      const deleted = runCompanion(["conversations", "delete", threadId.toUpperCase()], env, repo);
      assert.equal(deleted.status, 0, deleted.stderr);
      assert.ok(deleted.stdout.includes("Deleted: " + threadId));
      assert.match(deleted.stdout, /Purged jobs: 1/);
      assert.equal(JSON.parse(readFileSync(env.FAKE_CODEX_STATE, "utf8")).threads[threadId], undefined);
      assert.notEqual(runCompanion(["result", jobId], env, repo).status, 0, "deleted thread job must be purged");
    } finally {
      cleanDir(tmp);
    }
  });

  it("serves overview, per-subcommand, and full help directly from references/cli-help.md", () => {
    const tmp = makeTempDir();
    const env = makeFakeEnv(tmp);
    try {
      const overview = runCompanion(["help"], env, tmp);
      assert.equal(overview.status, 0, overview.stderr);
      assert.match(overview.stdout, /agy-codex companion CLI/);
      assert.match(overview.stdout, /help \[subcommand \| all\]/);

      const all = runCompanion(["help", "all"], env, tmp);
      assert.equal(all.status, 0, all.stderr);
      assert.match(all.stdout, /# `\/codex` Command-Line Help Reference/);
      assert.match(all.stdout, /## Quick Examples/);

      const reviewHelp = runCompanion(["help", "review"], env, tmp);
      assert.equal(reviewHelp.status, 0, reviewHelp.stderr);
      assert.match(reviewHelp.stdout, /### Shared Run Options/);
      assert.match(reviewHelp.stdout, /### Review & Adversarial-Review Options/);
      assert.match(reviewHelp.stdout, /--review-mode/);
      assert.doesNotMatch(reviewHelp.stdout, /### Transfer Option/);

      const reviewFlagHelp = runCompanion(["review", "--help"], env, tmp);
      assert.equal(reviewFlagHelp.status, 0, reviewFlagHelp.stderr);
      assert.equal(reviewFlagHelp.stdout, reviewHelp.stdout);

      const transferHelp = runCompanion(["help", "transfer"], env, tmp);
      assert.equal(transferHelp.status, 0, transferHelp.stderr);
      assert.match(transferHelp.stdout, /### Transfer Option/);
      assert.match(transferHelp.stdout, /--source/);
      assert.doesNotMatch(transferHelp.stdout, /### Review & Adversarial-Review Options/);

      // Ensure `model` and `models` resolve distinctly without prefix collision
      const modelHelp = runCompanion(["help", "model"], env, tmp);
      assert.equal(modelHelp.status, 0, modelHelp.stderr);
      assert.match(modelHelp.stdout, /`\/codex model \[slug\|alias\|default\]/);
      assert.doesNotMatch(modelHelp.stdout, /`\/codex models \[--refresh\]`/);

      const modelsHelp = runCompanion(["help", "models"], env, tmp);
      assert.equal(modelsHelp.status, 0, modelsHelp.stderr);
      assert.match(modelsHelp.stdout, /`\/codex models \[--refresh\]`/);
      assert.doesNotMatch(modelsHelp.stdout, /`\/codex model \[slug\|alias\|default\]/);

      for (const topic of ["ask", "plan", "research", "adversarial-review", "rescue", "status", "result", "export", "cancel", "conversations", "threads", "jobs", "setup", "help", "new-input", "syntax"]) {
        const res = runCompanion(["help", topic], env, tmp);
        assert.equal(res.status, 0, `help ${topic} failed: ${res.stderr}`);
        assert.ok(res.stdout.trim().length > 40, `help ${topic} returned empty text`);
      }

      const unknown = runCompanion(["help", "not-a-command"], env, tmp);
      assert.notEqual(unknown.status, 0);
      assert.match(unknown.stderr, /Unknown help topic/);

      const extra = runCompanion(["help", "review", "extra"], env, tmp);
      assert.notEqual(extra.status, 0);
      assert.match(extra.stderr, /Usage: help \[subcommand \| all\]/);
    } finally {
      cleanDir(tmp);
    }
  });
});
