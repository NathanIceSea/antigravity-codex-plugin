import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adjustDefaultEffort, aliasesFor, cacheIsFresh, modelEffortLabel, modelSlug, normalizeModelEntry, resolveModel, savedModelDefaults,
} from "../plugins/codex/scripts/lib/models.mjs";
import { renderFooter, renderModelLabel } from "../plugins/codex/scripts/lib/render.mjs";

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
  it("resolves exact slugs, family aliases, and passthrough slugs while rejecting display names", () => {
    assert.equal(resolveModel(null, CATALOG).model, null);
    assert.equal(resolveModel("gpt-5.4-codex", CATALOG, "high").model, "gpt-5.4-codex");
    assert.equal(resolveModel("codex", CATALOG).model, "gpt-5.4-codex");
    assert.equal(resolveModel("gpt", CATALOG).model, "gpt-6.2-astra");
    assert.equal(resolveModel("mini", CATALOG).model, "gpt-5.4-mini");
    assert.equal(resolveModel("custom-future-model", CATALOG, "high").source, "passthrough");
    assert.ok(aliasesFor("gpt-5.4-codex", CATALOG).includes("codex"));

    // Display names and uppercase names are rejected, with slug hint when cached
    assert.throws(() => resolveModel("GPT-5.4 Codex", CATALOG), /Use gpt-5\.4-codex\..*\/codex models/);
    assert.throws(() => resolveModel("GPT-5.4-Codex", CATALOG), /Use gpt-5\.4-codex\..*\/codex models/);
    assert.throws(() => resolveModel("Unknown Display Name", CATALOG), /Run \/codex models to see available slugs/);
    assert.doesNotThrow(() => resolveModel("gpt-9-future", CATALOG));
    assert.throws(() => resolveModel("gpt-9-future", CATALOG, null, { requireKnown: true }), /Unknown model/);
    assert.throws(() => resolveModel("reset", CATALOG, null, { requireKnown: true }), /Unknown model/);
    assert.equal(modelSlug("GPT-5.4 Codex", CATALOG), "gpt-5.4-codex");
  });

  it("validates reasoning effort against model capabilities", () => {
    assert.throws(() => resolveModel("gpt-5.4-mini", CATALOG, "xhigh"), /does not support --effort "xhigh"/);
    assert.throws(() => resolveModel("custom-model", CATALOG, "ludicrous"), /Unknown --effort/);
  });

  it("adjusts an existing override against the target model's advertised capabilities", () => {
    const mini = CATALOG[2];
    assert.equal(adjustDefaultEffort("xhigh", mini), "medium");
    assert.equal(adjustDefaultEffort("low", { supportedEfforts: ["medium", "high"] }), "medium");
    assert.equal(adjustDefaultEffort("high", { supportedEfforts: ["low", "high"] }), "high");
    assert.equal(adjustDefaultEffort("custom", mini), "low");
    assert.equal(adjustDefaultEffort("high", { supportedEfforts: ["custom"], defaultEffort: "custom" }), "custom");
    assert.equal(adjustDefaultEffort("high", { supportedEfforts: [], defaultEffort: "high" }), null);
    assert.equal(adjustDefaultEffort("high", null), "high");
    assert.equal(adjustDefaultEffort("custom", null), null);
    assert.throws(() => resolveModel("mini", []), { code: "MODEL_LIST_UNAVAILABLE" });
    assert.throws(() => resolveModel(null, CATALOG, "xhigh", { defaultModel: mini.slug }), /does not support/);
    assert.equal(resolveModel(null, CATALOG, "ultra", { defaultModel: "future-model" }).effort, "ultra");
    assert.throws(() => resolveModel("custom-model", [{ slug: "custom-model", supportedEfforts: [] }], "low"), /does not support/);
  });

  it("rejects slug-shaped display names and lists every matching slug", () => {
    const catalog = CATALOG.map((m) => ({ ...m, label: "display-label" }));
    assert.throws(() => resolveModel("display-label", catalog), /Use gpt-6.2-astra, gpt-5.4-codex, gpt-5.4-mini/);
    assert.equal(modelSlug("display-label", catalog), null);
    assert.equal(modelSlug("display-label", [{ slug: "actual-slug", label: "display-label" }]), "actual-slug");
  });

  it("renders a single model segment using the strongest evidence available", () => {
    const model = "gpt-5.4-codex";
    const options = { models: CATALOG };
    const info = { threadConfirmed: true, turnAccepted: true, threadModel: model, threadEffort: "medium" };
    const cases = [
      [{ requestedModel: model, requestedEffort: "medium" }, "gpt-5.4-codex-medium"],
      [{ modelSource: "plugin", effortSource: "plugin", requestedModel: model, requestedEffort: "medium" },
        "gpt-5.4-codex-medium (plugin default)"],
      [{ modelSource: "codex", effortSource: "codex" }, "gpt-5.4-codex-medium (Codex default)"],
      [{ modelSource: "thread", effortSource: "thread" }, "gpt-5.4-codex-medium"],
      [{ modelSource: "thread", effortSource: "plugin", requestedEffort: "medium" }, "gpt-5.4-codex-medium (effort: plugin default)"],
      [{ modelSource: "plugin", requestedModel: model, requestedEffort: "medium" }, "gpt-5.4-codex-medium (model: plugin default)"],
      [{ effortSource: "codex", requestedModel: model, threadEffort: null }, "gpt-5.4-codex (effort: Codex default)"],
      [{ requestedModel: "other" }, "gpt-5.4-codex-medium (requested other)"],
      [{ modelSource: "plugin", requestedModel: "other" }, "gpt-5.4-codex-medium (plugin default other)"],
      [{ reroutedModel: "GPT-6.2 Astra", reroutedFromModel: model, requestedModel: "other", modelSource: "plugin" },
        "gpt-6.2-astra (rerouted from gpt-5.4-codex; plugin default other)"],
      [{ reroutedModel: "gpt-6.2-astra", reroutedFromModel: model, requestedModel: model, modelSource: "plugin" },
        "gpt-6.2-astra (rerouted from plugin default gpt-5.4-codex)"],
      [{ threadConfirmed: false, modelSource: "codex" }, "Codex default"],
      [{ threadConfirmed: false, modelSource: "thread", requestedEffort: "high" }, "unspecified (effort: high)"],
      [{ threadConfirmed: false, modelSource: "thread", effortSource: "plugin", requestedEffort: "medium" },
        "unspecified (effort: medium, plugin default)"],
    ];
    for (const [overrides, expected] of cases) {
      assert.equal(renderModelLabel({ ...info, ...overrides }, null, options), expected);
    }
    const notes = [];
    assert.equal(renderModelLabel({ ...info, requestedEffort: "high" }, null, { ...options, notes }), "gpt-5.4-codex-high");
    assert.deepEqual(notes, ["thread default effort is medium; this turn requested high"]);
    const refused = renderFooter({ modelReceipt: { ...info, turnAccepted: false, requestedEffort: "high" }, level: "read" });
    assert.match(refused, /thread confirmed · gpt-5\.4-codex-medium · read/);
    assert.match(refused, /turn was not accepted; requested effort high/);
    const unopened = renderFooter({ modelReceipt: { threadConfirmed: false, modelSource: "thread" }, threadId: "input-only", jobId: "job" });
    assert.equal(unopened, "[codex] requested · unspecified · job job");
    assert.equal(modelEffortLabel({ defaultModel: "GPT-5.4 Codex", defaultEffort: "medium", models: CATALOG }),
      "gpt-5.4-codex-medium (Codex default)");
    assert.equal(modelEffortLabel({}), "Codex default");
    assert.equal(modelEffortLabel({ modelSource: "thread", effortSource: "thread" }), "unspecified");
    assert.equal(modelEffortLabel({ modelSource: "thread", effortSource: "option", effort: "high" }), "unspecified (effort: high)");
    assert.equal(
      savedModelDefaults({ defaultModel: "gpt-5.4-mini" }, CATALOG, { model: "gpt-6.2-astra", model_reasoning_effort: "xhigh" }),
      "gpt-5.4-mini (model: plugin default; effort: Codex default)",
    );
    assert.equal(
      savedModelDefaults({}, CATALOG, { model: "gpt-6.2-astra", model_reasoning_effort: "high" }),
      "gpt-6.2-astra-high (Codex default)",
    );
    const entry = { fingerprint: "100|200", fetchedAt: new Date().toISOString(), models: CATALOG };
    assert.equal(cacheIsFresh(entry, "100|200"), true);
    assert.equal(cacheIsFresh(entry, "999|200"), false);
  });
});
