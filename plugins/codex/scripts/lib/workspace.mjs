// Workspace inspection: before/after change snapshots and review targets
// (dirty, staged, unstaged, commits). Never mutates the repository or index.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { git, gitOrThrow } from "./paths.mjs";

/** Parse `git status --porcelain=v1 -z` output into [{ code, path, from? }]. */
export function parsePorcelainZ(out) {
  const parts = String(out ?? "").split("\0");
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const code = p.slice(0, 2);
    const path = p.slice(3);
    let from = null;
    if (/[RC]/.test(code)) {
      from = parts[i + 1] || null;
      i++;
    }
    entries.push(from ? { code, path, from } : { code, path });
  }
  return entries;
}

/** True when either side of a changed entry (or rename/copy source) matches a secret path. */
export function isSecretEntry(entry, isSecret) {
  return Boolean(entry && (isSecret(entry.path) || (entry.from && isSecret(entry.from))));
}

function budgetOpts(deadline) {
  if (!deadline) return undefined;
  const left = deadline - Date.now();
  if (left <= 0) throw new Error("Timed out before finishing git inspection.");
  return { timeout: 30000, deadline };
}

/**
 * Snapshot of everything git reports as changed or untracked, with size and mtime,
 * so a post-run snapshot reveals files modified during the job. Returns null on failure.
 */
export function snapshot(root, { timeout, deadline } = {}) {
  const r = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    ...(timeout != null ? { timeout } : {}),
    ...(deadline != null ? { deadline } : {}),
  });
  if (!r.ok) return null;
  const map = {};
  for (const { code, path } of parsePorcelainZ(r.stdout)) {
    let sig = "missing";
    try { const st = lstatSync(join(root, path)); sig = `${st.size}:${Math.round(st.mtimeMs)}`; } catch {}
    map[path] = `${code}|${sig}`;
  }
  return map;
}

/** Read the current Git ref and object without changing the index. */
export function snapshotHead(root, { timeout = 3000, deadline = null } = {}) {
  const ref = git(root, ["rev-parse", "--symbolic-full-name", "HEAD"], { timeout, deadline });
  const commit = git(root, ["rev-parse", "--verify", "HEAD"], { timeout, deadline });
  if (!ref.ok || !commit.ok) return null;
  return { ref: ref.stdout.trim(), commit: commit.stdout.trim() };
}

/** Paths whose status or content signature differs between two snapshots; null if unknown. */
export function diffSnapshots(before, after) {
  if (!before || !after) return null;
  const changed = [];
  for (const p of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[p] !== after[p]) changed.push(p);
  }
  return changed.sort();
}

function parseNameStatusZ(out) {
  const parts = String(out ?? "").split("\0");
  const files = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      const from = parts[i++];
      const path = parts[i++];
      if (path) files.push({ status, path, from });
    } else {
      const path = parts[i++];
      if (path) files.push({ status, path });
    }
  }
  return files;
}

export const REVIEW_TARGETS = ["dirty", "staged", "unstaged", "commits"];

function assertSafeRevToken(token, label = "revision") {
  if (typeof token !== "string" || !token) {
    throw new Error(`Invalid ${label}: expected a non-empty Git revision.`);
  }
  if (token.startsWith("-")) {
    throw new Error(`Invalid ${label} "${token}": revision must not start with "-".`);
  }
  if (/[\s\0-\x1f\x7f]/.test(token)) {
    throw new Error(`Invalid ${label} "${token}": whitespace and control characters are not allowed.`);
  }
  if (token.includes("..")) {
    throw new Error(`Invalid ${label} "${token}": unexpected range operator.`);
  }
  return token;
}

/**
 * Parse a `--commits` / `commits` revspec deterministically without invoking Git:
 *   `<rev>`           single commit
 *   `<A>..<B>`        two-dot range (`<B>` defaults to `HEAD`)
 *   `<ref>...<B>`     three-dot merge-base range (`<B>` defaults to `HEAD`)
 */
export function parseCommitsSpec(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("commits requires a non-empty Git revision or range.");
  }
  const s = raw.trim();
  if (s !== raw || /[\s\0-\x1f\x7f]/.test(s)) {
    throw new Error(`Invalid commits specification ${JSON.stringify(raw)}: whitespace and control characters are not allowed.`);
  }
  if (s.startsWith("-")) {
    throw new Error(`Invalid commits specification "${s}": must not start with "-".`);
  }
  if (s.includes("...")) {
    const parts = s.split("...");
    if (parts.length !== 2) {
      throw new Error(`Invalid commits range "${s}": multiple "..." operators are not allowed.`);
    }
    const [leftRaw, rightRaw] = parts;
    const left = assertSafeRevToken(leftRaw, "base revision");
    const right = rightRaw === "" ? "HEAD" : assertSafeRevToken(rightRaw, "head revision");
    return {
      mode: "three-dot",
      left,
      right,
      rightExplicit: rightRaw !== "",
      rightIsHead: right === "HEAD",
      raw: s,
    };
  }
  if (s.includes("..")) {
    const parts = s.split("..");
    if (parts.length !== 2) {
      throw new Error(`Invalid commits range "${s}": multiple ".." operators are not allowed.`);
    }
    const [leftRaw, rightRaw] = parts;
    const left = assertSafeRevToken(leftRaw, "start revision");
    const right = rightRaw === "" ? "HEAD" : assertSafeRevToken(rightRaw, "end revision");
    return { mode: "two-dot", left, right, raw: s };
  }
  const rev = assertSafeRevToken(s, "commit revision");
  return { mode: "single", rev, raw: s };
}

