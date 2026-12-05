// Lightweight secret filename/directory pattern matching used for SESSION POLICY
// soft constraints and omitting sensitive filenames from review change overviews.
// (OS-level `deny-read` filesystem rules are intentionally not used.)
import { IS_WIN } from "./paths.mjs";

export const DEFAULT_PATTERNS = [
  ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ecdsa*", "id_ed25519*",
];
/** Names that look like secrets but are meant to be shared. */
export const DEFAULT_EXCLUDES = [
  ".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults", "*.pub",
];
/** Directories with these names are treated as sensitive. */
export const SECRET_DIR_NAMES = ["secrets", ".secrets", "credentials", ".credentials"];

function globToRegExp(pattern) {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`, IS_WIN ? "i" : "");
}

/** Resolve effective pattern lists from plugin config ({ add, remove, exclude }). */
export function effectivePatterns(cfg = {}) {
  const remove = new Set(cfg.remove || []);
  const patterns = [...DEFAULT_PATTERNS.filter((p) => !remove.has(p)), ...(cfg.add || [])];
  const excludes = [...DEFAULT_EXCLUDES, ...(cfg.exclude || [])];
  return { patterns, excludes };
}

export function makeMatcher({ patterns, excludes }) {
  const inc = patterns.map(globToRegExp);
  const exc = excludes.map(globToRegExp);
  return (name) => inc.some((r) => r.test(name)) && !exc.some((r) => r.test(name));
}

/** True when a workspace-relative path is a secret file or sits inside a secret directory. */
export function makePathMatcher(cfg = {}) {
  const matchName = makeMatcher(effectivePatterns(cfg));
  const isSecretDir = (seg) => SECRET_DIR_NAMES.includes(IS_WIN ? seg.toLowerCase() : seg);
  return (relPath) => {
    const parts = String(relPath ?? "").split(/[\\/]/).filter(Boolean);
    if (!parts.length) return false;
    return matchName(parts[parts.length - 1]) || parts.slice(0, -1).some(isSecretDir);
  };
}

/** One concise phrase summarizing active secret patterns for the session policy. */
export function patternsText(cfg = {}) {
  const { patterns } = effectivePatterns(cfg);
  const dirs = SECRET_DIR_NAMES.map((d) => `${d}/`);
  return [...patterns, ...dirs].join(", ");
}
