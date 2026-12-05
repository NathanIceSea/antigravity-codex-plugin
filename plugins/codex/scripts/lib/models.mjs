// Models: live model catalog from Codex `model/list`, cached for 24h keyed by the
// Codex binary fingerprint. Zero hardcoded model names - the lineup changes over time
// and varies by ChatGPT plan or API provider.
import { join } from "node:path";
import { dataDir, ensureDir, readJson, writeJson } from "./paths.mjs";

export const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Family alias patterns matched against live model ids/slugs; newest version wins. */
export const ALIASES = {
  codex: /(?:^|-)codex(?:$|[-.\d])/i,
  gpt: /^gpt-/i,
  mini: /(?:^|-)mini(?:$|[-.\d])/i,
  spark: /(?:^|-)spark(?:$|[-.\d])/i,
  o3: /^o3(?:$|-)/i,
  o4: /^o4(?:$|-)/i,
};

/** Normalize a raw Codex `model/list` item into our internal shape. */
export function normalizeModelEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const slug = String(raw.model || raw.id || "").trim();
  if (!slug) return null;
  const efforts = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
        .map((e) => (typeof e === "string" ? e : e?.reasoningEffort || e?.effort || ""))
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [];
  return {
    id: String(raw.id || slug),
    slug,
    label: String(raw.displayName || slug),
    description: String(raw.description || ""),
    isDefault: Boolean(raw.isDefault),
    hidden: Boolean(raw.hidden),
    defaultEffort: raw.defaultReasoningEffort ? String(raw.defaultReasoningEffort).toLowerCase() : null,
    supportedEfforts: [...new Set(efforts)],
  };
}

function versionOf(slug) {
  const m = /(\d+(?:[.-]\d+)*)/.exec(slug);
  return m ? m[1].split(/[.-]/).map(Number) : [];
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/**
 * Format `"model … · effort …"` for the start line and info footer.
 */
export function modelEffortLabel({ model = null, effort = null, defaultModel = null, defaultEffort = null } = {}) {
  const name = model || (defaultModel ? `Codex's current model (${defaultModel})` : "Codex's current model");
  const eff = effort || (!model && defaultEffort ? defaultEffort : "default");
  return `model ${name} · effort ${eff}`;
}

/**
 * Resolve user `--model` and `--effort` inputs against the live model catalog.
 * Returns `{ model, effort, label, source }`, where `model: null` lets Codex pick its default.
 */
export function resolveModel(input, models = [], effort = null) {
  const eff = effort ? String(effort).trim().toLowerCase() : null;
  const visible = models.filter((m) => !m.hidden);
  const catalog = visible.length ? visible : models;

  const validateEffort = (entry) => {
    if (!eff) return;
    if (entry && entry.supportedEfforts?.length) {
      if (!entry.supportedEfforts.includes(eff)) {
        throw new Error(`Model "${entry.slug}" does not support --effort "${eff}". Supported: ${entry.supportedEfforts.join(", ")}.`);
      }
      return;
    }
    if (!STANDARD_EFFORTS.includes(eff)) {
      throw new Error(`Unknown --effort "${effort}". Use one of: ${STANDARD_EFFORTS.join(", ")}.`);
    }
  };

  if (!input || !String(input).trim()) {
    const def = catalog.find((m) => m.isDefault) || null;
    validateEffort(def);
    return { model: null, effort: eff, label: def?.label || null, source: "default" };
  }

  const raw = String(input).trim();
  const low = raw.toLowerCase();

  const exact = models.find((m) =>
    m.slug.toLowerCase() === low ||
    m.id.toLowerCase() === low ||
    m.label.toLowerCase() === low
  );
  if (exact) {
    validateEffort(exact);
    return { model: exact.slug, effort: eff, label: exact.label, source: "exact" };
  }

  const re = ALIASES[low];
  if (re) {
    const hits = catalog.filter((m) => re.test(m.slug) || re.test(m.label));
    if (!hits.length) {
      const known = catalog.map((m) => m.slug).join(", ") || "(model list unavailable)";
      throw new Error(`No model for alias "${raw}" on this account. Available: ${known}. Run /codex models to see them.`);
    }
    hits.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return compareVersions(versionOf(b.slug), versionOf(a.slug));
    });
    const best = hits[0];
    validateEffort(best);
    return { model: best.slug, effort: eff, label: best.label, source: "alias" };
  }

  // Unknown locally; pass through so Codex validates it against the backend.
  validateEffort(null);
  return { model: raw, effort: eff, label: raw, source: "passthrough" };
}

/** Which aliases resolve to `slug`, for display in `/codex models`. */
export function aliasesFor(slug, models) {
  const names = [];
  for (const alias of Object.keys(ALIASES)) {
    try {
      const r = resolveModel(alias, models);
      if (r.model === slug) names.push(alias);
    } catch {}
  }
  return names;
}

export function needsModelList(input, effort = null) {
  if (!input) return Boolean(effort);
  const low = String(input).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(ALIASES, low) || Boolean(effort);
}

function cacheFile() { return join(dataDir(), "models.json"); }
export function readModelCache() { return readJson(cacheFile(), null); }
export function writeModelCache(entry) { ensureDir(dataDir()); writeJson(cacheFile(), entry); }
export function clearModelCache() { writeModelCache({ fingerprint: null, fetchedAt: null, models: [] }); }

export function cacheIsFresh(entry, fingerprint, now = Date.now()) {
  return Boolean(
    entry &&
    entry.fingerprint === fingerprint &&
    Array.isArray(entry.models) &&
    entry.models.length &&
    entry.fetchedAt &&
    now - Date.parse(entry.fetchedAt) < CACHE_TTL_MS
  );
}
