// Core domain service layer shared identically by the MCP Server and the CLI Companion.
// Owns run preparation, job execution, decoupled result reading/exporting, thread ledger
// management, model resolution, and environment health checks.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import {
  closeSync, constants as fsConstants, createReadStream, existsSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCodexConfig, buildPolicy, resolveLevel, resolveWebSearch } from "./access.mjs";
import { ArgError, isThreadId, MAX_TIMEOUT_SEC, parseDuration, parseSeconds, validateCancelArgs, validateRunFlags } from "./args.mjs";
import {
  ControlPlane, MIN_ATTEMPT_SEC, MIN_CODEX_VERSION, codexDoctorJson, codexVersion,
  compareSemver, findCodex, runCodexTurn, sandboxStatus, saveSandboxProbe,
} from "./codex-runtime.mjs";
import {
  analyzeTurn, countTextLines, renderThreadHistory,
} from "./history.mjs";
import {
  HEARTBEAT_MS, JOB_ID_RE, appendLog, assertJobId, beat, cancelRequested, claimJob,
  compareJobsNewestFirst, createJob, failQueuedJob, findJobById, finishJob, heartbeatAge,
  isActive, isTerminal, jobBelongsToTrackedEntry, jobCategory, jobLedgerAcknowledged, jobOutputPath, jobPaths,
  jobUpdatedIso, jobUpdatedMs, latestThreadJob, listAllJobs, listJobs, purgeStandaloneJobDir,
  readJob, reconcile, recordJobThread, recordOwnerStartId, reconcileJobAsync, requestCancel,
  reserveJobId, scanActiveJobsStrict,
} from "./jobs.mjs";
import * as ledger from "./ledger.mjs";
import {
  adjustDefaultEffort, aliasesFor, clearModelCache, modelEffortLabel, modelSlug, needsModelList,
  readModelCache, resolveModel, savedModelDefaults,
} from "./models.mjs";
import {
  IS_WIN, canonicalPath, dataDir, ensureDir, isFullyAbsolute, isLexicallyInside, normalizeThreadId,
  readConfig, readJson, readJsonStrict, waitShimPath, workspaceRoot, writeConfig, writeJson,
} from "./paths.mjs";
import { ROLES, composeFollowUp, composePrompt, threadTitle } from "./prompts.mjs";
import { formatElapsed, renderFooter, renderModelLabel, renderReview, renderWaitReceipt, structuredFrom } from "./render.mjs";
import { makePathMatcher, patternsText } from "./sensitive.mjs";
import {
  SESSION_SOURCES_HINT, copyTranscript, isValidSessionId, pickTranscript, readHostSession, resolveHostSession,
} from "./transcript.mjs";
import { loadBootId } from "./process-identity.mjs";
import { changeSummary, diffSnapshots, isSecretEntry, snapshot, snapshotHead } from "./workspace.mjs";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = resolve(LIB_DIR, "..");
export const WORKER_SCRIPT = join(SCRIPTS_DIR, "job-worker.mjs");
export const REVIEW_SCHEMA_PATH = join(SCRIPTS_DIR, "schemas", "review.schema.json");

export const RUN_KINDS = ["ask", "plan", "research", "review", "adversarial-review", "rescue", "transfer"];
export const DEFAULT_LEVEL = {
  ask: "read",
  plan: "read",
  research: "read",
  review: "read",
  "adversarial-review": "read",
  rescue: "write",
  transfer: "read",
};
const STALE_NUDGE_MS = 7 * 86400000;
const STATUS_MAX_RECORDS = 2000;

export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = "UserError";
  }
}

export function requireCodex() {
  const exe = findCodex();
  if (!exe) {
    throw new UserError("Codex CLI is not installed or not on PATH. Install with `npm install -g @openai/codex` and run `codex login`, or set CODEX_BIN.");
  }
  return exe;
}

export function resolveWorkspaceRoot(cwd, opts) {
  try { return workspaceRoot(cwd || process.cwd(), opts); } catch (e) { throw new UserError(e.message); }
}

function normalizeSessionArg(session) {
  if (session === undefined || session === null) return null;
  if (typeof session !== "string" || !session.trim()) {
    throw new ArgError("session cannot be empty.");
  }
  const clean = session.trim();
  if (!isValidSessionId(clean)) {
    throw new ArgError("Invalid session ID.");
  }
  return clean;
}

function normalizeWorkspaceArg(cwd) {
  if (cwd === undefined || cwd === null) return null;
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new ArgError("workspace cannot be empty.");
  }
  return cwd.trim();
}

function timeoutFor(timeoutVal) {
  if (timeoutVal == null || timeoutVal === "") return null;
  const s = typeof timeoutVal === "number" ? Math.floor(timeoutVal) : parseSeconds(String(timeoutVal));
  if (!Number.isFinite(s) || s < MIN_ATTEMPT_SEC || s > MAX_TIMEOUT_SEC) {
    throw new UserError(`--timeout must be between ${MIN_ATTEMPT_SEC} and ${MAX_TIMEOUT_SEC} s.`);
  }
  return s;
}

/**
 * Format the narrow-prefix wait command for the target shell without allowing variable
 * expansion or shell metacharacter injection. Safe ASCII paths remain unquoted for
 * cross-shell compatibility and Antigravity prefix auto-approval; any other path uses
 * strict single-quoted literals (PowerShell `& '...'` on Windows, POSIX `'...'` elsewhere).
 */
