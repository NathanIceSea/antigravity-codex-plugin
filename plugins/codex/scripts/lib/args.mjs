// Strict spec-driven argument parsing and validation, shared by the CLI companion
// and option normalization. Unknown options, conflicting levels, or missing values
// always fail loudly so a typo can never silently widen permissions.
import { REVIEW_TARGETS, parseCommitsSpec } from "./workspace.mjs";

export class ArgError extends Error {}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const JOB_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{16}$/;
const TRANSPORT_OPTIONS = new Set(["cwd", "input", "session"]);
const FLAG_RE = /^--([a-z][a-z0-9-]*)(?:=([\s\S]*))?$/;

export const LEVEL_FLAGS = ["read", "write", "auto"];
export const REVIEW_MODES = ["structured", "codex"];
export const MAX_TIMEOUT_SEC = 86400; // 24 hours (safely below Node's 2^31-1 ms timer limit)
const RUN_COMMON = {
  bool: ["detach", "sync"],
  value: ["model", "effort", "timeout", "web-search"],
  optional: ["resume"],
};
const RUN_FORKABLE = {
  ...RUN_COMMON,
  value: [...RUN_COMMON.value, "fork"],
};

export function isThreadId(token) {
  return typeof token === "string" && token.length === 36 && UUID_RE.test(token);
}

export function isJobId(token) {
  return typeof token === "string" && JOB_ID_RE.test(token);
}

/**
 * Accepted flags per subcommand. `levels` lists allowed access levels; `positionals`
 * caps bare positional args for admin commands.
 */
export const SPECS = {
  ask: { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, ...LEVEL_FLAGS], levels: LEVEL_FLAGS },
  plan: { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, ...LEVEL_FLAGS], levels: LEVEL_FLAGS },
  research: { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, ...LEVEL_FLAGS], levels: LEVEL_FLAGS },
  rescue: { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, ...LEVEL_FLAGS], levels: LEVEL_FLAGS },
  review: { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, "read", "dirty", "staged", "unstaged"], value: [...RUN_FORKABLE.value, "commits", "review-mode"], levels: ["read"] },
  "adversarial-review": { ...RUN_FORKABLE, bool: [...RUN_FORKABLE.bool, "read", "dirty", "staged", "unstaged"], value: [...RUN_FORKABLE.value, "commits"], levels: ["read"] },
  // transfer never resumes or forks an earlier Codex thread.
  transfer: { bool: ["read", "detach", "sync"], value: ["model", "effort", "timeout", "web-search", "source"], optional: [], levels: ["read"] },
  status: { bool: ["wait"], value: ["records", "state", "category", "thread-id", "scope", "timeout"], positionals: 1 },
  result: { bool: ["all"], value: ["mode", "start-line", "max-lines"], positionals: 1 },
  export: { bool: ["overwrite"], value: [], positionals: 2 },
  cancel: { bool: ["all", "force"], value: [], positionals: 1 },
  models: { bool: ["refresh"], value: [], positionals: 0 },
  model: { bool: [], value: ["effort"], positionals: Infinity },
  setup: { bool: ["probe", "doctor"], value: [], positionals: 0 },
  conversations: { bool: ["all"], value: ["scope", "older-than"], positionals: Infinity },
  threads: { bool: ["all", "force", "include-tool-output", "overwrite"], value: ["scope", "records", "mode", "start-turn", "max-turns", "dest"], positionals: Infinity },
  jobs: { bool: ["all"], value: ["scope", "older-than"], positionals: Infinity },
  "new-input": { bool: [], value: [], positionals: 0 },
  help: { bool: [], value: [], positionals: Infinity },
};

/** Split a string into shell-like tokens, honouring double and single quotes. */
export function tokenize(text) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let has = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"' && text[i + 1] === '"') { cur += '"'; i++; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (/\s/.test(ch)) {
      if (has || cur) { tokens.push(cur); cur = ""; has = false; }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) throw new ArgError("Unterminated quote in arguments.");
  if (has || cur) tokens.push(cur);
  return tokens;
}

function kindOf(spec, name) {
  if (spec.bool.includes(name)) return "bool";
  if (spec.value.includes(name)) return "value";
  if ((spec.optional || []).includes(name)) return "optional";
  return null;
}

