#!/usr/bin/env node
// Thin CLI Companion adapter sharing 100% of `lib/service.mjs` with the MCP Server.
// Used for standalone terminal runs, debugging, E2E testing, and environments without MCP.
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ArgError, SPECS, parseArgv, parseSeconds, parseWithSpec, splitInput, tokenize, validateRunFlags } from "./lib/args.mjs";
import { ControlPlane } from "./lib/codex-runtime.mjs";
import {
  RUN_KINDS, UserError, cancelCommand, conversationsCommand, executeJob,
  exportJobResult, getJobResult, jobsCommand, modelCommand, modelsCommand,
  prepareRun, setupCommand, spawnDetachedWorker, statusCommand, threadsCommand,
} from "./lib/service.mjs";

const out = (s = "") => process.stdout.write(s.endsWith("\n") ? s : s + "\n");

function readInputFile(transport) {
  if (!transport.input) return "";
  const file = resolve(transport.input);
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch (e) { throw new UserError(`Cannot read input file ${file}: ${e.message}`); }
  try { unlinkSync(file); } catch {}
  return raw;
}

function readRunInput(sub, transport, fromArgv) {
  const spec = SPECS[sub];
  const fromFile = splitInput(readInputFile(transport), spec, { validate: false });
  if (fromArgv.hasPrompt && fromFile.hasPrompt) throw new ArgError("--prompt was given more than once.");
  for (const name of Object.keys(fromArgv.flags)) {
    if (Object.prototype.hasOwnProperty.call(fromFile.flags, name)) {
      throw new ArgError(`--${name} was given more than once.`);
    }
  }
  const flags = { ...fromFile.flags, ...fromArgv.flags };
  const text = fromArgv.hasPrompt ? fromArgv.text : fromFile.text;
  if ((fromArgv.hasPrompt || fromFile.hasPrompt) && !text.trim()) throw new ArgError("--prompt needs request text.");
  validateRunFlags(sub, flags, text);
  return { flags, text };
}

function readAdminInput(sub, transport, tokens) {
  const all = [...tokens, ...tokenize(readInputFile(transport))];
  return parseWithSpec(all, SPECS[sub]);
}

function printHelp() {
  out([
    "agy-codex companion CLI",
    "",
    "Run commands:   ask | plan | research | review | adversarial-review | rescue | transfer",
    "Job commands:   status [jobId] | result <jobId> [--mode <info|summary|content>] [--start-line <n> --max-lines <n>|--all]",
    "                export <jobId> <dest> [--overwrite] | cancel <jobId [--force] | --all>",
    "                jobs <clean|delete>",
    "Status list:    --state <all|active|finished> --category <all|conversation|standalone>",
    "                [--scope <workspace|all> | --thread-id <uuid>] --records <1..2000>",
    "Single status:  --wait [--timeout <seconds>]",
    "Conversations:  conversations [list|show <uuid>|release <uuid...>|clean|delete <uuid...>]",
    "                (plugin-tracked conversations only;",
    "                 list: --scope <session|workspace|all> [--session <id>];",
    "                 show: <uuid>;",
    "                 clean: [--scope <workspace|all>] [--older-than <dur>|--all] | <uuid...>;",
    "                 release and delete also purge associated plugin jobs and unexported outputs)",
    "Codex threads:  threads <discover|adopt <uuid...>|history <uuid>>",
    "                (discover: [--scope <workspace|all>] [--records <1..100>];",
    "                 adopt: [--force] <uuid...>;",
    "                 history: [--mode <info|summary|content>] [--start-turn <n> --max-turns <n>|--all]",
    "                          [--include-tool-output] [--dest <path> [--overwrite]])",
    "Standalone:     jobs clean [--scope <workspace|all>] [--older-than <dur>|--all] | jobs clean <jobId...>",
    "                jobs delete <jobId...>",
    "Models & setup: models [--refresh] | model [slug|alias|default] [--effort <e>] | setup [--probe] [--doctor]",
    "Utilities:      new-input | help",
    "",
    "Common run options: --read | --write | --auto | --model <m> | --effort <e> |",
    "                    --resume [uuid] | --fork <uuid> | --detach | --sync | --timeout <s> |",
    "                    --web-search <live|cached|disabled> (default: cached for read/write, live for auto;",
    "                    Antigravity /codex research passes live) | --dirty | --staged | --unstaged |",
    "                    --commits <rev|from..to|base...head> | --review-mode <structured|codex> |",
    "                    --source <transcript.jsonl>",
    "Global transport:   --cwd <dir> | --session <id> | --input <file>",
    "Place request text after the final --prompt option. Use one quoted argument",
    "or an --input file for exact whitespace. Multiple arguments are joined with a space.",
  ].join("\n"));
}