export function formatWaitCommand(shim, runtimeFile, id, { win = IS_WIN } = {}) {
  for (const [label, val] of [["wait shim", shim], ["runtime file", runtimeFile], ["job id", id]]) {
    if (val != null && /[\r\n\0]/.test(String(val))) {
      throw new UserError(`Unsafe control character in ${label}.`);
    }
  }
  const quoteWin = (s) => (/^[A-Za-z0-9_:\\/.-]+$/.test(s) ? s : `'${s.replace(/'/g, "''")}'`);
  const quotePosix = (s) => (/^[A-Za-z0-9_/@:.-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
  if (win) {
    const exeQuoted = quoteWin(String(shim));
    const exePart = exeQuoted.startsWith("'") ? `& ${exeQuoted}` : exeQuoted;
    const rtPart = runtimeFile ? ` --runtime ${quoteWin(String(runtimeFile))}` : "";
    return `${exePart}${rtPart} ${id}`;
  }
  const exePart = quotePosix(String(shim));
  const rtPart = runtimeFile ? ` --runtime ${quotePosix(String(runtimeFile))}` : "";
  return `${exePart}${rtPart} ${id}`;
}

/**
 * Resolve `--resume [id]` or `--fork <id>` against the global thread ledger.
 * Explicit references use full UUIDs. Bare `--resume` stays scoped to the
 * current Antigravity conversation when known and never picks handoff threads.
 */
function resolveTargetThread(root, { resume = null, fork = null, hostSession = null, snapshot = null }) {
  if (!resume && !fork) return { threadId: null, forkFromThreadId: null, previous: null };
  const isFork = Boolean(fork);
  const raw = isFork ? fork : resume;

  if (isFork || typeof raw === "string") {
    const { ids, errors } = ledger.resolveIds([raw], { snapshot });
    if (errors.length) throw new UserError(errors[0]);
    const id = normalizeThreadId(ids[0]);
    const entry = ledger.get(id, { snapshot });
    const previous = listJobs(root).find((j) =>
      j.kind !== "transfer" &&
      normalizeThreadId(j.threadId) === id &&
      (!entry || isActive(j) || jobBelongsToTrackedEntry(j, entry))
    ) || null;
    return { threadId: isFork ? null : id, forkFromThreadId: isFork ? id : null, previous };
  }

  // Bare --resume: stay inside the current Antigravity conversation when known; skip handoffs,
  // pre-adopt historical orphans, and any untracked/pending-purge residual jobs.
  const snap = snapshot || ledger.readSnapshotWithPending().data;
  const excludeJobIds = new Set((snap.pendingJobPurges || []).map((e) => e.id));
  const job = latestThreadJob(root, {
    hostSession,
    trackedMap: snap.conversations,
    excludeJobIds,
    exclude: (j) => j.kind === "transfer",
  });
  if (!job && hostSession) {
    throw new UserError("This Antigravity session has no earlier Codex conversation to resume. Run without --resume, or find a conversation from another session with `/codex conversations --scope workspace` and pass `--resume <id>`.");
  }
  if (!job) throw new UserError("There is no earlier Codex conversation in this workspace to resume. Run without --resume.");
  return { threadId: normalizeThreadId(job.threadId), forkFromThreadId: null, previous: job };
}

function reviewMaterial(root, { target = "dirty", commits = null }, cfgSensitive) {
  let summary;
  try { summary = changeSummary(root, { target, commits }); } catch (e) { throw new UserError(e.message); }
  if (!summary.files.length) {
    const emptyMsg = summary.target === "commits"
      ? (summary.commit
          ? `Nothing to review: commit ${commits} has no file changes.`
          : `Nothing to review: no committed changes in ${commits}.`)
      : summary.target === "staged"
        ? "Nothing to review: no staged changes. Stage files or use --dirty, --unstaged, or --commits <revspec>."
        : summary.target === "unstaged"
          ? "Nothing to review: no unstaged changes to tracked files. Use --dirty, --staged, or --commits <revspec>."
          : "Nothing to review: no uncommitted changes. Use --commits <revspec> to review committed changes.";
    throw new UserError(emptyMsg);
  }
  const isSecret = makePathMatcher(cfgSensitive);
  const visible = summary.files.filter((f) => !isSecretEntry(f, isSecret));
  const omittedSecrets = summary.files.length - visible.length;
  const list = visible.slice(0, 200).map((f) => `  ${f.status.padEnd(2)} ${f.path}`).join("\n") +
    (visible.length > 200 ? `\n  … and ${visible.length - 200} more` : "");
  const head = `Scope: ${summary.label}\nChanged files (git status codes):\n${list || "  (none outside filtered sensitive paths)"}`;
  const how = summary.commit
    ? `Inspect the commit yourself with read-only git commands, e.g. \`git show --stat ${summary.commit}\` and \`git show ${summary.commit} -- <file>\`, and read surrounding code as needed.`
    : summary.range
      ? `Inspect the change yourself with read-only git commands, e.g. \`git diff --stat ${summary.range}\` and \`git diff ${summary.range} -- <file>\`, and read surrounding code as needed.`
      : summary.target === "staged"
        ? "Inspect the staged change yourself with read-only git commands: `git diff --cached --stat` and `git diff --cached -- <file>`. Read surrounding code as needed."
        : summary.target === "unstaged"
          ? "Inspect the unstaged change yourself with read-only git commands: `git diff --stat` and `git diff -- <file>`. Read surrounding code as needed."
          : "Inspect the change yourself with read-only git commands: `git diff --cached` (staged) and `git diff` (unstaged); read untracked (??) files directly. Read surrounding code as needed.";
  return { material: [{ title: "Change under review", body: `${head}\n\n${how}` }], label: summary.label, omittedSecrets, summary };
}

/**
 * Prepare everything a run needs and persist a `queued` job record.
 * Returns `{ root, id, detach, sync, startLine, level, modelEffort, workspace, waitCommand, waitArgv }`.
 */
export async function prepareRun(kind, opts = {}, { controlPlane = null, runtimeFile = null, signal = null, requireHostSession = false, requireWorkspace = false } = {}) {
  if (!RUN_KINDS.includes(kind)) throw new ArgError(`Unknown run kind: ${kind}`);
  const flags = opts.flags || {};
  const text = String(opts.text ?? "");
  const hasText = Boolean(text.trim());
  validateRunFlags(kind, flags, text);
  throwIfAborted(signal);

  const normalizedCwd = normalizeWorkspaceArg(opts.cwd);
  if (requireWorkspace && !normalizedCwd) {
    throw new ArgError("workspace is required.");
  }
  const cwd = normalizedCwd || process.cwd();
  const explicitSession = normalizeSessionArg(opts.session);
  const exe = requireCodex();
  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const ownCp = !controlPlane;
  const hostSession = resolveHostSession(explicitSession).id;
  const notes = [];

  try {
    if (requireHostSession && flags.resume === true && !hostSession) {
      throw new UserError("Bare --resume requires an Antigravity session. " + SESSION_SOURCES_HINT + " Or pass an explicit conversation UUID to resume.");
    }
    await loadBootId();
    throwIfAborted(signal);
    const level = resolveLevel(flags, DEFAULT_LEVEL[kind]);
    if (["review", "adversarial-review", "transfer"].includes(kind) && level !== "read") {
      throw new ArgError(`Access level --${level} is not allowed for ${kind} (read-only).`);
    }
    const detach = Boolean(flags.detach);
    const sync = Boolean(flags.sync);
    const timeoutSec = timeoutFor(flags.timeout);
    const root = resolveWorkspaceRoot(cwd, { timeout: 15000 });

    const ver = codexVersion(exe, { timeoutMs: 15000 });
    if (ver && compareSemver(ver, MIN_CODEX_VERSION) < 0) {
      notes.push(`Codex CLI ${ver} is older than ${MIN_CODEX_VERSION}; consider running \`codex update\``);
    }

    // Read live Codex config (default model, effort, user's external mcp_servers) and Windows sandbox readiness.
    const [cfgRes, winSandbox] = await Promise.all([
      cp.readConfig(exe, root, { timeoutMs: 15000, signal }),
      cp.windowsSandboxReadiness(exe, { timeoutMs: 10000, signal }),
    ]);
    throwIfAborted(signal);
    const sandbox = sandboxStatus(exe, { windowsReadiness: winSandbox.status });
    if (!sandbox.available) {
      throw new UserError(
        `Codex OS sandbox is unavailable (${sandbox.method}: ${sandbox.detail}). ` +
        `This plugin requires Codex's OS sandbox across all access levels (read, write, auto). ` +
        `Enable Codex's sandbox on this machine and verify with \`/codex setup --probe\`.`,
      );
    }

    if (!cfgRes.ok) {
      if (level !== "auto") {
        throw new UserError(
          `Cannot read Codex configuration to verify and disable external MCP servers (${cfgRes.error || "config/read failed"}). ` +
          `Refusing to start ${level} run without verified MCP isolation.`,
        );
      }
      notes.push(`could not read Codex configuration (${cfgRes.error || "config/read failed"}); default model metadata may be omitted`);
    }
    const codexUserCfg = cfgRes.ok && cfgRes.config && typeof cfgRes.config === "object" ? cfgRes.config : {};
    const disabledMcpServers = Object.keys(codexUserCfg.mcp_servers || {});

    const pluginCfg = readConfig();
    const sensitivePatterns = patternsText(pluginCfg.sensitive || {});
    try { syncPendingLedger(); } catch {}

    const targetArgs = { resume: flags.resume || null, fork: flags.fork || null, hostSession };
    if (targetArgs.resume || targetArgs.fork) await reconcileAllActiveJobs(signal);
    const { threadId, forkFromThreadId, previous } = resolveTargetThread(root, targetArgs);

    // Resolve model & effort (live catalog fetched only when aliases or effort validation need it;
    // cached catalog is always available to suggest slugs on invalid display names and normalize defaults).
    const reviewMode = flags["review-mode"] || "structured";
    const inheritedModel = Boolean((threadId || forkFromThreadId) && !flags.model && !pluginCfg.defaultModel);
    const modelSource = flags.model ? "option" : pluginCfg.defaultModel ? "plugin" : inheritedModel ? "thread" : "codex";
    const effortInput = reviewMode === "codex" ? null : (flags.effort || pluginCfg.defaultEffort || null);
    const effortSource = flags.effort ? "option" : effortInput ? "plugin" : inheritedModel ? "thread" : "codex";
    const modelInput = flags.model || pluginCfg.defaultModel || null;
    let models = readModelCache()?.models || [];
    let modelList = null;
    if (needsModelList(modelInput, effortInput)) {
      modelList = await cp.listModels(exe, { timeoutMs: 25000, signal });
      if (modelList.models.length) models = modelList.models;
      if (modelList.stale) notes.push(`Codex model list could not be refreshed (${modelList.error}); cached list was used`);
    }
    throwIfAborted(signal);
    let resolvedModel;
    try {
      resolvedModel = resolveModel(modelInput, models, effortInput, {
        defaultModel: codexUserCfg.model, deferDefault: inheritedModel,
      });
    } catch (e) {
      const prefix = modelSource === "plugin" && e.code !== "MODEL_LIST_UNAVAILABLE" ? "Saved plugin default model is invalid: " : "";
      throw new UserError(modelList && !modelList.models.length ? `${prefix}${e.message}\nCodex model list could not be read (${modelList.error}).` : `${prefix}${e.message}`);
    }

    const modelEffort = modelEffortLabel({
      model: resolvedModel.model,
      effort: resolvedModel.effort,
      modelSource,
      effortSource,
      defaultModel: inheritedModel ? null : codexUserCfg.model,
      defaultEffort: inheritedModel || resolvedModel.model ? null : codexUserCfg.model_reasoning_effort,
      models,
    });

    let id = null;
    let paths = null;
    let reservedDir = null;
    const ensureReserved = () => {
      if (!id) {
        id = reserveJobId();
        paths = jobPaths(id);
        reservedDir = paths.dir;
      }
      return paths;
    };

    let material = [];
    let request = text;
    let outputSchema = null;
    let nativeReview = null;
    let preview = text;

    try {
      if (kind === "review" || kind === "adversarial-review") {
        const reviewTarget = flags.target || (flags.commits !== undefined ? "commits" : flags.staged ? "staged" : flags.unstaged ? "unstaged" : "dirty");
        const r = reviewMaterial(root, { target: reviewTarget, commits: flags.commits ?? null }, pluginCfg.sensitive || {});
        material = r.material;
        request = hasText ? `Review the change above. Focus on: ${text}` : "Review the change above.";
        preview = `${r.label}${text ? `: ${text}` : ""}`;
        if (r.omittedSecrets) {
          notes.push(`${r.omittedSecrets} sensitive path(s) in the review scope were omitted from the overview`);
        }
        if (reviewMode === "codex" && kind === "review" && !threadId && !forkFromThreadId) {
          if (r.summary.target === "commits") {
            nativeReview = r.summary.commitsSpec?.mode === "single"
              ? { type: "commit", sha: r.summary.commit, title: null }
              : { type: "baseBranch", branch: r.summary.commitsSpec.left };
          } else {
            nativeReview = { type: "uncommittedChanges" };
          }
        } else {
          outputSchema = readJson(REVIEW_SCHEMA_PATH, null);
        }
      } else if (kind === "plan") {
        if (!threadId && !forkFromThreadId) {
          if (!hasText) throw new UserError("plan needs a problem brief.");
          material = [{ title: "Problem brief", body: text }];
          request = "Write your independent plan for the task in the brief.";
        }
      } else if (kind === "transfer") {
        if (!hasText) throw new UserError("transfer needs a handoff brief.");
        let pick;
        try { pick = pickTranscript({ source: flags.source || null, session: hostSession }); } catch (e) { throw new UserError(e.message); }
        material = [{ title: "Handoff brief", body: text }];
        if (pick.path) {
          ensureReserved();
          const dest = copyTranscript(pick.path, paths.transcriptDir);
          material.push({ title: "Session transcript", body: `Full Antigravity session transcript (private read-only copy of ${pick.how}, JSONL): ${dest}` });
          request = "Read the brief (and the transcript where you need details). Reply with the goal, the current state, the decisions already made and the next steps you propose. Do not start the work yet.";
        } else {
          notes.push(`no session transcript was available (${pick.why}); the handoff relies on the brief alone`);
          request = "Read the brief. Reply with the goal, the current state, the decisions already made and the next steps you propose. Do not start the work yet.";
        }
      } else if (!hasText) {
        throw new UserError(`${kind} needs a request.`);
      }

      const webSearch = resolveWebSearch(level, flags["web-search"] || null);
      const codexConfig = buildCodexConfig({
        level,
        root,
        sandbox: true,
        disabledMcpServers,
        webSearch,
      });

      const policy = buildPolicy({
        level,
        root,
        sensitivePatterns,
        replaces: Boolean(previous && previous.level && previous.level !== level),
        webSearch,
      });

      let prompt;
      if (threadId || forkFromThreadId) {
        const isReview = kind === "review" || kind === "adversarial-review";
        if (!isReview && !hasText) throw new UserError(`${forkFromThreadId ? "--fork" : "--resume"} needs a follow-up message.`);
        const role = (!previous || previous.kind !== kind) ? ROLES[kind] : null;
        prompt = composeFollowUp({ policy, role, material: isReview ? material : [], request: isReview ? request : text });
      } else {
        prompt = composePrompt({ policy, role: ROLES[kind], material, request });
      }

      throwIfAborted(signal);
      const title = threadTitle(kind, preview);
      ensureReserved();
      writeJson(paths.spec, {
        exe,
        kind,
        level,
        root,
        prompt,
        policy,
        codexConfig,
        model: resolvedModel.model,
        effort: resolvedModel.effort,
        modelSource,
        effortSource,
        modelEffort,
        effortCatalog: inheritedModel && resolvedModel.effort ? models.map(({ slug, id, label, supportedEfforts }) => ({ slug, id, label, supportedEfforts })) : null,
        threadId,
        forkFromThreadId,
        threadName: title,
        timeoutSec,
        outputSchema,
        nativeReview,
        notes,
        hostSession,
        preview: String(preview).replace(/\s+/g, " ").slice(0, 120),
      });

      const createQueued = () => createJob(root, {
        id,
        kind,
        level,
        detach,
        sync,
        hostSession,
        requestedModel: flags.model || null,
        model: resolvedModel.model,
        effort: resolvedModel.effort,
        modelSource,
        effortSource,
        modelEffort,
        resumedFrom: previous ? previous.id : null,
        forkedFromThreadId: forkFromThreadId,
        threadId: threadId || null,
        preview: String(preview).replace(/\s+/g, " ").slice(0, 120),
      });
      throwIfAborted(signal);
      if (threadId || forkFromThreadId) {
        ledger.withSyncedLedgerLock((data) => {
          throwIfAborted(signal);
          const selected = resolveTargetThread(root, { ...targetArgs, snapshot: data });
          const target = selected.threadId || selected.forkFromThreadId;
          if (target !== (threadId || forkFromThreadId)) throw new UserError("The latest conversation changed; retry with the conversation ID.");
          const occupied = collectOccupiedThreadsReadOnly().get(target);
          if (occupied && threadId) throw new UserError(occupancyMessage(occupied));
          if (!Object.hasOwn(data.conversations, target)) throw new UserError(`No tracked conversation has id ${target}.`);
          createQueued();
        });
      } else {
        createQueued();
      }
      reservedDir = null;

      const startLine = "[codex] starting " + kind + " · " + modelEffort + " · " + level +
        (threadId ? " · thread " + threadId : "");
      const shim = waitShimPath();
      const waitArgv = [shim, ...(runtimeFile ? ["--runtime", runtimeFile] : []), id];
      const waitCommand = formatWaitCommand(shim, runtimeFile, id);

      return { root, id, detach, sync, startLine, level, modelEffort, workspace: root, runtimeFile, waitCommand, waitArgv };
    } catch (e) {
      if (reservedDir) { try { rmSync(reservedDir, { recursive: true, force: true }); } catch {} }
      throw e;
    }
  } finally {
    if (ownCp) await cp.close();
  }
}

function answerFrom(r, review) {
  if (r.cancelled) {
    const why = r.signal
      ? `The run was stopped: the worker received ${r.signal}.`
      : "The run was cancelled.";
    const partial = String(r.text || "").trim();
    return partial ? `${why}\n\nPartial answer:\n\n${partial}` : why;
  }
  if (r.status === "not_started") return "Codex was not started: no time was left before the deadline.";
  if (r.status === "timed_out") {
    const partial = String(r.text || "").trim();
    return partial
      ? `${partial}\n\n(Codex hit its time limit; the answer above may be incomplete)`
      : "Codex hit its time limit before producing an answer.";
  }
  if (r.status !== "completed") {
    const partial = String(r.text || "").trim();
    const detail = r.error || r.stderr?.trim().split(/\r?\n/).slice(-6).join("\n") || r.status;
    return `Codex failed (${r.status}): ${detail}${partial ? `\n\nPartial answer:\n\n${partial}` : ""}`;
  }
  if (review) {
    const md = renderReview(review);
    if (md) return md;
  }
  const text = String(r.text || "").trim();
  if (text) return text;
  return "Codex returned no answer.";
}

function summarizeReview(review) {
  if (typeof review?.verdict !== "string" || !review.verdict.trim() || !Array.isArray(review.findings)) {
    return { valid: false };
  }
  const counts = { critical: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of review.findings) {
    const severity = finding?.severity;
    if (typeof severity === "string" && Object.hasOwn(counts, severity)) counts[severity]++;
    else counts.other = (counts.other || 0) + 1;
  }
  return { valid: true, verdict: review.verdict.trim(), total: review.findings.length, counts };
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", ...(IS_WIN ? ["SIGBREAK"] : [])];

/**
 * Execute a prepared job as its owning process (used by `job-worker.mjs` and sync runs).
 * Commits owner-staged output + terminal metadata atomically inside one `meta.lock`
 * critical section and applies idempotent ledger updates afterwards.
 */
export async function executeJob(root, id, { onProgress = null, externalStop = null, registerStopTrigger = null } = {}) {
  const paths = jobPaths(id);
  const spec = readJson(paths.spec, null);
  if (!spec) throw new UserError(`Job ${id} has no run spec.`);
  await loadBootId();
  const nonce = process.pid + "-" + randomBytes(12).toString("hex");
  if (!claimJob(id, { pid: process.pid, nonce })) {
    const cur = readJob(id);
    return { ok: false, job: cur, receipt: `Job ${id} was not started (status: ${cur ? cur.status : "missing"}).`, signal: null };
  }

  const log = (line) => {
    appendLog(id, line);
    if (onProgress) try { onProgress(line); } catch {}
  };

  recordOwnerStartId(id, { pid: process.pid, nonce }).catch(() => {});
  const heartbeat = setInterval(() => { if (existsSync(paths.meta)) beat(id, nonce); }, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();
  let signal = null;
  const localStopTriggers = new Set();
  const fireStopTriggers = () => {
    for (const fn of localStopTriggers) {
      try { fn(); } catch {}
    }
  };
  let unregisterExt = null;
  if (registerStopTrigger) {
    unregisterExt = registerStopTrigger(() => fireStopTriggers());
  }

  const onSignal = (sig) => {
    if (signal) process.exit(128 + (osConstants.signals[sig] || 0));
    signal = sig;
    log(`received ${sig}; interrupting Codex`);
    fireStopTriggers();
    try { requestCancel(id, { liveOwner: true }); } catch {}
  };
  for (const s of STOP_SIGNALS) process.on(s, onSignal);

  // A force-closed task may have been pruned while its original worker was asleep.
  const isStopped = () => Boolean(signal) || Boolean(externalStop?.()) || cancelRequested(id) || !existsSync(paths.meta);

  try {
    log(`start ${spec.kind} · ${spec.modelEffort} · ${spec.level}`);
    const deadline = spec.timeoutSec ? performance.now() + spec.timeoutSec * 1000 : null;
    const gitDeadline = () => deadline == null ? null : Date.now() + Math.max(0, deadline - performance.now());
    const safeSnapshot = () => {
      if (deadline != null && deadline - performance.now() <= 1000) return null;
      try {
        return snapshot(root, { timeout: 15000, deadline: gitDeadline() });
      } catch {
        return null;
      }
    };
    const readHead = () => isStopped() ? null : snapshotHead(root, { deadline: Math.min(gitDeadline() ?? Infinity, Date.now() + 3000), timeout: 3000 });
    const beforeHead = readHead();
    const before = isStopped() ? null : safeSnapshot();

    const r = await runCodexTurn(spec.exe, {
      cwd: root,
      codexConfig: spec.codexConfig,
      model: spec.model,
      effort: spec.effort,
      effortCatalog: spec.effortCatalog,
      threadId: spec.threadId,
      forkFromThreadId: spec.forkFromThreadId,
      threadName: spec.threadName,
      prompt: spec.prompt,
      outputSchema: spec.outputSchema,
      nativeReview: spec.nativeReview,
      ephemeral: false,
      timeoutSec: spec.timeoutSec,
      deadline,
    }, {
      onEvent: (e) => {
        if (e.kind === "thread") {
          log(`thread ${e.threadId}${e.model ? ` (${e.model})` : ""}`);
          try { recordJobThread(id, nonce, e.threadId); } catch {}
        }
        else if (e.kind === "turn_started") log("turn started");
        else if (e.kind === "interrupt") log("turn/interrupt sent");
        else if (e.kind === "item") log(`${e.type} ${e.state}: ${e.detail}`);
        else if (e.kind === "denied") log(`declined ${e.display_name}: ${e.reason}`);
        else if (e.kind === "retry") log(`retry ${e.attempt}: ${e.reason}`);
        else if (e.kind === "turn_completed") log(`turn ${e.status}`);
        else if (e.kind === "error") log(`error: ${e.message}`);
      },
      shouldStop: isStopped,
      registerStopTrigger: (fn) => {
        localStopTriggers.add(fn);
        if (isStopped()) { try { fn(); } catch {} }
        return () => localStopTriggers.delete(fn);
      },
    });

    const treeKillUnconfirmed = !r.treeConfirmed;
    if (treeKillUnconfirmed) log("warning: child process tree exit could not be confirmed");

    const cancelled = r.cancelled || (!r.timedOut && isStopped());
    const skipChanges = cancelled || isStopped();
    const changes = skipChanges ? null : diffSnapshots(before, safeSnapshot());
    const changesStatus = skipChanges ? "skipped_cancelled" : changes ? "checked" : "unchecked";
    const afterHead = readHead();
    const gitHead = beforeHead && afterHead ? { before: beforeHead, after: afterHead } : null;
    const tid = normalizeThreadId(r.threadId || spec.threadId);
    const endedAt = new Date().toISOString();

    const ok = !cancelled && !r.timedOut && r.status === "completed";
    const notes = [...(spec.notes || [])];
    for (const rec of r.retries || []) {
      notes.push(`retried ${rec.method} once after Codex overload (${rec.code})`);
    }
    if (r.processExit) notes.push("Codex process exit: " + r.processExit);
    try {
      const nowMs = Date.now();
      const { data: nudgeSnap } = ledger.readSnapshotWithPending();
      const tracked = ledger.list({ snapshot: nudgeSnap });
      let hereThreads = 0;
      let otherThreads = 0;
      const activeTid = tid && spec.kind !== "transfer" ? tid : null;
      for (const c of tracked) {
        if (activeTid && c.id === activeTid) continue;
        const ts = Date.parse(c.lastUsedAt);
        if (Number.isFinite(ts) && nowMs - ts > STALE_NUDGE_MS) {
          if (c.workspace === root) hereThreads++;
          else otherThreads++;
        }
      }
      if (hereThreads > 0 && otherThreads > 0) {
        notes.push(`${hereThreads + otherThreads} tracked Codex conversation(s) (${hereThreads} in this workspace, ${otherThreads} in other workspaces) have not been used through the plugin for over a week; run \`/codex conversations clean\` (or add \`--scope all\`) to review and remove them`);
      } else if (hereThreads > 0) {
        notes.push(`${hereThreads} tracked Codex conversation(s) in this workspace have not been used through the plugin for over a week; run \`/codex conversations clean\` to review and remove them`);
      } else if (otherThreads > 0) {
        notes.push(`${otherThreads} tracked Codex conversation(s) in other workspaces have not been used through the plugin for over a week; run \`/codex conversations clean --scope all\` to review and remove them`);
      }

      let hereStandalone = 0;
      let otherStandalone = 0;
      for (const j of listAllJobs()) {
        if (!isTerminal(j) || jobCategory(j, nudgeSnap.conversations) !== "standalone") continue;
        const ts = jobUpdatedMs(j);
        if (ts != null && nowMs - ts > STALE_NUDGE_MS) {
          if (j.workspace === root) hereStandalone++;
          else otherStandalone++;
        }
      }
      if (hereStandalone > 0 && otherStandalone > 0) {
        notes.push(`${hereStandalone + otherStandalone} standalone Codex job(s) (${hereStandalone} in this workspace, ${otherStandalone} in other workspaces) are older than a week; run \`/codex jobs clean\` (or add \`--scope all\`) to review and remove them`);
      } else if (hereStandalone > 0) {
        notes.push(`${hereStandalone} standalone Codex job(s) in this workspace are older than a week; run \`/codex jobs clean\` to review and remove them`);
      } else if (otherStandalone > 0) {
        notes.push(`${otherStandalone} standalone Codex job(s) in other workspaces are older than a week; run \`/codex jobs clean --scope all\` to review and remove them`);
      }
    } catch {}

    const structuredReview = r.status === "completed" && !spec.nativeReview &&
      (spec.kind === "review" || spec.kind === "adversarial-review");
    const review = structuredReview ? structuredFrom(r.text) : null;
    const reviewSummary = structuredReview ? summarizeReview(review) : null;
    let body = answerFrom({ ...r, cancelled, signal }, reviewSummary?.valid ? review : null);
    if (spec.kind === "transfer" && ok && tid) {
      body += `\n\n---\nContinue with Codex in a terminal, from ${root}:\n\n    codex resume ${tid}\n\n` +
        "This first turn was recorded in `read-only` mode (with no custom permission profile, so it opens cleanly in Codex Desktop App or CLI without config.toml conflicts). " +
        "You can switch back to write permissions anytime in the Codex UI, via `/permissions`, or by running `codex resume " + tid + " -s workspace-write`. " +
        "The plugin does not track or clean up this thread.";
    }

    const cachedModels = readModelCache()?.models || [];
    const modelReceipt = {
      threadConfirmed: Boolean(r.threadConfirmed),
      turnAccepted: Boolean(r.turnAccepted),
      threadModel: modelSlug(r.threadModel, cachedModels),
      threadEffort: r.threadEffort || null,
      requestedModel: modelSlug(spec.model, cachedModels),
      requestedEffort: spec.nativeReview ? null : (spec.effort || null),
      reroutedFromModel: modelSlug(r.reroutedFromModel, cachedModels),
      reroutedModel: modelSlug(r.reroutedModel, cachedModels),
      modelSource: spec.modelSource || (spec.model ? "option" : "codex"),
      effortSource: spec.effortSource || (spec.effort ? "option" : "codex"),
    };

    const footer = renderFooter({
      modelReceipt,
      models: cachedModels,
      modelEffort: spec.modelEffort,
      gitHead,
      level: spec.level,
      threadId: tid,
      jobId: id,
      denied: r.denied,
      changes,
      changesStatus,
      timedOut: r.timedOut,
      status: r.status,
      notes,
    });

    const fullText = `${body}\n\n${footer}`.trim() + "\n";
    const bytes = Buffer.byteLength(fullText, "utf8");
    const lines = fullText.split(/\r?\n/).length - 1;

    // Build idempotent ledger op to persist inside the atomic terminal meta.json commit.
    const ledgerOp = (tid && spec.kind !== "transfer")
      ? {
          opId: "job:" + id + ":" + nonce,
          type: (!spec.threadId || spec.forkFromThreadId) ? "track" : "touch",
          threadId: tid,
          workspace: root,
          hostSession: spec.hostSession || null,
          kind: spec.kind,
          preview: spec.preview,
          jobId: id,
          forkedFrom: normalizeThreadId(spec.forkFromThreadId),
          at: endedAt,
        }
      : null;

    // Stage output under owner nonce; finishJob verifies ownership & non-terminal state
    // inside meta.lock before atomically publishing the result reference and terminal state.
    const stagedOut = paths.stagedOut(nonce);
    writeFileSync(stagedOut, fullText, { encoding: "utf8", mode: 0o600, flag: "wx" });

    const finalJob = finishJob(id, nonce, {
      status: cancelled ? "cancelled" : (ok ? "done" : "failed"),
      endedAt,
      threadId: tid,
      actualModel: r.actualModel || null,
      modelReceipt,
      gitHead,
      turnStatus: r.status,
      turnStopReason: r.stopReason ?? null,
      timedOut: Boolean(r.timedOut),
      treeKillUnconfirmed,
      processExit: r.processExit,
      retries: r.retries || [],
      denied: r.denied,
      changesStatus,
      changesCount: changes?.length ?? null,
      changedFiles: changes,
      reviewSummary,
      hasAnswer: Boolean(r.text?.trim()),
      outputBytes: bytes,
      outputLines: lines,
      ledgerOp,
    }, { stagedOutputPath: stagedOut });

    if (finalJob?.ledgerOp) {
      try { syncPendingLedger({ drainPurges: false }); } catch (e) { log(`ledger sync deferred: ${e.message}`); }
    }
    log(`end ${finalJob ? finalJob.status : "unrecorded"}`);
    const recorded = finalJob || readJob(id);
    const receipt = recorded ? renderWaitReceipt(recorded, buildJobReceiptData(root, recorded)) : `Job ${id} no longer exists.`;
    return { ok: Boolean(finalJob && finalJob.status === "done"), job: finalJob, receipt, fullText: (finalJob?.cancelNotice || "") + fullText, signal };
  } finally {
    clearInterval(heartbeat);
    if (unregisterExt) try { unregisterExt(); } catch {}
    for (const s of STOP_SIGNALS) process.off(s, onSignal);
  }
}

/** Spawn a detached OS worker process for `--detach` jobs (survives MCP server reload/restart). */
export function spawnDetachedWorker(root, id) {
  const canonRoot = canonicalPath(root);
  const child = spawn(process.execPath, [WORKER_SCRIPT, "--cwd", canonRoot, "--job", id], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (err) => {
    try { failQueuedJob(id, `failed to spawn detached worker: ${err.message}`); } catch {}
  });
  child.unref();
  return child;
}

/** Resolve a job record by explicit globally unique ID (or latest job in workspace). */
export function resolveJobRecord(cwd, id = null, { activeOnly = false } = {}) {
  if (id) {
    assertJobId(id);
    let job = findJobById(id);
    if (!job) {
      throw new UserError(`No job ${id} found.`);
    }
    const jobRoot = job.workspace;
    job = reconcile(job);
    if (!job) {
      throw new UserError(`No job ${id} found.`);
    }
    return { root: jobRoot, job };
  }
  const ws = cwd ? resolveWorkspaceRoot(cwd) : resolveWorkspaceRoot(process.cwd());
  const jobs = listJobs(ws).map((j) => reconcile(j)).filter(Boolean);
  const hit = activeOnly ? jobs.find(isActive) : jobs[0];
  if (!hit) {
    throw new UserError(activeOnly ? "No active Codex jobs in this workspace." : "No Codex jobs in this workspace yet.");
  }
  return { root: ws, job: hit };
}

export function buildJobReceiptData(root, job, { waitTimedOut = false } = {}) {
  const terminal = isTerminal(job);
  let outputBytes = 0;
  let outputPresent = false;
  if (terminal) {
    try {
      const stat = lstatSync(jobOutputPath(job));
      outputPresent = stat.isFile();
      if (outputPresent) outputBytes = stat.size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const notice = job.cancelNotice || null;
  const effectiveNotice = cancelNoticePrefix(job, outputPresent && outputBytes > 0);
  const extraLines = effectiveNotice ? countTextLines(effectiveNotice) : 0;
  const outputLines = outputPresent ? (outputBytes === 0 ? 0 : (job.outputLines ?? null)) : 0;
  const changedFiles = Array.isArray(job.changedFiles) ? job.changedFiles : null;
  const changesStatus = job.changesStatus ??
    (changedFiles ? "checked" : job.changesCount === null ? "unchecked" : "unknown");
  return {
    jobId: job.id,
    status: job.status,
    terminal,
    kind: job.kind,
    level: job.level,
    elapsed: formatElapsed(job),
    model: renderModelLabel(job.modelReceipt, job.actualModelEffort || job.modelEffort || "unspecified"),
    threadId: job.threadId ?? null,
    outputPresent,
    outputBytes: outputBytes + Buffer.byteLength(effectiveNotice, "utf8"),
    outputLines: outputLines == null ? null : outputLines + extraLines,
    changesStatus,
    changesCount: changedFiles?.length ?? job.changesCount ?? null,
    changedFiles,
    gitHead: job.gitHead ?? null,
    reviewSummary: job.reviewSummary ?? null,
    blockedActions: [...new Set((job.denied || []).map((d) => d.display_name || d.action).filter(Boolean))],
    retries: (job.retries || []).map(({ method, attempt, code }) => ({ method, attempt, code })),
    timedOut: Boolean(job.timedOut),
    waitTimedOut,
    turnStopReason: job.turnStopReason ?? null,
    partialOutputSaved: outputBytes > 0 && job.hasAnswer === true,
    cancelNotice: notice,
    processExit: job.processExit ?? null,
    treeKillUnconfirmed: Boolean(job.treeKillUnconfirmed),
    terminationNote: terminal && !outputPresent
      ? job.terminationNote || "No result file was published." : null,
  };
}

export function getJobReceipt(root, id, job = readJob(id)) {
  if (!job) throw new UserError("No job " + id + " in " + root + ".");
  const data = buildJobReceiptData(root, job);
  return { job, data, receipt: renderWaitReceipt(job, data) };
}

function noOutput(job) {
  return "(no output recorded; status: " + job.status + (job.summary ? " - " + job.summary : "") + ")\n";
}

function cancelNoticePrefix(job, hasFileContent) {
  const notice = job.cancelNotice || "";
  if (!notice) return "";
  return hasFileContent && !notice.endsWith("\n") ? notice + "\n" : notice;
}

async function outputPage(path, job, start, limit) {
  let present = false;
  let fileBytes = 0;
  try {
    const st = lstatSync(path);
    present = st.isFile();
    if (present) fileBytes = st.size;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const notice = cancelNoticePrefix(job, present && fileBytes > 0);
  const prefix = notice ? notice.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const totalBytes = (present ? fileBytes : 0) + noticeBytes;
  if (!present && !prefix.length) {
    return { lines: [], totalLines: 0, totalBytes: 0, present: false };
  }
  if (present && fileBytes === 0 && !prefix.length) {
    return { lines: [], totalLines: 0, totalBytes: 0, present: true };
  }
  const knownFileLines = present
    ? (fileBytes === 0 ? 0 : (Number.isSafeInteger(job.outputLines) ? job.outputLines : null))
    : 0;
  const total = knownFileLines != null ? knownFileLines + prefix.length : null;
  if (total != null && start > total) return { lines: [], totalLines: total, totalBytes, present };
  const lines = [];
  let number = 0;
  const add = (line) => {
    number++;
    if (number >= start && number - start < limit) lines.push(line);
  };
  prefix.forEach(add);
  if (present && fileBytes > 0 && (total == null || lines.length < limit)) {
    const stream = createReadStream(path, { encoding: "utf8" });
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        add(line);
        if (total != null && lines.length >= limit) break;
      }
    } finally {
      reader.close();
      stream.destroy();
    }
  }
  return { lines, totalLines: total ?? number, totalBytes, present };
}

function requireResultJobId(id) {
  if (typeof id !== "string" || !JOB_ID_RE.test(id)) throw new ArgError("A valid jobId is required.");
}

export async function getJobResult({ cwd = null, id = null, mode, startLine, maxLines, all } = {}) {
  if (mode !== undefined && (typeof mode !== "string" || !["info", "summary", "content"].includes(mode))) {
    throw new ArgError("Invalid result mode. Use info, summary, or content.");
  }
  const effectiveMode = mode ?? "summary";
  const hasStart = startLine !== undefined;
  const hasMax = maxLines !== undefined;
  const hasAll = all !== undefined;

  if (effectiveMode !== "content" && (hasStart || hasMax || hasAll)) {
    throw new ArgError("startLine, maxLines, and all apply only when mode is content.");
  }
  if (hasAll && typeof all !== "boolean") {
    throw new ArgError("all must be a boolean.");
  }
  if (all === true && (hasStart || hasMax)) {
    throw new ArgError("all cannot be combined with startLine or maxLines.");
  }
  if (hasStart && (!Number.isSafeInteger(startLine) || startLine < 1)) {
    throw new ArgError("startLine must be a positive integer.");
  }
  if (hasMax && (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > 2000)) {
    throw new ArgError("maxLines must be an integer between 1 and 2000.");
  }
  requireResultJobId(id);

  const { root, job } = resolveJobRecord(null, id);
  if (isActive(job)) {
    return { ready: false, mode: effectiveMode, job, text: "Job " + job.id + " is still " + job.status + "." };
  }

  const path = jobOutputPath(job);
  if (effectiveMode === "info") {
    const receipt = getJobReceipt(root, job.id, job);
    return {
      ready: true,
      mode: "info",
      job,
      totalLines: receipt.data.outputLines,
      totalBytes: receipt.data.outputBytes ?? 0,
      range: null,
      data: receipt.data,
      text: receipt.receipt,
    };
  }

  if (effectiveMode === "summary") {
    const receipt = getJobReceipt(root, job.id, job);
    const page = await outputPage(path, job, 1, 20);
    const body = page.lines.length
      ? "\n\n---\n" + page.lines.join("\n") +
        (page.totalLines > page.lines.length ? "\n... (" + (page.totalLines - page.lines.length) + " more lines)" : "")
      : (page.present ? "" : "\n\n" + noOutput(job).trimEnd());
    return {
      ready: true,
      mode: "summary",
      job,
      totalLines: page.totalLines,
      totalBytes: page.totalBytes,
      range: null,
      text: receipt.receipt + body,
    };
  }

  // effectiveMode === "content"
  if (all === true) {
    let present = false;
    try { present = lstatSync(path).isFile(); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const fileText = present ? readFileSync(path, "utf8") : "";
    const notice = cancelNoticePrefix(job, fileText.length > 0);
    if (!present && !notice) {
      return { ready: true, mode: "content", job, totalLines: 0, totalBytes: 0, range: null, text: "" };
    }
    const raw = notice + fileText;
    const totalLines = countTextLines(raw);
    const totalBytes = Buffer.byteLength(raw, "utf8");
    return {
      ready: true,
      mode: "content",
      job,
      totalLines,
      totalBytes,
      range: totalLines ? { startLine: 1, endLine: totalLines } : null,
      text: raw,
    };
  }

  const effectiveStart = startLine ?? 1;
  const effectiveMax = maxLines ?? 200;
  const page = await outputPage(path, job, effectiveStart, effectiveMax);
  return {
    ready: true,
    mode: "content",
    job,
    totalLines: page.totalLines,
    totalBytes: page.totalBytes,
    range: page.lines.length ? { startLine: effectiveStart, endLine: effectiveStart + page.lines.length - 1 } : null,
    text: page.lines.join("\n"),
  };
}

function writeBufferAll(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error("Short write while exporting Codex output.");
    offset += written;
  }
}

function samePhysicalPath(a, b) {
  return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Walk every directory segment beneath `baseReal`, creating missing directories and
 * rejecting any symbolic link, Windows NTFS junction, or non-directory component.
 */
function ensureRealSubdirChain(baseReal, segments) {
  let cur = baseReal;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new UserError(`Unsafe path segment "${seg}" in export destination.`);
    }
    cur = join(cur, seg);
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (!st) {
      try {
        mkdirSync(cur, { mode: 0o700 });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UserError(`Refusing to export through symlink or non-directory path: ${cur}`);
    }
  }
  const actual = canonicalPath(cur);
  if (!samePhysicalPath(actual, cur) || !isLexicallyInside(baseReal, actual)) {
    throw new UserError(`Refusing to export through redirected parent directory: ${cur}`);
  }
  return cur;
}

function ensureAllowedRootReal(rootSpec) {
  if (existsSync(rootSpec.real)) {
    const st = lstatSync(rootSpec.real);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UserError(`Export root is not a real directory: ${rootSpec.real}`);
    }
    return rootSpec.real;
  }
  // Artifact directory may not exist yet; create missing tail from nearest existing physical ancestor.
  let anc = rootSpec.real;
  const missing = [];
  while (!existsSync(anc)) {
    const parent = dirname(anc);
    if (parent === anc) throw new UserError(`Export root ancestor does not exist: ${rootSpec.real}`);
    missing.unshift(relative(parent, anc));
    anc = parent;
  }
  const ancReal = canonicalPath(anc);
  return ensureRealSubdirChain(ancReal, missing);
}

/**
 * Shared safe file export primitive for `exportJobResult` and `threads history --dest`.
 * Restricts destinations strictly to the caller's workspace root or current conversation artifact
 * directory, checks every path segment below the root via `lstatSync` against symlinks/reparse
 * points, and uses `O_EXCL` (no-overwrite) or exclusive temp file + `renameSync` (overwrite).
 * Note: path validation assumes a non-adversarial local filesystem (concurrent parent-directory
 * swaps between `lstatSync` and `openSync`/`renameSync` cannot be prevented without OS openat fds).
 */
function writeExportFile({
  root = null,
  cwd = null,
  session = null,
  dest,
  overwrite = false,
  text,
}) {
  if (typeof dest !== "string" || !dest.trim()) throw new UserError("dest is required.");
  if (/\0/.test(dest)) throw new UserError("dest contains an invalid NUL byte.");

  const allowedRoots = [];
  if (root) {
    allowedRoots.push({ raw: resolve(root), real: canonicalPath(root) });
    if (cwd && !samePhysicalPath(resolve(cwd), resolve(root))) {
      const rawCwd = resolve(cwd);
      if (samePhysicalPath(canonicalPath(rawCwd), canonicalPath(root))) {
        allowedRoots.push({ raw: rawCwd, real: canonicalPath(root) });
      }
    }
  }
  const hostId = resolveHostSession(session).id;
  const hostRec = hostId ? readHostSession(hostId) : null;
  if (hostRec?.artifactDirectoryPath) {
    allowedRoots.push({
      raw: resolve(hostRec.artifactDirectoryPath),
      real: canonicalPath(hostRec.artifactDirectoryPath),
    });
  }

  if (!isAbsolute(dest) && !root) {
    throw new ArgError("workspace is required to resolve a relative dest.");
  }
  if (!allowedRoots.length) {
    throw new UserError("No allowed export root is available: pass workspace or bind an Antigravity session.");
  }
  const rawTarget = isAbsolute(dest) ? resolve(dest) : resolve(allowedRoots[0].real, dest);
  let matched = null;
  let rel = null;
  for (const ar of allowedRoots) {
    if (isLexicallyInside(ar.real, rawTarget)) {
      matched = ar;
      rel = relative(ar.real, rawTarget);
      break;
    }
    if (isLexicallyInside(ar.raw, rawTarget)) {
      matched = ar;
      rel = relative(ar.raw, rawTarget);
      break;
    }
  }
  if (!matched) {
    throw new UserError(`Refusing to export outside the workspace or conversation artifact directory: ${rawTarget}`);
  }
  if (!rel) {
    throw new UserError(`Refusing to overwrite directory: ${matched.real}`);
  }

  const segs = rel.split(/[\\/]/).filter(Boolean);
  if (!segs.length || segs.some((s) => s === "." || s === "..")) {
    throw new UserError(`Refusing to export to unsafe path: ${rawTarget}`);
  }

  const raw = String(text ?? "");
  const buf = Buffer.from(raw, "utf8");
  const baseReal = ensureAllowedRootReal(matched);
  const parentDir = ensureRealSubdirChain(baseReal, segs.slice(0, -1));
  const leaf = segs[segs.length - 1];
  const target = join(parentDir, leaf);

  const inspectLeaf = () => {
    try {
      return lstatSync(target);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  const existing = inspectLeaf();
  if (existing) {
    if (existing.isSymbolicLink() || existing.isDirectory() || !existing.isFile()) {
      throw new UserError(`Refusing to overwrite symlink or non-regular file: ${target}`);
    }
    if (!overwrite) {
      throw new UserError(`Destination already exists: ${target}. Pass overwrite=true to replace it.`);
    }
  }

  const noFollow = fsConstants.O_NOFOLLOW || 0;
  if (!overwrite) {
    let fd;
    try {
      fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
    } catch (e) {
      if (e.code === "EEXIST") {
        const cur = inspectLeaf();
        if (cur && (cur.isSymbolicLink() || cur.isDirectory() || !cur.isFile())) {
          throw new UserError(`Refusing to overwrite symlink or non-regular file: ${target}`);
        }
        throw new UserError(`Destination already exists: ${target}. Pass overwrite=true to replace it.`);
      }
      if (e.code === "ELOOP") {
        throw new UserError(`Refusing to overwrite symlink or non-regular file: ${target}`);
      }
      throw e;
    }
    try {
      writeBufferAll(fd, buf);
    } catch (e) {
      try { closeSync(fd); } catch {}
      try { unlinkSync(target); } catch {}
      throw e;
    }
    closeSync(fd);
  } else {
    const tmp = join(parentDir, `.${leaf}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    let fd;
    try {
      fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
      writeBufferAll(fd, buf);
      closeSync(fd);
      fd = null;
      if (!samePhysicalPath(canonicalPath(parentDir), parentDir)) {
        throw new UserError(`Refusing to export through redirected parent directory: ${parentDir}`);
      }
      const cur = inspectLeaf();
      if (cur && (cur.isSymbolicLink() || cur.isDirectory() || !cur.isFile())) {
        throw new UserError(`Refusing to overwrite symlink or non-regular file: ${target}`);
      }
      renameSync(tmp, target);
    } catch (e) {
      if (fd != null) { try { closeSync(fd); } catch {} }
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
  }

  return {
    savedTo: target,
    bytes: buf.length,
    lines: countTextLines(raw),
  };
}

/**
 * Decoupled result export API (`codex_export_result`): writes verbatim `output.md` to
 * a workspace file or the conversation's artifact directory without loading the body
 * into the main agent's LLM context.
 */
export function exportJobResult({ cwd = null, id = null, dest, overwrite = false, session = null } = {}) {
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  const normalizedSession = normalizeSessionArg(session);
  if (typeof dest !== "string" || !dest.trim()) throw new UserError("dest is required.");
  if (/\0/.test(dest)) throw new UserError("dest contains an invalid NUL byte.");
  requireResultJobId(id);
  const { job } = resolveJobRecord(null, id);
  if (isActive(job)) throw new UserError(`Job ${job.id} is still ${job.status}; wait for it to finish before exporting.`);

  const outputPath = jobOutputPath(job);
  if (!existsSync(outputPath)) throw new UserError(`Job ${job.id} has no saved output file.`);
  const fileText = readFileSync(outputPath, "utf8");
  const raw = cancelNoticePrefix(job, fileText.length > 0) + fileText;
  const exportRoot = normalizedCwd ? resolveWorkspaceRoot(normalizedCwd) : null;
  const written = writeExportFile({
    root: exportRoot,
    cwd: normalizedCwd,
    session: normalizedSession,
    dest,
    overwrite: Boolean(overwrite),
    text: raw,
  });
  return { jobId: job.id, ...written };
}

function lastLogLine(id) {
  try {
    const lines = readFileSync(jobPaths(id).log, "utf8").trim().split(/\r?\n/);
    return lines[lines.length - 1].replace(/^\[[^\]]+\]\s*/, "");
  } catch { return ""; }
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw Object.assign(new Error("Tool call cancelled."), { code: "ABORT_ERR" });
}

export async function statusCommand({
  cwd = null, id = null, wait, records, state, category, threadId, scope, timeout, signal = null, requireWorkspace = false,
} = {}) {
  throwIfAborted(signal);
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  const hasWait = wait !== undefined;
  if (hasWait && typeof wait !== "boolean") throw new ArgError("wait must be a boolean.");
  if (id != null && (typeof id !== "string" || !JOB_ID_RE.test(id))) throw new ArgError("Invalid jobId.");
  if (id != null && (records !== undefined || state !== undefined || category !== undefined || threadId !== undefined || scope !== undefined)) {
    throw new ArgError("state, category, threadId, scope, and records apply only when jobId is omitted.");
  }
  if (id == null && hasWait) throw new ArgError("wait requires a jobId.");
  if (timeout !== undefined && (wait !== true || id == null || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_SEC)) {
    throw new ArgError("timeout requires wait and a jobId, and must be between 1 and " + MAX_TIMEOUT_SEC + ".");
  }
  if (state !== undefined && !["all", "active", "finished"].includes(state)) throw new ArgError("state must be all, active, or finished.");
  if (category !== undefined && !["all", "conversation", "standalone"].includes(category)) {
    throw new ArgError("category must be all, conversation, or standalone.");
  }
  if (scope !== undefined && !["workspace", "all"].includes(scope)) throw new ArgError("scope must be workspace or all.");
  if (threadId !== undefined) {
    if (!isThreadId(threadId)) throw new ArgError("threadId must be a full thread UUID.");
    if (scope !== undefined) throw new ArgError("threadId cannot be combined with scope.");
  }
  if (records !== undefined && (!Number.isSafeInteger(records) || records < 1 || records > STATUS_MAX_RECORDS)) {
    throw new ArgError(`records must be an integer between 1 and ${STATUS_MAX_RECORDS}.`);
  }
  if (id != null) {
    const record = resolveJobRecord(null, id);
    let job = await reconcileJobAsync(record.job);
    const shouldWait = wait === true;
    const deadline = shouldWait && timeout != null ? performance.now() + timeout * 1000 : null;
    if (shouldWait) {
      while (isActive(job) && (deadline == null || performance.now() < deadline)) {
        const waitMs = deadline == null ? 1000 : Math.max(1, Math.min(1000, deadline - performance.now()));
        await sleep(waitMs, undefined, signal ? { signal } : undefined);
        job = await reconcileJobAsync(readJob(id));
      }
    }
    throwIfAborted(signal);
    if (!job) throw new UserError("No job " + id + " found.");
    if (isTerminal(job)) {
      const result = getJobReceipt(record.root, id, job);
      return { job, text: result.receipt, data: result.data };
    }

    let note = "";
    if (job.status === "stalled") {
      const staleSec = Math.round(heartbeatAge(job.id) / 1000);
      const age = Number.isFinite(staleSec) ? staleSec + "s" : "age unknown";
      note = job.cancelRequested
        ? " (cancel requested, worker state unconfirmed)"
        : " (no recent heartbeat (" + age + "); verify the worker before force-closing)";
    } else if (job.cancelRequested) {
      note = " (cancelling)";
    }
    const latest = lastLogLine(id);
    const timedOutWait = Boolean(shouldWait && deadline != null);
    const data = { ...buildJobReceiptData(record.root, job, { waitTimedOut: timedOutWait }),
      preview: job.preview || "", latest };
    const out = [[job.id, job.kind, job.level, job.status + note, data.elapsed].join("  ")];
    if (data.preview) out.push("request: " + data.preview);
    out.push(data.model);
    if (job.threadId) out.push("thread: " + job.threadId);
    out.push("latest: " + latest + (timedOutWait ? " (still active after waiting)" : ""));
    return { job, text: out.join("\n"), data };
  }

  const normalizedThread = threadId ? threadId.toLowerCase() : null;
  const effectiveScope = normalizedThread ? "all" : (scope ?? "workspace");
  const effectiveState = state ?? "all";
  const effectiveCategory = category ?? "all";
  if (effectiveScope === "workspace" && requireWorkspace && !normalizedCwd) {
    throw new ArgError("workspace is required for workspace-scoped status listing (pass workspace, scope='all', threadId, or jobId).");
  }
  const ws = effectiveScope === "all"
    ? (normalizedCwd ? resolveWorkspaceRoot(normalizedCwd) : null)
    : resolveWorkspaceRoot(normalizedCwd || process.cwd());
  const rawJobs = effectiveScope === "all" ? listAllJobs() : listJobs(ws);
  const { data: snapshot } = ledger.readSnapshotWithPending();
  const matched = [];
  for (const stored of rawJobs) {
    throwIfAborted(signal);
    if (normalizedThread && normalizeThreadId(stored.threadId) !== normalizedThread) continue;
    const job = isActive(stored) ? await reconcileJobAsync(stored) : stored;
    if (!job) continue;
    if (effectiveState === "finished" && !isTerminal(job)) continue;
    if (effectiveState === "active" && !isActive(job)) continue;
    const cat = jobCategory(job, snapshot.conversations);
    if (effectiveCategory !== "all" && cat !== effectiveCategory) continue;
    matched.push({ job, category: cat });
  }
  throwIfAborted(signal);
  matched.sort((a, b) => compareJobsNewestFirst(a.job, b.job));
  const sliced = matched.slice(0, records ?? 10);
  const jobs = sliced.map((entry) => entry.job);
  const rows = [];
  const data = {
    scope: effectiveScope,
    totalMatched: matched.length,
    jobs: sliced.map(({ job: j, category: cat }) => ({
      jobId: j.id, kind: j.kind ?? null, level: j.level ?? null, status: j.status, category: cat,
      terminal: isTerminal(j), elapsed: formatElapsed(j), updatedAt: jobUpdatedIso(j),
      workspace: j.workspace ?? null, threadId: j.threadId ?? null, outputBytes: j.outputBytes ?? null,
      changesCount: j.changesCount ?? null, reviewSummary: j.reviewSummary ?? null, preview: j.preview || "",
    })),
  };
  for (const [index, { job: j, category: cat }] of sliced.entries()) {
    const tags = [
      cat === "standalone" ? "standalone" : null,
      j.status === "stalled"
        ? (j.cancelRequested ? "stalled: cancel unconfirmed" : "stalled: no recent heartbeat")
        : j.treeKillUnconfirmed ? "exit unconfirmed" : null,
      effectiveScope === "all" && j.workspace ? j.workspace : null,
    ].filter(Boolean);
    const suffix = tags.length ? " [" + tags.join(", ") + "]" : "";
    rows.push([j.id, String(j.kind || "").padEnd(18), String(j.level || "").padEnd(5), String(j.status || "").padEnd(9),
      data.jobs[index].elapsed.padStart(7), (j.preview || "") + suffix].join("  "));
    if (isActive(j)) rows.push("    latest: " + lastLogLine(j.id));
  }
  const emptyText = effectiveScope === "all"
    ? "No matching Codex jobs across workspaces."
    : "No matching Codex jobs in this workspace.";
  return { jobs, data, text: rows.length ? rows.join("\n") : emptyText };
}

export async function cancelCommand({ cwd = null, id = null, all, force, requireWorkspace = false } = {}) {
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  validateCancelArgs({ id, all, force });
  if (all === true) {
    if (requireWorkspace && !normalizedCwd) {
      throw new ArgError("workspace is required when all=true.");
    }
    const root = resolveWorkspaceRoot(normalizedCwd || process.cwd());
    const active = (await Promise.all(listJobs(root).map((job) => reconcileJobAsync(job)))).filter(isActive);
    const cancelled = [];
    for (const job of active) if (requestCancel(job.id)) cancelled.push(job.id);
    return { cancelled, text: "Cancel requested for " + cancelled.length + " job(s)." };
  }
  const forceClose = force === true;
  const record = resolveJobRecord(null, id);
  const job = await reconcileJobAsync(record.job);
  if (forceClose && job?.status !== "stalled") throw new UserError("Force requires a stalled job whose heartbeat has not recovered.");
  if (!isActive(job)) return { cancelled: [], text: "Job " + record.job.id + " is already " + (job?.status || "gone") + "." };
  const result = requestCancel(job.id, { force: forceClose });
  if (!result) return { cancelled: [], text: "Job " + job.id + " has already ended." };
  return { cancelled: [job.id], text: forceClose
    ? "Force-closed job " + job.id + " locally; Codex process cleanup unconfirmed."
    : result.status === "cancelled" ? "Cancelled job " + job.id + "." : "Cancel requested for job " + job.id + "." };
}

export async function modelsCommand({ refresh = false } = {}, { controlPlane = null, signal = null } = {}) {
  throwIfAborted(signal);
  const exe = requireCodex();
  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const ownCp = !controlPlane;
  try {
    const [list, cfgRes] = await Promise.all([
      cp.listModels(exe, { force: refresh, signal }),
      cp.readConfig(exe, canonicalPath(tmpdir()), { signal }),
    ]);
    throwIfAborted(signal);
    const pluginCfg = readConfig();
    const lines = [];
    lines.push(`Available Codex models (${list.models.length}${list.cached ? (list.stale ? ", stale cache" : ", cached") : ", live"}):`);
    if (!list.models.length) lines.push(`Model directory unavailable (${list.error || list.state}).`);
    for (const m of list.models) {
      const aliases = aliasesFor(m.slug, list.models);
      const effs = m.supportedEfforts?.length ? `efforts: ${m.supportedEfforts.join("/")}` : "";
      const tags = [
        m.isDefault ? "account default" : null,
        aliases.length ? `aliases: ${aliases.join(", ")}` : null,
        effs || null,
      ].filter(Boolean).join(" · ");
      lines.push(`  ${m.slug.padEnd(28)} ${m.label}${tags ? `  [${tags}]` : ""}`);
    }
    const defLabel = savedModelDefaults(pluginCfg, list.models, cfgRes.ok ? cfgRes.config || {} : {});
    lines.push("", `Default for Codex runs: ${defLabel}`);
    if (list.stale) lines.push(`Note: live refresh failed (${list.error}); showing cached list.`);
    return { models: list.models, text: lines.join("\n") };
  } finally {
    if (ownCp) await cp.close();
  }
}

export async function modelCommand({ model = null, effort = null } = {}, { controlPlane = null, signal = null } = {}) {
  throwIfAborted(signal);
  const cfg = readConfig();
  const exe = findCodex();
  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const reset = model != null && String(model).trim().toLowerCase() === "default";
  const targetModel = reset ? null : (model ?? cfg.defaultModel ?? null);
  try {
    const [list, config] = await Promise.all([
      exe ? cp.listModels(exe, { signal }) : null,
      exe && !targetModel ? cp.readConfig(exe, canonicalPath(tmpdir()), { signal }) : null,
    ]);
    throwIfAborted(signal);
    const models = list?.models?.length ? list.models : (readModelCache()?.models || []);
    const codex = config?.ok ? config.config || {} : {};
    if (model == null && effort == null) {
      return { config: cfg, text: "Default for Codex runs: " + savedModelDefaults(cfg, models, codex) };
    }
    let adjustment = null;
    try {
      if (model != null && !String(model).trim()) throw new Error("Model must be a non-empty slug or family alias.");
      const resolved = resolveModel(targetModel, models, effort, {
        defaultModel: codex.model,
        requireKnown: !reset && model != null,
      });
      if (reset) {
        delete cfg.defaultModel;
        delete cfg.defaultEffort;
      } else if (model != null) {
        cfg.defaultModel = resolved.source === "alias" ? String(model).trim() : resolved.model;
        if (effort == null && cfg.defaultEffort != null) {
          const old = cfg.defaultEffort;
          const next = adjustDefaultEffort(old, resolved.entry);
          if (next == null) delete cfg.defaultEffort;
          else cfg.defaultEffort = next;
          if (next !== old) {
            const supported = resolved.entry?.supportedEfforts;
            const range = supported == null ? "unknown" : supported.join(", ") || "no explicit effort supported";
            adjustment = `Adjusted saved effort from ${old} to ${next ?? "Codex default"} for ${resolved.model}. Supported: ${range}.`;
          }
        }
      }
      if (effort != null) cfg.defaultEffort = resolved.effort;
    } catch (error) {
      throw new UserError(error.message);
    }
    writeConfig(cfg);
    const title = reset ? "Reset plugin default model" : "Saved default for Codex runs";
    const label = savedModelDefaults(cfg, models, codex);
    return { config: cfg, text: [title + ": " + label, adjustment].filter(Boolean).join("\n") };
  } finally {
    if (!controlPlane) await cp.close();
  }
}

function formatAge(ms) {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function syncPendingLedger({ drainPurges = true } = {}) {
  ledger.syncJobOps(listAllJobs().filter((job) => job.ledgerOp));
  if (drainPurges) {
    try { ledger.drainPendingJobPurges(); } catch {}
  }
}

async function reconcileAllActiveJobs(signal = null, strict = false) {
  for (const job of strict ? scanActiveJobsStrict() : listAllJobs().filter(isActive)) {
    throwIfAborted(signal);
    try { await reconcileJobAsync(job); } catch {}
  }
  throwIfAborted(signal);
}

function collectOccupiedThreadsFromJobs(jobs) {
  const occupied = new Map();
  for (const job of jobs) {
    if (!isActive(job)) continue;
    for (const id of [job.threadId, job.forkedFromThreadId].map(normalizeThreadId).filter(Boolean)) {
      if (!occupied.has(id) || job.status === "stalled") occupied.set(id, job);
    }
  }
  return occupied;
}

function collectOccupiedThreadsReadOnly(strict = true) {
  return collectOccupiedThreadsFromJobs(strict ? scanActiveJobsStrict() : listAllJobs().filter(isActive));
}

function occupancyMessage(job) {
  return "Job " + job.id + " is " + job.status + "; " + (job.status === "stalled"
    ? "verify its worker, then run /codex cancel " + job.id + " --force to close it locally."
    : "wait for it or cancel it before reusing or deleting the thread.");
}

/** Build recursive `parentThreadId -> descendantIds[]` map from live Codex threads. */
function buildCascadeMap(threads = []) {
  const direct = new Map();
  for (const t of threads) {
    const id = normalizeThreadId(t?.id);
    const parent = normalizeThreadId(t?.parentThreadId);
    if (!id || !parent || id === parent) continue;
    if (!direct.has(parent)) direct.set(parent, []);
    direct.get(parent).push(id);
  }
  const cascade = new Map();
  for (const rootId of direct.keys()) {
    const seen = new Set();
    const stack = [...(direct.get(rootId) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur) || cur === rootId) continue;
      seen.add(cur);
      for (const child of direct.get(cur) || []) stack.push(child);
    }
    cascade.set(rootId, [...seen]);
  }
  return cascade;
}

/**
 * Individually verify entries absent from `codexList.map` via `thread/read`.
 * Only unambiguous `not_found` results go into `verifiedMissingIds`; threads found by
 * `thread/read` (e.g. unarchived between partitions) are merged back into `codexList.map`,
 * and `unknown` errors keep the entry safely in the ledger.
 */
async function verifyMissingThreads(exe, cp, entries, codexList, queriedAt, signal) {
  const verifiedMissingIds = new Set();
  if (!exe || !codexList?.ok || !codexList?.complete) return verifiedMissingIds;
  for (const c of entries) {
    const id = normalizeThreadId(c.id);
    if (!id || codexList.map.has(id)) continue;
    const createdAt = Date.parse(c.createdAt);
    if (Number.isFinite(createdAt) && createdAt >= queriedAt - 5000) continue;
    throwIfAborted(signal);
    const check = await cp.readThread(exe, id, { signal });
    throwIfAborted(signal);
    if (check.state === "not_found") {
      verifiedMissingIds.add(id);
    } else if (check.state === "exists" && check.thread) {
      codexList.map.set(id, check.thread);
      codexList.threads.push(check.thread);
    }
  }
  return verifiedMissingIds;
}

function parentOf(thread) {
  const parent = thread.parentThreadId;
  if (parent != null) {
    if (!isThreadId(parent)) throw new Error("invalid parent UUID");
    return parent.toLowerCase();
  }
  if (thread.source?.subAgent?.thread_spawn || thread.source?.subAgent?.threadSpawn) {
    throw new Error("spawned subagent parent is missing");
  }
  return null;
}

function knownAncestry(id, byId) {
  const visited = new Set();
  while (id) {
    if (visited.has(id) || !byId.has(id)) return false;
    visited.add(id);
    try { id = parentOf(byId.get(id)); }
    catch { return false; }
  }
  return true;
}

async function extendActiveAncestry(exe, cp, byId, occupied, signal) {
  for (const original of occupied.keys()) {
    let id = original;
    const visited = new Set();
    try {
      while (id) {
        throwIfAborted(signal);
        if (!isThreadId(id) || visited.has(id)) throw new Error("invalid or cyclic parent chain at " + id);
        visited.add(id);
        if (!byId.has(id)) {
          const found = await cp.readThread(exe, id, { signal });
          throwIfAborted(signal);
          if (found.state !== "exists" || normalizeThreadId(found.thread?.id) !== id) {
            throw new Error("could not verify " + id + " (" + found.state + ")");
          }
          byId.set(id, found.thread);
        }
        id = parentOf(byId.get(id));
      }
    } catch (error) {
      throwIfAborted(signal);
      throw new UserError("Refusing to delete: active thread " + original + " has unverified ancestry. " + error.message);
    }
  }
}

/**
 * Deterministically order explicitly selected delete targets child-before-parent for known
 * fork dependencies (`forkedFromId` / `forkedFrom`) strictly within `ids`.
 * Always chooses the runnable target with the earliest input position; detects conflicting
 * fork parent metadata and cycles before dispatching any delete RPC.
 */
function orderDeleteTargets(ids, byId, ledgerMap) {
  const indexById = new Map(ids.map((id, idx) => [id, idx]));
  const targetSet = new Set(ids);
  const failed = [];
  const conflicted = new Set();
  const forkParent = new Map();

  for (const id of ids) {
    const remoteParent = normalizeThreadId(byId.get(id)?.forkedFromId);
    const ledgerParent = normalizeThreadId(ledgerMap[id]?.forkedFrom);
    if (remoteParent && ledgerParent && remoteParent !== ledgerParent) {
      conflicted.add(id);
      failed.push({ id, error: `Conflicting fork parent metadata (Codex: ${remoteParent}, ledger: ${ledgerParent}).` });
      continue;
    }
    const parent = remoteParent || ledgerParent;
    if (parent && parent === id) {
      conflicted.add(id);
      failed.push({ id, error: "Cyclic fork metadata (thread references itself)." });
      continue;
    }
    if (parent) forkParent.set(id, parent);
  }

  const remaining = ids.filter((id) => !conflicted.has(id));
  const unlocks = new Map(remaining.map((id) => [id, []]));
  const inDegree = new Map(remaining.map((id) => [id, 0]));
  for (const id of remaining) {
    const parent = forkParent.get(id);
    if (parent && targetSet.has(parent) && !conflicted.has(parent)) {
      unlocks.get(id).push(parent);
      inDegree.set(parent, inDegree.get(parent) + 1);
    }
  }

  const ordered = [];
  const placed = new Set();
  for (;;) {
    let pick = null;
    for (const id of remaining) {
      if (!placed.has(id) && inDegree.get(id) === 0) {
        if (pick === null || indexById.get(id) < indexById.get(pick)) pick = id;
      }
    }
    if (pick === null) break;
    placed.add(pick);
    ordered.push(pick);
    for (const parent of unlocks.get(pick)) {
      inDegree.set(parent, inDegree.get(parent) - 1);
    }
  }

  for (const id of remaining) {
    if (!placed.has(id)) {
      failed.push({ id, error: "Cyclic fork dependency within delete batch." });
    }
  }
  return { ordered, failed };
}

function commitAndDrainThread(targetId) {
  const errors = [];
  const warnings = [];
  let purged = 0;
  let retired = 0;
  let commit;
  try {
    commit = ledger.commitThreadRemoval(targetId);
  } catch (error) {
    return { purged, retired, warnings, errors: ["ledger: " + error.message] };
  }
  for (const err of commit.errors) errors.push(err);
  const queuedIds = commit.queued.map((e) => e.id);
  if (queuedIds.length) {
    try {
      const drained = ledger.drainPendingJobPurges(queuedIds);
      purged += drained.purged;
      retired += drained.retired;
      for (const warn of drained.warnings) warnings.push(warn);
      for (const err of drained.errors) errors.push(err);
      if (drained.deferred > 0) {
        errors.push("jobs: " + drained.deferred + " active job(s) deferred for purge until terminal");
      }
    } catch (error) {
      errors.push("jobs: " + error.message);
    }
  }
  return { purged, retired, warnings, errors };
}

async function releaseThreadBatch(ids, signal) {
  const released = [];
  const skipped = [];
  const localSyncFailed = [];
  const warnings = [];
  let purgedJobs = 0;
  let retiredJobs = 0;

  for (const id of ids) {
    throwIfAborted(signal);
    let commit;
    try {
      await ledger.withThreadLock(id, async () => {
        commit = ledger.commitThreadRemoval(id, {
          checkBeforeRemove: (data, allJobs) => {
            if (!Object.hasOwn(data.conversations, id)) return "not tracked or already released";
            const occupied = collectOccupiedThreadsFromJobs(allJobs || []);
            const job = occupied.get(id);
            return job ? occupancyMessage(job) : null;
          },
        });
        if (commit.skipped) {
          skipped.push({ id, reason: commit.reason });
          return;
        }
        const errors = [...commit.errors];
        const queuedIds = commit.queued.map((e) => e.id);
        if (queuedIds.length) {
          try {
            const drained = ledger.drainPendingJobPurges(queuedIds);
            purgedJobs += drained.purged;
            retiredJobs += drained.retired;
            for (const warn of drained.warnings) warnings.push(warn);
            for (const err of drained.errors) errors.push(err);
            if (drained.deferred > 0) {
              errors.push("jobs: " + drained.deferred + " active job(s) deferred for purge until terminal");
            }
          } catch (error) {
            errors.push("jobs: " + error.message);
          }
        }
        if (errors.length) localSyncFailed.push({ id, outcome: "released", errors, retryable: true });
        else released.push(id);
      }, { signal });
    } catch (error) {
      if (error?.code === "ABORT_ERR" && signal?.aborted) throw error;
      skipped.push({ id, reason: "could not acquire thread lock: " + error.message });
    }
  }

  const header = `Released: ${released.length}. Purged jobs: ${purgedJobs}.` +
    (retiredJobs > 0 ? ` Retired (pending disk cleanup): ${retiredJobs}.` : "");
  const lines = [header];
  for (const id of released) lines.push("Released: " + id + " (remains saved in Codex)");
  for (const entry of skipped) lines.push("Skipped: " + entry.id + " (" + entry.reason + ")");
  for (const entry of localSyncFailed) {
    lines.push("Local sync failed: " + entry.id + " (released: " + entry.errors.join("; ") + ")");
  }
  for (const warn of warnings) lines.push("Note: " + warn);
  return { released, skipped, localSyncFailed, purgedJobs, retiredJobs, warnings, text: lines.join("\n") };
}

async function deleteThreadBatch(exe, cp, ids, codexList, signal) {
  if (!codexList?.ok || !codexList.complete || !codexList.sourceCoverageComplete) {
    throw new UserError("Refusing to delete: Codex thread listing or source coverage is incomplete.");
  }
  const byId = new Map(codexList.map);
  await extendActiveAncestry(exe, cp, byId, collectOccupiedThreadsReadOnly(), signal);
  const cascade = buildCascadeMap([...byId.values()]);
  const { data: ledgerSnap } = ledger.readSnapshotWithPending();
  const { ordered, failed: orderFailed } = orderDeleteTargets(ids, byId, ledgerSnap.conversations);
  const deleted = [];
  const already_absent = [];
  const failed = [...orderFailed];
  const skipped = [];
  const localSyncFailed = [];
  const retainedDescendants = [];
  const warnings = [];
  let purgedJobs = 0;
  let retiredJobs = 0;
  let cancelled = false;

  for (const id of ordered) {
    if (signal?.aborted) { cancelled = true; break; }
    let rootRemoved = false;
    try {
      await ledger.withThreadLock(id, async () => {
        const beforeDispatch = () => {
          try {
            return ledger.withLedgerLock(() => {
              if (!ledger.isTracked(id)) return "not tracked, released, or already deleted";
              const occupied = collectOccupiedThreadsReadOnly();
              const unverified = [...occupied.keys()].find((tid) => !knownAncestry(tid, byId));
              if (unverified) return "active thread " + unverified + " now has unverified ancestry";
              const job = [id, ...(cascade.get(id) || [])].map((tid) => occupied.get(tid)).find(Boolean);
              return job ? occupancyMessage(job) : null;
            });
          } catch (error) {
            return "could not verify local occupancy: " + error.message;
          }
        };

        // Per-thread lock serializes local adopt/release/delete across the remote RPC
        // without holding `conversations.lock`. After dispatch, record the result even if cancelled.
        let result;
        try { result = await cp.deleteThread(exe, id, { signal, beforeDispatch }); }
        catch (error) {
          if (error.code === "ABORT_ERR" && signal?.aborted) { cancelled = true; return; }
          result = { ok: false, error: error.message };
        }
        if (result.outcome === "skipped") {
          skipped.push({ id, reason: result.reason });
          return;
        }
        if (!result.ok && result.outcome !== "not_found") {
          failed.push({ id, error: result.error || "Remote outcome unknown." });
          return;
        }
        const outcome = result.ok ? "deleted" : "already_absent";
        // Commit root immediately before independently verifying cascade descendants.
        const rootCommit = commitAndDrainThread(id);
        purgedJobs += rootCommit.purged;
        retiredJobs += rootCommit.retired;
        for (const warn of rootCommit.warnings) warnings.push(warn);
        if (rootCommit.errors.length) {
          localSyncFailed.push({ id, outcome, errors: rootCommit.errors, retryable: true });
        } else {
          (result.ok ? deleted : already_absent).push(id);
        }
        rootRemoved = true;
      }, { signal });
    } catch (error) {
      if (error?.code === "ABORT_ERR" && signal?.aborted) { cancelled = true; break; }
      failed.push({ id, error: "Could not acquire thread lock: " + error.message });
      continue;
    }
    if (cancelled) break;
    if (!rootRemoved) continue;

    const descendants = cascade.get(id) || [];
    if (descendants.length) {
      let localJobThreads = new Set();
      try {
        localJobThreads = new Set(listAllJobs().filter((j) => j.kind !== "transfer").map((j) => normalizeThreadId(j.threadId)).filter(Boolean));
      } catch (error) {
        warnings.push(`descendant scan for ${id} failed: ${error.message}`);
      }
      const descDeadline = performance.now() + 20000;
      for (const descId of descendants) {
        const hasLocal = ledger.isTracked(descId) || localJobThreads.has(descId);
        if (!hasLocal) continue;
        if (signal?.aborted) {
          cancelled = true;
          retainedDescendants.push({
            id: descId,
            parentId: id,
            reason: `cancelled before verifying descendant; local record retained (manage ${descId} directly)`,
          });
          continue;
        }
        const leftMs = Math.floor(descDeadline - performance.now());
        if (leftMs <= 0) {
          retainedDescendants.push({
            id: descId,
            parentId: id,
            reason: `descendant verification timed out; local record retained (manage ${descId} directly)`,
          });
          continue;
        }
        try {
          await ledger.withThreadLock(descId, async () => {
            const tracked = ledger.isTracked(descId);
            if (!tracked && !localJobThreads.has(descId)) return;
            const checkLeft = Math.max(1000, Math.floor(descDeadline - performance.now()));
            const check = await cp.readThread(exe, descId, { timeoutMs: Math.min(10000, checkLeft), signal });
            if (check?.state === "not_found") {
              const descCommit = commitAndDrainThread(descId);
              purgedJobs += descCommit.purged;
              retiredJobs += descCommit.retired;
              for (const warn of descCommit.warnings) warnings.push(warn);
              if (descCommit.errors.length) {
                retainedDescendants.push({
                  id: descId,
                  parentId: id,
                  reason: `local sync failed: ${descCommit.errors.join("; ")} (manage ${descId} directly)`,
                });
              }
            } else {
              retainedDescendants.push({
                id: descId,
                parentId: id,
                reason: `remote state is ${check?.state || "unknown"}; local record retained (manage ${descId} directly)`,
              });
            }
          }, { timeoutMs: Math.min(10000, leftMs), signal });
        } catch (error) {
          if (error?.code === "ABORT_ERR" && signal?.aborted) {
            cancelled = true;
            retainedDescendants.push({
              id: descId,
              parentId: id,
              reason: `cancelled before verifying descendant; local record retained (manage ${descId} directly)`,
            });
          } else {
            retainedDescendants.push({
              id: descId,
              parentId: id,
              reason: `${error.message}; local record retained (manage ${descId} directly)`,
            });
          }
        }
      }
      if (cancelled) break;
    }
  }

  const header = `Deleted: ${deleted.length}. Already absent: ${already_absent.length}. Purged jobs: ${purgedJobs}.` +
    (retiredJobs > 0 ? ` Retired (pending disk cleanup): ${retiredJobs}.` : "");
  const lines = [header];
  for (const id of deleted) lines.push("Deleted: " + id);
  for (const id of already_absent) lines.push("Already absent: " + id);
  for (const entry of skipped) lines.push("Skipped: " + entry.id + " (" + entry.reason + ")");
  for (const entry of failed) lines.push("Failed: " + entry.id + " (" + entry.error + ")");
  for (const entry of localSyncFailed) {
    lines.push("Local sync failed: " + entry.id + " (" + entry.outcome + ": " + entry.errors.join("; ") + ")");
  }
  for (const entry of retainedDescendants) {
    lines.push(`Retained descendant: ${entry.id} (from ${entry.parentId}: ${entry.reason})`);
  }
  for (const warn of warnings) lines.push("Note: " + warn);
  if (cancelled) lines.push("Cancelled before dispatching the remaining deletions.");
  return { deleted, already_absent, skipped, failed, localSyncFailed, retainedDescendants, purgedJobs, retiredJobs, warnings, cancelled, text: lines.join("\n") };
}

function threadRow(thread, occupied) {
  const job = occupied.get(thread.id);
  const flags = [
    job?.status === "stalled" ? "stalled" : job?.status,
    thread.missing ? "missing in Codex" : null,
    thread.archived ? "archived" : null,
    thread.continuedOutside ? "continued outside plugin" : null,
  ].filter(Boolean);
  const age = Number.isFinite(thread.lastActiveAt) ? formatAge(thread.lastActiveAt) : "activity unknown";
  return "  " + thread.id + "  " + thread.kind + "  " + age + "  " + thread.title +
    (flags.length ? " [" + flags.join(", ") + "]" : "");
}

function deletionPreview(entries, codexList, { select = () => true, signal }) {
  const occupied = ledger.withLedgerLock(() => collectOccupiedThreadsReadOnly());
  const cascade = buildCascadeMap(codexList.threads);
  const candidates = [];
  const skipped = [];
  const rows = [];
  for (const entry of entries) {
    if (!select(entry)) continue;
    const { id, kind, title, workspace, hostSession, lastActiveAt, activeSource, archived,
      missing, continuedOutside, parentThreadId } = entry;
    const descendants = cascade.get(id) || [];
    const job = [id, ...descendants].map((tid) => occupied.get(tid)).find(Boolean);
    if (job) {
      skipped.push({ id, reason: occupancyMessage(job) });
      rows.push(threadRow(entry, occupied) + " - skipped. " + occupancyMessage(job));
      continue;
    }
    candidates.push({ id, kind, title, workspace, hostSession: hostSession ?? null,
      lastActiveAt: Number.isFinite(lastActiveAt) ? lastActiveAt : null,
      activeSource, archived, missing: Boolean(missing), continuedOutside, parentThreadId, descendants });
    rows.push(threadRow(entry, occupied));
  }
  throwIfAborted(signal);
  const sourceCoverageComplete = Boolean(codexList.sourceCoverageComplete);
  const text = ["Preview: " + candidates.length + " tracked Codex conversation(s) selected for review.", ...rows];
  if (!sourceCoverageComplete) text.push("Codex source coverage is incomplete. Deletion is blocked until coverage is complete.");
  text.push("Codex also deletes spawned subagent descendants, and deletion removes associated plugin jobs and unexported outputs. Review the full UUIDs before deletion.");
  return { candidates, skipped, sourceCoverageComplete, text: text.join("\n") };
}

const DISCOVER_DEFAULT_RECORDS = 20;
const DISCOVER_MAX_RECORDS = 100;
const DISCOVER_RESOLVE_BUDGET_MS = 10000;
const DISCOVER_MAX_RESOLUTIONS = 200;
const ADOPT_MAX_BATCH = 100;
const ADOPT_VERIFY_BUDGET_MS = 45000;

function isSubagentThread(thread) {
  if (!thread || typeof thread !== "object") return false;
  if (thread.parentThreadId) return true;
  if (thread.source && typeof thread.source === "object") {
    return Object.hasOwn(thread.source, "subAgent") || Object.hasOwn(thread.source, "sub_agent");
  }
  return false;
}

function verifyRemoteWorkspace(rawCwd, expectedRoot) {
  if (typeof rawCwd !== "string" || !rawCwd.trim() || !isFullyAbsolute(rawCwd)) {
    return {
      ok: false,
      reason: `remote cwd is missing or not an absolute path; pass --force to bind this thread to ${expectedRoot}`,
    };
  }
  let st;
  try { st = statSync(rawCwd); } catch {
    return {
      ok: false,
      reason: `remote cwd ${rawCwd} does not exist on disk; pass --force to bind this thread to ${expectedRoot}`,
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      reason: `remote cwd ${rawCwd} is not a directory; pass --force to bind this thread to ${expectedRoot}`,
    };
  }
  let remoteRoot;
  try {
    remoteRoot = resolveWorkspaceRoot(rawCwd, { timeout: 10000 });
  } catch (error) {
    return {
      ok: false,
      reason: `could not resolve workspace for remote cwd ${rawCwd} (${error.message}); pass --force to bind this thread to ${expectedRoot}`,
    };
  }
  if (remoteRoot !== expectedRoot) {
    return {
      ok: false,
      reason: `belongs to workspace ${remoteRoot}, not ${expectedRoot}; run from ${remoteRoot}, pass --cwd ${remoteRoot}, or pass --force to bind to ${expectedRoot}`,
    };
  }
  return { ok: true, workspace: remoteRoot };
}

function compareDiscoveredThreads(a, b) {
  const ta = Number.isFinite(a.updatedAtMs) ? a.updatedAtMs : null;
  const tb = Number.isFinite(b.updatedAtMs) ? b.updatedAtMs : null;
  if (ta != null && tb != null && tb !== ta) return tb - ta;
  if (tb != null && ta == null) return 1;
  if (ta != null && tb == null) return -1;
  return String(a.id).localeCompare(String(b.id));
}

async function discoverThreads(exe, cp, { root, scope, records, snapshot, signal }) {
  if (!exe) throw new UserError("Codex CLI not found. Install Codex CLI and verify with `/codex setup`.");
  const codexList = await cp.listThreads(exe, { archived: false, signal });
  throwIfAborted(signal);
  if (!codexList?.ok) {
    throw new UserError("Could not list Codex threads: " + (codexList?.detail || "Codex unavailable"));
  }

  const trackedSet = new Set(Object.keys(snapshot.conversations));
  const knownTransfers = new Set();
  try {
    for (const job of listAllJobs()) {
      if (job.kind === "transfer" && isThreadId(job.threadId)) {
        knownTransfers.add(normalizeThreadId(job.threadId));
      }
    }
  } catch {}

  const cwdCache = new Map();
  const resolveDeadline = performance.now() + DISCOVER_RESOLVE_BUDGET_MS;
  let resolutions = 0;
  let workspaceFilterComplete = true;

  const resolveCachedWorkspace = async (rawCwd) => {
    if (typeof rawCwd !== "string" || !rawCwd.trim() || !isFullyAbsolute(rawCwd)) return null;
    const key = IS_WIN ? rawCwd.toLowerCase() : rawCwd;
    if (cwdCache.has(key)) return cwdCache.get(key);
    throwIfAborted(signal);
    const left = resolveDeadline - performance.now();
    if (left <= 0 || resolutions >= DISCOVER_MAX_RESOLUTIONS) {
      workspaceFilterComplete = false;
      return null;
    }
    resolutions++;
    if (resolutions > 1) await new Promise((r) => setImmediate(r));
    throwIfAborted(signal);
    let st;
    try {
      st = statSync(rawCwd);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
        workspaceFilterComplete = false;
      }
      cwdCache.set(key, null);
      return null;
    }
    if (!st.isDirectory()) {
      cwdCache.set(key, null);
      return null;
    }
    const gitLeft = resolveDeadline - performance.now();
    if (gitLeft <= 0) {
      workspaceFilterComplete = false;
      return null;
    }
    let resolved = null;
    try {
      resolved = resolveWorkspaceRoot(rawCwd, { timeout: Math.max(100, Math.min(3000, Math.floor(gitLeft))) });
    } catch {
      workspaceFilterComplete = false;
      resolved = null;
    }
    cwdCache.set(key, resolved);
    return resolved;
  };

  const matched = [];
  for (const t of codexList.threads) {
    throwIfAborted(signal);
    if (trackedSet.has(t.id)) continue;
    if (t.archived === true || t.ephemeral === true || isSubagentThread(t)) continue;
    let resolvedWorkspace = null;
    if (scope === "workspace") {
      resolvedWorkspace = await resolveCachedWorkspace(t.cwd);
      if (resolvedWorkspace !== root) continue;
    }
    matched.push({
      id: t.id,
      title: String(t.name || t.preview || "").replace(/\s+/g, " ").trim(),
      cwd: t.cwd || null,
      workspace: scope === "workspace" ? resolvedWorkspace : null,
      model: t.model || null,
      archived: t.archived,
      forkedFromId: t.forkedFromId || null,
      createdAt: Number.isFinite(t.createdAtMs) ? new Date(t.createdAtMs).toISOString() : null,
      updatedAt: Number.isFinite(t.updatedAtMs) ? new Date(t.updatedAtMs).toISOString() : null,
      updatedAtMs: t.updatedAtMs,
      localTransfer: knownTransfers.has(t.id),
    });
  }

  matched.sort(compareDiscoveredThreads);
  const limit = records ?? DISCOVER_DEFAULT_RECORDS;
  const shown = matched.slice(0, limit);
  const complete = Boolean(codexList.complete && workspaceFilterComplete);
  const sourceCoverageComplete = Boolean(codexList.sourceCoverageComplete);
  const truncated = matched.length > shown.length;

  const outThreads = shown.map(({ updatedAtMs: _ms, ...rest }) => rest);
  const outLines = [];
  if (!shown.length) {
    outLines.push(`No untracked non-archived Codex threads found in ${scope === "all" ? "any workspace" : "this workspace"}.`);
  } else {
    const countLabel = complete && sourceCoverageComplete
      ? (truncated ? `showing ${shown.length} of ${matched.length}` : `${shown.length}`)
      : `showing ${shown.length} of ${matched.length} found so far; incomplete`;
    outLines.push(`Discoverable Codex threads (${scope}, ${countLabel}):`);
    for (const t of shown) {
      const age = Number.isFinite(t.updatedAtMs) ? formatAge(t.updatedAtMs) : "activity unknown";
      const flags = [
        t.localTransfer ? "local transfer" : null,
        scope === "all" && t.cwd ? t.cwd : null,
      ].filter(Boolean);
      outLines.push(
        "  " + t.id + "  " + age + "  " + (t.title || "(no preview)") +
        (flags.length ? " [" + flags.join(", ") + "]" : ""),
      );
    }
  }
  if (!complete || !sourceCoverageComplete) {
    const parts = [];
    if (!codexList.complete) parts.push("Codex thread pagination reached its page cap");
    if (!sourceCoverageComplete) parts.push("Codex source coverage fell back without full sourceKinds");
    if (!workspaceFilterComplete) parts.push("local workspace resolution hit its time/path budget");
    outLines.push("", `Note: discovery was incomplete (${parts.join("; ")}).`);
  }
  if (shown.length) {
    outLines.push("", "Adopt with `/codex threads adopt <uuid>` (add `--force` to bind a thread from another or missing directory to this workspace), or inspect history with `/codex threads history <uuid>`.");
  }
  return {
    scope,
    complete,
    sourceCoverageComplete,
    totalMatched: matched.length,
    truncated,
    threads: outThreads,
    text: outLines.join("\n"),
  };
}

async function adoptThreadBatch(exe, cp, ids, { root, hostSession = null, force = false, signal = null } = {}) {
  if (!exe) throw new UserError("Codex CLI not found. Install Codex CLI and verify with `/codex setup`.");
  const sortedIds = [...ids].sort();
  return ledger.withThreadLocks(sortedIds, async () => {
    throwIfAborted(signal);
    try { ledger.drainPendingJobPurges(); } catch {}

    const alreadyTracked = [];
    const skipped = [];
    const failed = [];
    let remaining = [];

    try {
      ledger.withStrictSyncedLedgerLock((data) => {
        for (const id of ids) {
          if (Object.hasOwn(data.conversations, id)) alreadyTracked.push(id);
          else remaining.push(id);
        }
      });
    } catch (error) {
      for (const id of ids) failed.push({ id, error: "jobs: " + error.message });
      remaining = [];
    }

    const candidates = [];
    if (remaining.length) {
      const verifyDeadline = performance.now() + ADOPT_VERIFY_BUDGET_MS;
      const remainingBudget = () => Math.floor(verifyDeadline - performance.now());

      const activeList = await cp.listThreads(exe, {
        archived: false,
        includedThreadIds: remaining,
        totalTimeoutMs: Math.max(1000, remainingBudget()),
        signal,
      });
      throwIfAborted(signal);
      if (!activeList?.ok) {
        throw new UserError("Could not list Codex threads: " + (activeList?.detail || "Codex unavailable"));
      }
      const missingFromActive = remaining.filter((id) => !activeList.map.has(id));
      let archivedList = null;
      if (missingFromActive.length && remainingBudget() > 0) {
        // Query ALL remaining IDs so any thread archived between the two partition queries is caught.
        archivedList = await cp.listThreads(exe, {
          archived: true,
          includedThreadIds: remaining,
          totalTimeoutMs: Math.max(1000, remainingBudget()),
          signal,
        });
        throwIfAborted(signal);
      }

      const nowIso = new Date().toISOString();
      for (const id of remaining) {
        throwIfAborted(signal);
        // Check archived partition evidence FIRST for every target (catches threads archived mid-batch).
        if (archivedList?.ok && archivedList.map.has(id)) {
          skipped.push({ id, reason: "thread is archived in Codex; unarchive it in Codex before adopting" });
          continue;
        }
        let thread = activeList.map.get(id) || null;
        let fromReadOnly = false;
        if (!thread) {
          const left = remainingBudget();
          if (left <= 0) {
            failed.push({ id, error: "verification_unavailable: adopt verification exceeded its time budget" });
            continue;
          }
          const readRes = await cp.readThread(exe, id, { timeoutMs: Math.min(15000, left), signal });
          throwIfAborted(signal);
          if (readRes?.state === "not_found") {
            failed.push({ id, error: "not_found: thread does not exist in Codex" });
            continue;
          }
          if (readRes?.state === "exists") {
            const rt = readRes.thread;
            if (rt?.ephemeral === true) {
              skipped.push({ id, reason: "ephemeral Codex threads cannot be adopted" });
            } else if (rt?.archived === true) {
              skipped.push({ id, reason: "thread is archived in Codex; unarchive it in Codex before adopting" });
            } else if (rt?.archived === false) {
              if (rt?.ephemeral !== false) {
                failed.push({ id, error: "verification_unavailable: could not verify non-ephemeral status from thread/read" });
              } else {
                thread = rt;
                fromReadOnly = true;
              }
            } else {
              failed.push({
                id,
                error: "verification_unavailable: thread was absent from Codex active/archived listings and thread/read omits archived status",
              });
            }
          } else {
            failed.push({ id, error: "verification_unavailable: " + (readRes?.error || "could not verify thread in Codex") });
          }
          if (!thread) continue;
        }

        if (thread.ephemeral === true || (fromReadOnly && thread.ephemeral !== false)) {
          skipped.push({ id, reason: "ephemeral Codex threads cannot be adopted" });
          continue;
        }
        if (isSubagentThread(thread)) {
          skipped.push({ id, reason: "subagent threads cannot be adopted" });
          continue;
        }
        if (!force) {
          const wsCheck = verifyRemoteWorkspace(thread.cwd, root);
          if (!wsCheck.ok) {
            skipped.push({ id, reason: wsCheck.reason });
            continue;
          }
        }

        const createdAt = Number.isFinite(thread.createdAtMs) ? new Date(thread.createdAtMs).toISOString() : nowIso;
        candidates.push({
          id,
          workspace: root,
          hostSession,
          forkedFrom: thread.forkedFromId || null,
          preview: thread.name || thread.preview || "",
          createdAt,
          lastUsedAt: nowIso,
        });
      }
    }

    let adopted = [];
    if (candidates.length) {
      let occupied = null;
      const commit = ledger.commitAdoptedThreads(candidates, {
        checkBeforeAdopt: (tid, _data, allJobs) => {
          occupied ??= collectOccupiedThreadsFromJobs(allJobs);
          const occ = occupied.get(tid);
          return occ ? occupancyMessage(occ) : null;
        },
      });
      if (!commit.ok) {
        const msg = commit.errors.join("; ");
        for (const cand of candidates) failed.push({ id: cand.id, error: msg });
      } else {
        adopted = commit.adopted;
        for (const id of commit.alreadyTracked) alreadyTracked.push(id);
        for (const entry of commit.skipped) skipped.push(entry);
      }
    }

    const headerParts = [`Adopted: ${adopted.length}.`];
    if (alreadyTracked.length) headerParts.push(`Already tracked: ${alreadyTracked.length}.`);
    if (skipped.length) headerParts.push(`Skipped: ${skipped.length}.`);
    if (failed.length) headerParts.push(`Failed: ${failed.length}.`);
    const lines = [headerParts.join(" ")];
    if (adopted.length) {
      lines.push(`Workspace: ${root} | Host session: ${hostSession || "(unbound)"}`);
    }
    for (const entry of adopted) {
      const tag = force ? " [bound via --force]" : "";
      lines.push(`Adopted: ${entry.id} (${entry.preview || "(no preview)"})${tag}`);
    }
    for (const id of alreadyTracked) lines.push(`Already tracked: ${id}`);
    for (const entry of skipped) lines.push(`Skipped: ${entry.id} (${entry.reason})`);
    for (const entry of failed) lines.push(`Failed: ${entry.id} (${entry.error})`);
    if (adopted.length) {
      lines.push(
        "",
        "Note: adopted threads enter plugin management and future cleanup previews (deletion is executed by Codex and also deletes spawned subagent descendants; status reflects Codex at adopt time).",
        `Next: continue with \`/codex ask --resume ${adopted[0].id} --prompt "..."\` (bare \`--resume\` selects only threads used through the plugin).`,
      );
    }
    return {
      workspace: root,
      hostSession,
      force: Boolean(force),
      adopted: adopted.map((e) => e.id),
      alreadyTracked,
      skipped,
      failed,
      text: lines.join("\n"),
    };
  }, { signal });
}

const HISTORY_DEFAULT_MAX_TURNS = 1;
const HISTORY_MAX_TURNS = 100;

async function readThreadHistoryAction(
  exe,
  cp,
  {
    threadId,
    root,
    cwd,
    session = null,
    mode = "summary",
    startTurn = null,
    maxTurns = HISTORY_DEFAULT_MAX_TURNS,
    all = false,
    includeToolOutput = false,
    dest = null,
    overwrite = false,
    snapshot,
    signal = null,
  },
) {
  if (!exe) throw new UserError("Codex CLI not found. Install Codex CLI and verify with `/codex setup`.");
  const tid = normalizeThreadId(threadId);
  const historyRes = await cp.readThreadHistory(exe, tid, {
    mode,
    startTurn,
    maxTurns,
    all,
    transformInfoTurn: mode === "info" ? (t, idx) => analyzeTurn(t, idx + 1, { keepItems: false }) : null,
    signal,
  });
  throwIfAborted(signal);
  if (historyRes.state === "not_found") {
    throw new UserError(`No Codex thread found with id ${tid}.`);
  }
  if (historyRes.state !== "exists" || !historyRes.thread) {
    throw new UserError(`Could not read Codex thread ${tid}: ${historyRes.error || "Codex unavailable"}`);
  }

  const selectedTurns = historyRes.turns || [];
  const totalTurns = historyRes.totalTurns ?? selectedTurns.length;
  const range = historyRes.range ?? null;
  const hasMoreBefore = Boolean(historyRes.hasMoreBefore);
  const hasMoreAfter = Boolean(historyRes.hasMoreAfter);
  const trackedEntry = Object.hasOwn(snapshot.conversations, tid) ? snapshot.conversations[tid] : null;

  const rendered = renderThreadHistory({
    thread: historyRes.thread,
    trackedEntry,
    turns: selectedTurns,
    totalTurns,
    mode,
    range,
    includeToolOutput,
  });

  if (dest) {
    // Allowed export roots come strictly from caller workspace + current session artifact dir
    // (never remote thread.cwd or another session's binding).
    const written = writeExportFile({
      root,
      cwd,
      session,
      dest,
      overwrite,
      text: rendered.text + "\n",
    });
    const spanLabel = range ? `turns ${range.startTurn}..${range.endTurn} of ${totalTurns}` : `0 of ${totalTurns} turns`;
    return {
      threadId: tid,
      tracked: Boolean(trackedEntry),
      mode,
      totalTurns,
      range,
      hasMoreBefore,
      hasMoreAfter,
      savedTo: written.savedTo,
      bytes: written.bytes,
      lines: written.lines,
      text: `Exported Codex thread ${tid} history (${mode}, ${spanLabel}, ${written.lines} lines, ${written.bytes} bytes) to: ${written.savedTo}`,
    };
  }

  return {
    threadId: tid,
    tracked: Boolean(trackedEntry),
    mode,
    totalTurns,
    range,
    hasMoreBefore,
    hasMoreAfter,
    turns: rendered.turns,
    text: rendered.text,
  };
}

export async function threadsCommand(
  {
    cwd = null,
    action,
    scope,
    records,
    threadIds,
    force,
    threadId,
    mode,
    startTurn,
    maxTurns,
    all,
    includeToolOutput,
    dest,
    overwrite,
    session = null,
  } = {},
  { controlPlane = null, signal = null, requireWorkspace = false } = {},
) {
  throwIfAborted(signal);
  if (!["discover", "adopt", "history"].includes(action)) {
    throw new ArgError(`Specify a threads action: discover, adopt, or history.`);
  }
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  const normalizedSession = normalizeSessionArg(session);

  const hasScope = scope !== undefined;
  const hasRecords = records !== undefined;
  const hasThreadIds = threadIds !== undefined;
  const hasForce = force !== undefined;
  const hasThreadId = threadId !== undefined;
  const hasMode = mode !== undefined;
  const hasStartTurn = startTurn !== undefined;
  const hasMaxTurns = maxTurns !== undefined;
  const hasAll = all !== undefined;
  const hasIncludeToolOutput = includeToolOutput !== undefined;
  const hasDest = dest !== undefined;
  const hasOverwrite = overwrite !== undefined;

  let targets = null;
  let effectiveMode = "summary";
  let effectiveMaxTurns = HISTORY_DEFAULT_MAX_TURNS;

  if (action === "discover") {
    if (hasThreadIds || hasForce || hasThreadId || hasMode || hasStartTurn || hasMaxTurns || hasAll || hasIncludeToolOutput || hasDest || hasOverwrite) {
      throw new ArgError("Only scope and records apply to threads discover.");
    }
    if (hasScope && (typeof scope !== "string" || !["workspace", "all"].includes(scope))) {
      throw new ArgError("threads discover scope must be workspace or all.");
    }
    if (hasRecords && (!Number.isSafeInteger(records) || records < 1 || records > DISCOVER_MAX_RECORDS)) {
      throw new ArgError(`records must be an integer between 1 and ${DISCOVER_MAX_RECORDS}.`);
    }
  } else if (action === "adopt") {
    if (hasScope || hasRecords || hasThreadId || hasMode || hasStartTurn || hasMaxTurns || hasAll || hasIncludeToolOutput || hasDest || hasOverwrite) {
      throw new ArgError("Only threadIds and force apply to threads adopt.");
    }
    if (hasForce && typeof force !== "boolean") {
      throw new ArgError("force must be a boolean.");
    }
    if (!Array.isArray(threadIds) || !threadIds.length || !threadIds.every(isThreadId)) {
      throw new ArgError("Provide one or more full thread UUIDs.");
    }
    targets = [...new Set(threadIds.map((id) => id.toLowerCase()))];
    if (targets.length > ADOPT_MAX_BATCH) {
      throw new ArgError(`Adopt at most ${ADOPT_MAX_BATCH} threads per call.`);
    }
  } else {
    // action === "history"
    if (hasScope || hasRecords || hasThreadIds || hasForce) {
      throw new ArgError("scope, records, threadIds, and force do not apply to threads history.");
    }
    if (!isThreadId(threadId)) {
      throw new ArgError("Provide exactly one full thread UUID for threads history.");
    }
    if (hasMode && (typeof mode !== "string" || !["info", "summary", "content"].includes(mode))) {
      throw new ArgError("Invalid history mode. Use info, summary, or content.");
    }
    effectiveMode = mode ?? "summary";
    if (effectiveMode === "info" && (hasStartTurn || hasMaxTurns || hasAll)) {
      throw new ArgError("startTurn, maxTurns, and all apply only when mode is summary or content.");
    }
    if (hasAll && typeof all !== "boolean") {
      throw new ArgError("all must be a boolean.");
    }
    if (all === true && (hasStartTurn || hasMaxTurns)) {
      throw new ArgError("all cannot be combined with startTurn or maxTurns.");
    }
    if (hasStartTurn && (!Number.isSafeInteger(startTurn) || startTurn < 1)) {
      throw new ArgError("startTurn must be a positive integer.");
    }
    if (hasMaxTurns && (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > HISTORY_MAX_TURNS)) {
      throw new ArgError(`maxTurns must be an integer between 1 and ${HISTORY_MAX_TURNS}.`);
    }
    effectiveMaxTurns = maxTurns ?? HISTORY_DEFAULT_MAX_TURNS;
    if (hasIncludeToolOutput) {
      if (effectiveMode !== "content") {
        throw new ArgError("includeToolOutput applies only when mode is content.");
      }
      if (typeof includeToolOutput !== "boolean") {
        throw new ArgError("includeToolOutput must be a boolean.");
      }
    }
    if (hasDest && (typeof dest !== "string" || !dest.trim() || /\0/.test(dest))) {
      throw new ArgError("dest must be a non-empty file path.");
    }
    if (hasOverwrite) {
      if (!hasDest) throw new ArgError("overwrite requires dest (--dest).");
      if (typeof overwrite !== "boolean") throw new ArgError("overwrite must be a boolean.");
    }
  }

  const needsWorkspace = action === "adopt" ||
    (action === "discover" && (scope ?? "workspace") === "workspace") ||
    (action === "history" && hasDest && !isAbsolute(dest));
  if (needsWorkspace && requireWorkspace && !normalizedCwd) {
    throw new ArgError(`workspace is required for threads ${action}` +
      (action === "discover" ? " with scope='workspace' (pass workspace or scope='all')." :
        action === "history" ? " when dest is relative." : "."));
  }

  const exe = findCodex();
  const root = normalizedCwd
    ? resolveWorkspaceRoot(normalizedCwd)
    : (needsWorkspace ? resolveWorkspaceRoot(process.cwd()) : null);
  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const ownCp = !controlPlane;

  try {
    if (action === "adopt") {
      await reconcileAllActiveJobs(signal, true);
      return await adoptThreadBatch(exe, cp, targets, {
        root,
        hostSession: resolveHostSession(normalizedSession).id,
        force: force === true,
        signal,
      });
    }

    const readSnapshot = ledger.readSnapshotWithPending().data;
    if (action === "discover") {
      return await discoverThreads(exe, cp, {
        root,
        scope: scope ?? "workspace",
        records,
        snapshot: readSnapshot,
        signal,
      });
    }

    return await readThreadHistoryAction(exe, cp, {
      threadId: threadId.toLowerCase(),
      root,
      cwd: normalizedCwd,
      session: normalizedSession,
      mode: effectiveMode,
      startTurn: hasStartTurn ? startTurn : null,
      maxTurns: effectiveMaxTurns,
      all: all === true,
      includeToolOutput: includeToolOutput === true,
      dest: hasDest ? dest : null,
      overwrite: overwrite === true,
      snapshot: readSnapshot,
      signal,
    });
  } finally {
    if (ownCp) await cp.close();
  }
}

export async function conversationsCommand(
  { cwd = null, action = "list", scope, session = null, id, ids, olderThan, all } = {},
  { controlPlane = null, signal = null, requireWorkspace = false } = {},
) {
  throwIfAborted(signal);
  if (!["list", "show", "release", "clean", "delete"].includes(action)) {
    throw new ArgError(`Unknown conversations action "${action}". Use list, show, release, clean, or delete.`);
  }
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  const normalizedSession = normalizeSessionArg(session);
  const idProvided = id !== undefined && id !== null;
  const idsProvided = ids !== undefined && ids !== null;
  if (idsProvided && !Array.isArray(ids)) {
    throw new ArgError("ids must be an array of full conversation UUIDs.");
  }
  const idList = idsProvided ? ids : [];
  const hasIds = idList.length > 0;
  const hasAgeOpt = olderThan !== undefined && olderThan !== null;
  const hasAllOpt = all !== undefined && all !== null;
  const selectAll = all === true;
  if (hasAllOpt && typeof all !== "boolean") {
    throw new ArgError("all must be a boolean.");
  }
  let targets = null;
  let maxAgeMs = null;

  if (action === "list") {
    if (idProvided) throw new ArgError("id applies only to conversations show.");
    if (idsProvided) throw new ArgError("ids apply only to release, clean, or delete.");
    if (hasAllOpt || hasAgeOpt) throw new ArgError("olderThan and all apply only to conversations clean.");
    if (scope !== undefined && !["session", "workspace", "all"].includes(scope)) {
      throw new ArgError("scope must be session, workspace, or all.");
    }
  } else if (action === "show") {
    if (idsProvided) throw new ArgError("conversations show uses id, not ids.");
    if (scope !== undefined || hasAllOpt || hasAgeOpt) {
      throw new ArgError("scope, olderThan, and all do not apply to conversations show.");
    }
    if (!idProvided || typeof id !== "string" || !isThreadId(id)) {
      throw new ArgError("Provide one full conversation UUID with id.");
    }
  } else if (action === "clean") {
    if (idProvided) throw new ArgError("id applies only to conversations show.");
    if (scope !== undefined && !["workspace", "all"].includes(scope)) {
      throw new ArgError("conversations clean scope must be workspace or all.");
    }
    if (idsProvided) {
      if (scope !== undefined || hasAllOpt || hasAgeOpt) {
        throw new ArgError("Cannot combine explicit conversation UUIDs with scope, olderThan, or all.");
      }
      if (!hasIds || !idList.every(isThreadId)) throw new ArgError("Provide one or more full conversation UUIDs.");
      targets = [...new Set(idList.map((entryId) => entryId.toLowerCase()))];
    } else {
      if (selectAll && hasAgeOpt) throw new ArgError("Choose either --all or --older-than, not both.");
      const effectiveOlderThan = olderThan ?? "7d";
      maxAgeMs = selectAll ? 0 : parseDuration(effectiveOlderThan);
      if (!selectAll && maxAgeMs == null) throw new UserError("Invalid --older-than duration: " + effectiveOlderThan);
    }
  } else {
    if (idProvided) throw new ArgError("id applies only to conversations show.");
    if (scope !== undefined || hasAllOpt || hasAgeOpt) {
      throw new ArgError("scope, olderThan, and all do not apply to conversations " + action + ".");
    }
    if (!hasIds || !idList.every(isThreadId)) {
      throw new ArgError("Provide one or more full conversation UUIDs.");
    }
    targets = [...new Set(idList.map((entryId) => entryId.toLowerCase()))];
  }

  const exe = findCodex();
  const activeHostSession = resolveHostSession(normalizedSession).id;
  const listScope = action === "list" ? (scope ?? "session") : null;
  if (listScope === "session" && !activeHostSession) {
    throw new UserError("No Antigravity session is bound for scope=session. " + SESSION_SOURCES_HINT + " Or use scope=workspace or scope=all.");
  }
  const needsWorkspace = (action === "list" && listScope === "workspace") ||
    (action === "clean" && !targets && (scope === undefined || scope === "workspace"));
  if (needsWorkspace && requireWorkspace && !normalizedCwd) {
    throw new ArgError(`workspace is required for workspace-scoped conversations ${action} (pass workspace or scope='all').`);
  }
  const root = normalizedCwd
    ? resolveWorkspaceRoot(normalizedCwd)
    : (needsWorkspace ? resolveWorkspaceRoot(process.cwd()) : null);
  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const ownCp = !controlPlane;

  try {
    const isWriteAction = action === "release" || action === "delete";
    if (isWriteAction) {
      syncPendingLedger({ drainPurges: true });
    }
    const readSnapshot = isWriteAction ? null : ledger.readSnapshotWithPending().data;

    if (action === "show") {
      const { ids: matched, errors } = ledger.resolveIds([id], { snapshot: readSnapshot });
      if (errors.length) throw new UserError(errors[0]);
      const entry = ledger.get(matched[0], { snapshot: readSnapshot });
      const outLines = [
        `Conversation: ${entry.id}`,
        `Kind: ${entry.kind}${entry.forkedFrom ? ` (forked from ${entry.forkedFrom})` : ""}`,
        `Workspace: ${entry.workspace}`,
        `Host session: ${entry.hostSession || "(unbound)"}`,
        `Created: ${entry.createdAt}`,
        `Last used by plugin: ${entry.lastUsedAt}`,
        `Jobs: ${entry.jobIds.join(", ") || "(none)"}`,
        `Preview: ${entry.preview || "(none)"}`,
      ];
      return { entry, text: outLines.join("\n") };
    }

    if (action === "release") {
      await reconcileAllActiveJobs(signal, true);
      return await releaseThreadBatch(targets, signal);
    }

    await reconcileAllActiveJobs(signal, action === "clean" || action === "delete");
    const queriedAt = Date.now();
    const codexList = exe ? await cp.listThreads(exe, { archived: "all", signal }) : null;
    throwIfAborted(signal);

    if (action === "delete") return await deleteThreadBatch(exe, cp, targets, codexList, signal);

    if (action === "clean") {
      if (!codexList?.ok || !codexList.complete) {
        throw new UserError("Could not list Codex threads: " + (codexList?.detail || "Codex unavailable or incomplete listing"));
      }
      if (targets) {
        const { ids: matched, errors } = ledger.resolveIds(targets, { snapshot: readSnapshot });
        if (errors.length) throw new UserError(errors.join("\n"));
        const entries = matched.map((id) => ledger.get(id, { snapshot: readSnapshot })).filter(Boolean);
        const missing = await verifyMissingThreads(exe, cp, entries, codexList, queriedAt, signal);
        const annotated = ledger.annotate(entries, codexList, { queriedAt, verifiedMissingIds: missing });
        return { ...deletionPreview(annotated, codexList, { signal }), scope: null };
      }
      const cleanScope = scope ?? "workspace";
      const entries = cleanScope === "all"
        ? ledger.list({ snapshot: readSnapshot })
        : ledger.list({ workspace: root, snapshot: readSnapshot });
      const missing = await verifyMissingThreads(exe, cp, entries, codexList, queriedAt, signal);
      const annotated = ledger.annotate(entries, codexList, { queriedAt, verifiedMissingIds: missing });
      const preview = deletionPreview(annotated, codexList, {
        select: (entry) => selectAll || entry.missing || (entry.activityKnown && queriedAt - entry.lastActiveAt >= maxAgeMs),
        signal,
      });
      return { ...preview, scope: cleanScope };
    }

    const filter = listScope === "all"
      ? { snapshot: readSnapshot }
      : listScope === "workspace"
        ? { workspace: root, snapshot: readSnapshot }
        : { hostSession: activeHostSession, snapshot: readSnapshot };
    const entries = ledger.list(filter);
    const verifiedMissingIds = await verifyMissingThreads(exe, cp, entries, codexList, queriedAt, signal);
    const annotated = ledger.annotate(entries, codexList, { queriedAt, verifiedMissingIds });

    if (!annotated.length) {
      const hint = listScope === "session" ? " Try `--scope workspace` or `--scope all` to widen the view." : "";
      return { scope: listScope, entries: [], text: `No tracked Codex conversations in this ${listScope}.${hint}` };
    }
    const occupied = collectOccupiedThreadsReadOnly(false);
    const outLines = ["Tracked Codex conversations (" + listScope + ", " + annotated.length + "):",
      ...annotated.map((entry) => threadRow(entry, occupied))];
    if (!codexList || !codexList.ok || !codexList.complete) {
      outLines.push("", `Note: live Codex thread list was unavailable (${codexList?.detail || (!exe ? "Codex CLI not found" : "incomplete")}); showing plugin ledger timestamps.`);
    }
    return { scope: listScope, entries: annotated, text: outLines.join("\n") };
  } finally {
    if (ownCp) await cp.close();
  }
}

function lookupJobStrict(id) {
  const paths = jobPaths(id);
  if (!existsSync(paths.dir)) {
    return { job: null, reason: "not found", error: null };
  }
  let strict;
  try {
    strict = readJsonStrict(paths.meta);
  } catch (error) {
    return { job: null, reason: null, error: "jobs: " + error.message };
  }
  if (!strict.exists || !strict.data || strict.data.id !== id) {
    return { job: null, reason: null, error: "jobs: missing or invalid metadata for job " + id };
  }
  return { job: strict.data, reason: null, error: null };
}

function standaloneJobEligibility(job, trackedMap) {
  if (isActive(job)) {
    return { ok: false, reason: "job is still " + job.status + "; wait for it or cancel it first" };
  }
  if (!isTerminal(job)) {
    return { ok: false, reason: "job is not in a terminal state" };
  }
  const tid = normalizeThreadId(job.threadId);
  const entry = tid && Object.hasOwn(trackedMap, tid) ? trackedMap[tid] : null;
  if (entry && jobBelongsToTrackedEntry(job, entry)) {
    return { ok: false, reason: "belongs to tracked conversation " + tid + "; use conversations release or delete instead" };
  }
  if (!jobLedgerAcknowledged(job)) {
    return { ok: false, reason: "job ledger operation is not yet acknowledged" };
  }
  return { ok: true, reason: null };
}

function standaloneJobRow(job, { showWorkspace = false, hasTranscript = false } = {}) {
  const updatedMs = jobUpdatedMs(job);
  const age = updatedMs != null ? formatAge(updatedMs) : "age unknown";
  const flags = [
    hasTranscript ? "has transcript copy" : null,
    showWorkspace && job.workspace ? job.workspace : null,
  ].filter(Boolean);
  return "  " + job.id + "  " + String(job.kind || "job").padEnd(10) + "  " +
    String(job.status || "").padEnd(9) + "  " + age + "  " + (job.preview || "(no preview)") +
    (flags.length ? " [" + flags.join(", ") + "]" : "");
}

export async function jobsCommand(
  { cwd = null, action, scope, jobIds, olderThan, all } = {},
  { signal = null, requireWorkspace = false } = {},
) {
  throwIfAborted(signal);
  const normalizedCwd = normalizeWorkspaceArg(cwd);
  if (!["clean", "delete"].includes(action)) {
    throw new ArgError("Specify a jobs action: clean or delete.");
  }
  const idsProvided = jobIds !== undefined && jobIds !== null;
  if (idsProvided && !Array.isArray(jobIds)) {
    throw new ArgError("jobIds must be an array of job IDs.");
  }
  const idList = idsProvided ? jobIds : [];
  const hasIds = idList.length > 0;
  const hasAgeOpt = olderThan !== undefined && olderThan !== null;
  const hasAllOpt = all !== undefined && all !== null;
  if (hasAllOpt && typeof all !== "boolean") {
    throw new ArgError("all must be a boolean.");
  }
  const selectAll = all === true;
  let targets = null;
  let maxAgeMs = null;

  if (action === "delete") {
    if (scope !== undefined || hasAllOpt || hasAgeOpt) {
      throw new ArgError("scope, olderThan, and all apply only to jobs clean without jobIds.");
    }
    if (!hasIds || !idList.every((id) => typeof id === "string" && JOB_ID_RE.test(id))) {
      throw new ArgError("Provide one or more valid job IDs.");
    }
    targets = [...new Set(idList)];
  } else {
    if (scope !== undefined && !["workspace", "all"].includes(scope)) {
      throw new ArgError("scope must be workspace or all.");
    }
    if (idsProvided) {
      if (scope !== undefined || hasAllOpt || hasAgeOpt) {
        throw new ArgError("Cannot combine explicit job IDs with scope, olderThan, or all.");
      }
      if (!hasIds || !idList.every((id) => typeof id === "string" && JOB_ID_RE.test(id))) {
        throw new ArgError("Provide one or more valid job IDs.");
      }
      targets = [...new Set(idList)];
    } else {
      if (selectAll && hasAgeOpt) throw new ArgError("Choose either --all or --older-than, not both.");
      const effectiveOlderThan = olderThan ?? "7d";
      maxAgeMs = selectAll ? 0 : parseDuration(effectiveOlderThan);
      if (!selectAll && maxAgeMs == null) throw new UserError("Invalid --older-than duration: " + effectiveOlderThan);
    }
  }

  const cleanScope = action === "clean" && !targets ? (scope ?? "workspace") : null;
  if (cleanScope === "workspace" && requireWorkspace && !normalizedCwd) {
    throw new ArgError("workspace is required for workspace-scoped jobs clean (pass workspace, scope='all', or explicit jobIds).");
  }
  const root = cleanScope === "workspace" ? resolveWorkspaceRoot(normalizedCwd || process.cwd()) : null;

  if (action === "clean") {
    await reconcileAllActiveJobs(signal, true);
    const { data: snapshot } = ledger.readSnapshotWithPending();
    const trackedMap = snapshot.conversations;
    const candidates = [];
    const skipped = [];
    const rows = [];
    const showWorkspace = Boolean(targets || cleanScope === "all");

    const addCandidate = (job) => {
      const hasTranscript = existsSync(jobPaths(job.id).transcriptDir);
      candidates.push({
        jobId: job.id,
        kind: job.kind ?? null,
        status: job.status,
        category: "standalone",
        workspace: job.workspace,
        threadId: job.threadId ?? null,
        updatedAt: jobUpdatedIso(job),
        createdAt: job.createdAt ?? null,
        outputBytes: job.outputBytes ?? null,
        hasTranscript,
        preview: job.preview || "",
      });
      rows.push(standaloneJobRow(job, { showWorkspace, hasTranscript }));
    };

    if (targets) {
      for (const id of targets) {
        throwIfAborted(signal);
        const { job, reason, error } = lookupJobStrict(id);
        if (error) throw new UserError(error);
        if (!job) {
          skipped.push({ id, reason });
          rows.push("  " + id + " - skipped. " + reason);
          continue;
        }
        const elig = standaloneJobEligibility(job, trackedMap);
        if (!elig.ok) {
          const hasTranscript = existsSync(jobPaths(job.id).transcriptDir);
          skipped.push({ id, reason: elig.reason });
          rows.push(standaloneJobRow(job, { showWorkspace, hasTranscript }) + " - skipped. " + elig.reason);
          continue;
        }
        addCandidate(job);
      }
    } else {
      const nowMs = Date.now();
      const raw = (cleanScope === "all" ? listAllJobs({ strict: true }) : listJobs(root)).sort(compareJobsNewestFirst);
      for (const job of raw) {
        throwIfAborted(signal);
        if (jobCategory(job, trackedMap) !== "standalone") continue;
        const updatedMs = jobUpdatedMs(job);
        if (!selectAll && (updatedMs == null || nowMs - updatedMs < maxAgeMs)) continue;
        const elig = standaloneJobEligibility(job, trackedMap);
        if (!elig.ok) {
          const hasTranscript = existsSync(jobPaths(job.id).transcriptDir);
          skipped.push({ id: job.id, reason: elig.reason });
          rows.push(standaloneJobRow(job, { showWorkspace, hasTranscript }) + " - skipped. " + elig.reason);
          continue;
        }
        addCandidate(job);
      }
    }
    throwIfAborted(signal);
    const text = [
      "Preview: " + candidates.length + " standalone Codex job(s) selected for review.",
      ...rows,
      "Deletion removes each selected job directory, log, unexported output, and any transfer transcript copy (Codex threads remain in Codex). Review the job IDs before deletion.",
    ].join("\n");
    return { candidates, skipped, scope: cleanScope, text };
  }

  // action === "delete"
  syncPendingLedger({ drainPurges: false });
  await reconcileAllActiveJobs(signal, true);
  const deleted = [];
  const retired = [];
  const skipped = [];
  const failed = [];

  for (const id of targets) {
    throwIfAborted(signal);
    const check = ledger.withSyncedLedgerLock((data) => {
      const { job, reason, error } = lookupJobStrict(id);
      if (error) return { error };
      if (!job) return { skip: reason };
      const elig = standaloneJobEligibility(job, data.conversations);
      if (!elig.ok) return { skip: elig.reason };
      return { target: { id: job.id, workspace: job.workspace } };
    });
    if (check.error) {
      failed.push({ id, error: check.error });
      continue;
    }
    if (check.skip) {
      skipped.push({ id, reason: check.skip });
      continue;
    }
    const res = purgeStandaloneJobDir(check.target);
    if (res.status === "purged" || res.status === "gone") {
      try { ledger.clearPendingJobPurge(check.target.id); } catch {}
      deleted.push(id);
    } else if (res.status === "retired") {
      try { ledger.clearPendingJobPurge(check.target.id); } catch {}
      retired.push({ id, warning: res.warning });
    } else if (res.status === "deferred") {
      skipped.push({ id, reason: res.reason });
    } else {
      failed.push({ id, error: res.error });
    }
  }
  try { ledger.drainPendingJobPurges(); } catch {}

  const header = `Deleted: ${deleted.length}.` +
    (retired.length > 0 ? ` Retired (pending disk cleanup): ${retired.length}.` : "");
  const lines = [header];
  for (const id of deleted) lines.push("Deleted: " + id);
  for (const entry of retired) lines.push("Retired: " + entry.id + (entry.warning ? " (" + entry.warning + ")" : ""));
  for (const entry of skipped) lines.push("Skipped: " + entry.id + " (" + entry.reason + ")");
  for (const entry of failed) lines.push("Failed: " + entry.id + " (" + entry.error + ")");
  return { deleted, retired, skipped, failed, text: lines.join("\n") };
}

export async function setupCommand(
  { probe = false, doctor = false, session = null } = {},
  { controlPlane = null, signal = null } = {},
) {
  throwIfAborted(signal);
  const normalizedSession = normalizeSessionArg(session);
  const probeDir = canonicalPath(tmpdir());
  const lines = ["agy-codex - health check"];
  lines.push(`- Node.js: ${process.version}`);
  const exe = findCodex();
  if (!exe) {
    lines.push("- Codex CLI: NOT FOUND");
    lines.push("  Fix: run `npm install -g @openai/codex`, then `codex login`, or set CODEX_BIN.");
    return { ready: false, text: lines.join("\n") };
  }
  const ver = codexVersion(exe);
  lines.push(`- Codex CLI: ${ver || "unknown version"} (${exe})`);
  if (ver && compareSemver(ver, MIN_CODEX_VERSION) < 0) {
    lines.push(`  Note: older than recommended ${MIN_CODEX_VERSION}; run \`codex update\`.`);
  }

  const cp = controlPlane || new ControlPlane({ idleMs: 0 });
  const ownCp = !controlPlane;
  let ready = false;
  try {
    const [acct, cfg, models, winSb] = await Promise.all([
      cp.readAccount(exe, { signal }),
      cp.readConfig(exe, probeDir, { signal }),
      cp.listModels(exe, { force: true, signal }),
      cp.windowsSandboxReadiness(exe, { signal }),
    ]);
    throwIfAborted(signal);

    if (acct.ok && acct.account) {
      const desc = acct.account.type === "chatgpt"
        ? `ChatGPT (${acct.account.planType || "unknown plan"}${acct.account.email ? `, ${acct.account.email}` : ""})`
        : acct.account.type;
      lines.push(`- Auth: OK (${desc})`);
    } else if (acct.ok && !acct.requiresOpenaiAuth) {
      lines.push("- Auth: OK (external / no OpenAI auth required)");
    } else {
      lines.push(`- Auth: NOT SIGNED IN (${acct.error || "run `codex login` in a terminal"})`);
    }

    if (models.live && models.models.length) {
      lines.push(`- Model list: OK (${models.models.length} models, live)`);
    } else {
      lines.push(`- Model list: ${models.state} (${models.error || "unavailable"})`);
    }

    const pluginCfg = readConfig();
    const setupModels = models.models.length ? models.models : (readModelCache()?.models || []);
    const defaultLabel = savedModelDefaults(pluginCfg, setupModels, cfg.ok ? cfg.config || {} : {});
    lines.push(`- Default for Codex runs: ${defaultLabel}`);

    let sb = sandboxStatus(exe, { windowsReadiness: winSb.status });
    let probeResult = null;
    if (probe) {
      const root = process.env.SystemRoot;
      const shell = IS_WIN ? (isFullyAbsolute(root) ? join(root, "System32", "cmd.exe") : null) : "/bin/sh";
      if (!shell || !existsSync(shell)) {
        probeResult = { ok: false, exitCode: null, error: "probe cannot run: system shell unavailable" };
      } else {
        const token = randomBytes(12).toString("hex");
        const command = IS_WIN ? [shell, "/d", "/c", "echo " + token]
          : [shell, "-c", 'printf "%s\\n" "$1"', "_", token];
        const result = await cp.probeSandbox(exe, probeDir, command, { signal });
        throwIfAborted(signal);
        probeResult = { ok: result.exitCode === 0 && result.stdout?.trim() === token,
          exitCode: result.exitCode ?? null, error: result.error || null };
      }
      saveSandboxProbe(probeResult.ok, probeResult.ok ? "read-only command execution verified" :
        (probeResult.error || "probe command or output verification failed"), exe);
      sb = sandboxStatus(exe, { windowsReadiness: winSb.status });
      lines.push("- Read-only command probe: " + (probeResult.ok ? "PASS" : "FAILED") +
        " (exit " + (probeResult.exitCode ?? "unavailable") + ")");
    }
    lines.push(`- Sandbox: ${sb.available ? "available" : "UNAVAILABLE"} (${sb.method}: ${sb.detail})`);
    if (!sb.available) {
      lines.push("  Fix: enable Codex's OS sandbox on this machine (required by all levels) and re-check with `/codex setup --probe`.");
    }

    const host = resolveHostSession(normalizedSession);
    const hostRec = host.id ? readHostSession(host.id) : null;
    lines.push(`- Host session: ${host.id ? `${host.id} (${host.source}${hostRec?.transcriptPath ? ", transcript recorded" : ""})` : "not bound (SessionStart hook not detected)"}`);
    lines.push(`- Plugin data dir: ${dataDir()}`);

    if (doctor) {
      const doc = codexDoctorJson(exe);
      lines.push(`- codex doctor --json: ${doc.ok ? "OK" : `failed (${doc.error})`}`);
    }

    ready = Boolean((acct.ok && (acct.account || !acct.requiresOpenaiAuth)) && models.models.length && sb.available);
    lines.push(`- Ready: ${ready ? "YES" : "NO"}`);
    return { ready, probe: probeResult, text: lines.join("\n") };
  } finally {
    if (ownCp) await cp.close();
  }
}

export function clearCaches() {
  clearModelCache();
}