/** Parse run options up to the literal prompt boundary, or parse admin options and positionals. */
export function parseWithSpec(tokens, spec, { readTransport = false, validate = true } = {}) {
  const flags = {};
  const positionals = [];
  const transport = {};
  let text = "";
  let hasPrompt = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (spec.levels && (t === "--prompt" || t.startsWith("--prompt="))) {
      if (t !== "--prompt") throw new ArgError("Use --prompt followed by text, without =.");
      hasPrompt = true;
      text = tokens.slice(i + 1).join(" ");
      if (validate && !text.trim()) throw new ArgError("--prompt needs request text.");
      break;
    }
    const m = FLAG_RE.exec(t);
    if (!m) {
      if (spec.levels) throw new ArgError("Put request text after the final --prompt option.");
      positionals.push(t);
      continue;
    }
    const [, name, inline] = m;
    const isTransport = readTransport && TRANSPORT_OPTIONS.has(name);
    const kind = isTransport ? "value" : kindOf(spec, name);
    const target = isTransport ? transport : flags;
    if (!kind) throw new ArgError(`Unknown option --${name}.`);
    if (Object.hasOwn(target, name)) throw new ArgError(`--${name} was given more than once.`);
    if (kind === "bool") {
      if (inline !== undefined) throw new ArgError(`--${name} takes no value.`);
      target[name] = true;
      continue;
    }
    const next = tokens[i + 1];
    if (kind === "optional" && inline === undefined && (next === undefined || next.startsWith("--"))) {
      target[name] = true;
      continue;
    }
    const value = inline ?? next;
    if (name === "fork" || name === "resume") {
      if (!isThreadId(value)) throw new ArgError(`--${name} expects a full UUID.`);
      target[name] = value.toLowerCase();
    } else {
      if (!value || (inline === undefined && value.startsWith("--"))) throw new ArgError(`--${name} needs a value.`);
      target[name] = value;
    }
    if (inline === undefined) i++;
  }
  const limit = spec.positionals ?? 0;
  if (positionals.length > limit) throw new ArgError(`Unexpected argument: ${positionals[limit]}`);
  if (validate) validateFlagCombinations(flags, spec);
  return { flags, positionals, transport, text, hasPrompt };
}

export function validateFlagCombinations(flags, spec) {
  if (spec?.levels) {
    const given = LEVEL_FLAGS.filter((l) => flags[l]);
    if (given.length > 1) throw new ArgError(`Choose one access level, not ${given.map((l) => `--${l}`).join(" and ")}.`);
    for (const l of given) {
      if (!spec.levels.includes(l)) throw new ArgError(`Access level --${l} is not allowed for this command.`);
    }
  }
  if (flags.detach && flags.sync) {
    throw new ArgError("Choose either --detach or --sync, not both.");
  }
  if (flags.resume && flags.fork) {
    throw new ArgError("Choose either --resume or --fork, not both.");
  }
  const givenTargets = ["dirty", "staged", "unstaged", "commits"].filter((t) =>
    t === "commits" ? flags.commits !== undefined : Boolean(flags[t]),
  );
  if (givenTargets.length > 1) {
    throw new ArgError(`Choose one review target, not ${givenTargets.map((t) => `--${t}`).join(" and ")}.`);
  }
  if (flags.target !== undefined) {
    if (typeof flags.target !== "string" || !REVIEW_TARGETS.includes(flags.target)) {
      throw new ArgError(`Unknown review target "${flags.target}". Use dirty, staged, unstaged, or commits.`);
    }
    if (flags.target === "commits" && (typeof flags.commits !== "string" || !flags.commits.trim())) {
      throw new ArgError('target="commits" requires commits.');
    }
    if (flags.target !== "commits" && flags.commits !== undefined) {
      throw new ArgError('commits applies only when target="commits".');
    }
  }
  if (flags["review-mode"] !== undefined && !REVIEW_MODES.includes(String(flags["review-mode"]))) {
    throw new ArgError(`Unknown --review-mode "${flags["review-mode"]}". Use structured or codex.`);
  }
  if (flags["web-search"] && !["live", "cached", "disabled"].includes(String(flags["web-search"]).toLowerCase())) {
    throw new ArgError(`Unknown --web-search mode "${flags["web-search"]}". Use live, cached, or disabled.`);
  }
  if (flags.overwrite && spec?.value?.includes("dest") && !flags.dest) {
    throw new ArgError("--overwrite requires --dest <path>.");
  }
}

