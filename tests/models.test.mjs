import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aliasesFor, cacheIsFresh, modelEffortLabel, normalizeModelEntry, resolveModel } from "../plugins/codex/scripts/lib/models.mjs";

const CATALOG = [
  normalizeModelEntry({
    id: "gpt-6.2-astra",
    model: "gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    isDefault: true,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
  }),
  normalizeModelEntry({
    id: "gpt-5.4-codex",
    model: "gpt-5.4-codex",
    displayName: "GPT-5.4 Codex",
    isDefault: false,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }],
  }),
  normalizeModelEntry({
    id: "gpt-5.4-mini",
    model: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    isDefault: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
  }),
];

describe("models catalog & dynamic resolution", () => {
  it("resolves exact slugs, display names, family aliases, and passthrough slugs", () => {
    assert.equal(resolveModel(null, CATALOG).model, null);
    assert.equal(resolveModel("gpt-5.4-codex", CATALOG, "high").model, "gpt-5.4-codex");
    assert.equal(resolveModel("GPT-5.4 Codex", CATALOG).model, "gpt-5.4-codex");
    assert.equal(resolveModel("codex", CATALOG).model, "gpt-5.4-codex");
    assert.equal(resolveModel("gpt", CATALOG).model, "gpt-6.2-astra");
    assert.equal(resolveModel("mini", CATALOG).model, "gpt-5.4-mini");
    assert.equal(resolveModel("custom-future-model", CATALOG, "high").source, "passthrough");
    assert.ok(aliasesFor("gpt-5.4-codex", CATALOG).includes("codex"));
  });

  it("validates reasoning effort against model capabilities", () => {
    assert.throws(() => resolveModel("gpt-5.4-mini", CATALOG, "xhigh"), /does not support --effort "xhigh"/);
    assert.throws(() => resolveModel("custom-model", CATALOG, "ludicrous"), /Unknown --effort/);
  });

  it("formats model/effort labels and invalidates cache on binary fingerprint change", () => {
    assert.equal(modelEffortLabel({ defaultModel: "gpt-6.2-astra", defaultEffort: "high" }), "model Codex's current model (gpt-6.2-astra) · effort high");
    assert.equal(modelEffortLabel({ model: "gpt-5.4-codex", effort: "medium" }), "model gpt-5.4-codex · effort medium");
    const entry = { fingerprint: "100|200", fetchedAt: new Date().toISOString(), models: CATALOG };
    assert.equal(cacheIsFresh(entry, "100|200"), true);
    assert.equal(cacheIsFresh(entry, "999|200"), false);
  });
});
