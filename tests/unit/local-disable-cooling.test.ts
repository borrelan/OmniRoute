import test from "node:test";
import assert from "node:assert/strict";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("local-disable-cooling");
const { settingsDb, combosDb, handleChat, buildRequest, buildOpenAIResponse } = harness;
const providersDb = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const locks = await import("../../open-sse/services/accountFallback.ts");
const breakers = await import("../../src/shared/utils/circuitBreaker.ts");
const tracker = await import("../../open-sse/services/providerCooldownTracker.ts");
const provider = "openai-compatible-chat-local-no-cooling";
const model = "fixture-model";
const { isLocalCoolingDisabled } = await import("../../open-sse/config/providerRegistry.ts");
const originalMaxAttempts = harness.BaseExecutor.RETRY_CONFIG.maxAttempts;

test.beforeEach(async () => {
  await harness.resetStorage();
  locks.clearAllModelLockouts();
  tracker.clearCooldownState();
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = 1;
  harness.BaseExecutor.RETRY_CONFIG.delayMs = 0;
});
test.after(async () => {
  harness.BaseExecutor.RETRY_CONFIG.maxAttempts = originalMaxAttempts;
  locks.clearAllModelLockouts();
  tracker.clearCooldownState();
  await harness.cleanup();
});

async function seed(
  baseUrl = "http://127.0.0.1:18091/v1",
  disableCooling = true,
  passthroughModels = false
) {
  await providersDb.createProviderNode({
    id: provider,
    type: "openai-compatible",
    name: "Fixture local inference",
    prefix: "fixture-local",
    baseUrl,
    chatPath: "/v1/chat/completions",
    modelsPath: "/v1/models",
  });
  return harness.seedConnection(provider, {
    apiKey: "fixture-value",
    providerSpecificData: { baseUrl, disableCooling, passthroughModels },
  });
}

test("local opt-out requires a boolean flag and a trusted local connection endpoint", () => {
  for (const data of [
    null,
    {},
    { disableCooling: "true", baseUrl: "http://127.0.0.1/v1" },
    { disableCooling: true, baseUrl: "https://cloud.example.test/v1" },
    { disableCooling: true, baseUrl: "bad-url" },
  ]) {
    assert.equal(isLocalCoolingDisabled(data), false);
  }
  for (const baseUrl of [
    "http://127.0.0.1:8083/v1",
    "http://192.168.1.37:8080/v1",
    "http://localhost:18091/v1",
  ]) {
    assert.equal(isLocalCoolingDisabled({ disableCooling: true, baseUrl }), true);
  }
});

for (const status of [403, 404, 408, 429, 500, 502, 503, 504]) {
  for (const isCombo of [false, true]) {
    test(`local ${status} ${isCombo ? "combo" : "direct"} failure leaves next selection usable`, async () => {
      const connection = await seed();
      const id = String(connection.id);
      const result = await auth.markAccountUnavailable(
        id,
        status,
        "temporary upstream failure",
        provider,
        model,
        null,
        { persistUnavailableState: !isCombo, isCombo }
      );
      assert.equal(result.shouldFallback, true);
      assert.equal(result.cooldownMs, 0);
      assert.equal(locks.isModelLocked(provider, id, model), false);
      const after = await providersDb.getProviderConnectionById(id);
      assert.equal(after.testStatus, "active");
      assert.ok(!after.rateLimitedUntil);
      assert.equal(Number(after.errorCode), status);
      const next = await auth.getProviderCredentials(provider, null, null, model);
      assert.equal(next?.connectionId, id);
    });
  }
}

for (const status of [429, 502, 503]) {
  test(`cloud ${status} combo still records cooldown despite connection flag`, async () => {
    const connection = await seed("https://cloud.example.test/v1");
    const id = String(connection.id);
    const result = await auth.markAccountUnavailable(
      id,
      status,
      "temporary upstream failure",
      provider,
      model,
      null,
      { persistUnavailableState: false, isCombo: true }
    );
    assert.ok(result.cooldownMs > 0);
    assert.equal(locks.isModelLocked(provider, id, model), true);
  });
}

test("unflagged local 404 retains default model lock", async () => {
  const connection = await seed(undefined, false);
  await auth.markAccountUnavailable(String(connection.id), 404, "model not found", provider, model);
  assert.equal(locks.isModelLocked(provider, String(connection.id), model), true);
});

test("flagged local terminal auth is still expired", async () => {
  const connection = await seed();
  await auth.markAccountUnavailable(String(connection.id), 401, "unauthorized", provider, model);
  const after = await providersDb.getProviderConnectionById(String(connection.id));
  assert.equal(after.testStatus, "expired");
  const selected = await auth.getProviderCredentials(provider, null, null, model);
  assert.equal(selected?.allExpired, true);
});