/**
 * Single-source-of-truth validation for run-command flags shared by MCP (`prepareRun`)
 * and the CLI companion (`readRunInput`). Enforces per-kind flag allowlists, types,
 * and mutual-exclusion rules so neither entry point can accept conflicting or inapplicable options.
 */
export function validateRunFlags(kind, flags = {}, text = "") {
  const spec = SPECS[kind];
  if (!spec) throw new ArgError(`Unknown run kind: ${kind}`);
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) {
    throw new ArgError("Run flags must be an object.");
  }
  const isReviewKind = kind === "review" || kind === "adversarial-review";
  const allowedBool = new Set(spec.bool || []);
  const allowedVal = new Set(spec.value || []);
  const allowedOpt = new Set(spec.optional || []);
  if (isReviewKind) allowedVal.add("target");

  for (const [name, val] of Object.entries(flags)) {
    if (val === undefined) continue;
    if (allowedBool.has(name)) {
      if (typeof val !== "boolean") throw new ArgError(`Option --${name} must be a boolean.`);
    } else if (allowedVal.has(name)) {
      if (name === "timeout") {
        if (typeof val !== "number" && typeof val !== "string") throw new ArgError("--timeout must be an integer number of seconds.");
        const s = typeof val === "number" ? val : (/^\d+$/.test(val.trim()) ? Number(val.trim()) : NaN);
        if (!Number.isInteger(s) || s < 20 || s > MAX_TIMEOUT_SEC) {
          throw new ArgError(`--timeout must be an integer between 20 and ${MAX_TIMEOUT_SEC} seconds.`);
        }
      } else if (typeof val !== "string" || !val.trim()) {
        throw new ArgError(`Option --${name} requires a non-empty string value.`);
      } else if (name === "fork" && !isThreadId(val)) {
        throw new ArgError(`--fork expects a full UUID.`);
      }
    } else if (allowedOpt.has(name)) {
      if (typeof val !== "boolean" && (typeof val !== "string" || !val.trim())) {
        throw new ArgError(`Option --${name} must be a boolean or a full UUID.`);
      }
      if (typeof val === "string" && !isThreadId(val)) {
        throw new ArgError(`--${name} expects a full UUID.`);
      }
    } else {
      throw new ArgError(`Option --${name} is not allowed for ${kind}.`);
    }
  }
  validateFlagCombinations(flags, spec);

  if (isReviewKind) {
    const target = flags.target ?? (flags.commits !== undefined ? "commits" : flags.staged ? "staged" : flags.unstaged ? "unstaged" : "dirty");
    let commitsSpec = null;
    if (target === "commits") {
      try {
        commitsSpec = parseCommitsSpec(flags.commits);
      } catch (e) {
        throw new ArgError(e.message);
      }
    }
    const reviewMode = flags["review-mode"] ?? "structured";
    if (reviewMode === "codex") {
      if (String(text).trim() || flags.effort || flags.resume || flags.fork) {
        throw new ArgError("--review-mode codex requires a fresh review with no focus text, --effort, --resume, or --fork. Use --review-mode structured instead.");
      }
      if (target === "staged" || target === "unstaged") {
        throw new ArgError(`--review-mode codex does not support ${target} target. Use --review-mode structured.`);
      }
      if (target === "commits" && !(commitsSpec.mode === "single" || (commitsSpec.mode === "three-dot" && commitsSpec.rightIsHead))) {
        throw new ArgError("--review-mode codex supports only a single commit (<rev>) or a branch base (<ref>...HEAD / <ref>...). Use <ref>...HEAD for branch comparison or --review-mode structured for arbitrary ranges.");
      }
    }
  }
}

