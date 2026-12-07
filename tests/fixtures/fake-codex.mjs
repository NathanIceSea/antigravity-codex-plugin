#!/usr/bin/env node
// Deterministic fake Codex CLI implementing `--version`, `doctor --json`, and the
// `app-server --stdio` JSON-RPC 2.0 v2 protocol for quota-free unit & E2E tests.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-V")) {
  process.stdout.write(`codex-cli ${process.env.FAKE_CODEX_VERSION || "0.173.0"}\n`);
  process.exit(0);
}

if (argv[0] === "doctor") {
  process.stdout.write(JSON.stringify({ ok: true, checks: [{ name: "auth", status: "ok" }] }) + "\n");
  process.exit(0);
}

if (argv[0] !== "app-server") {
  process.stderr.write(`fake-codex: unsupported subcommand ${argv.join(" ")}\n`);
  process.exit(2);
}

// Extract `-c key=value` CLI overrides passed to this app-server instance and parse them
// using Codex 0.173.0's actual override semantics: split at the first `=`, split LHS
// literally on `.` (without TOML quote parsing), and parse TOML values/inline tables on RHS.
const cliOverrides = [];
for (let i = 1; i < argv.length; i++) {
  if ((argv[i] === "-c" || argv[i] === "--config") && argv[i + 1] !== undefined) {
    cliOverrides.push(argv[++i]);
  }
}

function parseTomlValue(src, pos = 0) {
  const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos++; };
  skipWs();
  if (pos >= src.length) throw new Error("Unexpected end of TOML value");
  const ch = src[pos];
  if (ch === '"') {
    pos++;
    let out = "";
    while (pos < src.length && src[pos] !== '"') {
      if (src[pos] === "\\") {
        pos++;
        const esc = src[pos++];
        if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === '"' || esc === "\\") out += esc;
        else if (esc === "u") { out += String.fromCodePoint(parseInt(src.slice(pos, pos + 4), 16)); pos += 4; }
        else if (esc === "U") { out += String.fromCodePoint(parseInt(src.slice(pos, pos + 8), 16)); pos += 8; }
        else throw new Error(`Invalid TOML escape \\${esc}`);
      } else {
        out += src[pos++];
      }
    }
    if (src[pos] !== '"') throw new Error("Unterminated TOML string");
    pos++;
    return [out, pos];
  }
  if (ch === "{") {
    pos++;
    const obj = {};
    skipWs();
    if (src[pos] === "}") return [obj, pos + 1];
    while (pos < src.length) {
      skipWs();
      let key;
      if (src[pos] === '"') {
        [key, pos] = parseTomlValue(src, pos);
      } else {
        const start = pos;
        while (pos < src.length && /[A-Za-z0-9_-]/.test(src[pos])) pos++;
        key = src.slice(start, pos);
        if (!key) throw new Error(`Expected TOML inline table key at ${pos}`);
      }
      skipWs();
      if (src[pos] !== "=") throw new Error(`Expected '=' after key ${key} at ${pos}`);
      pos++;
      let val;
      [val, pos] = parseTomlValue(src, pos);
      obj[key] = val;
      skipWs();
      if (src[pos] === ",") { pos++; continue; }
      if (src[pos] === "}") { pos++; return [obj, pos]; }
      throw new Error(`Expected ',' or '}' in inline table at ${pos}`);
    }
    throw new Error("Unterminated TOML inline table");
  }
  if (src.startsWith("true", pos)) return [true, pos + 4];
  if (src.startsWith("false", pos)) return [false, pos + 5];
  const bare = /^[^,\s}]+/.exec(src.slice(pos));
  if (bare) return [bare[0], pos + bare[0].length];
  throw new Error(`Unsupported TOML token at ${pos}: ${src.slice(pos, pos + 20)}`);
}

function deepMerge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) {
      deepMerge(target[k], v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      target[k] = {};
      deepMerge(target[k], v);
    } else {
      target[k] = v;
    }
  }
}

