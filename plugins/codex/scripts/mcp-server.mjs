#!/usr/bin/env node
// Zero-dependency Stdio MCP Server (JSON-RPC 2.0) - the primary scheduling and
// execution center for `antigravity-codex-plugin`.
//
// Responsibilities:
//   - Hosts the warm ControlPlane `codex app-server` for fast metadata/admin calls
//   - Hosts the loopback-only authenticated WaitServer for Background Task attached waits
//   - Spawns hermetic per-job workers (attached or detached)
//   - Decouples waiting (`agy-codex-wait` / `codex_wait`) from result consumption
//     (`codex_result` / `codex_export_result`)
//   - Honours MCP `notifications/cancelled` via per-request AbortControllers
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ControlPlane } from "./lib/codex-runtime.mjs";
import { ArgError, MAX_TIMEOUT_SEC } from "./lib/args.mjs";
import { failQueuedJob } from "./lib/jobs.mjs";
import {
  RUN_KINDS, UserError, cancelCommand, conversationsCommand, exportJobResult,
  getJobResult, jobsCommand, modelCommand, modelsCommand, prepareRun,
  setupCommand, spawnDetachedWorker, statusCommand, threadsCommand,
} from "./lib/service.mjs";
import { WaitServer } from "./lib/wait-server.mjs";

const SERVER_INFO = { name: "agy-codex", version: "1.0.0" };
const PROTOCOL_VERSION = "2025-06-18";

