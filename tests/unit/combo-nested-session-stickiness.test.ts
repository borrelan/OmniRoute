/** Public nested-dispatch regressions: task identity, recovery and capacity lifetime. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ComboLike, HandleSingleModel } from "../../open-sse/services/combo/types.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-nested-sticky-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
const ORIGINAL_API_KEY_SECRET = process.env.API_KEY_SECRET;
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET ||= "nested-session-stickiness-test-secret";

const { handleComboChat } = await import("../../open-sse/services/combo.ts");
const sticky = await import("../../open-sse/services/combo/sessionStickiness.ts");
const { __setHeadroomSaturationFetcherForTests } =
  await import("../../open-sse/services/combo/quotaStrategies.ts");
const accountSemaphore = await import("../../open-sse/services/accountSemaphore.ts");
const modelSemaphore = await import("../../open-sse/services/rateLimitSemaphore.ts");
const { rrCounters, rrStickyTargets, weightedStickyTargets } =
  await import("../../open-sse/services/combo/rrState.ts");
const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
const { clearCooldownState } = await import("../../open-sse/services/providerCooldownTracker.ts");

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

test.after(() => {
  sticky.clearAllStickyBindings();
  sticky.__setStickinessHeadroomFetcherForTests(null);
  sticky.__setStickinessConnectionFetcherForTests(null);
  sticky.__setStickinessQuotaCheckerForTests(null);
  __setHeadroomSaturationFetcherForTests(null);
  accountSemaphore.resetAll();
  modelSemaphore.resetAll();
  resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  if (ORIGINAL_API_KEY_SECRET === undefined) delete process.env.API_KEY_SECRET;
  else process.env.API_KEY_SECRET = ORIGINAL_API_KEY_SECRET;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Guard the actual singleton before the maintained provider DB writer performs inserts.
const databases: unknown = getDbInstance().pragma("database_list");
assert.ok(Array.isArray(databases));
const mainDb = databases.find((row: unknown) => isRecord(row) && row.name === "main");
assert.ok(isRecord(mainDb) && typeof mainDb.file === "string");
assert.equal(fs.realpathSync(path.dirname(mainDb.file)), fs.realpathSync(TEST_DATA_DIR));

const LOCAL_PROVIDER = "openai-compatible-chat-nested-sticky-test";
const LOCAL = `${LOCAL_PROVIDER}/native`;
const GLM = "glm/glm-5.4";
const QWEN = "alibaba/qwen-plus";
const connections = new Map<string, string>();
const saturation = new Map<string, number>();
const log = { info() {}, warn() {}, error() {}, debug() {} };

test.before(async () => {
  for (const [model, provider] of [
    [LOCAL, LOCAL_PROVIDER],
    [GLM, "glm"],
    [QWEN, "alibaba"],
  ]) {
    const connection = await createProviderConnection({
      provider,
      name: `nested-sticky-${provider}`,
      authType: "api-key",
      apiKey: "test-only-upstream-key",
      isActive: true,
      maxConcurrent: 1,
    });
    assert.ok(connection && typeof connection.id === "string");
    connections.set(model, connection.id);
  }
  invalidateDbCache();
});

function connectionId(model: string): string {
  const id = connections.get(model);
  assert.ok(id, `missing fixture connection for ${model}`);
  return id;
}

test.beforeEach(() => {
  sticky.clearAllStickyBindings();
  rrCounters.clear();
  rrStickyTargets.clear();
  weightedStickyTargets.clear();
  accountSemaphore.resetAll();
  modelSemaphore.resetAll();
  clearCooldownState();
  saturation.clear();
  saturation.set(connectionId(GLM), 0.1);
  saturation.set(connectionId(QWEN), 0.3);
  __setHeadroomSaturationFetcherForTests(async (id) => saturation.get(id) ?? 0);
  sticky.__setStickinessHeadroomFetcherForTests(async (id) => ({
    util5h: saturation.get(id) ?? 0,
    util7d: saturation.get(id) ?? 0,
  }));
  sticky.__setStickinessConnectionFetcherForTests(async () => ({ testStatus: "active" }));
  sticky.__setStickinessQuotaCheckerForTests(() => false);
});

function success(model: string): Response {
  return Response.json({ model, choices: [{ message: { role: "assistant", content: "ok" } }] });
}

function fixture(name: string, disableSessionStickiness = false) {
  const config = { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 };
  const local: ComboLike = {
    name: `${name}-local`,
    strategy: "round-robin",
    models: [
      {
        id: "native-step",
        model: LOCAL,
        providerId: LOCAL_PROVIDER,
        connectionId: connectionId(LOCAL),
      },
    ],
    config: {
      ...config,
      concurrencyPerModel: 1,
      queueDepth: 0,
      queueTimeoutMs: 1,
      stickyRoundRobinLimit: 1,
    },
  };
  const cloud: ComboLike = {
    name: `${name}-cloud`,
    strategy: "headroom",
    models: [
      { id: "glm-step", model: GLM, providerId: "glm", connectionId: connectionId(GLM) },
      { id: "qwen-step", model: QWEN, providerId: "alibaba", connectionId: connectionId(QWEN) },
    ],
    config,
  };
  const root: ComboLike = {
    name,
    strategy: "priority",
    models: [
      { id: "local-ref", kind: "combo-ref", comboName: local.name },
      { id: "cloud-ref", kind: "combo-ref", comboName: cloud.name },
    ],
    config: { ...config, nestedComboMode: "execute", disableSessionStickiness },
  };
  const all = [root, local, cloud];
  const available = new Set([LOCAL, GLM, QWEN]);
  const calls: string[] = [];
  const state: { handler: HandleSingleModel } = { handler: async (_body, model) => success(model) };
  const request = (
    sessionId: string,
    body: Record<string, unknown> = { messages: [{ role: "user", content: "same first prompt" }] },
    signal?: AbortSignal
  ) =>
    handleComboChat({
      combo: root,
      allCombos: all,
      body,
      relayOptions: { sessionId },
      log,
      settings: null,
      signal,
      isModelAvailable: (model) => available.has(model),
      handleSingleModel: async (input, model, target) => {
        calls.push(model);
        return state.handler(input, model, target);
      },
    });
  return { root, local, cloud, available, calls, state, request };
}

async function expectModel(response: Response, model: string): Promise<void> {
  assert.equal(response.status, 200);
  const payload: unknown = await response.json();
  assert.ok(isRecord(payload));
  assert.equal(payload.model, model);
}

test("A: a recovered local cannot steal an existing cloud task; a fresh task uses local", async () => {
  const f = fixture("nested-recovery");
  f.available.delete(LOCAL);
  await expectModel(await f.request("existing"), GLM);
  f.available.add(LOCAL);
  await expectModel(await f.request("existing"), GLM);
  await expectModel(await f.request("fresh"), LOCAL);
  assert.deepEqual(f.calls, [GLM, GLM, LOCAL]);
});

test("B: explicit task identity survives tool turns and changed first-user content without cross-session pins", async () => {
  const f = fixture("nested-identity");
  f.available.delete(LOCAL);
  await expectModel(await f.request("task-a"), GLM);
  f.available.add(LOCAL);
  saturation.set(connectionId(GLM), 0.4);
  saturation.set(connectionId(QWEN), 0);
  for (const first of ["same first prompt", "edited first prompt", "another edit"]) {
    await expectModel(
      await f.request("task-a", {
        messages: [
          { role: "user", content: first },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "read", type: "function", function: { name: "read_file", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "read", content: "new tool result" },
          { role: "user", content: "continue" },
        ],
      }),
      GLM
    );
  }
  await expectModel(await f.request("task-b"), LOCAL);
  assert.deepEqual(f.calls, [GLM, GLM, GLM, GLM, LOCAL]);
});

test("C: root disableSessionStickiness permits local recovery on the same task", async () => {
  const f = fixture("nested-opt-out", true);
  f.available.delete(LOCAL);
  await expectModel(await f.request("opt-out"), GLM);
  f.available.add(LOCAL);
  await expectModel(await f.request("opt-out"), LOCAL);
  assert.deepEqual(f.calls, [GLM, LOCAL]);
});

test("B: identical explicit session IDs are namespaced by the root combo", async () => {
  const first = fixture("nested-namespace-first");
  const second = fixture("nested-namespace-second");
  first.available.delete(LOCAL);
  await expectModel(await first.request("shared-id"), GLM);
  await expectModel(await second.request("shared-id"), LOCAL);
  first.available.add(LOCAL);
  await expectModel(await first.request("shared-id"), GLM);
  assert.deepEqual(first.calls, [GLM, GLM]);
  assert.deepEqual(second.calls, [LOCAL]);
});

for (const recovery of ["local", "qwen"]) {
  test(`D: an unavailable cloud winner falls back to configured healthy ${recovery}`, async () => {
    const f = fixture(`nested-unavailable-${recovery}`);
    f.available.delete(LOCAL);
    await expectModel(await f.request("failover"), GLM);
    f.available.delete(GLM);
    if (recovery === "local") {
      // Exhaust the whole pinned cloud branch; a healthy Qwen would correctly keep it usable.
      f.available.delete(QWEN);
      f.available.add(LOCAL);
    }
    await expectModel(await f.request("failover"), recovery === "local" ? LOCAL : QWEN);
    assert.deepEqual(f.calls, [GLM, recovery === "local" ? LOCAL : QWEN]);
  });
}

test("E: capacity overflow stays on cloud after release; a new task takes the freed local slot", async () => {
  const f = fixture("nested-capacity");
  const release = await accountSemaphore.acquire(
    accountSemaphore.buildAccountSemaphoreKey({
      provider: LOCAL_PROVIDER,
      accountKey: connectionId(LOCAL),
    }),
    { maxConcurrency: 1 }
  );
  try {
    await expectModel(await f.request("overflow"), GLM);
  } finally {
    release();
  }
  await expectModel(await f.request("overflow"), GLM);
  await expectModel(await f.request("new-local"), LOCAL);
  assert.deepEqual(f.calls, [GLM, GLM, LOCAL]);
});

test("F: failed dispatch does not pin its runtime unit", async () => {
  const f = fixture("nested-failure");
  f.available.delete(LOCAL);
  f.state.handler = async () =>
    Response.json({ error: { message: "fixture failure" } }, { status: 400 });
  assert.equal((await f.request("failed-task")).status, 400);
  f.state.handler = async (_body, model) => success(model);
  f.available.add(LOCAL);
  await expectModel(await f.request("failed-task"), LOCAL);
});

test("F: an aborted dispatch does not pin its runtime unit", async () => {
  const f = fixture("nested-abort");
  const controller = new AbortController();
  f.available.delete(LOCAL);
  f.state.handler = async () => {
    controller.abort();
    return Response.json({ error: { message: "fixture abort" } }, { status: 499 });
  };
  assert.equal((await f.request("aborted-task", undefined, controller.signal)).status, 499);
  f.state.handler = async (_body, model) => success(model);
  f.available.add(LOCAL);
  await expectModel(await f.request("aborted-task"), LOCAL);
});

test("F: removing a pinned combo ref cannot dispatch or resurrect the stale unit", async () => {
  const f = fixture("nested-removed-ref");
  f.available.delete(LOCAL);
  await expectModel(await f.request("removed-ref"), GLM);
  f.available.add(LOCAL);
  const original = f.root.models;
  f.root.models = [{ id: "local-ref", kind: "combo-ref", comboName: f.local.name }];
  await expectModel(await f.request("removed-ref"), LOCAL);
  f.root.models = original;
  await expectModel(await f.request("removed-ref"), LOCAL);
  assert.deepEqual(f.calls, [GLM, LOCAL, LOCAL]);
});

test("G: an open local SSE body holds capacity until completion", { timeout: 10000 }, async () => {
  const f = fixture("nested-stream-capacity");
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let first: Response | undefined;
  const encoder = new TextEncoder();
  f.state.handler = async (_body, model) => {
    if (model !== LOCAL || controller) return success(model);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"working"}}]}\n\n'));
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  };
  try {
    first = await f.request("stream-owner", {
      stream: true,
      messages: [{ role: "user", content: "stream" }],
    });
    assert.equal(first.status, 200);
    assert.ok(controller, "local upstream stream must have started");
    await expectModel(await f.request("stream-overflow"), GLM);
    assert.deepEqual(f.calls, [LOCAL, GLM]);
  } finally {
    if (controller) {
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
    if (first) await first.text();
  }
  f.state.handler = async (_body, model) => success(model);
  await expectModel(await f.request("stream-overflow"), GLM);
  await expectModel(await f.request("stream-new"), LOCAL);
});

for (const termination of ["cancel", "error"]) {
  test(
    `G: SSE ${termination} releases local capacity without moving the overflow task`,
    { timeout: 10000 },
    async () => {
      const f = fixture(`nested-stream-${termination}`);
      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let first: Response | undefined;
      let upstreamEnded = false;
      f.state.handler = async (_body, model) => {
        if (model !== LOCAL || controller) return success(model);
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
            c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"working"}}]}\n\n'));
          },
          cancel() {
            upstreamEnded = true;
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      };
      try {
        first = await f.request("stream-owner", {
          stream: true,
          messages: [{ role: "user", content: "stream" }],
        });
        assert.equal(first.status, 200);
        assert.ok(controller, "local SSE must be open before testing cancellation or failure");
        await expectModel(await f.request("stream-overflow"), GLM);
        assert.ok(first.body);
        reader = first.body.getReader();
        const initial = await reader.read();
        assert.equal(initial.done, false);
        assert.match(new TextDecoder().decode(initial.value), /"content":"working"/);

        if (termination === "cancel") {
          await reader.cancel("fixture client cancellation");
          assert.equal((await reader.read()).done, true, "cancelled response must be closed");
        } else {
          upstreamEnded = true;
          controller.error(new Error("fixture upstream SSE failure"));
          await assert.rejects(reader.read(), /fixture upstream SSE failure/);
        }

        f.state.handler = async (_body, model) => success(model);
        await expectModel(await f.request("stream-overflow"), GLM);
        await expectModel(await f.request("stream-new"), LOCAL);
        assert.deepEqual(f.calls, [LOCAL, GLM, GLM, LOCAL]);
      } finally {
        // Close the owned upstream even when an earlier routing assertion fails.
        if (controller && !upstreamEnded) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        }
        if (reader) reader.releaseLock();
        else if (first) await first.text();
      }
    }
  );
}