function resolveCommitSha(root, rev, deadline) {
  const res = git(root, ["rev-parse", "--verify", `${rev}^{commit}`], budgetOpts(deadline));
  if (!res.ok) throw new Error(`Cannot resolve commit "${rev}": ${res.stderr.trim().split("\n")[0]}`);
  return res.stdout.trim();
}

/**
 * Describe review scope without reading file contents:
 *   dirty             all uncommitted work (staged, unstaged, untracked)
 *   staged            staged changes (`git diff --cached`)
 *   unstaged          unstaged tracked changes (`git diff`)
 *   commits <spec>    single commit `<rev>`, `<A>..<B>`, or `<ref>...<B>`
 * Returns `{ target, label, files: [{ status, path, from? }], range, commit, commitsSpec }`.
 */
export function changeSummary(root, { target = "dirty", commits = null, deadline = null } = {}) {
  const t = target || "dirty";
  if (!REVIEW_TARGETS.includes(t)) {
    throw new Error(`Unknown review target "${t}". Use dirty, staged, unstaged, or commits.`);
  }
  if (t !== "commits" && commits != null) {
    throw new Error('commits applies only when target is "commits".');
  }
  if (t === "commits") {
    const spec = parseCommitsSpec(commits);
    if (spec.mode === "single") {
      const sha = resolveCommitSha(root, spec.rev, deadline);
      const out = gitOrThrow(root, ["diff-tree", "--root", "--no-commit-id", "-r", "--name-status", "-z", "-M", sha], budgetOpts(deadline));
      return {
        target: "commits",
        label: `commit ${sha.slice(0, 12)}`,
        files: parseNameStatusZ(out),
        range: null,
        commit: sha,
        commitsSpec: spec,
      };
    }
    const leftSha = resolveCommitSha(root, spec.left, deadline);
    const rightSha = resolveCommitSha(root, spec.right, deadline);
    if (spec.mode === "three-dot") {
      const mb = git(root, ["merge-base", leftSha, rightSha], budgetOpts(deadline));
      if (!mb.ok) {
        throw new Error(`Cannot find a merge base between "${spec.left}" and "${spec.right}": ${mb.stderr.trim().split("\n")[0]}`);
      }
      const mbSha = mb.stdout.trim();
      const out = gitOrThrow(root, ["diff", "--name-status", "-z", "-M", `${mbSha}..${rightSha}`], budgetOpts(deadline));
      return {
        target: "commits",
        label: `committed changes (${spec.left}...${spec.right}, ${mbSha.slice(0, 12)}..${rightSha.slice(0, 12)})`,
        files: parseNameStatusZ(out),
        range: `${mbSha}..${rightSha}`,
        commit: null,
        commitsSpec: spec,
      };
    }
    const out = gitOrThrow(root, ["diff", "--name-status", "-z", "-M", `${leftSha}..${rightSha}`], budgetOpts(deadline));
    return {
      target: "commits",
      label: `committed changes (${spec.left}..${spec.right})`,
      files: parseNameStatusZ(out),
      range: `${leftSha}..${rightSha}`,
      commit: null,
      commitsSpec: spec,
    };
  }
  if (t === "staged") {
    const out = gitOrThrow(root, ["diff", "--cached", "--name-status", "-z", "-M"], budgetOpts(deadline));
    return { target: "staged", label: "staged changes", files: parseNameStatusZ(out), range: null, commit: null, commitsSpec: null };
  }
  if (t === "unstaged") {
    const out = gitOrThrow(root, ["diff", "--name-status", "-z", "-M"], budgetOpts(deadline));
    return { target: "unstaged", label: "unstaged changes (tracked files)", files: parseNameStatusZ(out), range: null, commit: null, commitsSpec: null };
  }
  const out = gitOrThrow(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], budgetOpts(deadline));
  const files = parsePorcelainZ(out).map(({ code, path, from }) => (from ? { status: code.trim() || code, path, from } : { status: code.trim() || code, path }));
  return { target: "dirty", label: "uncommitted changes (staged, unstaged and untracked)", files, range: null, commit: null, commitsSpec: null };
}