for (const status of [402, 403]) {
  test(`flagged local terminal ${status} stays terminal`, async () => {
    const connection = await seed();
    await auth.markAccountUnavailable(
      String(connection.id),
      status,
      status === 402 ? "payment required" : "account has been deactivated",
      provider,
      model
    );
    const after = await providersDb.getProviderConnectionById(String(connection.id));
    assert.equal(after.testStatus, status === 402 ? "credits_exhausted" : "banned");
  });
}

for (const strategy of ["direct", "priority", "round-robin"] as const) {
  const combo = strategy !== "direct";
  for (const status of [404, 429, 502, 503]) {
    test(`public ${strategy} ${status} failure is bounded and recovery has no breaker/lock`, async () => {
      const connection = await seed();
      await settingsDb.updateSettings({
        requestRetry: 0,
        maxRetryIntervalSec: 0,
        modelLockout: {
          enabled: true,
          errorCodes: [403, 404, 429, 502, 503, 504],
          baseCooldownMs: 120000,
        },
        resilienceSettings: {
          providerCooldown: { enabled: true },
          providerBreaker: { apiKey: { failureThreshold: 1 } },
        },
      });
      if (combo)
        await combosDb.createCombo({
          name: "fixture-combo",
          strategy,
          config: { maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 },
          models: [`${provider}/${model}`],
        });
      let calls = 0;
      let failing = true;
      globalThis.fetch = async () => {
        calls++;
        if (!failing) return buildOpenAIResponse("restored", model);
        return new Response(JSON.stringify({ error: { message: "temporary upstream failure" } }), {
          status,
          headers: {
            "Content-Type": "application/json",
            ...(status === 429
              ? {
                  "Retry-After": "30",
                  "x-ratelimit-remaining-requests": "0",
                  "x-ratelimit-reset-requests": "30s",
                }
              : {}),
          },
        });
      };
      const request = () =>
        buildRequest({
          body: {
            model: combo ? "fixture-combo" : `${provider}/${model}`,
            stream: false,
            messages: [{ role: "user", content: "fixture request" }],
          },
        });
      const failed = await handleChat(request());
      await failed.text();
      assert.ok(failed.status >= 400, "real failure is not converted to success");
      assert.ok(calls > 0 && calls <= 2, `bounded attempts, actual=${calls}`);
      assert.equal(locks.isModelLocked(provider, String(connection.id), model), false);
      assert.equal(breakers.getCircuitBreaker(provider).getStatus().failureCount, 0);
      assert.equal(tracker.isProviderInCooldown(provider, String(connection.id)), false);
      failing = false;
      const recovered = await handleChat(request());
      const body = await recovered.json();
      assert.equal(recovered.status, 200, JSON.stringify(body));
      assert.equal(body.choices[0].message.content, "restored");
    });
  }
}

test("public local per-model 402 does not leave a transient model lock", async () => {
  const connection = await seed(undefined, true, true);
  await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "payment required for this model" } }), {
      status: 402,
      headers: { "Content-Type": "application/json" },
    });
  const response = await handleChat(
    buildRequest({
      body: {
        model: `${provider}/${model}`,
        messages: [{ role: "user", content: "model quota fixture" }],
      },
    })
  );
  await response.text();
  assert.ok(response.status >= 400);
  assert.equal(locks.isModelLocked(provider, String(connection.id), model), false);
  const after = await providersDb.getProviderConnectionById(String(connection.id));
  assert.equal(after.testStatus, "active");
  assert.ok(!after.rateLimitedUntil);
});