const TOOLS = [
  {
    name: "codex_start",
    description:
      "Prepare and launch a Codex job (ask, plan, research, review, adversarial-review, rescue, or transfer). " +
      "Returns immediately with jobId, startLine, and (for attached mode) the narrow-prefix waitCommand to run as a Background Task.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: RUN_KINDS, description: "Command kind to execute." },
        prompt: { type: "string", description: "Request text, plan brief, review focus, or handoff brief (--prompt forwards verbatim text)." },
        workspace: { type: "string", description: "Absolute workspace path." },
        session: { type: "string", description: "Current Antigravity host session ID (from `<user_information>` `Conversation ID`) for session-scoped --resume and transfer transcript lookup." },
        level: { type: "string", enum: ["read", "write", "auto"], description: "Explicit access level override (--read/--write/--auto); use only when authorized, never self-escalate. Review, adversarial-review, and transfer allow read only." },
        model: { type: "string", description: "Optional Codex model slug or family alias (display names are rejected; run codex_models for slugs)." },
        effort: { type: "string", description: "Optional reasoning effort (low, medium, high, xhigh, max, ultra)." },
        resume: { anyOf: [{ type: "boolean" }, { type: "string" }], description: "true to resume the latest tracked conversation of this session, or a full UUID of a plugin-tracked conversation (not transfer)." },
        fork: { type: "string", description: "Full UUID of a plugin-tracked conversation to fork into a new Codex thread (not transfer)." },
        detach: { type: "boolean", description: "Run as a detached worker process outside Background Task management." },
        sync: { type: "boolean", description: "Prefer synchronous MCP codex_wait instead of Background Task waitCommand." },
        timeout: { type: "integer", minimum: 20, maximum: MAX_TIMEOUT_SEC, description: `Optional job timeout in seconds (20..${MAX_TIMEOUT_SEC}). Omitted means no timeout; expiry interrupts the job.` },
        target: { type: "string", enum: ["dirty", "staged", "unstaged", "commits"], description: "Review or adversarial-review only: Git diff target (default dirty; CLI --dirty/--staged/--unstaged/--commits)." },
        commits: { type: "string", description: "Review or adversarial-review with target='commits' only (required when target='commits'): <rev>, <A>..<B>, or <ref>...<B>." },
        reviewMode: { type: "string", enum: ["structured", "codex"], description: "Fresh review only (not adversarial-review): structured (default, schema review) or codex (native review/start RPC for dirty, <rev>, or <ref>...HEAD)." },
        source: { type: "string", description: "Transfer only: explicit Antigravity .jsonl transcript path." },
        webSearch: { type: "string", enum: ["live", "cached", "disabled"], description: "Override Codex native web_search mode (defaults: cached for read/write, live for auto)." },
      },
      required: ["kind", "workspace"],
    },
  },
  {
    name: "codex_wait",
    description:
      "Synchronously wait for a single Codex job to reach a terminal state (done, failed, or cancelled) and return ONLY a compact completion receipt (not the full answer body). " +
      "Stopping or timing out wait does not cancel the job unless cancelOnAbort=true.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", description: "Globally unique job ID returned by codex_start." },
        cancelOnAbort: { type: "boolean", description: "If true, cancelling this MCP call interrupts the running Codex job. Default false (stopping wait leaves the job running)." },
        timeout: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_SEC, description: `Optional wait timeout in seconds (1..${MAX_TIMEOUT_SEC}) before returning still-running status without cancelling the job. Omitted waits until terminal.` },
      },
      required: ["jobId"],
    },
  },
  {
    name: "codex_result",
    description:
      "Read the output of a finished Codex job into context. Defaults to mode='summary' (receipt + 20-line preview); use mode='info' for receipt metadata only, or mode='content' (startLine=1, maxLines=200, or all=true) for output text.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", description: "Explicit globally unique job ID." },
        mode: { type: "string", enum: ["info", "summary", "content"], description: "Retrieval mode: info (receipt metadata only), summary (default: receipt + 20-line preview), or content (line-ranged or full output)." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line when mode='content' (default 1; mutually exclusive with all)." },
        maxLines: { type: "integer", minimum: 1, maximum: 2000, description: "Max lines to return when mode='content' (default 200; mutually exclusive with all)." },
        all: { type: "boolean", description: "Return all output lines when mode='content' (mutually exclusive with startLine and maxLines)." },
      },
      required: ["jobId"],
    },
  },
  {
    name: "codex_export_result",
    description:
      "Save a finished Codex job's verbatim Markdown output directly to a file inside the caller's workspace or current session artifact directory without loading the full payload into LLM context (/codex export <jobId> <dest>).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", description: "Explicit globally unique job ID." },
        workspace: { type: "string", description: "Workspace path used as the allowed export root (required for relative dest; omit only for an absolute path inside the current session artifact directory)." },
        session: { type: "string", description: "Current Antigravity host session ID (from `<user_information>` `Conversation ID`; permits exporting into its artifact directory)." },
        dest: { type: "string", description: "Destination path (absolute, or relative to workspace root)." },
        overwrite: { type: "boolean", description: "Replace an existing regular file if true (default false)." },
      },
      required: ["jobId", "dest"],
    },
  },
  {
    name: "codex_status",
    description: "Inspect one job (returning its completion receipt when terminal), or list jobs filtered by state, category (conversation or standalone), and either threadId (across all workspaces) or scope.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", description: "Specific globally unique job ID to inspect." },
        workspace: { type: "string", description: "Workspace path (required for default workspace-scoped listing; ignored with jobId, threadId, or scope='all')." },
        wait: { type: "boolean", description: "Wait for jobId to finish without cancelling the job on abort (requires jobId)." },
        records: { type: "integer", minimum: 1, maximum: 2000, description: "Max matching job records to return when jobId is omitted (default 10, max 2000)." },
        state: { type: "string", enum: ["all", "active", "finished"], description: "Filter the list when jobId is omitted (default all)." },
        category: { type: "string", enum: ["all", "conversation", "standalone"], description: "Filter by job lifecycle category when jobId is omitted (default all)." },
        threadId: { type: "string", description: "Filter jobs across all workspaces by a full 36-char Codex thread UUID when jobId is omitted (mutually exclusive with scope; compatible with category=standalone)." },
        scope: { type: "string", enum: ["workspace", "all"], description: "List scope when both jobId and threadId are omitted (default workspace; mutually exclusive with threadId)." },
        timeout: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_SEC, description: `Optional wait timeout in seconds with wait=true (1..${MAX_TIMEOUT_SEC}; omitted waits until terminal without cancelling the job).` },
      },
    },
  },
  {
    name: "codex_cancel",
    description: "Cancel one explicit active Codex job (jobId) or all active jobs in the workspace (all=true). Interrupts Codex cleanly via turn/interrupt.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        jobId: { type: "string", description: "Explicit globally unique job ID to cancel (required unless all=true; mutually exclusive with all)." },
        workspace: { type: "string", description: "Workspace path (required when all=true; ignored with jobId)." },
        all: { type: "boolean", description: "Cancel every active job in the workspace (mutually exclusive with jobId and force)." },
        force: { type: "boolean", description: "Close one explicit stalled job locally after checking its worker (only valid with jobId)." },
      },
    },
  },
  {
    name: "codex_conversations",
    description: "List, inspect, release, preview cleanup (action=clean), or delete (action=delete) plugin-tracked Codex conversations. Both release and delete remove associated plugin jobs, logs, and unexported outputs (transfer jobs remain standalone; export first with codex_export_result if needed); release keeps the underlying Codex thread, while action=delete deletes it in Codex after user confirmation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "show", "release", "clean", "delete"], description: "Operation (default: list)." },
        scope: { type: "string", enum: ["session", "workspace", "all"], description: "Filter scope: session|workspace|all for list (default session, never falls back to workspace), workspace|all for clean without ids (default workspace)." },
        workspace: { type: "string", description: "Workspace path (required for workspace-scoped list or clean; ignored for explicit ids, scope='all', or scope='session')." },
        session: { type: "string", description: "Antigravity host session ID (from `<user_information>` `Conversation ID`, or another session ID to filter by on action=list with scope=session; ignored when unused)." },
        id: { type: "string", description: "Single full conversation UUID for action=show." },
        ids: { type: "array", items: { type: "string" }, description: "Full conversation UUIDs for action=release, clean (explicit preview), or delete." },
        olderThan: { type: "string", description: "Minimum inactivity duration for action=clean without ids, e.g. '7d', '24h', '2w' (default '7d'; mutually exclusive with all)." },
        all: { type: "boolean", description: "Select all tracked conversations in scope regardless of age for action=clean without ids (mutually exclusive with olderThan)." },
      },
    },
  },
  {
    name: "codex_threads",
    description: "Inspect and onboard Codex threads directly from the local Codex store: discover untracked non-archived threads (action=discover), adopt them into plugin tracking (action=adopt), or read any Codex thread's turn history without model calls (action=history).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["discover", "adopt", "history"], description: "Operation: discover, adopt, or history." },
        workspace: { type: "string", description: "Workspace path (required for adopt, workspace-scoped discover, and relative history dest; ignored otherwise)." },
        session: { type: "string", description: "Current Antigravity host session ID (host binding for adopt, artifact export root for history dest; ignored when unused)." },
        scope: { type: "string", enum: ["workspace", "all"], description: "For action=discover: workspace (default) or all." },
        records: { type: "integer", minimum: 1, maximum: 100, description: "For action=discover: max thread records to return (default 20, max 100)." },
        threadIds: { type: "array", items: { type: "string" }, description: "For action=adopt: 1..100 user-chosen full 36-char Codex thread UUIDs." },
        force: { type: "boolean", description: "For action=adopt: bind threads from another or missing directory to the current workspace." },
        threadId: { type: "string", description: "For action=history: single full 36-char Codex thread UUID (tracked or untracked)." },
        mode: { type: "string", enum: ["info", "summary", "content"], description: "For action=history: info (all-turn structural table), summary (default: head/tail excerpts + tools), or content (full dialogue)." },
        startTurn: { type: "integer", minimum: 1, description: "For action=history (mode=summary|content): 1-based start turn; omitted selects the latest maxTurns tail window (mutually exclusive with all)." },
        maxTurns: { type: "integer", minimum: 1, maximum: 100, description: "For action=history (mode=summary|content): max turns to return (default 1; mutually exclusive with all)." },
        all: { type: "boolean", description: "For action=history (mode=summary|content): include all turns (mutually exclusive with startTurn and maxTurns)." },
        includeToolOutput: { type: "boolean", description: "For action=history (mode=content only): expand command stdout and file diffs." },
        dest: { type: "string", description: "For action=history: export rendered Markdown directly to a workspace or artifact file (--dest) without loading body into context." },
        overwrite: { type: "boolean", description: "For action=history with dest: replace an existing regular file." },
      },
      required: ["action"],
    },
  },
  {
    name: "codex_jobs",
    description: "Preview (action=clean) or delete (action=delete) terminal standalone Codex jobs (transfer handoffs and failed/cancelled jobs without a tracked conversation). Active jobs and jobs belonging to tracked conversations are skipped (use codex_conversations release/delete for tracked conversations); action=delete removes confirmed job directories after user confirmation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["clean", "delete"], description: "Operation: clean (read-only preview) or delete (remove confirmed standalone job directories)." },
        scope: { type: "string", enum: ["workspace", "all"], description: "Preview scope for action=clean without jobIds (default: workspace)." },
        workspace: { type: "string", description: "Workspace path (required for workspace-scoped clean without jobIds; ignored for explicit jobIds or scope='all')." },
        olderThan: { type: "string", description: "Minimum age since last update for action=clean without jobIds, e.g. '7d', '24h', '2w' (default '7d'; mutually exclusive with all)." },
        all: { type: "boolean", description: "Select all eligible terminal standalone jobs in scope regardless of age for action=clean without jobIds (mutually exclusive with olderThan)." },
        jobIds: { type: "array", items: { type: "string" }, description: "Explicit job IDs to preview (action=clean) or delete (action=delete)." },
      },
      required: ["action"],
    },
  },
  {
    name: "codex_models",
    description: "List Codex models available to this account (live from Codex app-server `model/list`, cached 24h) along with supported reasoning efforts and aliases.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        refresh: { type: "boolean", description: "Bypass cache and query Codex live." },
      },
    },
  },
  {
    name: "codex_model",
    description: "Show or set the plugin's default Codex model and reasoning effort. Pass model='default' to reset both to Codex's defaults (or pair with effort to keep an effort override).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        model: { type: "string", description: "Model slug, family alias, or 'default' to reset (display names are rejected; run codex_models for slugs)." },
        effort: { type: "string", description: "Default reasoning effort (low, medium, high, xhigh, max, ultra)." },
      },
    },
  },
  {
    name: "codex_setup",
    description: "Run health check for Node.js, Codex CLI version, authentication, live model list, sandbox readiness, and host SessionStart binding.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        session: { type: "string", description: "Current Antigravity host session ID (from `<user_information>` `Conversation ID`)." },
        probe: { type: "boolean", description: "Run a zero-quota read-only command/exec probe to verify host OS sandbox execution." },
        doctor: { type: "boolean", description: "Also run `codex doctor --json`." },
      },
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function matchesSchemaValue(val, schema) {
  if (!schema || typeof schema !== "object") return true;
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((branch) => matchesSchemaValue(val, branch));
  }
  if (schema.type === "string") {
    if (typeof val !== "string") return false;
  } else if (schema.type === "boolean") {
    if (typeof val !== "boolean") return false;
  } else if (schema.type === "integer") {
    if (typeof val !== "number" || !Number.isInteger(val)) return false;
    if (schema.minimum !== undefined && val < schema.minimum) return false;
    if (schema.maximum !== undefined && val > schema.maximum) return false;
  } else if (schema.type === "array") {
    if (!Array.isArray(val)) return false;
    if (schema.items && !val.every((el) => matchesSchemaValue(el, schema.items))) return false;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(val)) return false;
  return true;
}