async function main() {
  const { sub, transport, tokens, run } = parseArgv(process.argv.slice(2));
  const cwd = transport.cwd ? resolve(transport.cwd) : process.cwd();
  const session = transport.session ?? null;

  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    printHelp();
    return 0;
  }

  if (sub === "new-input") {
    const file = join(tmpdir(), `agy-codex-input-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    writeFileSync(file, "", { encoding: "utf8", mode: 0o600 });
    out(file);
    return 0;
  }

  const cp = new ControlPlane({ idleMs: 0 });
  try {
    if (RUN_KINDS.includes(sub)) {
      const { flags, text } = readRunInput(sub, transport, run);
      const prep = await prepareRun(sub, { cwd, session, flags, text }, { controlPlane: cp });
      if (prep.detach) {
        spawnDetachedWorker(prep.root, prep.id);
        out(`${prep.startLine}\nStarted detached job ${prep.id}.\nCheck progress with \`status ${prep.id}\`; fetch output with \`result ${prep.id}\` or export with \`export ${prep.id} <path>\`.`);
        return 0;
      }
      out(prep.startLine);
      const res = await executeJob(prep.root, prep.id);
      if (res.fullText) out(res.fullText.trimEnd());
      else out(res.receipt);
      return res.signal ? 128 + (osConstants.signals[res.signal] || 0) : res.ok ? 0 : 1;
    }

    if (sub === "status") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const res = await statusCommand({
        cwd: transport.cwd ? cwd : null,
        id: positionals[0] ?? null,
        wait: flags.wait ? true : undefined,
        records: flags.records === undefined ? undefined : parseSeconds(flags.records, "records", ""),
        state: flags.state,
        category: flags.category,
        threadId: flags["thread-id"],
        scope: flags.scope,
        timeout: flags.timeout === undefined ? undefined : parseSeconds(flags.timeout, "timeout"),
      });
      out(res.text);
      return 0;
    }

    if (sub === "result") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const res = await getJobResult({
        cwd: transport.cwd ? cwd : null,
        id: positionals[0] || null,
        mode: flags.mode,
        startLine: flags["start-line"] === undefined ? undefined : parseSeconds(flags["start-line"], "start-line", ""),
        maxLines: flags["max-lines"] === undefined ? undefined : parseSeconds(flags["max-lines"], "max-lines", ""),
        all: flags.all ? true : undefined,
      });
      out(res.text);
      return res.ready && res.job?.status === "done" ? 0 : (res.ready ? 1 : 0);
    }

    if (sub === "export") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      if (positionals.length !== 2) {
        throw new ArgError("Usage: export <jobId> <dest> [--overwrite]");
      }
      const exp = exportJobResult({
        cwd,
        id: positionals[0],
        dest: positionals[1],
        overwrite: Boolean(flags.overwrite),
        session,
      });
      out(`Exported job ${exp.jobId} (${exp.lines} lines, ${exp.bytes} bytes) to ${exp.savedTo}`);
      return 0;
    }

    if (sub === "cancel") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const res = await cancelCommand({
        cwd: transport.cwd ? cwd : null,
        id: positionals[0] ?? null,
        all: flags.all ? true : undefined,
        force: flags.force ? true : undefined,
      });
      out(res.text);
      return 0;
    }

    if (sub === "models") {
      const { flags } = readAdminInput(sub, transport, tokens);
      const res = await modelsCommand({ refresh: Boolean(flags.refresh) }, { controlPlane: cp });
      out(res.text);
      return 0;
    }

    if (sub === "model") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const res = await modelCommand({ model: positionals.join(" ").trim() || null, effort: flags.effort || null }, { controlPlane: cp });
      out(res.text);
      return 0;
    }

    if (sub === "conversations") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const first = positionals[0];
      const knownActions = new Set(["list", "show", "release", "clean", "delete"]);
      if (first && !knownActions.has(first)) {
        throw new ArgError(`Unknown conversations action "${first}". Use list, show, release, clean, or delete.`);
      }
      const action = first || "list";
      const rawIds = first ? positionals.slice(1) : [];
      if (action === "show" && rawIds.length > 1) {
        throw new ArgError("Provide exactly one full conversation UUID for conversations show.");
      }
      const res = await conversationsCommand({
        cwd,
        action,
        scope: flags.scope,
        session,
        id: action === "show" ? rawIds[0] : undefined,
        ids: action === "show" ? undefined : (rawIds.length ? rawIds : undefined),
        olderThan: flags["older-than"],
        all: flags.all ? true : undefined,
      }, { controlPlane: cp });
      out(res.text);
      return 0;
    }

    if (sub === "threads") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const first = positionals[0];
      if (!first || !["discover", "adopt", "history"].includes(first)) {
        throw new ArgError("Specify a threads action: discover, adopt, or history.");
      }
      const rest = positionals.slice(1);
      if (first === "history" && rest.length > 1) {
        throw new ArgError("Provide exactly one full thread UUID for threads history.");
      }
      const res = await threadsCommand({
        cwd,
        action: first,
        scope: flags.scope,
        records: flags.records === undefined ? undefined : parseSeconds(flags.records, "records", ""),
        threadIds: first === "adopt" ? rest : (first === "discover" && rest.length ? rest : undefined),
        force: flags.force ? true : undefined,
        threadId: first === "history" ? rest[0] : undefined,
        mode: flags.mode,
        startTurn: flags["start-turn"] === undefined ? undefined : parseSeconds(flags["start-turn"], "start-turn", ""),
        maxTurns: flags["max-turns"] === undefined ? undefined : parseSeconds(flags["max-turns"], "max-turns", ""),
        all: flags.all ? true : undefined,
        includeToolOutput: flags["include-tool-output"] ? true : undefined,
        dest: flags.dest,
        overwrite: flags.overwrite ? true : undefined,
        session,
      }, { controlPlane: cp });
      out(res.text);
      return 0;
    }

    if (sub === "jobs") {
      const { flags, positionals } = readAdminInput(sub, transport, tokens);
      const first = positionals[0];
      if (!first || !["clean", "delete"].includes(first)) {
        throw new ArgError('Specify a jobs action: clean or delete.');
      }
      const rawIds = positionals.slice(1);
      const res = await jobsCommand({
        cwd: transport.cwd ? cwd : null,
        action: first,
        scope: flags.scope,
        jobIds: rawIds.length ? rawIds : undefined,
        olderThan: flags["older-than"],
        all: flags.all ? true : undefined,
      });
      out(res.text);
      return 0;
    }

    if (sub === "setup") {
      const { flags } = readAdminInput(sub, transport, tokens);
      const res = await setupCommand({ probe: Boolean(flags.probe), doctor: Boolean(flags.doctor), session }, { controlPlane: cp });
      out(res.text);
      return res.ready ? 0 : 1;
    }

    throw new ArgError(`Unknown command: ${sub}`);
  } finally {
    await cp.close();
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    if (err instanceof ArgError || err instanceof UserError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`agy-codex error: ${err?.stack || err}\n`);
      process.exitCode = 1;
    }
  });