for (const disableCooling of [false, true]) {
  test(
    `public RR queued cooldown ${disableCooling ? "skips opted-out local hold" : "retains unflagged local hold"}`,
    { timeout: 20000 },
    async (context) => {
      const semaphore = await import("../../open-sse/services/rateLimitSemaphore.ts");
      semaphore.resetAll();
      await seed(undefined, disableCooling);
      await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
      const comboName = "fixture-queued-cooldown";
      await combosDb.createCombo({
        name: comboName,
        strategy: "round-robin",
        config: {
          concurrencyPerModel: 1,
          queueDepth: 1,
          queueTimeoutMs: 10000,
          maxRetries: 0,
          retryDelayMs: 0,
          fallbackDelayMs: 0,
        },
        models: [`${provider}/${model}`],
      });

      const firstEntered = Promise.withResolvers<void>();
      const failFirst = Promise.withResolvers<void>();
      const secondEntered = Promise.withResolvers<void>();
      const finishSecond = Promise.withResolvers<void>();
      const pending: Array<Promise<Response>> = [];
      const ownedTimers = new Set<ReturnType<typeof setTimeout>>();
      const originalSetTimeout = globalThis.setTimeout;
      const timerMock = context.mock.method(
        globalThis,
        "setTimeout",
        (...args: Parameters<typeof setTimeout>) => {
          const timer = originalSetTimeout(...args);
          ownedTimers.add(timer);
          return timer;
        }
      );
      let calls = 0;
      const gateState = () =>
        Object.entries(semaphore.getStats()).find(([key]) =>
          key.startsWith(`combo:${comboName}:`)
        )?.[1];
      globalThis.fetch = async () => {
        calls++;
        if (calls === 1) {
          firstEntered.resolve();
          await failFirst.promise;
          return new Response(
            JSON.stringify({ error: { message: "temporary upstream failure" } }),
            {
              status: 503,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
        assert.equal(calls, 2, "only the admitted queued request reaches the upstream");
        secondEntered.resolve();
        await finishSecond.promise;
        return buildOpenAIResponse("queued recovery", model);
      };
      const request = (content: string) =>
        buildRequest({
          body: {
            model: comboName,
            stream: false,
            messages: [{ role: "user", content }],
          },
        });

      try {
        const first = handleChat(request("first queued cooldown request"));
        pending.push(first);
        await firstEntered.promise;
        const second = handleChat(request("second queued cooldown request"));
        pending.push(second);
        const queued = await harness.waitFor(() => {
          const state = gateState();
          return state?.running === 1 && state.queued === 1 ? state : null;
        }, 10000);
        assert.ok(queued, "the real RR semaphore admits one waiter before the first failure");
        assert.equal(queued.max, 1);
        assert.equal(calls, 1, "the queued request has not reached the upstream");

        failFirst.resolve();
        const failed = await first;
        await failed.text();
        assert.equal(failed.status, 503);
        const afterFailure = gateState();
        assert.ok(afterFailure, "the successor keeps the real semaphore gate alive");
        if (!disableCooling) {
          assert.ok(afterFailure.rateLimitedUntil, "unflagged local failures retain a timed hold");
          assert.equal(afterFailure.running, 0);
          assert.equal(afterFailure.queued, 1);
          assert.equal(calls, 1, "the unflagged waiter remains held despite free capacity");
          return;
        }

        assert.equal(
          afterFailure.rateLimitedUntil,
          null,
          "opted-out local failure must not install a semaphore cooldown for the queued successor"
        );
        assert.equal(
          afterFailure.queued,
          0,
          "free capacity drains the opted-out waiter immediately"
        );
        assert.equal(afterFailure.running, 1);
        await secondEntered.promise;
        finishSecond.resolve();
        const recovered = await second;
        const body = await recovered.json();
        assert.equal(recovered.status, 200, JSON.stringify(body));
        assert.equal(body.choices[0].message.content, "queued recovery");
        assert.equal(calls, 2);
      } finally {
        failFirst.resolve();
        finishSecond.resolve();
        semaphore.resetAll();
        const settled = await Promise.allSettled(pending);
        await Promise.all(
          settled.map((result) =>
            result.status === "fulfilled" && !result.value.bodyUsed
              ? result.value.body?.cancel()
              : undefined
          )
        );
        timerMock.mock.restore();
        for (const timer of ownedTimers) clearTimeout(timer);
        semaphore.resetAll();
      }
    }
  );
}

// Public streaming path with the real enabled Bottleneck limiter: a local
// failure must not teach a future hold, while a cloud failure still must.
for (const local of [true, false]) {
  for (const status of [401, 429, 503]) {
    test(`stream ${local ? "local" : "cloud"} ${status} preserves limiter policy on next request`, async () => {
      const rateLimits = await import("../../open-sse/services/rateLimitManager.ts");
      const { DEFAULT_RESILIENCE_SETTINGS } = await import("../../src/lib/resilience/settings.ts");
      await rateLimits.__resetRateLimitManagerForTests();
      try {
        const connection = await seed(local ? undefined : "https://cloud.example.test/v1");
        const id = String(connection.id);
        await providersDb.updateProviderConnection(id, {
          rateLimitProtection: true,
          rateLimitOverrides: { rpm: 60, maxConcurrent: 2, minTime: 0 },
        });
        await settingsDb.updateSettings({
          requestRetry: 0,
          maxRetryIntervalSec: 0,
          resilienceSettings: {
            requestQueue: {
              ...DEFAULT_RESILIENCE_SETTINGS.requestQueue,
              autoEnableApiKeyProviders: false,
              maxWaitMs: 1000,
              minTimeBetweenRequestsMs: 0,
            },
          },
        });
        await rateLimits.initializeRateLimits();
        assert.equal(rateLimits.isRateLimitEnabled(id), true, "real limiter must be enabled");
        let calls = 0;
        let failing = true;
        globalThis.fetch = async () => {
          calls++;
          if (failing)
            return new Response(
              JSON.stringify({
                error: {
                  message:
                    status === 401
                      ? `Model ${model} is not supported`
                      : "temporary upstream failure; retry after 30s",
                },
              }),
              {
                status,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "30",
                  "x-ratelimit-limit-requests": "60",
                  "x-ratelimit-remaining-requests": "0",
                  "x-ratelimit-reset-requests": "30s",
                },
              }
            );
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"restored"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            {
              headers: { "Content-Type": "text/event-stream" },
            }
          );
        };
        const request = () =>
          buildRequest({
            body: {
              model: `${provider}/${model}`,
              stream: true,
              messages: [{ role: "user", content: "stream fixture" }],
            },
          });
        const failed = await handleChat(request());
        await failed.text();
        assert.ok(failed.status >= 400, "current request must still fail");
        assert.ok(calls > 0 && calls <= 2, `bounded failed attempts, actual=${calls}`);
        if (local)
          assert.equal(
            locks.isModelLocked(provider, id, model),
            false,
            "a nonterminal model error must not leave a future local model lock"
          );
        const state = await rateLimits.__getLimiterStateForTests(provider, id, model);
        assert.ok(state, "actual model-scoped limiter must exist");
        if (!local) {
          assert.equal(state.reservoir, 0, "cloud quota hints still drain the reservoir");
          return;
        }
        assert.ok(
          state.reservoir !== null && state.reservoir > 0,
          `local hints must not zero the configured reservoir; actual=${state.reservoir}`
        );
        assert.ok(state.reservoir < 60, "configured rate budget still consumes request tokens");
        failing = false;
        const before = calls;
        const recovered = await handleChat(request());
        const text = await recovered.text();
        assert.equal(recovered.status, 200, text);
        assert.ok(text.includes("restored"), text);
        assert.equal(calls, before + 1, "next request reaches the restored upstream once");
        const after = await rateLimits.__getLimiterStateForTests(provider, id, model);
        assert.ok(
          after && after.reservoir !== null && after.reservoir < state.reservoir,
          "configured limiter remains active after recovery"
        );
      } finally {
        await rateLimits.__resetRateLimitManagerForTests();
      }
    });
  }
}

for (const status of [401, 403]) {
  test(`public stream terminal ${status} preserves native credential policy`, async () => {
    const connection = await seed();
    await settingsDb.updateSettings({ requestRetry: 0, maxRetryIntervalSec: 0 });
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          error: { message: status === 401 ? "unauthorized" : "account has been deactivated" },
        }),
        {
          status,
          headers: { "Content-Type": "application/json" },
        }
      );
    };
    const response = await handleChat(
      buildRequest({
        body: {
          model: `${provider}/${model}`,
          stream: true,
          messages: [{ role: "user", content: "terminal auth fixture" }],
        },
      })
    );
    await response.text();
    assert.ok(response.status >= 400);
    assert.ok(calls > 0 && calls <= 2);
    const after = await providersDb.getProviderConnectionById(String(connection.id));
    if (status === 401) assert.equal(after.testStatus, "expired");
    else {
      // Existing core deactivation is retained; account exhaustion parks it as banned.
      assert.equal(after.testStatus, "banned");
      assert.equal(after.isActive, false);
    }
  });
}