function describeSchema(schema) {
  if (Array.isArray(schema.enum)) return `one of [${schema.enum.join(", ")}]`;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map(describeSchema).join(" or ");
  if (schema.type === "integer") {
    const bounds = [
      schema.minimum !== undefined ? `>= ${schema.minimum}` : null,
      schema.maximum !== undefined ? `<= ${schema.maximum}` : null,
    ].filter(Boolean).join(" and ");
    return bounds ? `integer (${bounds})` : "integer";
  }
  if (schema.type === "array" && schema.items) return `array of ${describeSchema(schema.items)}`;
  return schema.type || "valid value";
}

/** Strict runtime validator enforcing every MCP tool's declared JSON Schema. */
export function validateToolArgs(tool, rawArgs) {
  const schema = tool?.inputSchema;
  if (!schema) return;
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    throw new ArgError(`Tool "${tool.name}" expects a JSON object of arguments.`);
  }
  const props = schema.properties || {};
  for (const reqKey of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(rawArgs, reqKey) || rawArgs[reqKey] === undefined) {
      throw new ArgError(`Missing required argument "${reqKey}" for ${tool.name}.`);
    }
  }
  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      if (schema.additionalProperties === false) {
        throw new ArgError(`Unknown argument "${key}" for ${tool.name}.`);
      }
      continue;
    }
    const propSchema = props[key];
    if (!matchesSchemaValue(val, propSchema)) {
      const got = val === null ? "null" : Array.isArray(val) ? "array" : typeof val;
      throw new ArgError(
        `Invalid argument "${key}" for ${tool.name}: expected ${describeSchema(propSchema)}, got ${got}.`,
      );
    }
  }
}

