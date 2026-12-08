// Models: live model catalog from Codex `model/list`, cached for 24h keyed by the
// Codex binary fingerprint. Zero hardcoded model names - the lineup changes over time
// and varies by ChatGPT plan or API provider.
import { join } from "node:path";
import { dataDir, ensureDir, readJson, writeJson } from "./paths.mjs";

export const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
export const SLUG_RE = /^[a-z0-9][a-z0-9.]*(?:-[a-z0-9.]+)*$/;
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
    : null;
  return {
    id: String(raw.id || slug),
    slug,
    label: String(raw.displayName || slug),
    description: String(raw.description || ""),
    isDefault: Boolean(raw.isDefault),
    hidden: Boolean(raw.hidden),
    defaultEffort: raw.defaultReasoningEffort ? String(raw.defaultReasoningEffort).toLowerCase() : null,
    supportedEfforts: efforts ? [...new Set(efforts)] : null,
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

function catalogSlugs(name, models) {
  const low = name.toLowerCase();
  return [...new Set(models.filter((m) => [m.slug, m.label, m.id].some((value) =>
    typeof value === "string" && value.toLowerCase() === low
  )).map((m) => m.slug))];
}

/** Canonicalize an observed name when the catalog gives it an unambiguous slug. */
export function modelSlug(name, models = []) {
  if (typeof name !== "string" || !name.trim()) return null;
  const value = name.trim();
  if (models.some((m) => m.slug === value)) return value;
  const matches = catalogSlugs(value, models);
  if (matches.length) return matches.length === 1 ? matches[0] : null;
  return SLUG_RE.test(value) ? value : null;
}

const MODEL_PLACEHOLDERS = new Set(["Codex default", "unspecified", "unconfirmed"]);

export function formatModel(model, effort, notes = []) {
  const isSlug = !MODEL_PLACEHOLDERS.has(model) && SLUG_RE.test(model);
  const head = isSlug && effort ? `${model}-${effort}` : model;
  const details = [...notes];
  if (!isSlug && effort) {
    const idx = details.findIndex((n) => n.startsWith("effort: "));
    if (idx >= 0) details[idx] = `effort: ${effort}, ${details[idx].slice("effort: ".length)}`;
    else details.push(`effort: ${effort}`);
  }
  return [head, details.length ? `(${details.join("; ")})` : null].filter(Boolean).join(" ");
}

/** Describe configured/requested values before a thread or turn response is available. */
export function modelEffortLabel({
  model = null, effort = null, modelSource = "option", effortSource = "option",
  defaultModel = null, defaultEffort = null, models = [],
} = {}) {
  const slug = modelSlug(model || defaultModel, models);
  const strength = effort || defaultEffort;
  const modelDefault = modelSource === "plugin" ? "plugin default"
    : modelSource === "codex" || (!model && modelSource === "option") ? "Codex default" : null;
  const effortDefault = effortSource === "plugin" ? "plugin default"
    : effortSource === "codex" || (!effort && effortSource === "option") ? "Codex default" : null;
  let notes = [];
  if (slug && modelDefault && modelDefault === effortDefault) notes = [modelDefault];
  else {
    if (slug && modelDefault) notes.push("model: " + modelDefault);
    if (effortDefault && (slug || effortDefault !== modelDefault)) notes.push("effort: " + effortDefault);
  }
  const placeholder = modelSource === "thread" ? "unspecified" : model ? "unconfirmed" : "Codex default";
  return formatModel(slug || placeholder, strength, notes);
}

export function validateModelEffort(effort, entry = null) {
  if (effort == null) return null;
  const value = String(effort).trim().toLowerCase();
  if (Array.isArray(entry?.supportedEfforts)) {
    if (!entry.supportedEfforts.includes(value)) {
      const choices = entry.supportedEfforts.join(", ") || "(no explicit effort supported)";
      throw new Error(`Model "${entry.slug}" does not support --effort "${effort}". Supported: ${choices}.`);
    }
  } else if (!STANDARD_EFFORTS.includes(value)) {
    throw new Error(`Unknown --effort "${effort}". Use one of: ${STANDARD_EFFORTS.join(", ")}.`);
  }
  return value;
}

/** Keep an existing override, or choose the closest supported replacement for a model switch. */
export function adjustDefaultEffort(effort, entry) {
  const value = String(effort).trim().toLowerCase();
  const supported = entry?.supportedEfforts;
  if (!Array.isArray(supported)) return STANDARD_EFFORTS.includes(value) ? value : null;
  if (supported.includes(value)) return value;
  const choices = STANDARD_EFFORTS.filter((candidate) => supported.includes(candidate));
  const index = STANDARD_EFFORTS.indexOf(value);
  if (index >= 0 && choices.length) {
    return choices.filter((candidate) => STANDARD_EFFORTS.indexOf(candidate) < index).at(-1) || choices[0];
  }
  return supported.includes(entry.defaultEffort) ? entry.defaultEffort : null;
}

/** Resolve a canonical slug or family alias. Unknown canonical slugs go to Codex unless `requireKnown` is set. */
export function resolveModel(input, models = [], effort = null, { defaultModel = null, deferDefault = false, requireKnown = false } = {}) {
  const visible = models.filter((m) => !m.hidden);
  const catalog = visible.length ? visible : models;
  const raw = String(input ?? "").trim();
  const resolved = (model, entry, source) => ({
    model, entry, effort: validateModelEffort(effort, entry), label: entry?.label ?? model, source,
  });
  if (!raw) {
    const entry = deferDefault ? null : defaultModel
      ? models.find((m) => m.slug === modelSlug(defaultModel, models))
      : catalog.find((m) => m.isDefault);
    return resolved(null, entry, "default");
  }
  const exact = models.find((m) => m.slug === raw);
  if (exact) return resolved(exact.slug, exact, "exact");

  if (Object.hasOwn(ALIASES, raw)) {
    if (!models.length) {
      throw Object.assign(new Error(`Model directory unavailable. Cannot resolve alias "${raw}" yet.`), { code: "MODEL_LIST_UNAVAILABLE" });
    }
    const hits = catalog.filter((m) => ALIASES[raw].test(m.slug));
    if (!hits.length) {
      throw new Error(`No model for alias "${raw}" on this account. Run /codex models to see available slugs.`);
    }
    hits.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return compareVersions(versionOf(b.slug), versionOf(a.slug));
    });
    return resolved(hits[0].slug, hits[0], "alias");
  }

  const matches = catalogSlugs(raw, models);
  if (matches.length || !SLUG_RE.test(raw)) {
    const hint = matches.length ? `Use ${matches.join(", ")}. ` : "";
    throw new Error(`${JSON.stringify(raw)} is not a model slug or family alias. ${hint}Run /codex models to see available slugs.`);
  }
  if (requireKnown) {
    if (!models.length) {
      throw Object.assign(new Error("Model directory unavailable. Cannot validate default model yet."), { code: "MODEL_LIST_UNAVAILABLE" });
    }
    throw new Error(`Unknown model ${JSON.stringify(raw)}. Run /codex models to see available slugs.`);
  }
  return resolved(raw, null, "passthrough");
}

/** Shared diagnostic for displaying saved defaults without implying successful validation. */
export function savedModelDefaults(config, models, codex = {}) {
  try {
    const resolved = resolveModel(config.defaultModel, models, config.defaultEffort ?? null, {
      defaultModel: codex.model,
    });
    return modelEffortLabel({
      model: resolved.model,
      effort: resolved.effort,
      modelSource: config.defaultModel ? "plugin" : "codex",
      effortSource: config.defaultEffort ? "plugin" : "codex",
      defaultModel: codex.model,
      defaultEffort: resolved.model ? null : codex.model_reasoning_effort,
      models,
    });
  } catch (error) {
    return error.code === "MODEL_LIST_UNAVAILABLE" ? error.message : "Saved plugin default is invalid. " + error.message;
  }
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
  const raw = String(input).trim();
  return Object.hasOwn(ALIASES, raw) || Boolean(effort);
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
