import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ArgError, SPECS, isThreadId, parseArgv, parseDuration, parseSeconds, parseWithSpec,
  splitInput, tokenize, validateCancelArgs, validateRunFlags,
} from "../plugins/codex/scripts/lib/args.mjs";

describe("args parser & validator", () => {
  it("requires a full UUID and normalizes CLI thread references", () => {
    const id = "01a23b03-fa11-7290-ba32-3053092a5b4e";
    assert.equal(isThreadId(id), true);
    for (const bad of ["01a23b", "01a23b03", "deadbeef", "01a23b039", "20261203-055500-ab12", "01a23b03-fa11", " " + id]) {
      assert.equal(isThreadId(bad), false);
      for (const key of ["resume", "fork"]) {
        assert.throws(() => splitInput("--" + key + " " + JSON.stringify(bad) + " --prompt hi", SPECS.ask), /expects a full UUID/);
        assert.throws(() => validateRunFlags("ask", { [key]: bad }), /expects a full UUID/);
      }
    }
    assert.equal(splitInput('--resume "' + id.toUpperCase() + '" --prompt hi', SPECS.ask).flags.resume, id);
    assert.equal(splitInput("--resume=" + id + " --prompt hi", SPECS.ask).flags.resume, id);
  });

  it("preserves the literal prompt after one delimiter", () => {
    const body = "  What's broken in \"auth.js\"?\r\n\t--cwd --resume ' \r\n";
    const { flags, text, hasPrompt } = splitInput("--write --model gpt-5.4-codex --effort high --prompt\r\n" + body, SPECS.ask);
    assert.deepEqual(flags, { write: true, model: "gpt-5.4-codex", effort: "high" });
    assert.equal(text, body);
    assert.equal(hasPrompt, true);
    assert.equal(splitInput("--resume --prompt What's next?", SPECS.ask).flags.resume, true);
    assert.throws(() => splitInput("--resume What's next?", SPECS.ask), /expects a full UUID/);
    assert.throws(() => splitInput("What's next?", SPECS.ask), /Put request text after/);
    assert.throws(() => splitInput("--prompt='unclosed", SPECS.ask), /without =/);
    assert.throws(() => splitInput("--prompt\t   ", SPECS.ask), /needs request text/);
    assert.throws(() => splitInput("--model 'unclosed", SPECS.ask), /Unterminated quote/);
    assert.equal(splitInput("--read", SPECS.review).hasPrompt, false);
  });

  it("rejects unknown options, duplicate flags, conflicting levels, and disallowed escalations", () => {
    assert.throws(() => splitInput("--bogus --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--read --write --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--write --prompt check diff", SPECS.review), ArgError);
    assert.throws(() => splitInput("--auto --prompt handoff", SPECS.transfer), ArgError);
    assert.throws(() => splitInput("--detach --sync --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--resume --fork 01a23b03-fa11-7290-ba32-3053092a5b4e --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--dirty --staged", SPECS.review), /Choose one review target/);
    assert.throws(() => splitInput("--staged --commits HEAD", SPECS.review), /Choose one review target/);
    assert.throws(() => splitInput("--base main", SPECS.review), /Unknown option --base/);
    assert.throws(() => splitInput("--commit abc123", SPECS.review), /Unknown option --commit/);
    assert.throws(() => splitInput("--native-review", SPECS.review), /Unknown option --native-review/);
    assert.throws(() => splitInput("--review-mode codex", SPECS["adversarial-review"]), /Unknown option --review-mode/);
    assert.throws(() => validateRunFlags("review", { "review-mode": "codex", staged: true }), /does not support staged/);
    assert.throws(() => validateRunFlags("review", { "review-mode": "codex", unstaged: true }), /does not support unstaged/);
    assert.throws(() => validateRunFlags("review", { "review-mode": "codex", commits: "main..HEAD" }), /supports only a single commit/);
    assert.throws(() => validateRunFlags("review", { "review-mode": "codex", commits: "main...feature" }), /supports only a single commit/);
    assert.throws(() => validateRunFlags("review", { "review-mode": "codex", effort: "high" }), /requires a fresh review/);
    assert.doesNotThrow(() => validateRunFlags("review", { "review-mode": "codex", commits: "main..." }));
    assert.doesNotThrow(() => validateRunFlags("review", { "review-mode": "codex", commits: "HEAD" }));
    assert.doesNotThrow(() => validateRunFlags("adversarial-review", { target: "commits", commits: "main..HEAD" }));
    assert.throws(() => splitInput("--allow-sensitive --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--protect-sensitive --prompt hi", SPECS.rescue), ArgError);
    assert.throws(() => splitInput("--allow-unprotected-git --prompt hi", SPECS.rescue), ArgError);
    assert.throws(() => splitInput("--model --write --prompt hi", SPECS.ask), ArgError);
    assert.throws(() => parseWithSpec(["--detach=1"], SPECS.ask), ArgError);
  });

  it("parses transport argv, durations, and positive integer seconds", () => {
    const p = parseArgv(["ask", "--resume", "--cwd", "/repo", "--session", "conv-1", "--model", "gpt", "--prompt", "hello", "--cwd", "  --resume"]);
    assert.equal(p.sub, "ask");
    assert.deepEqual(p.transport, { cwd: "/repo", session: "conv-1" });
    assert.deepEqual(p.run.flags, { resume: true, model: "gpt" });
    assert.equal(p.run.text, "hello --cwd   --resume");
    assert.throws(() => parseArgv(["ask", "--resume", "--cwd", "/repo", "deadbeef"]), /Put request text after/);
    assert.throws(() => parseArgv(["ask", "--prompt="]), /without =/);
    assert.equal(parseDuration("7d"), 7 * 86400000);
    assert.equal(parseDuration("30m"), 30 * 60000);
    assert.equal(parseDuration("bad"), null);
    assert.equal(parseSeconds("60"), 60);
    assert.throws(() => parseSeconds("0"), ArgError);
    assert.throws(() => parseSeconds("-5"), ArgError);
    assert.throws(() => parseSeconds("1e1"), ArgError);
    assert.throws(() => parseSeconds("1.5"), ArgError);
    assert.deepEqual(tokenize('clean "one two" \'three\''), ["clean", "one two", "three"]);

    // Removed dead transport options (--job, --runtime) must fail as Unknown option on run & admin commands
    assert.throws(() => parseArgv(["ask", "--job", "20261205-000000-0123456789abcdef", "--prompt", "hi"]), /Unknown option --job/);
    assert.throws(() => parseArgv(["ask", "--runtime", "/tmp/rt.json", "--prompt", "hi"]), /Unknown option --runtime/);
    const stJob = parseArgv(["status", "--job", "20261205-000000-0123456789abcdef"]);
    assert.throws(() => parseWithSpec(stJob.tokens, SPECS.status), /Unknown option --job/);
    const stRt = parseArgv(["status", "--runtime", "/tmp/rt.json"]);
    assert.throws(() => parseWithSpec(stRt.tokens, SPECS.status), /Unknown option --runtime/);

    // Standalone CLI `export` vs `result` vs `threads history` overwrite & dest rules
    const expParsed = parseWithSpec(["20261205-000000-0123456789abcdef", "out.md", "--overwrite"], SPECS.export);
    assert.deepEqual(expParsed.positionals, ["20261205-000000-0123456789abcdef", "out.md"]);
    assert.equal(expParsed.flags.overwrite, true);
    assert.throws(() => parseWithSpec(["a", "b", "c"], SPECS.export), /Unexpected argument/);
    assert.throws(() => parseWithSpec(["20261205-000000-0123456789abcdef", "--dest", "out.md"], SPECS.result), /Unknown option --dest/);
    assert.throws(() => parseWithSpec(["20261205-000000-0123456789abcdef", "--save-to", "out.md"], SPECS.result), /Unknown option --save-to/);
    assert.throws(() => parseWithSpec(["20261205-000000-0123456789abcdef", "--overwrite"], SPECS.result), /Unknown option --overwrite/);
    assert.throws(() => parseWithSpec(["history", "01a23b03-fa11-7290-ba32-3053092a5b4e", "--overwrite"], SPECS.threads), /--overwrite requires --dest/);

    // Strict cancel Option A + presence-based mutual exclusion
    const validJob = "20261205-000000-0123456789abcdef";
    assert.doesNotThrow(() => validateCancelArgs({ id: validJob }));
    assert.doesNotThrow(() => validateCancelArgs({ id: validJob, force: true }));
    assert.doesNotThrow(() => validateCancelArgs({ id: validJob, force: false }));
    assert.doesNotThrow(() => validateCancelArgs({ all: true }));
    assert.throws(() => validateCancelArgs({}), /Specify a jobId or pass --all/);
    assert.throws(() => validateCancelArgs({ all: false }), /Specify a jobId or pass --all/);
    assert.throws(() => validateCancelArgs({ id: validJob, all: false }), /cannot be combined/);
    assert.throws(() => validateCancelArgs({ id: validJob, all: true }), /cannot be combined/);
    assert.throws(() => validateCancelArgs({ all: true, force: true }), /--force requires one explicit job ID/);
    assert.throws(() => validateCancelArgs({ all: true, force: false }), /--force requires one explicit job ID/);
    assert.throws(() => validateCancelArgs({ force: true }), /--force requires one explicit job ID/);
    assert.throws(() => validateCancelArgs({ force: false }), /--force requires one explicit job ID/);
  });
});