function startArgsToFlags(args) {
  const flags = {};
  if (args.level === "read") flags.read = true;
  if (args.level === "write") flags.write = true;
  if (args.level === "auto") flags.auto = true;
  if (args.model !== undefined) flags.model = args.model;
  if (args.effort !== undefined) flags.effort = args.effort;
  if (args.resume !== undefined) flags.resume = args.resume;
  if (args.fork !== undefined) flags.fork = args.fork;
  if (args.detach !== undefined) flags.detach = args.detach;
  if (args.sync !== undefined) flags.sync = args.sync;
  if (args.timeout !== undefined) flags.timeout = args.timeout;
  if (args.commits !== undefined && args.target === undefined) {
    throw new ArgError('commits requires target="commits".');
  }
  if (args.target !== undefined) flags.target = args.target;
  if (args.commits !== undefined) flags.commits = args.commits;
  if (args.reviewMode !== undefined) flags["review-mode"] = args.reviewMode;
  if (args.source !== undefined) flags.source = args.source;
  if (args.webSearch !== undefined) flags["web-search"] = args.webSearch;
  return flags;
}

export class CodexMcpServer {
  constructor({ input = process.stdin, output = process.stdout, startWaitServer = true } = {}) {
    this.input = input;
    this.output = output;
    this.controlPlane = new ControlPlane();
    this.waitServer = startWaitServer ? new WaitServer() : null;
    this.deletionBatches = new Set();
    this.inFlight = new Map(); // requestId -> AbortController
    this.buf = "";
    this.started = false;
    this.handshake = "new";
    this.closing = false;
    this._shutdownPromise = null;
  }

