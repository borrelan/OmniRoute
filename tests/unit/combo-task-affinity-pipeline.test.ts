/** HTTP-producer regressions for task affinity across system, tool and user changes. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const savedEnvironment = new Map(
  [
    "DATA_DIR",
    "REQUIRE_API_KEY",
    "DASHBOARD_PASSWORD",
    "INITIAL_PASSWORD",
    "JWT_SECRET",
    "API_KEY_SECRET",
  ].map((key) => [key, process.env[key]])
);
const harness = await createChatPipelineHarness("task-affinity-pipeline");
const providers = await import("../../src/lib/db/providers.ts");
const sticky = await import("../../open-sse/services/combo/sessionStickiness.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { clearCooldownState } = await import("../../open-sse/services/providerCooldownTracker.ts");
const accountSemaphore = await import("../../open-sse/services/accountSemaphore.ts");
const modelSemaphore = await import("../../open-sse/services/rateLimitSemaphore.ts");
const originalMaxAttempts = harness.BaseExecutor.RETRY_CONFIG.maxAttempts;

const LOCAL_PROVIDER = "openai-compatible-chat-task-affinity-fixture";
const LOCAL_MODEL = "native-task-fixture";
const CLOUD_MODEL = "glm-5.4";
const LOCAL_URL = "http://127.0.0.1:19095/v1";
const LOCAL_KEY = "fixture-local-task-key";
const CLOUD_KEY = "fixture-cloud-task-key";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function verifyDatabaseOwner(): void {
  const databases: unknown = harness.core.getDbInstance().pragma("database_list");
  assert.ok(Array.isArray(databases));
  const main = databases.find((row: unknown) => isRecord(row) && row.name === "main");
  assert.ok(isRecord(main) && typeof main.file === "string");
  assert.equal(fs.realpathSync(path.dirname(main.file)), fs.realpathSync(harness.TEST_DATA_DIR));
}

verifyDatabaseOwner();

test.beforeEach(async () => {
  await harness.resetStorage();
  verifyDatabaseOwner();
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  clearCooldownState();
  accountSemaphore.resetAll();
  modelSemaphore.resetAll();
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = 1;
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
});

test.after(async () => {
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = originalMaxAttempts;
  sticky.clearAllStickyBindings();
  clearAllModelLockouts();
  clearCooldownState();
  accountSemaphore.resetAll();
  modelSemaphore.resetAll();
  await harness.cleanup();
  assert.equal(fs.existsSync(harness.TEST_DATA_DIR), false);
  for (const [key, value] of savedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function seedPipeline(name: string) {
  await providers.createProviderNode({
    id: LOCAL_PROVIDER,
    type: "openai-compatible",
    name: "Task affinity local fixture",
    prefix: "task-affinity-local",
    apiType: "chat",
    baseUrl: LOCAL_URL,
    chatPath: "/v1/chat/completions",
  });
  const local = await harness.seedConnection(LOCAL_PROVIDER, {
    apiKey: LOCAL_KEY,
    providerSpecificData: { baseUrl: LOCAL_URL, apiType: "chat", disableCooling: true },
  });
  const cloud = await harness.seedConnection("glm", { apiKey: CLOUD_KEY });
  assert.equal(typeof local.id, "string");
  assert.equal(typeof cloud.id, "string");
  assert.notEqual(local.id, cloud.id);
  await providers.updateProviderConnection(String(local.id), { maxConcurrent: 1 });
  await harness.settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  const config = { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 };
  await harness.combosDb.createCombo({
    name: `${name}-local`,
    strategy: "round-robin",
    models: [
      {
        id: "local-step",
        kind: "model",
        providerId: LOCAL_PROVIDER,
        model: LOCAL_MODEL,
        connectionId: local.id,
      },
    ],
    config: {
      ...config,
      concurrencyPerModel: 1,
      queueDepth: 0,
      queueTimeoutMs: 1,
      stickyRoundRobinLimit: 1,
    },
  });
  await harness.combosDb.createCombo({
    name: `${name}-cloud`,
    strategy: "priority",
    models: [
      {
        id: "cloud-step",
        kind: "model",
        providerId: "glm",
        model: CLOUD_MODEL,
        connectionId: cloud.id,
      },
    ],
    config,
  });
  await harness.combosDb.createCombo({
    name,
    strategy: "priority",
    models: [
      { id: "local-ref", kind: "combo-ref", comboName: `${name}-local` },
      { id: "cloud-ref", kind: "combo-ref", comboName: `${name}-cloud` },
    ],
    config: { ...config, nestedComboMode: "execute" },
  });

  const state = { localReady: false };
  const attempts: Array<{ model: string; status: number }> = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    const authorization = headers.get("authorization");
    assert.ok(
      authorization === `Bearer ${LOCAL_KEY}` || authorization === `Bearer ${CLOUD_KEY}`,
      `unexpected fixture upstream: ${url}`
    );
    assert.equal(typeof init?.body, "string");
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(isRecord(body) && typeof body.model === "string");
    const isLocal = authorization === `Bearer ${LOCAL_KEY}`;
    assert.equal(body.model, isLocal ? LOCAL_MODEL : CLOUD_MODEL);
    if (isLocal) assert.equal(new URL(url).origin, new URL(LOCAL_URL).origin);
    const status = isLocal && !state.localReady ? 503 : 200;
    attempts.push({ model: body.model, status });
    if (status === 503)
      return Response.json({ error: { message: "fixture local unavailable" } }, { status });
    return harness.buildOpenAIResponse(body.model, body.model);
  };

  async function request(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    url = "http://localhost/v1/chat/completions"
  ) {
    const response = await harness.handleChat(
      harness.buildRequest({
        url,
        body: { model: name, stream: false, ...body },
        headers,
      })
    );
    const payload: unknown = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.ok(isRecord(payload) && typeof payload.model === "string");
    if (new URL(url).pathname === "/v1/responses") assert.equal(payload.object, "response");
    return {
      model: payload.model,
      telemetrySession: response.headers.get("x-omniroute-session-id"),
    };
  }
  return { state, attempts, request };
}

function turn(firstUser: string, changed = false): Record<string, unknown> {
  return {
    messages: [
      {
        role: "system",
        content: changed
          ? "Updated task instructions and loaded skill"
          : "Initial task instructions",
      },
      { role: "user", content: firstUser },
      ...(changed
        ? [
            { role: "assistant", content: "Continuing the task" },
            { role: "user", content: "Use the new tool for the next step" },
          ]
        : []),
    ],
    ...(changed
      ? {
          tools: [
            {
              type: "function",
              function: {
                name: "fixture_lookup",
                description: "Newly loaded tool",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
        }
      : {}),
  };
}

test("HTTP task affinity survives changed system and tools without an explicit session header", async () => {
  const f = await seedPipeline("pipeline-task-fallback");
  const initial = await f.request(turn("Continue this implicit task"));
  f.state.localReady = true;
  const followup = await f.request(turn("Continue this implicit task", true));
  const fresh = await f.request(turn("A separate implicit task", true));
  assert.deepEqual(
    [initial.model, followup.model, fresh.model],
    [CLOUD_MODEL, CLOUD_MODEL, LOCAL_MODEL]
  );
  assert.ok(initial.telemetrySession && followup.telemetrySession);
  assert.notEqual(
    initial.telemetrySession,
    followup.telemetrySession,
    "system/tool changes must exercise a changed gateway fingerprint"
  );
  assert.deepEqual(f.attempts, [
    { model: LOCAL_MODEL, status: 503 },
    { model: CLOUD_MODEL, status: 200 },
    { model: CLOUD_MODEL, status: 200 },
    { model: LOCAL_MODEL, status: 200 },
  ]);
});

for (const identity of ["x-session-id", "prompt_cache_key"]) {
  test(`HTTP ${identity} retains the cloud task across changed first-user text; a fresh ID uses local`, async () => {
    const f = await seedPipeline(`pipeline-task-${identity}`);
    const send = (firstUser: string, id: string, changed = false) =>
      f.request(
        {
          ...turn(firstUser, changed),
          ...(identity === "prompt_cache_key" ? { prompt_cache_key: id } : {}),
        },
        identity === "x-session-id" ? { "x-session-id": id } : {}
      );
    const initial = await send("Original explicit task", "existing-task");
    f.state.localReady = true;
    const followup = await send("Rewritten explicit task", "existing-task", true);
    const fresh = await send("Rewritten explicit task", "fresh-task", true);
    assert.deepEqual(
      [initial.model, followup.model, fresh.model],
      [CLOUD_MODEL, CLOUD_MODEL, LOCAL_MODEL]
    );
    assert.deepEqual(f.attempts, [
      { model: LOCAL_MODEL, status: 503 },
      { model: CLOUD_MODEL, status: 200 },
      { model: CLOUD_MODEL, status: 200 },
      { model: LOCAL_MODEL, status: 200 },
    ]);
  });
}

test("HTTP ID-less Responses task affinity follows the first user rather than a leading developer", async () => {
  const f = await seedPipeline("pipeline-task-responses");
  const send = (developer: string, user: string) =>
    f.request(
      {
        input: [
          { role: "developer", content: [{ type: "input_text", text: developer }] },
          { role: "user", content: [{ type: "input_text", text: user }] },
        ],
      },
      {},
      "http://localhost/v1/responses"
    );
  const initial = await send("Original developer instructions", "Continue this Responses task");
  f.state.localReady = true;
  const followup = await send("Updated developer instructions", "Continue this Responses task");
  const fresh = await send("Updated developer instructions", "A separate Responses task");
  assert.deepEqual(
    [initial.model, followup.model, fresh.model],
    [CLOUD_MODEL, CLOUD_MODEL, LOCAL_MODEL]
  );
  assert.deepEqual(f.attempts, [
    { model: LOCAL_MODEL, status: 503 },
    { model: CLOUD_MODEL, status: 200 },
    { model: CLOUD_MODEL, status: 200 },
    { model: LOCAL_MODEL, status: 200 },
  ]);
});
