import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-10734-combo-ctx-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET ||= "combo-context-10734-secret";

const { getSourcedTokenLimit, resolveTokenLimit, getTokenLimit } =
  await import("../../open-sse/services/contextManager.ts");
const { computeComboContextLength } = await import("../../src/lib/combos/comboContext.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const { getCanonicalModelMetadata } = await import("../../src/lib/modelMetadataRegistry.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const contextOverrides = await import("../../src/lib/db/modelContextOverrides.ts");
const catalog = await import("../../src/app/api/v1/models/catalog.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("#10734: resolveTokenLimit marks the generic 128k catch-all as specific:false", () => {
  const resolved = resolveTokenLimit("not-a-real-provider", "no-such-model");
  assert.equal(resolved.limit, 128000);
  assert.equal(resolved.specific, false);
});

test("#10734: getSourcedTokenLimit omits the generic 128k catch-all", () => {
  assert.equal(getSourcedTokenLimit("not-a-real-provider", "no-such-model"), undefined);
  assert.equal(getTokenLimit("not-a-real-provider", "no-such-model"), 128000);
});

test("#10734: getSourcedTokenLimit keeps an explicit canonical window", () => {
  assert.equal(getSourcedTokenLimit("not-a-real-provider", "no-such-model", 500000), 500000);
});

test("#10734: getSourcedTokenLimit keeps provider-specific defaults (claude)", () => {
  const sourced = getSourcedTokenLimit("claude", "claude-sonnet-4");
  assert.equal(typeof sourced, "number");
  assert.ok(sourced && sourced > 128000);
  assert.equal(resolveTokenLimit("claude", "claude-sonnet-4").specific, true);
});

test("#10734: combo min() ignores unsourced members instead of advertising 128k", () => {
  const combo = {
    name: "large-plus-unknown",
    models: ["glm/glm-5.2", "not-a-real-provider/no-such-model"],
  };
  const result = computeComboContextLength(combo, []);
  assert.equal(
    result,
    1000000,
    "glm-5.2 is a sourced 1M window; the generic-default member must not pull min() to 128k"
  );
});

test("#10734: nested combo-ref inherits sourced min(), not 128k", () => {
  const inner = {
    name: "inner-large",
    models: ["glm/glm-5.2", "not-a-real-provider/no-such-model"],
  };
  const wrapper = {
    name: "wrapper-large",
    models: [{ kind: "combo-ref", comboName: "inner-large" }],
  };
  const result = computeComboContextLength(wrapper, [inner, wrapper]);
  assert.equal(result, 1000000);
});

test("#10734: GET /v1/models does not advertise 128k for a 500k combo plus an unsourced member", async () => {
  const modelId = "gpt-5.6-terra";
  assert.equal(contextOverrides.setModelContextOverride("codex", modelId, 500000), true);

  await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-10734-large-window",
    accessToken: "codex-test-token",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  });
  await combosDb.createCombo({
    name: "large-context-combo-10734",
    strategy: "priority",
    models: [`codex/${modelId}`, "not-a-real-provider/no-such-model"],
  });

  const response = await catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  const body = (await response.json()) as { data: Array<Record<string, unknown>> };
  const combo = body.data.find((item) => item.id === "large-context-combo-10734");

  assert.equal(response.status, 200);
  assert.ok(combo, "combo should be published in /v1/models");
  assert.notEqual(
    combo.context_length,
    128000,
    "generic 128k must not win min() over the 500k sourced member"
  );
  assert.equal(combo.context_length, 500000);
});

