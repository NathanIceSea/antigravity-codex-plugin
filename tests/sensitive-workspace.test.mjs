import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gitChildEnv, isInside } from "../plugins/codex/scripts/lib/paths.mjs";
import { effectivePatterns, makePathMatcher, patternsText } from "../plugins/codex/scripts/lib/sensitive.mjs";
import { changeSummary, diffSnapshots, isSecretEntry, snapshot } from "../plugins/codex/scripts/lib/workspace.mjs";
import { cleanDir, makeGitRepo, makeTempDir, runGit } from "./helpers.mjs";

describe("sensitive pattern matcher & workspace inspection", () => {
  it("matches sensitive filenames and directories while respecting default & custom excludes", () => {
    const isSecret = makePathMatcher({ add: ["*.secret"], remove: ["*.pfx"], exclude: [".env.ci"] });
    assert.equal(isSecret(".env"), true);
    assert.equal(isSecret(".ENV"), true);
    assert.equal(isSecret("apps/web/.env.production"), true);
    assert.equal(isSecret("server.key"), true);
    assert.equal(isSecret("SERVER.KEY"), true);
    assert.equal(isSecret("id_ed25519"), true);
    assert.equal(isSecret("secrets/token.txt"), true);
    assert.equal(isSecret("Secrets/Token.txt"), true);
    assert.equal(isSecret("sub/.credentials/aws.json"), true);
    assert.equal(isSecret("app.secret"), true);

    assert.equal(isSecret(".env.example"), false);
    assert.equal(isSecret(".env.ci"), false);
    assert.equal(isSecret("id_ed25519.pub"), false);
    assert.equal(isSecret("cert.pfx"), false);
    assert.equal(isSecret("src/app.js"), false);

    const eff = effectivePatterns({ add: ["*.secret"], remove: ["*.pfx"] });
    assert.ok(eff.patterns.includes("*.secret"));
    assert.ok(!eff.patterns.includes("*.pfx"));
    assert.match(patternsText(), /\.env/);
    assert.match(patternsText(), /secrets\//);
  });

  it("collects review summaries for uncommitted, --base, and --commit, filters secret entries, and hardens path/git helpers", () => {
    const tmp = makeTempDir();
    try {
      const repo = makeGitRepo(join(tmp, "repo"), {
        "src/calc.js": "export const add = (a, b) => a - b;\n",
      });
      runGit(repo, ["checkout", "-b", "feature"]);
      writeFileSync(join(repo, "src/calc.js"), "export const add = (a, b) => a + b;\n");
      runGit(repo, ["add", "src/calc.js"]);
      runGit(repo, ["commit", "-m", "fix add"]);
      const headSha = runGit(repo, ["rev-parse", "HEAD"]).trim();

      const baseSum = changeSummary(repo, { base: "main" });
      assert.equal(baseSum.files.length, 1);
      assert.equal(baseSum.files[0].path, "src/calc.js");

      const commitSum = changeSummary(repo, { commit: headSha });
      assert.equal(commitSum.files.length, 1);
      assert.equal(commitSum.commit, headSha);

      // Uncommitted changes including a secret file
      const before = snapshot(repo);
      writeFileSync(join(repo, "src/calc.js"), "export const add = (a, b) => Number(a) + Number(b);\n");
      writeFileSync(join(repo, ".env"), "TOP_SECRET=999\n");
      const after = snapshot(repo);
      const changed = diffSnapshots(before, after);
      assert.ok(changed.includes("src/calc.js"));
      assert.ok(changed.includes(".env"));

      const uncomm = changeSummary(repo);
      const isSecret = makePathMatcher();
      assert.equal(isSecretEntry({ path: "normal.txt", from: ".env" }, isSecret), true);
      assert.equal(uncomm.files.filter((f) => isSecretEntry(f, isSecret)).length, 1);
      assert.equal(uncomm.files.filter((f) => !isSecretEntry(f, isSecret)).length, 1);

      // isInside allows legitimate filenames beginning with `..` while rejecting traversal
      assert.equal(isInside(repo, join(repo, "..notes.md")), true);
      assert.equal(isInside(repo, join(repo, "..", "outside.md")), false);

      // gitChildEnv strips external diff/fsmonitor hook env vars and enforces C locale + cat pager
      const cleanEnv = gitChildEnv({ PATH: "/usr/bin", GIT_EXTERNAL_DIFF: "/tmp/evil", GIT_FSMONITOR_TEST: "/tmp/hook", LC_ALL: "zh_CN.UTF-8" });
      assert.equal(cleanEnv.GIT_EXTERNAL_DIFF, undefined);
      assert.equal(cleanEnv.GIT_FSMONITOR_TEST, undefined);
      assert.equal(cleanEnv.LC_ALL, "C");
      assert.equal(cleanEnv.GIT_PAGER, "cat");
    } finally {
      cleanDir(tmp);
    }
  });
});