  _send(msg) {
    if (!this.output.writable) return;
    this.output.write(JSON.stringify(msg) + "\n");
  }

  _ok(id, result) {
    this._send({ jsonrpc: "2.0", id, result });
  }

  _err(id, code, message, data = undefined) {
    const error = data === undefined ? { code, message } : { code, message, data };
    this._send({ jsonrpc: "2.0", id, error });
  }

  async start() {
    if (this.started) return;
    this.started = true;
    if (this.waitServer) {
      await this.waitServer.start();
    }
    this.input.setEncoding("utf8");
    this.input.on("data", (chunk) => this._onData(chunk));
    this.input.on("end", () => { this.shutdown().catch(() => {}); });
    this.input.on("close", () => { this.shutdown().catch(() => {}); });
  }

  shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shutdownPromise = this._shutdownInternal();
    return this._shutdownPromise;
  }

  async _shutdownInternal() {
    this.closing = true;
    for (const ac of this.inFlight.values()) {
      try { ac.abort("server_shutdown"); } catch {}
    }
    this.inFlight.clear();
    await Promise.allSettled([
      Promise.allSettled(this.deletionBatches).then(() => this.controlPlane.close()),
      this.waitServer ? this.waitServer.close() : Promise.resolve(),
    ]);
  }

  _onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this._dispatchLine(line);
    }
  }

  _dispatchLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { this._err(null, -32700, "Parse error"); return; }
    const validId = typeof msg?.id === "string" || Number.isSafeInteger(msg?.id);
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" ||
        typeof msg.method !== "string" || !msg.method ||
        (msg.id !== undefined && !validId) ||
        (msg.params !== undefined && (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)))) {
      this._err(validId ? msg.id : null, -32600, "Invalid request");
      return;
    }
    const { id, method, params } = msg;

    if (id === undefined) {
      if (method === "notifications/cancelled") this.inFlight.get(params?.requestId)?.abort("user_cancelled");
      if (method === "notifications/initialized" && this.handshake === "initializing") this.handshake = "ready";
      return;
    }
    if (this.inFlight.has(id)) { this._err(id, -32600, "Request ID already in flight"); return; }

    this._handleRequest(id, method, params || {}).catch((err) => {
      this._err(id, -32603, err?.message || "Internal error");
    });
  }

  async _handleRequest(id, method, params) {
    if (method === "initialize") {
      if (this.handshake !== "new") { this._err(id, -32600, "Already initialized"); return; }
      this.handshake = "initializing";
      this._ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === "ping") {
      this._ok(id, {});
      return;
    }
    if (this.handshake !== "ready" || this.closing) {
      this._err(id, -32600, this.closing ? "Server is shutting down" : "Complete MCP initialization first");
      return;
    }
    if (method === "tools/list") {
      this._ok(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const ac = new AbortController();
      this.inFlight.set(id, ac);
      try {
        const rawArgs = params.arguments === undefined ? {} : params.arguments;
        const res = await this._callTool(params.name, rawArgs, ac.signal);
        if (!ac.signal.aborted) this._ok(id, res);
      } catch (err) {
        if (ac.signal.aborted || err?.code === "ABORT_ERR") return;
        if (err instanceof UserError || err instanceof ArgError) {
          this._ok(id, { isError: true, content: [{ type: "text", text: err.message }] });
        } else {
          this._ok(id, { isError: true, content: [{ type: "text", text: `agy-codex error: ${err?.message || err}` }] });
        }
      } finally {
        this.inFlight.delete(id);
      }
      return;
    }
    this._err(id, -32601, `Method not found: ${method}`);
  }

  async _callTool(name, args, signal) {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new UserError(`Unknown tool: ${name}`);
    validateToolArgs(tool, args);

    const textResult = (text, structuredContent = undefined) => ({
      content: [{ type: "text", text }],
      ...(structuredContent ? { structuredContent } : {}),
    });

    if (name === "codex_start") {
      if (this.closing) throw new UserError("Codex MCP server is shutting down; refusing new job.");
      const flags = startArgsToFlags(args);
      const prep = await prepareRun(
        args.kind,
        { cwd: args.workspace ?? null, session: args.session ?? null, flags, text: args.prompt || "" },
        { controlPlane: this.controlPlane, runtimeFile: this.waitServer?.runtimeFile || null, signal, requireHostSession: true, requireWorkspace: true },
      );

      if (this.closing || signal?.aborted) {
        failQueuedJob(prep.id, "cancelled before worker started", { cancelled: true });
        if (signal?.aborted) throw Object.assign(new Error("Tool call cancelled."), { code: "ABORT_ERR" });
        throw new UserError("Codex MCP server is shutting down; cancelled queued job.");
      }

      if (prep.detach) {
        spawnDetachedWorker(prep.root, prep.id);
        const msg = [
          prep.startLine,
          `Started detached job ${prep.id}.`,
          `Check progress: codex_status(jobId="${prep.id}")`,
          `Fetch result:   codex_result(jobId="${prep.id}") or codex_export_result(jobId="${prep.id}", dest=...)`,
          `Cancel job:     codex_cancel(jobId="${prep.id}")`,
        ].join("\n");
        return textResult(msg, { ...prep, mode: "detached" });
      }

      if (this.waitServer) {
        const child = this.waitServer.spawnAttachedWorker(prep.root, prep.id);
        if (!child) throw new UserError("Codex MCP server is shutting down; cancelled queued job.");
      } else {
        spawnDetachedWorker(prep.root, prep.id);
      }

      const mode = prep.sync ? "sync" : "attached";
      const nextHint = mode === "sync"
        ? `Wait synchronously: codex_wait(jobId="${prep.id}")`
        : `Wait via Background Task (BypassSandbox=true, WaitMsBeforeAsync=5000): ${prep.waitCommand}`;
      const msg = [
        prep.startLine,
        `Job ID: ${prep.id} (mode: ${mode})`,
        nextHint,
        `After completion, retrieve output with codex_result(jobId="${prep.id}") or save with codex_export_result(jobId="${prep.id}", dest=...).`,
      ].join("\n");
      return textResult(msg, { ...prep, mode });
    }

    if (name === "codex_wait") {
      if (!this.waitServer) throw new UserError("Wait service is unavailable.");
      const res = await this.waitServer.waitForJob(args.jobId, {
        cancelOnAbort: Boolean(args.cancelOnAbort),
        timeout: args.timeout ?? null,
        signal,
      });
      return textResult(res.receipt, res.data);
    }

    if (name === "codex_result") {
      const res = await getJobResult({
        id: args.jobId || null,
        mode: args.mode,
        startLine: args.startLine,
        maxLines: args.maxLines,
        all: args.all,
      });
      if (res.ready && res.mode === "info") {
        return textResult(res.text, {
          ...res.data,
          mode: "info",
          ready: true,
          totalLines: res.totalLines,
          totalBytes: res.totalBytes,
          range: null,
        });
      }
      return textResult(res.text, {
        jobId: res.job?.id,
        mode: res.mode,
        status: res.job?.status,
        ready: res.ready,
        totalLines: res.totalLines,
        totalBytes: res.totalBytes,
        range: res.range ?? null,
      });
    }

    if (name === "codex_export_result") {
      const res = exportJobResult({
        cwd: args.workspace ?? null,
        id: args.jobId || null,
        dest: args.dest,
        overwrite: Boolean(args.overwrite),
        session: args.session ?? null,
      });
      return textResult(
        `Exported job ${res.jobId} output (${res.lines} lines, ${res.bytes} bytes) to: ${res.savedTo}`,
        res,
      );
    }

    if (name === "codex_status") {
      const res = await statusCommand({
        cwd: args.workspace ?? null,
        signal,
        id: args.jobId ?? null,
        wait: args.wait,
        records: args.records,
        state: args.state,
        category: args.category,
        threadId: args.threadId,
        scope: args.scope,
        timeout: args.timeout,
        requireWorkspace: true,
      });
      return textResult(res.text, res.data);
    }

    if (name === "codex_cancel") {
      const res = await cancelCommand({
        cwd: args.workspace ?? null,
        force: args.force,
        id: args.jobId ?? null,
        all: args.all,
        requireWorkspace: true,
      });
      return textResult(res.text, { cancelled: res.cancelled });
    }

    if (name === "codex_conversations") {
      const action = args.action || "list";
      const batch = conversationsCommand({
        cwd: args.workspace ?? null,
        action,
        scope: args.scope,
        session: args.session ?? null,
        id: args.id,
        ids: args.ids,
        olderThan: args.olderThan,
        all: args.all,
      }, { controlPlane: this.controlPlane, signal, requireWorkspace: true });
      if (["delete", "release"].includes(action)) this.deletionBatches.add(batch);
      try {
        const { text, ...data } = await batch;
        return textResult(text, data);
      } finally {
        this.deletionBatches.delete(batch);
      }
    }

    if (name === "codex_threads") {
      const batch = threadsCommand({
        cwd: args.workspace ?? null,
        action: args.action,
        scope: args.scope,
        records: args.records,
        threadIds: args.threadIds,
        force: args.force,
        threadId: args.threadId,
        mode: args.mode,
        startTurn: args.startTurn,
        maxTurns: args.maxTurns,
        all: args.all,
        includeToolOutput: args.includeToolOutput,
        dest: args.dest,
        overwrite: args.overwrite,
        session: args.session ?? null,
      }, { controlPlane: this.controlPlane, signal, requireWorkspace: true });
      if (args.action === "adopt") this.deletionBatches.add(batch);
      try {
        const { text, ...data } = await batch;
        return textResult(text, data);
      } finally {
        this.deletionBatches.delete(batch);
      }
    }

    if (name === "codex_jobs") {
      const batch = jobsCommand({
        cwd: args.workspace ?? null,
        action: args.action,
        scope: args.scope,
        jobIds: args.jobIds,
        olderThan: args.olderThan,
        all: args.all,
      }, { signal, requireWorkspace: true });
      if (args.action === "delete") this.deletionBatches.add(batch);
      try {
        const { text, ...data } = await batch;
        return textResult(text, data);
      } finally {
        this.deletionBatches.delete(batch);
      }
    }

    if (name === "codex_models") {
      const res = await modelsCommand({ refresh: Boolean(args.refresh) }, { controlPlane: this.controlPlane, signal });
      return textResult(res.text);
    }

    if (name === "codex_model") {
      const res = await modelCommand({ model: args.model ?? null, effort: args.effort ?? null }, { controlPlane: this.controlPlane, signal });
      return textResult(res.text);
    }

    if (name === "codex_setup") {
      const res = await setupCommand({
        session: args.session ?? null,
        probe: Boolean(args.probe),
        doctor: Boolean(args.doctor),
      }, { controlPlane: this.controlPlane, signal });
      return textResult(res.text, { ready: res.ready, probe: res.probe });
    }

    throw new ArgError(`Unknown tool: ${name}`);
  }
}

// Entrypoint when executed directly as an MCP stdio server.
const isDirect = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const srv = new CodexMcpServer();
  const stop = async () => {
    await srv.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  srv.start().catch((err) => {
    process.stderr.write(`agy-codex mcp-server fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