test("persisted manual context is a source for unknown combo members and the public catalog", async () => {
  const provider = "openai";
  const modelId = "manual-context-only-fixture";
  const unknown = `${provider}/${modelId}`;
  const plainUnknown = "not-a-real-provider/still-unknown-fixture";
  const combo = {
    name: "manual-context-source-fixture",
    strategy: "priority",
    models: [unknown, "glm/glm-5.2", plainUnknown],
  };
  assert.equal(computeComboContextLength(combo, []), 1000000);
  assert.equal(computeComboContextLength({ models: [unknown, plainUnknown] }, []), undefined);

  assert.equal(contextOverrides.setModelContextOverride(provider, modelId, 500000, "manual"), true);
  try {
    assert.equal(computeComboContextLength(combo, []), 500000);
    const nested = {
      name: "manual-context-nested-fixture",
      models: [{ kind: "combo-ref", comboName: combo.name }],
    };
    assert.equal(computeComboContextLength(nested, [combo, nested]), 500000);
    assert.equal(computeComboContextLength({ ...combo, context_length: 750000 }, []), 750000);

    await combosDb.createCombo(combo);
    await combosDb.createCombo(nested);
    await combosDb.createCombo({
      ...combo,
      name: "manual-context-explicit-combo-fixture",
      context_length: 750000,
    });
    const overrideOnly = {
      name: "manual-context-only-combo-fixture",
      strategy: "priority",
      models: [unknown, plainUnknown],
    };
    await combosDb.createCombo(overrideOnly);
    const response = await catalog.getUnifiedModelsResponse(
      new Request("http://localhost/api/v1/models")
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      data: Array<{
        id: string;
        context_length?: number;
        capabilities?: Record<string, unknown>;
      }>;
    };
    assert.equal(body.data.find((item) => item.id === combo.name)?.context_length, 500000);
    assert.equal(body.data.find((item) => item.id === nested.name)?.context_length, 500000);
    assert.equal(
      body.data.find((item) => item.id === "manual-context-explicit-combo-fixture")?.context_length,
      750000
    );
    assert.equal(body.data.find((item) => item.id === overrideOnly.name)?.context_length, 500000);
    const overrideOnlyEntry = body.data.find((item) => item.id === overrideOnly.name);
    assert.equal(overrideOnlyEntry?.capabilities?.tool_calling, undefined);
    assert.equal(overrideOnlyEntry?.capabilities?.reasoning, undefined);
  } finally {
    contextOverrides.removeModelContextOverride(provider, modelId);
  }
  assert.equal(computeComboContextLength(combo, []), 1000000);
  assert.equal(computeComboContextLength({ models: [unknown, plainUnknown] }, []), undefined);
  const response = await catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  const body = (await response.json()) as { data: Array<{ id: string; context_length?: number }> };
  assert.equal(body.data.find((item) => item.id === combo.name)?.context_length, 1000000);
  assert.equal(
    body.data.find((item) => item.id === "manual-context-nested-fixture")?.context_length,
    1000000
  );
  assert.equal(
    body.data.find((item) => item.id === "manual-context-explicit-combo-fixture")?.context_length,
    750000
  );
  assert.equal(
    body.data.find((item) => item.id === "manual-context-only-combo-fixture")?.context_length,
    undefined
  );
});

test("connected discovery without effort tiers does not promote context-only or unsourced capabilities", async () => {
  const provider = "openai";
  const contextOnly = "connected-context-only-fixture";
  const unsourced = "connected-unsourced-fixture";
  const connection = await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: "connected-context-source-fixture",
    apiKey: "fixture-only-key",
    isActive: true,
    testStatus: "active",
  });
  assert.equal(
    contextOverrides.setModelContextOverride(provider, contextOnly, 500000, "manual"),
    true
  );
  try {
    await modelsDb.replaceSyncedAvailableModelsForConnection(provider, connection.id, [
      { id: contextOnly, inputTokenLimit: 500000 },
      { id: unsourced },
    ]);
    for (const modelId of [contextOnly, unsourced]) {
      const source = getCanonicalModelMetadata({ provider, model: modelId }).metadata.source;
      assert.equal(source.providerRegistry, false);
      assert.equal(source.staticSpec, false);
      assert.equal(source.syncedCapability, false);
      assert.equal(source.reasoningEffortsOverride, false);
      assert.equal(source.contextWindowOverride, modelId === contextOnly);
      await combosDb.createCombo({
        name: `${modelId}-combo`,
        strategy: "priority",
        models: [`${provider}/${modelId}`],
      });
    }
    const response = await catalog.getUnifiedModelsResponse(
      new Request("http://localhost/api/v1/models")
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      data: Array<{ id: string; context_length?: number; capabilities?: Record<string, unknown> }>;
    };
    for (const modelId of [contextOnly, unsourced]) {
      const entry = body.data.find((item) => item.id === `${modelId}-combo`);
      assert.ok(entry);
      assert.equal(entry.context_length, modelId === contextOnly ? 500000 : undefined);
      assert.equal(entry.capabilities?.tool_calling, undefined);
      assert.equal(entry.capabilities?.reasoning, undefined);
      assert.equal(entry.capabilities?.effort_tiers, undefined);
    }
  } finally {
    contextOverrides.removeModelContextOverride(provider, contextOnly);
  }
});

test("known capability sources retain capabilities but empty connection tiers stay fail-closed", async () => {
  const provider = "codex";
  const modelId = "gpt-5.6-terra";
  const canonical = getCanonicalModelMetadata({ provider, model: modelId });
  assert.ok(canonical.metadata.source.providerRegistry || canonical.metadata.source.staticSpec);
  const connection = await providersDb.createProviderConnection({
    provider,
    authType: "oauth",
    name: "known-context-negative-tiers-fixture",
    accessToken: "fixture-only-token",
    isActive: true,
    testStatus: "active",
  });
  await modelsDb.replaceSyncedAvailableModelsForConnection(provider, connection.id, [
    { id: modelId },
  ]);
  const name = "known-context-negative-tiers-combo";
  await combosDb.createCombo({ name, strategy: "priority", models: [`${provider}/${modelId}`] });
  const response = await catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    data: Array<{ id: string; capabilities?: Record<string, unknown> }>;
  };
  const entry = body.data.find((item) => item.id === name);
  assert.ok(entry);
  assert.equal(entry.capabilities?.tool_calling, canonical.capabilities.toolCalling);
  assert.equal(entry.capabilities?.reasoning, canonical.capabilities.reasoning);
  assert.equal(entry.capabilities?.effort_tiers, undefined);
});