test("local ambiguous auth consumes one canonical strike per observation and still reaches terminal bound", async () => {
  const { resetMistralAmbiguous401Strikes, MISTRAL_AMBIGUOUS_401_MAX_SOFT_STRIKES } =
    await import("../../open-sse/services/accountFallback/mistralAmbiguousAuth.ts");
  const key = "MISTRAL_AMBIGUOUS_401_SOFT_LOCKOUT";
  const prior = process.env[key];
  process.env[key] = "true";
  resetMistralAmbiguous401Strikes();
  try {
    const connection = await harness.seedConnection("mistral", {
      providerSpecificData: { baseUrl: "http://127.0.0.1:8083/v1", disableCooling: true },
    });
    for (let index = 0; index < MISTRAL_AMBIGUOUS_401_MAX_SOFT_STRIKES; index++) {
      await auth.markAccountUnavailable(
        String(connection.id),
        401,
        '{"detail":"Unauthorized"}',
        "mistral",
        "mistral-large-latest"
      );
      const after = await providersDb.getProviderConnectionById(String(connection.id));
      assert.equal(after.testStatus, "active");
      assert.ok(!after.rateLimitedUntil);
    }
    await auth.markAccountUnavailable(
      String(connection.id),
      401,
      '{"detail":"Unauthorized"}',
      "mistral",
      "mistral-large-latest"
    );
    assert.equal(
      (await providersDb.getProviderConnectionById(String(connection.id))).testStatus,
      "expired"
    );
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
    resetMistralAmbiguous401Strikes();
  }
});
