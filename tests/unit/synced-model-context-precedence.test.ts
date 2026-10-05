import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-synced-context-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "synced-context-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const modelDiscovery = await import("../../src/lib/providerModels/modelDiscovery.ts");
const contextWindowResolver = await import("../../src/lib/contextWindowResolver.ts");
const contextManager = await import("../../open-sse/services/contextManager.ts");
const catalog = await import("../../src/app/api/v1/models/catalog.ts");

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("provider discovery refreshes the routed provider-qualified model context", async () => {
  const provider = "openai-compatible-chat-test";
  await providersDb.createProviderNode({
    id: provider,
    type: "openai-compatible",
    name: "OpenArc Local",
    prefix: "openarc",
    baseUrl: "http://127.0.0.1:8001/v1",
    chatPath: "/v1/chat/completions",
    modelsPath: "/v1/models",
  });
  const connection = await providersDb.createProviderConnection({
    provider,
    authType: "apikey",
    name: "OpenArc Local",
    apiKey: "placeholder",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: "http://127.0.0.1:8001/v1" },
  });
  await modelDiscovery.persistDiscoveredModels(provider, connection.id, [
    { id: "qwen38", name: "qwen38", max_model_len: 250000 },
  ]);
  await modelsDb.setModelAlias("prime-local-qwen38", `${provider}/qwen38`);
  const reconciled = await contextWindowResolver.runContextWindowReconcile();

  const response = await catalog.getUnifiedModelsResponse(
    new Request("http://localhost/api/v1/models")
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { data: Array<Record<string, unknown>> };
  const discovered = body.data.find((entry) => entry.id === "openarc/qwen38");
  const primeAlias = body.data.find((entry) => entry.id === "prime-local-qwen38");

  assert.equal(discovered?.context_length, 250000);
  assert.equal(primeAlias?.context_length, 250000);
  assert.equal(primeAlias?.parent, "openarc/qwen38");
  assert.equal(reconciled.written, 1);
  assert.equal(contextManager.getTokenLimit(provider, "qwen38"), 250000);
});
