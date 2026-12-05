import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

// Accelerate the actual production watchdogs; no provider calls or live data.
process.env.STREAM_ACTIVE_TIMEOUT_MS = "120";
process.env.STREAM_IDLE_TIMEOUT_MS = "180";
const harness = await createChatPipelineHarness("local-stream-lifetime");
const providersDb = await import("../../src/lib/db/providers.ts");
const provider = "openai-compatible-chat-stream-lifetime";
const model = "fixture-stream";
const encoder = new TextEncoder();
const timers = new Set<ReturnType<typeof setInterval>>();
const oldAttempts = harness.BaseExecutor.RETRY_CONFIG.maxAttempts;

test.beforeEach(async () => {
  await harness.resetStorage();
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = 1;
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
});
test.afterEach(() => {
  for (const timer of timers) clearInterval(timer);
  timers.clear();
});
test.after(async () => {
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = oldAttempts;
  await harness.cleanup();
});

async function connection(baseUrl: string) {
  await providersDb.createProviderNode({
    id: provider,
    type: "openai-compatible",
    name: "Fixture streaming backend",
    prefix: "fixture-stream",
    baseUrl,
    chatPath: "/v1/chat/completions",
    modelsPath: "/v1/models",
  });
  await harness.seedConnection(provider, {
    providerSpecificData: { baseUrl },
  });
}

function providerStream(idle = false) {
  let timer: ReturnType<typeof setInterval> | undefined;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const delta = (content: string) =>
          encoder.encode(
            `data: ${JSON.stringify({
              id: "fixture-stream",
              model,
              choices: [{ index: 0, delta: { content }, finish_reason: null }],
            })}\n\n`
          );
        controller.enqueue(delta("first"));
        if (idle) return;
        let emitted = 0;
        timer = setInterval(() => {
          emitted++;
          controller.enqueue(delta("."));
          if (emitted === 12) {
            clearInterval(timer);
            timers.delete(timer);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "fixture-stream",
                  model,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                })}\n\ndata: [DONE]\n\n`
              )
            );
            controller.close();
          }
        }, 30);
        timers.add(timer);
      },
      cancel() {
        if (timer) {
          clearInterval(timer);
          timers.delete(timer);
        }
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } }
  );
}

async function answer(selectedModel: string, extra: Record<string, unknown> = {}) {
  const result = await harness.handleChat(
    harness.buildRequest({
      body: {
        model: selectedModel,
        messages: [{ role: "user", content: "Fixture stream" }],
        stream: true,
        ...extra,
      },
    })
  );
  assert.equal(result.status, 200);
  return result.text();
}

for (const combo of [false, true]) {
  test(`responding local stream survives its old hard lifetime (${combo ? "combo" : "direct"})`, async () => {
    await connection("http://127.0.0.1:8095/v1");
    let selected = `${provider}/${model}`;
    if (combo) {
      await harness.combosDb.createCombo({
        name: "fixture-stream-combo",
        strategy: "priority",
        config: { maxRetries: 0 },
        models: [selected],
      });
      selected = "fixture-stream-combo";
    }
    globalThis.fetch = async () => providerStream();
    const text = await answer(selected);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /stream active timeout/);
  });
}

test("cloud stream retains its lifetime cap despite a spoofed local request field", async () => {
  await connection("https://cloud.example.test/v1");
  globalThis.fetch = async () => providerStream();
  const text = await answer(`${provider}/${model}`, {
    upstreamBaseUrl: "http://127.0.0.1:8095/v1",
  });
  assert.match(text, /stream active timeout/);
  assert.doesNotMatch(text, /"finish_reason":"stop"/);
});

test("local stream still times out when upstream bytes stop", async () => {
  await connection("http://127.0.0.1:8095/v1");
  globalThis.fetch = async () => providerStream(true);
  const text = await answer(`${provider}/${model}`);
  assert.match(text, /stream stall timeout/);
  assert.doesNotMatch(text, /"finish_reason":"stop"/);
});
