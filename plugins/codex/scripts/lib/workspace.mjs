// Workspace inspection: before/after change snapshots and review scopes
// (uncommitted, --base <ref>, --commit <sha>). Never mutates the repository or index.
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

/**
 * Describe review scope without reading file contents:
 *   default        uncommitted work (staged, unstaged, untracked)
 *   base <ref>     committed changes from merge-base(<ref>, HEAD) to HEAD
 *   commit <sha>   changes introduced by a single commit
 * Returns `{ label, files: [{ status, path, from? }], range, commit }`.
 */
export function changeSummary(root, { base = null, commit = null, deadline = null } = {}) {
  if (base && commit) throw new Error("Choose either --base or --commit, not both.");
  if (commit) {
    const rev = git(root, ["rev-parse", "--verify", `${commit}^{commit}`], budgetOpts(deadline));
    if (!rev.ok) throw new Error(`Cannot resolve commit "${commit}": ${rev.stderr.trim().split("\n")[0]}`);
    const sha = rev.stdout.trim();
    const out = gitOrThrow(root, ["diff-tree", "--root", "--no-commit-id", "-r", "--name-status", "-z", "-M", sha], budgetOpts(deadline));
    return { label: `commit ${sha.slice(0, 12)}`, files: parseNameStatusZ(out), range: null, commit: sha };
  }
  if (base) {
    const mb = git(root, ["merge-base", base, "HEAD"], budgetOpts(deadline));
    if (!mb.ok) throw new Error(`Cannot find a merge base between "${base}" and HEAD: ${mb.stderr.trim().split("\n")[0]}`);
    const range = `${mb.stdout.trim()}..HEAD`;
    const out = gitOrThrow(root, ["diff", "--name-status", "-z", "-M", range], budgetOpts(deadline));
    return { label: `committed changes since ${base} (${range.slice(0, 12)}…HEAD)`, files: parseNameStatusZ(out), range, commit: null };
  }
  const out = gitOrThrow(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], budgetOpts(deadline));
  const files = parsePorcelainZ(out).map(({ code, path, from }) => (from ? { status: code.trim() || code, path, from } : { status: code.trim() || code, path }));
  return { label: "uncommitted changes (staged, unstaged and untracked)", files, range: null, commit: null };
}