export function validateCancelArgs({ id, all, force }) {
  const hasId = id !== undefined && id !== null;
  const hasAll = all !== undefined;
  const hasForce = force !== undefined;
  if (hasAll && typeof all !== "boolean") {
    throw new ArgError("all must be a boolean.");
  }
  if (hasForce && typeof force !== "boolean") {
    throw new ArgError("force must be a boolean.");
  }
  if (hasId && hasAll) {
    throw new ArgError("--all cannot be combined with a job ID.");
  }
  if (hasId && !isJobId(String(id))) {
    throw new ArgError("Invalid jobId.");
  }
  if (hasForce && (!hasId || hasAll)) {
    throw new ArgError("--force requires one explicit job ID and cannot be combined with --all.");
  }
  if (!hasId && all !== true) {
    throw new ArgError("Specify a jobId or pass --all.");
  }
}

/**
 * Split a run command's raw text into leading `--flags` and verbatim trailing request text.
 */
export function splitInput(text, spec, { validate = true } = {}) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  let pos = 0;
  const flagTokens = [];
  const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
  const readToken = () => {
    let tok = "";
    let quote = null;
    while (pos < src.length) {
      const ch = src[pos];
      if (quote) {
        pos++;
        if (ch === quote) { quote = null; continue; }
        tok += ch;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '"' || ch === "'") { quote = ch; pos++; continue; }
      tok += ch;
      pos++;
    }
    if (quote) throw new ArgError("Unterminated quote in arguments.");
    return tok;
  };
  let body = "";
  let hasPrompt = false;
  for (;;) {
    skipWs();
    if (pos === src.length) break;
    if (src.startsWith("--prompt=", pos)) throw new ArgError("Use --prompt followed by text, without =.");
    if (/^--prompt(?:[ \t\r\n]|$)/.test(src.slice(pos))) {
      hasPrompt = true;
      pos += "--prompt".length;
      pos += src.startsWith("\r\n", pos) ? 2 : (pos < src.length ? 1 : 0);
      body = src.slice(pos);
      if (validate && !body.trim()) throw new ArgError("--prompt needs request text.");
      break;
    }
    if (!src.startsWith("--", pos)) throw new ArgError("Put request text after the final --prompt option.");
    const tok = readToken();
    const m = FLAG_RE.exec(tok);
    if (!m) throw new ArgError("Cannot read option " + JSON.stringify(tok) + ".");
    const kind = kindOf(spec, m[1]);
    if (!kind) throw new ArgError("Unknown option --" + m[1] + ".");
    flagTokens.push(tok);
    if (m[2] === undefined && kind !== "bool") {
      skipWs();
      if (pos < src.length && !src.startsWith("--", pos)) {
        try { flagTokens.push(readToken()); }
        catch (e) {
          if (kind === "optional") throw new ArgError(`--${m[1]} expects a full UUID.`);
          throw e;
        }
      }
    }
  }
  const { flags } = parseWithSpec(flagTokens, spec, { validate });
  return { flags, text: body, hasPrompt };
}

/** Read companion CLI argv without discarding run-option adjacency or inspecting the prompt body. */
export function parseArgv(argv) {
  const [sub, ...rest] = argv;
  const spec = SPECS[sub];
  if (spec?.levels) {
    const run = parseWithSpec(rest, spec, { readTransport: true, validate: false });
    return { sub, transport: run.transport, run };
  }
  const transport = {};
  const tokens = [];
  for (let i = 0; i < rest.length; i++) {
    const m = FLAG_RE.exec(rest[i]);
    if (m && TRANSPORT_OPTIONS.has(m[1])) {
      const v = m[2] !== undefined ? m[2] : rest[i + 1];
      if (!v || (m[2] === undefined && v.startsWith("--"))) throw new ArgError("--" + m[1] + " needs a value.");
      if (m[2] === undefined) i++;
      transport[m[1]] = v;
    } else {
      tokens.push(rest[i]);
    }
  }
  return { sub, transport, tokens };
}

/** Parse "7d", "12h", "30m", "2w" into milliseconds; null when invalid. */
export function parseDuration(s) {
  const m = /^(\d+)\s*([smhdw])$/i.exec(String(s ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7, w: 6.048e8 }[m[2].toLowerCase()];
  return n * unit;
}

/** Strictly positive whole number (seconds or line count), or ArgError. */
export function parseSeconds(s, name = "timeout", unit = " of seconds") {
  if (!/^\d+$/.test(String(s ?? "").trim())) throw new ArgError(`--${name} must be a whole number${unit}.`);
  const n = Number(s);
  if (n <= 0) throw new ArgError(`--${name} must be greater than zero.`);
  return n;
}
