import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArgError, SPECS, isIdLike, parseArgv, parseDuration, parseSeconds, parseWithSpec, splitInput, tokenize } from "../plugins/codex/scripts/lib/args.mjs";

describe("args parser & validator", () => {
  it("distinguishes thread prefixes & job IDs from ordinary English words", () => {
    assert.equal(isIdLike("01a23b03-fa11-7290-ba32-3053092a5b4e"), true);
    assert.equal(isIdLike("20261203-055500-ab12"), true);
    assert.equal(isIdLike("01a23b03"), true);
    assert.equal(isIdLike("facade"), false);
    assert.equal(isIdLike("decode"), false);
    assert.equal(isIdLike("abc"), false);
  });

  it("parses leading run flags and preserves verbatim multiline text with quotes", () => {
    const { flags, text } = splitInput('--write --model gpt-5.4-codex --effort high --resume 01a23b03\n\nWhat\'s broken in "auth.js"?', SPECS.ask);
    assert.equal(flags.write, true);
    assert.equal(flags.model, "gpt-5.4-codex");
    assert.equal(flags.effort, "high");
    assert.equal(flags.resume, "01a23b03");
    assert.equal(text, 'What\'s broken in "auth.js"?');
  });

  it("keeps bare --resume from swallowing request text", () => {
    const { flags, text } = splitInput("--resume What's next?", SPECS.ask);
    assert.equal(flags.resume, true);
    assert.equal(text, "What's next?");
  });

  it("rejects unknown options, duplicate flags, conflicting levels, and disallowed escalations", () => {
    assert.throws(() => splitInput("--bogus hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--read --write hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--write check diff", SPECS.review), ArgError);
    assert.throws(() => splitInput("--auto handoff", SPECS.transfer), ArgError);
    assert.throws(() => splitInput("--detach --sync hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--resume --fork 01a23b03 hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--base main --commit abc123", SPECS.review), ArgError);
    assert.throws(() => splitInput("--allow-sensitive hi", SPECS.ask), ArgError);
    assert.throws(() => splitInput("--protect-sensitive hi", SPECS.rescue), ArgError);
    assert.throws(() => splitInput("--allow-unprotected-git hi", SPECS.rescue), ArgError);
    assert.throws(() => splitInput("--model --write hi", SPECS.ask), ArgError);
    assert.throws(() => parseWithSpec(["--detach=1"], SPECS.ask), ArgError);
  });

  it("parses transport argv, durations, and positive integer seconds", () => {
    const p = parseArgv(["ask", "--cwd", "/repo", "--session", "conv-1", "--model", "gpt", "hello"]);
    assert.equal(p.sub, "ask");
    assert.deepEqual(p.transport, { cwd: "/repo", session: "conv-1" });
    assert.deepEqual(p.tokens, ["--model", "gpt", "hello"]);
    assert.equal(parseDuration("7d"), 7 * 86400000);
    assert.equal(parseDuration("30m"), 30 * 60000);
    assert.equal(parseDuration("bad"), null);
    assert.equal(parseSeconds("60"), 60);
    assert.throws(() => parseSeconds("0"), ArgError);
    assert.throws(() => parseSeconds("-5"), ArgError);
    assert.deepEqual(tokenize('clean "one two" \'three\''), ["clean", "one two", "three"]);
  });
});