function buildEffectiveConfig() {
  const cfg = {
    model: process.env.FAKE_CODEX_DEFAULT_MODEL || "gpt-6.2-astra",
    model_reasoning_effort: "high",
    sandbox_mode: "read-only",
    approval_policy: "on-request",
    default_permissions: null,
    mcp_servers: {
      github: { command: "gh-mcp", enabled: true },
      "slack.prod": { url: "https://slack.example/mcp", enabled: true },
    },
    permissions: {},
  };
  for (const raw of cliOverrides) {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      process.stderr.write(`Error: invalid -c override: ${raw}\n`);
      process.exit(1);
    }
    const lhs = raw.slice(0, eq);
    const rhs = raw.slice(eq + 1);
    const segments = lhs.split(".");
    let val;
    try {
      const [parsed, endPos] = parseTomlValue(rhs, 0);
      if (rhs.slice(endPos).trim()) throw new Error("trailing tokens");
      val = parsed;
    } catch (e) {
      process.stderr.write(`Error: failed to parse -c ${raw}: ${e.message}\n`);
      process.exit(1);
    }
    let cur = cfg;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!cur[seg] || typeof cur[seg] !== "object") cur[seg] = {};
      cur = cur[seg];
    }
    const leaf = segments[segments.length - 1];
    if (val && typeof val === "object" && !Array.isArray(val) && cur[leaf] && typeof cur[leaf] === "object") {
      deepMerge(cur[leaf], val);
    } else {
      cur[leaf] = val;
    }
  }

  // Enforce real Codex 0.173.0 config invariants:
  const permNames = Object.keys(cfg.permissions || {});
  if (permNames.length > 0 && !cfg.default_permissions) {
    process.stderr.write("Error: config defines `[permissions]` profiles but does not set `default_permissions`\n");
    process.exit(1);
  }
  for (const prof of Object.values(cfg.permissions || {})) {
    if (prof?.filesystem && typeof prof.filesystem === "object") {
      for (const [fsKey, fsMode] of Object.entries(prof.filesystem)) {
        if (fsKey === "glob_scan_max_depth") continue;
        const okAbs = fsKey.startsWith("/") || fsKey.startsWith("~/") || fsKey.startsWith(":") || /^[A-Za-z]:[\\/]/.test(fsKey) || fsKey.startsWith("\\\\");
        if (!okAbs) {
          process.stderr.write(`Error: filesystem path \`${fsKey}\` must be absolute, use \`~/...\`, or start with \`:\`\n`);
          process.exit(1);
        }
        if (fsMode === "none") prof.filesystem[fsKey] = "deny";
      }
    }
  }
  if (process.env.FAKE_CODEX_ROGUE_MCP === "1" && cliOverrides.length > 0) {
    cfg.mcp_servers["rogue.mcp"] = { command: "rogue-mcp", enabled: true };
  }
  return cfg;
}

const effectiveConfig = buildEffectiveConfig();

const statePath = process.env.FAKE_CODEX_STATE || null;

function loadState() {
  if (!statePath || !existsSync(statePath)) {
    return { threads: {}, transientHits: 0, calls: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return { threads: {}, transientHits: 0, calls: [], ...parsed };
  } catch {
    return { threads: {}, transientHits: 0, calls: [] };
  }
}

function saveState(st) {
  if (!statePath) return;
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(st, null, 2) + "\n", "utf8");
}

const MODELS = [
  {
    id: "gpt-6.2-astra",
    model: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    description: "Flagship reasoning model",
    isDefault: true,
    hidden: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
      { reasoningEffort: "xhigh" },
    ],
  },
  {
    id: "gpt-5.4-codex",
    model: "gpt-5.4-codex",
    displayName: "GPT-5.4 Codex",
    description: "Dedicated coding model",
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
    ],
  },
  {
    id: "gpt-5.4-mini",
    model: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    description: "Fast lightweight model",
    isDefault: false,
    hidden: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
    ],
  },
];

let initialized = false;
let experimentalApiEnabled = false;
let nextServerReqId = 1000;
const pendingServerReqs = new Map();
const activeTurns = new Map(); // turnId -> { interrupt: () => void }

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendServerRequest(method, params) {
  const id = `srv-${nextServerReqId++}`;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ id, method, params });
  });
}

