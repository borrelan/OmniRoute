import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-model-metadata-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const modelsDevSync = await import("../../src/lib/modelsDevSync.ts");
const registry = await import("../../src/lib/modelMetadataRegistry.ts");
const modelCapabilities = await import("../../src/lib/modelCapabilities.ts");
const contextOverrides = await import("../../src/lib/db/modelContextOverrides.ts");
const { createModelCapabilityResolutionSnapshot } =
  await import("../../src/lib/modelCapabilityResolutionSnapshot.ts");

async function resetStorage() {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  await resetStorage();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("canonical model metadata merges static and synced capabilities into one record", async () => {
  modelsDevSync.saveModelsDevCapabilities({
    openai: {
      "gpt-4o": {
        tool_call: true,
        reasoning: true,
        attachment: true,
        structured_output: true,
        temperature: true,
        modalities_input: JSON.stringify(["text", "image"]),
        modalities_output: JSON.stringify(["text"]),
        knowledge_cutoff: "2025-03",
        release_date: "2025-01-01",
        last_updated: "2025-04-01",
        status: "stable",
        family: "gpt-4",
        open_weights: false,
        limit_context: 256000,
        limit_input: 256000,
        limit_output: 16384,
        interleaved_field: null,
      },
    },
  });

  const metadata = registry.getCanonicalModelMetadata({ provider: "openai", model: "gpt-4o" });

  assert.ok(metadata);
  assert.equal(metadata.provider, "openai");
  assert.equal(metadata.providerAlias, "openai");
  assert.equal(metadata.capabilities.toolCalling, true);
  assert.equal(metadata.capabilities.vision, true);
  assert.equal(metadata.limits.contextWindow, 256000);
  assert.equal(metadata.limits.maxOutputTokens, 16384);
  assert.deepEqual(metadata.modalities.input, ["text", "image"]);
  assert.equal(metadata.metadata.family, "gpt-4");
  assert.equal(metadata.metadata.source.syncedCapability, true);
});

test("context override provenance follows the effective resolver and snapshot without sourcing unknown defaults", () => {
  const input = { provider: "openai", model: "metadata-context-only-fixture" };
  const unknown = registry.getCanonicalModelMetadata(input);
  assert.ok(unknown);
  assert.equal(unknown.metadata.source.contextWindowOverride, false);
  assert.equal(registry.hasKnownModelContextSource(unknown.metadata.source), false);

  assert.equal(
    contextOverrides.setModelContextOverride(input.provider, input.model, 500000, "manual"),
    true
  );
  const snapshot = createModelCapabilityResolutionSnapshot();
  const resolved = modelCapabilities.getResolvedModelCapabilities(input);
  assert.equal(resolved.contextWindow, 500000);
  assert.equal(resolved.contextWindowOverride, true);
  assert.equal(
    modelCapabilities.getResolvedModelCapabilities(input, { persistedOverrides: false })
      .contextWindowOverride,
    false
  );
  for (const metadata of [
    registry.getCanonicalModelMetadata(input),
    registry.getCanonicalModelMetadata({ ...input, snapshot }),
  ]) {
    assert.ok(metadata);
    assert.equal(metadata.limits.contextWindow, 500000);
    assert.equal(metadata.metadata.source.contextWindowOverride, true);
    assert.equal(registry.hasKnownModelContextSource(metadata.metadata.source), true);
    assert.equal(metadata.metadata.source.providerRegistry, false);
    assert.equal(metadata.metadata.source.staticSpec, false);
    assert.equal(metadata.metadata.source.syncedCapability, false);
  }
  contextOverrides.removeModelContextOverride(input.provider, input.model);
  const removed = registry.getCanonicalModelMetadata(input);
  assert.ok(removed);
  assert.equal(removed.metadata.source.contextWindowOverride, false);
  assert.equal(registry.hasKnownModelContextSource(removed.metadata.source), false);
  // A build-local snapshot keeps its coherent pre-removal view; new on-demand reads do not.
  assert.equal(
    registry.getCanonicalModelMetadata({ ...input, snapshot })?.metadata.source
      .contextWindowOverride,
    true
  );
  for (const invalid of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const metadata = registry.getCanonicalModelMetadata({
      ...input,
      snapshot: {
        ...snapshot,
        contextOverrides: new Map([[input.provider, new Map([[input.model, invalid]])]]),
      },
    });
    assert.ok(metadata);
    assert.equal(metadata.metadata.source.contextWindowOverride, false);
    assert.equal(registry.hasKnownModelContextSource(metadata.metadata.source), false);
  }
});

test("resolveModelAliasLookup returns stored alias resolution with metadata", async () => {
  await modelsDb.setModelAlias("fast-default", "openai/gpt-4o");

  const resolved = await registry.resolveModelAliasLookup("fast-default");

  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  assert.equal(resolved.value.source, "stored_alias");
  assert.equal(resolved.value.resolvedAlias, "openai/gpt-4o");
  assert.equal(resolved.value.metadata.model, "gpt-4o");
});

test("resolveModelAliasLookup flags ambiguous raw model IDs instead of guessing", async () => {
  const resolved = await registry.resolveModelAliasLookup("claude-sonnet-4-6");

  assert.equal(resolved.ok, false);
  if (resolved.ok) return;
  assert.equal(resolved.error.code, registry.MODEL_ALIAS_AMBIGUOUS);
  assert.equal(resolved.error.status, 409);
  assert.ok((resolved.error.candidates || []).some((candidate) => candidate.startsWith("cc/")));
});