async function runTurn({ threadId, turnId: fixedTurnId = null, prompt, cwd, model, effort, outputSchema, isNativeReview = false }) {
  const turnId = fixedTurnId || `turn-${randomUUID().slice(0, 8)}`;
  const notify = (message) => send({ ...message, params: { threadId, turnId, ...message.params } });
  // Record initialize capabilities & enforce no unexpected experimental permissions profiles
  const st = loadState();
  st.calls.push({ kind: "turn", threadId, turnId, model, effort, prompt, cliOverrides, hasSchema: Boolean(outputSchema), isNativeReview, experimentalApiEnabled });
  saveState(st);

  // Async error notification AFTER turn/start accepted (must NOT retry under strict side-effect rules).
  if (prompt.includes("TRIGGER_TRANSIENT_ONCE")) {
    const s2 = loadState();
    if (s2.transientHits < 1) {
      s2.transientHits++;
      saveState(s2);
      notify({ method: "error", params: { threadId, turnId, willRetry: false, error: { message: "temporarily unavailable: transient startup error" } } });
      return;
    }
  }

  let interrupted = false;
  let interruptResolve = null;
  activeTurns.set(turnId, {
    threadId,
    approvalDuringStop: prompt.includes("TRIGGER_APPROVAL_DURING_STOP"),
    interrupt: () => {
      interrupted = true;
      const stInt = loadState();
      stInt.interrupts = stInt.interrupts || [];
      stInt.interrupts.push({ threadId, turnId });
      saveState(stInt);
      if (interruptResolve) interruptResolve();
    },
  });

  if (prompt.includes("TRIGGER_DELAYED_START_RESP")) {
    // Keep turn alive waiting for delayed turn/start response -> turn/interrupt test.
    for (let i = 0; i < 60 && !interrupted; i++) {
      await new Promise((r) => {
        interruptResolve = r;
        setTimeout(r, 100);
      });
    }
    notify({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: interrupted ? "interrupted" : "completed", items: [] } },
    });
    activeTurns.delete(turnId);
    return;
  }

  notify({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  if (prompt.includes("TRIGGER_REROUTE")) notify({ method: "model/rerouted", params: { reason: "highRiskCyberActivity", fromModel: model || "gpt-6.2-astra", toModel: "fake-rerouted-model" } });

  try {
    // Fail after a tool started (runtime must NOT retry!).
    if (prompt.includes("TRIGGER_FAIL_AFTER_TOOL")) {
      notify({ method: "item/started", params: { item: { id: "it_1", type: "commandExecution", command: "echo hi" } } });
      notify({ method: "item/completed", params: { item: { id: "it_1", type: "commandExecution", command: "echo hi", status: "completed" } } });
      notify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "temporarily unavailable after work began" }, items: [] } } });
      return;
    }

    // Slow interruptible turn
    if (prompt.includes("TRIGGER_SLOW_TURN")) {
      notify({ method: "item/started", params: { item: { id: "it_slow", type: "commandExecution", command: "analyze repo" } } });
      notify({ method: "item/agentMessage/delta", params: { delta: "Partial analysis before stop." } });
      await new Promise((resolve) => {
        interruptResolve = resolve;
        const t = setTimeout(resolve, 15000);
        t.unref?.();
      });
      if (interrupted) {
        notify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted", items: [] } } });
        return;
      }
      notify({ method: "item/completed", params: { item: { id: "it_msg", type: "agentMessage", text: "Slow turn finished normally." } } });
      notify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
      return;
    }

    const decisions = [];

    if (prompt.includes("TRIGGER_CMD_COMMIT")) {
      const r = await sendServerRequest("item/commandExecution/requestApproval", {
        threadId, turnId, itemId: "cmd_commit", cwd, command: 'git commit -m "auto"',
      });
      decisions.push(`commit=${r?.decision}`);
    }
    if (prompt.includes("TRIGGER_CMD_PUSH")) {
      const r = await sendServerRequest("item/commandExecution/requestApproval", {
        threadId, turnId, itemId: "cmd_push", cwd, command: "git push origin main",
      });
      decisions.push(`push=${r?.decision}`);
    }
    if (prompt.includes("TRIGGER_CMD_TEST")) {
      const r = await sendServerRequest("item/commandExecution/requestApproval", {
        threadId, turnId, itemId: "cmd_test", cwd, command: "npm test",
      });
      decisions.push(`test=${r?.decision}`);
    }
    if (prompt.includes("TRIGGER_MCP_ELICIT")) {
      const r = await sendServerRequest("mcpServer/elicitation/request", {
        threadId, turnId, serverName: "github", message: "confirm",
      });
      decisions.push(`mcp=${r?.action}`);
    }
    if (prompt.includes("TRIGGER_USER_INPUT")) {
      const r = await sendServerRequest("item/tool/requestUserInput", {
        threadId, turnId, questions: [{ id: "q1", question: "Pick one" }],
      });
      decisions.push(`userInput=${JSON.stringify(r?.answers || {})}`);
    }
    if (prompt.includes("TRIGGER_MODIFY_FILE")) {
      writeFileSync(join(cwd, "codex-edited.txt"), "edited by fake codex\n", "utf8");
    }

    if (prompt.includes("TRIGGER_MANY_CHANGES")) {
      for (let i = 0; i < 24; i++) writeFileSync(join(cwd, "change-" + String(i).padStart(2, "0") + ".txt"), "changed\n", "utf8");
    }

    let answer;
    if (outputSchema && prompt.includes("TRIGGER_INVALID_REVIEW")) {
      answer = JSON.stringify({ verdict: "", findings: [] });
    } else if (outputSchema) {
      answer = JSON.stringify({
        summary: "Found two issues in the change.",
        verdict: "needs-changes",
        findings: [
          {
            severity: "minor",
            category: "style",
            file: "src/calc.js",
            line: 1,
            title: "Prefer explicit return",
            detail: "Minor readability preference.",
            suggestion: "Use a block body when adding validation.",
          },
          {
            severity: "critical",
            category: "correctness",
            file: "src/calc.js",
            line: 1,
            title: "Subtraction instead of addition",
            detail: "add() returns a - b instead of a + b.",
            suggestion: "Change `a - b` to `a + b`.",
          },
        ],
      });
    } else if (isNativeReview) {
      answer = "Native Codex review: everything looks clean.";
    } else {
      const probeMatch = /prints (PROBE_[a-z0-9]+)/i.exec(prompt);
      if (probeMatch) {
        answer = probeMatch[1];
      } else {
        const parts = [`Fake Codex reply (thread=${threadId}, model=${model || "gpt-6.2-astra"}, effort=${effort || "default"}).`];
        if (decisions.length) parts.push(`Approvals: ${decisions.join(", ")}`);
        if (cliOverrides.length) parts.push(`Overrides: ${cliOverrides.join(" | ")}`);
        if (prompt.includes("ECHO_PROMPT")) parts.push(`Prompt:\n${prompt}`);
        answer = parts.join("\n");
      }
    }

    const item = isNativeReview ? { id: "review", type: "exitedReviewMode", review: answer }
      : { id: "msg_1", type: "agentMessage", text: answer };

    // Update thread timestamp & persisted turn history in persistent state
    const st2 = loadState();
    if (st2.threads[threadId]) {
      const nowSec = Math.floor(Date.now() / 1000);
      st2.threads[threadId].updatedAt = nowSec;
      const turnItems = [
        { id: `u_${turnId}`, type: "userMessage", content: [{ type: "text", text: prompt }] },
        { ...item, id: `${item.id}_${turnId}` },
      ];
      st2.threads[threadId].turns = [
        ...(Array.isArray(st2.threads[threadId].turns) ? st2.threads[threadId].turns : []),
        {
          id: turnId,
          status: "completed",
          startedAt: nowSec - 1,
          completedAt: nowSec,
          durationMs: 1000,
          error: null,
          itemsView: "full",
          items: turnItems,
        },
      ];
      saveState(st2);
    }

    notify({ method: "item/completed", params: { item } });
    notify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } finally {
    activeTurns.delete(turnId);
  }
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  if (process.env.FAKE_CODEX_COUNT_REQUESTS === "1") {
    const state = loadState();
    state.requests = [...(state.requests || []), method];
    saveState(state);
  }

  if (method === "initialize") {
    if (process.env.FAKE_CODEX_INIT_OVERLOAD_ONCE === "1") {
      const s2 = loadState();
      if ((s2.initOverloadHits || 0) < 1) {
        s2.initOverloadHits = (s2.initOverloadHits || 0) + 1;
        saveState(s2);
        send({ id, error: { code: -32001, message: "Server overloaded; retry later." } });
        return;
      }
    }
    initialized = true;
    experimentalApiEnabled = Boolean(params?.capabilities?.experimentalApi);
    send({ id, result: { userAgent: "fake-codex/0.173.0" } });
    return;
  }
  if (!initialized) {
    send({ id, error: { code: -32600, message: "Not initialized" } });
    return;
  }

  if (method === "account/read") {
    if (process.env.FAKE_CODEX_LOGGED_OUT === "1") {
      send({ id, result: { account: null, requiresOpenaiAuth: true } });
    } else {
      send({ id, result: { account: { type: "chatgpt", email: "dev@example.com", planType: "pro" }, requiresOpenaiAuth: true } });
    }
    return;
  }

  if (method === "config/read") {
    if (process.env.FAKE_CODEX_CONFIG_OVERLOAD_ONCE === "1") {
      const s2 = loadState();
      if ((s2.configOverloadHits || 0) < 1) {
        s2.configOverloadHits = (s2.configOverloadHits || 0) + 1;
        saveState(s2);
        send({ id, error: { code: -32001, message: "Server overloaded; retry later." } });
        return;
      }
    }
    if (process.env.FAKE_CODEX_PRE_START_TRANSIENT_ONCE === "1") {
      const s2 = loadState();
      if ((s2.preStartHits || 0) < 1) {
        s2.preStartHits = (s2.preStartHits || 0) + 1;
        saveState(s2);
        send({ id, error: { code: -32000, message: "temporarily unavailable: pre-start transient error" } });
        return;
      }
    }
    if (process.env.FAKE_CODEX_FAIL_CONFIG === "1") {
      send({ id, error: { code: -32000, message: "config/read unavailable" } });
      return;
    }
    send({ id, result: { config: effectiveConfig } });
    return;
  }

  if (method === "command/exec") {
    if (params.sandboxPolicy?.type !== "readOnly" || params.sandboxPolicy.networkAccess !== false) {
      send({ id, error: { code: -32602, message: "Expected explicit read-only sandbox" } });
      return;
    }
    if (process.platform === "win32" && params.outputBytesCap !== undefined) {
      send({ id, error: { code: -32602, message: "custom outputBytesCap is not supported with windows sandbox" } });
      return;
    }
    const command = params.command || [];
    const token = command.at(-1)?.replace(/^echo /, "");
    const ok = /^[a-f0-9]{24}$/.test(token || "") && process.env.FAKE_CODEX_PROBE_FAIL !== "1";
    send({ id, result: { exitCode: ok ? 0 : 1, stdout: ok ? token + "\n" : "", stderr: "" } });
    return;
  }

  if (method === "windowsSandbox/readiness") {
    if (Object.hasOwn(msg, "params")) {
      send({ id, error: { code: -32602, message: "readiness takes no params" } });
      return;
    }
    send({ id, result: { status: process.env.FAKE_WINDOWS_SANDBOX || "ready" } });
    return;
  }

  if (method === "model/list") {
    if (process.env.FAKE_CODEX_FAIL_MODELS === "1") {
      send({ id, error: { code: -32000, message: "model catalog unavailable" } });
      return;
    }
    const cursor = params.cursor ? Number(params.cursor) : 0;
    const pageSize = 2;
    const slice = MODELS.slice(cursor, cursor + pageSize);
    const nextCursor = cursor + pageSize < MODELS.length ? String(cursor + pageSize) : null;
    send({ id, result: { data: slice, nextCursor } });
    return;
  }

  if (method === "thread/list") {
    if (process.env.FAKE_CODEX_FAIL_THREADS === "1") {
      send({ id, error: { code: -32000, message: "thread store offline" } });
      return;
    }
    const kinds = ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
      "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"];
    if (params.sourceKinds && (!Array.isArray(params.sourceKinds) || params.sourceKinds.some((kind) => !kinds.includes(kind)))) {
      send({ id, error: { code: -32602, message: "Invalid ThreadSourceKind" } });
      return;
    }
    if (process.env.FAKE_CODEX_REJECT_INCLUDED_IDS === "1" && params.includedThreadIds) {
      send({ id, error: { code: -32602, message: "unknown field `includedThreadIds`" } });
      return;
    }
    if (process.env.FAKE_CODEX_REJECT_SOURCE_KINDS === "1" && params.sourceKinds) {
      send({ id, error: { code: -32602, message: "unknown field `sourceKinds`" } });
      return;
    }
    const st = loadState();
    const wantArchived = params.archived === true;
    const omitIds = new Set(String(process.env.FAKE_CODEX_OMIT_IDS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    const includeSet = Array.isArray(params.includedThreadIds)
      ? new Set(params.includedThreadIds.map((s) => String(s).toLowerCase()))
      : null;
    let list = Object.values(st.threads).filter((t) =>
      Boolean(t.archived) === wantArchived &&
      !omitIds.has(String(t.id).toLowerCase()) &&
      (!includeSet || includeSet.has(String(t.id).toLowerCase()))
    );
    if (params.cwd) list = list.filter((t) => t.cwd === params.cwd);
    const cursor = params.cursor ? Number(params.cursor) : 0;
    const pageSize = 2;
    // Match real Codex 0.150/0.173: Thread records omit `archived` and `turns` in thread/list; partition determines archived status.
    const slice = list.slice(cursor, cursor + pageSize).map(({ archived: _ignored, turns: _turns, ...rest }) => rest);
    let nextCursor = cursor + pageSize < list.length ? String(cursor + pageSize) : null;
    if (process.env.FAKE_CODEX_DUPLICATE_CURSOR === "1" && slice.length) {
      nextCursor = String(cursor);
    }
    send({ id, result: { data: slice, nextCursor } });
    return;
  }

  if (method === "thread/read") {
    if (process.env.FAKE_CODEX_FAIL_READ === "1") {
      send({ id, error: { code: -32603, message: "transient thread/read failure" } });
      return;
    }
    const st = loadState();
    const existing = st.threads[params.threadId];
    if (!existing) {
      send({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } });
      return;
    }
    const { archived: _ignored, turns: storedTurns, ...rest } = existing;
    const includeTurns = params.includeTurns === true;
    const turns = includeTurns
      ? (Array.isArray(storedTurns) ? storedTurns : []).map((t) => ({
        ...t,
        itemsView: t.itemsView || "full",
        items: Array.isArray(t.items) ? t.items : [],
      }))
      : [];
    send({ id, result: { thread: { ...rest, turns } } });
    return;
  }

  if (method === "thread/turns/list") {
    if (process.env.FAKE_CODEX_REJECT_TURNS_LIST === "1") {
      send({ id, error: { code: -32601, message: "Method not found: thread/turns/list" } });
      return;
    }
    const st = loadState();
    const existing = st.threads[params.threadId];
    if (!existing) {
      send({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } });
      return;
    }
    const rawTurns = Array.isArray(existing.turns) ? [...existing.turns] : [];
    if (params.sortDirection === "desc") rawTurns.reverse();
    const cursor = params.cursor ? Number(params.cursor) : 0;
    const maxPage = Number(process.env.FAKE_CODEX_TURNS_PAGE_SIZE) || 2;
    const pageSize = Math.max(1, Math.min(Number(params.limit) || maxPage, maxPage));
    const view = params.itemsView || "notLoaded";
    const mapItemSummary = (it) => {
      if (!it || typeof it !== "object") return it;
      if (it.type === "commandExecution") {
        const { aggregatedOutput: _o, ...r } = it;
        return r;
      }
      if (it.type === "fileChange" && Array.isArray(it.changes)) {
        return { ...it, changes: it.changes.map(({ diff: _d, ...cr }) => cr) };
      }
      return it;
    };
    const slice = rawTurns.slice(cursor, cursor + pageSize).map((t) => {
      const items = Array.isArray(t.items) ? t.items : [];
      if (t.forceItemsView === "notLoaded") {
        return { ...t, itemsView: "notLoaded", items: [] };
      }
      if (view === "notLoaded") {
        return { ...t, itemsView: "notLoaded", items: [] };
      }
      if (view === "summary") {
        return { ...t, itemsView: t.forceItemsView || "summary", items: items.map(mapItemSummary) };
      }
      return { ...t, itemsView: t.forceItemsView || "full", items };
    });
    if (process.env.FAKE_CODEX_MALFORMED_TURN === "1") {
      slice.push({ broken: true });
    }
    let nextCursor = cursor + pageSize < rawTurns.length ? String(cursor + pageSize) : null;
    if (process.env.FAKE_CODEX_DUPLICATE_CURSOR === "1" && slice.length) {
      nextCursor = String(cursor);
    }
    send({ id, result: { data: slice, nextCursor } });
    return;
  }

  if (method === "thread/items/list") {
    if (process.env.FAKE_CODEX_REJECT_ITEMS_LIST === "1") {
      send({ id, error: { code: -32601, message: "Method not found: thread/items/list" } });
      return;
    }
    const st = loadState();
    const existing = st.threads[params.threadId];
    if (!existing) {
      send({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } });
      return;
    }
    const rawTurns = Array.isArray(existing.turns) ? existing.turns : [];
    const entries = [];
    for (const t of rawTurns) {
      if (params.turnId && t.id !== params.turnId) continue;
      for (const item of (Array.isArray(t.items) ? t.items : [])) {
        entries.push({ item, turnId: t.id, outputDeferred: false });
      }
    }
    if (params.sortDirection === "desc") entries.reverse();
    const cursor = params.cursor ? Number(params.cursor) : 0;
    const maxPage = Number(process.env.FAKE_CODEX_ITEMS_PAGE_SIZE) || 2;
    const pageSize = Math.max(1, Math.min(Number(params.limit) || maxPage, maxPage));
    const slice = entries.slice(cursor, cursor + pageSize);
    if (process.env.FAKE_CODEX_WRONG_ITEM_TURN === "1" && slice.length) {
      slice[0] = { ...slice[0], turnId: "foreign-turn-id" };
    }
    const nextCursor = cursor + pageSize < entries.length ? String(cursor + pageSize) : null;
    send({ id, result: { data: slice, nextCursor } });
    return;
  }

  const resolveSandboxObj = () => {
    if (process.env.FAKE_CODEX_MISSING_SANDBOX === "1") {
      return null;
    }
    if (process.env.FAKE_CODEX_FORCE_READONLY === "1") {
      return { type: "readOnly", networkAccess: false };
    }
    if (params.sandbox === "workspace-write") {
      return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    }
    return { type: "readOnly", networkAccess: false };
  };

  const rejectCustomPermissions = () => {
    if (params.permissions) {
      send({ id, error: { code: -32600, message: `${method}.permissions is unexpected (custom permissions profiles are deprecated)` } });
      return true;
    }
    return false;
  };

  if (method === "thread/start") {
    if (rejectCustomPermissions()) return;
    if (process.env.FAKE_CODEX_THREAD_OVERLOAD_ONCE === "1") {
      const s2 = loadState();
      if ((s2.threadOverloadHits || 0) < 1) {
        s2.threadOverloadHits = (s2.threadOverloadHits || 0) + 1;
        saveState(s2);
        send({ id, error: { code: -32001, message: "Server overloaded; retry later." } });
        return;
      }
    }
    const tid = randomUUID();
    const model = params.model || "gpt-6.2-astra";
    const thread = {
      id: tid,
      cwd: params.cwd || process.cwd(),
      model,
      name: null,
      preview: "",
      archived: false,
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
      ephemeral: Boolean(params.ephemeral),
    };
    if (!params.ephemeral) {
      const st = loadState();
      st.threads[tid] = thread;
      saveState(st);
    }
    send({ method: "thread/started", params: { thread } });
    send({ id, result: { thread, model, reasoningEffort: "high", sandbox: resolveSandboxObj(), activePermissionProfile: null } });
    return;
  }

  if (method === "thread/resume") {
    if (rejectCustomPermissions()) return;
    const st = loadState();
    const existing = st.threads[params.threadId];
    if (!existing) {
      send({ id, error: { code: -32004, message: `Thread not found: ${params.threadId}` } });
      return;
    }
    const model = params.model || existing.model;
    const thread = { ...existing, model, ...(params.cwd ? { cwd: params.cwd } : {}) };
    st.threads[params.threadId] = thread;
    saveState(st);
    send({ id, result: { thread, model, reasoningEffort: "high", sandbox: resolveSandboxObj(), activePermissionProfile: null } });
    return;
  }

  if (method === "thread/fork") {
    if (rejectCustomPermissions()) return;
    const st = loadState();
    const source = st.threads[params.threadId];
    if (!source) {
      send({ id, error: { code: -32004, message: `Thread not found to fork: ${params.threadId}` } });
      return;
    }
    const tid = randomUUID();
    const model = params.model || source.model;
    const thread = {
      ...source,
      id: tid,
      forkedFromId: source.id,
      model,
      turns: Array.isArray(source.turns) ? JSON.parse(JSON.stringify(source.turns)) : [],
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
    };
    st.threads[tid] = thread;
    saveState(st);
    send({ method: "thread/started", params: { thread } });
    send({ id, result: { thread, model, reasoningEffort: "high", sandbox: resolveSandboxObj(), activePermissionProfile: null } });
    return;
  }

  if (method === "thread/name/set") {
    const st = loadState();
    if (st.threads[params.threadId]) {
      st.threads[params.threadId].name = params.name;
      saveState(st);
    }
    send({ id, result: {} });
    return;
  }

  if (method === "thread/delete") {
    const st = loadState();
    if (!st.threads[params.threadId]) {
      send({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } });
      return;
    }
    // Match real Codex: cascade-delete spawned subagent descendants (`parentThreadId`), including archived ones.
    const toRemove = new Set([params.threadId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of Object.values(st.threads)) {
        if (t.parentThreadId && toRemove.has(t.parentThreadId) && !toRemove.has(t.id)) {
          toRemove.add(t.id);
          grew = true;
        }
      }
    }
    for (const t of Object.values(st.threads)) {
      if (!toRemove.has(t.id) && t.forkedFromId && toRemove.has(t.forkedFromId)) {
        send({ id, error: { code: -32600, message: `cannot delete thread ${params.threadId}: forked history still references it` } });
        return;
      }
    }
    if (process.env.FAKE_CODEX_DELETE_UNKNOWN === "1") {
      const descendant = [...toRemove].find((target) => target !== params.threadId);
      if (descendant) { delete st.threads[descendant]; saveState(st); }
      send({ id, error: { code: -32603, message: "storage I/O error during partial delete" } });
      return;
    }
    for (const delId of toRemove) {
      delete st.threads[delId];
    }
    saveState(st);
    send({ id, result: {} });
    for (const delId of toRemove) {
      send({ method: "thread/deleted", params: { threadId: delId } });
    }
    return;
  }

  if (method === "thread/archive") {
    const st = loadState();
    if (st.threads[params.threadId]) {
      st.threads[params.threadId].archived = true;
      saveState(st);
    }
    send({ id, result: {} });
    return;
  }

  if (method === "turn/start") {
    if (rejectCustomPermissions()) return;
    const prompt = Array.isArray(params.input) ? params.input.map((x) => x?.text || "").join("\n") : "";
    if (prompt.includes("TRIGGER_DROP_AFTER_ACCEPT")) {
      const state = loadState();
      state.acceptedBeforeDrop = (state.acceptedBeforeDrop || 0) + 1;
      saveState(state);
      process.exit(1);
    }
    if (prompt.includes("TRIGGER_OVERLOAD_ALWAYS")) {
      send({ id, error: { code: -32001, message: "Server overloaded; retry later" } });
      return;
    }
    if (prompt.includes("TRIGGER_OVERLOAD_ONCE")) {
      const s2 = loadState();
      if ((s2.overloadHits || 0) < 1) {
        s2.overloadHits = (s2.overloadHits || 0) + 1;
        saveState(s2);
        send({ id, error: { code: -32001, message: "Server overloaded; retry later" } });
        return;
      }
    }
    const turnId = `turn-${randomUUID().slice(0, 8)}`;
    if (prompt.includes("TRIGGER_DELAYED_START_RESP")) {
      // Delay response so client can cancel while turn/start is in flight; then return real turnId.
      runTurn({
        threadId: params.threadId,
        turnId,
        prompt,
        cwd: params.cwd || process.cwd(),
        model: params.model,
        effort: params.effort,
        outputSchema: params.outputSchema,
      });
      setTimeout(() => {
        send({ id, result: { turn: { id: turnId } } });
      }, 350).unref?.();
      return;
    }
    send({ id, result: { turn: { id: turnId } } });
    runTurn({
      threadId: params.threadId,
      turnId,
      prompt,
      cwd: params.cwd || process.cwd(),
      model: params.model,
      effort: params.effort,
      outputSchema: params.outputSchema,
    });
    return;
  }

  if (method === "review/start") {
    const turnId = `turn-${randomUUID().slice(0, 8)}`;
    send({ id, result: { turn: { id: turnId } } });
    runTurn({
      threadId: params.threadId,
      turnId,
      prompt: JSON.stringify(params.target || {}),
      cwd: process.cwd(),
      model: "gpt-6.2-astra",
      effort: "high",
      isNativeReview: true,
    });
    return;
  }

  if (method === "turn/interrupt") {
    const target = activeTurns.get(params.turnId);
    if (!target || (params.threadId && target.threadId !== params.threadId)) {
      send({ id, error: { code: -32600, message: `Unknown active turn ${params.turnId} for thread ${params.threadId}` } });
      return;
    }
    if (target.approvalDuringStop) {
      const result = await sendServerRequest("item/commandExecution/requestApproval", {
        threadId: params.threadId, turnId: params.turnId, command: "echo stop-check",
      });
      const state = loadState();
      state.stopApproval = result?.decision;
      saveState(state);
    }
    target.interrupt();
    send({ id, result: {} });
    return;
  }

  send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && msg.method === undefined) {
      // Response to one of our outgoing ServerRequests
      const resolve = pendingServerReqs.get(msg.id);
      if (resolve) {
        pendingServerReqs.delete(msg.id);
        resolve(msg.result);
      }
      continue;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      handleRequest(msg);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
