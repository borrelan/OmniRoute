import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SignJWT } from "jose";

const AUTH_ENV_NAMES = [
  "INITIAL_PASSWORD",
  "JWT_SECRET",
  "OMNIROUTE_CLI_SALT",
  "OMNIROUTE_DISABLE_CLI_TOKEN",
  "API_KEY_SECRET",
] as const;
const originalAuthEnv = Object.fromEntries(AUTH_ENV_NAMES.map((name) => [name, process.env[name]]));

function restoreAuthEnv() {
  for (const name of AUTH_ENV_NAMES) {
    const value = originalAuthEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-provider-model-management-route-")
);
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { getMachineTokenSync, getLegacyCliTokenSync } =
  await import("../../src/lib/machineToken.ts");
const { CLI_TOKEN_HEADER, AUTHZ_HEADER_AUTH_KIND, AUTHZ_HEADER_AUTH_LABEL } =
  await import("../../src/server/authz/headers.ts");
const providerModelsRoute = await import("../../src/app/api/provider-models/route.ts");

async function resetStorage() {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

function buildPatchRequest(url, body) {
  return new Request(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function buildGetRequest(url = "http://localhost/api/provider-models") {
  return new Request(url, { method: "GET" });
}

type ProviderModelsResponse = {
  ok?: boolean;
  updated?: number;
  error?: { message: string };
  models?: Record<string, Array<{ id: string; isHidden?: boolean }>> | Array<{ id: string }>;
  modelCompatOverrides?: Array<{ id: string; isHidden?: boolean }>;
  hiddenModelsByProvider?: Record<string, string[]>;
};

async function getBody(response: Response): Promise<ProviderModelsResponse> {
  return (await response.json()) as ProviderModelsResponse;
}

test.beforeEach(async () => {
  restoreAuthEnv();
  await resetStorage();
});

test.after(async () => {
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  restoreAuthEnv();
});

function requireAuth() {
  process.env.INITIAL_PASSWORD = "provider-model-auth-fixture";
  process.env.OMNIROUTE_CLI_SALT = "provider-model-auth-fixture-salt";
  process.env.API_KEY_SECRET = "provider-model-auth-fixture-api-key";
  delete process.env.OMNIROUTE_DISABLE_CLI_TOKEN;
}

function authRequest(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  headers: HeadersInit = {},
  peer?: string,
  query = ""
): Request {
  const request = new Request(`http://localhost/api/provider-models${query}`, {
    method,
    headers,
    ...(["POST", "PUT", "PATCH"].includes(method) ? { body: "{" } : {}),
  });
  return peer ? Object.assign(request, { ip: peer }) : request;
}

for (const [name, getToken] of [
  ["machine", getMachineTokenSync],
  ["legacy CLI", getLegacyCliTokenSync],
] as const) {
  test(`provider-models auth accepts the local ${name} token with and without a provider query`, async () => {
    requireAuth();
    const token = getToken();
    assert.ok(token.length > 0, "fixture must produce a real token");
    await modelsDb.addCustomModel("openai", "auth-visible", "Auth Visible", "manual", "chat", [
      "chat",
    ]);
    for (const query of ["", "?provider=openai"]) {
      const response = await providerModelsRoute.GET(
        authRequest("GET", { [CLI_TOKEN_HEADER]: token }, "127.0.0.1", query)
      );
      assert.equal(response.status, 200);
      const body = await getBody(response);
      const models = Array.isArray(body.models) ? body.models : body.models?.openai;
      assert.ok(models?.some((model) => model.id === "auth-visible"));
    }
  });
}

test("provider-models auth accepts the pipeline-validated CLI subject after its raw token is stripped", async () => {
  requireAuth();
  const response = await providerModelsRoute.GET(
    authRequest("GET", {
      [AUTHZ_HEADER_AUTH_KIND]: "management_key",
      [AUTHZ_HEADER_AUTH_LABEL]: "local-cli-token",
    })
  );
  assert.equal(response.status, 200);
});

test("provider-models auth permits the local CLI model mutation lifecycle", async () => {
  requireAuth();
  const token = getMachineTokenSync();
  assert.ok(token.length > 0);
  async function mutate(method: "POST" | "PUT" | "PATCH" | "DELETE", body?: object, query = "") {
    const request = new Request(`http://localhost/api/provider-models${query}`, {
      method,
      headers: { [CLI_TOKEN_HEADER]: token, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return providerModelsRoute[method](Object.assign(request, { ip: "127.0.0.1" }));
  }
  const model = { provider: "openai", modelId: "cli-lifecycle", modelName: "CLI Model" };
  assert.equal((await mutate("POST", model)).status, 200);
  assert.equal((await mutate("PUT", { ...model, modelName: "Updated CLI Model" })).status, 200);
  assert.equal(
    (await mutate("PATCH", { isHidden: true }, "?provider=openai&modelId=cli-lifecycle")).status,
    200
  );
  const stored = (await modelsDb.getCustomModels("openai")).find(
    (item) => item.id === model.modelId
  );
  assert.equal(stored?.name, "Updated CLI Model");
  assert.equal(stored?.isHidden, true);
  assert.equal(
    (await mutate("DELETE", undefined, "?provider=openai&model=cli-lifecycle")).status,
    200
  );
  assert.equal(
    (await modelsDb.getCustomModels("openai")).some((item) => item.id === model.modelId),
    false
  );
});

for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
  for (const token of [undefined, "invalid-cli-token"]) {
    test(`provider-models auth rejects ${token ? "bad" : "missing"} CLI credentials on ${method} before parsing`, async () => {
      requireAuth();
      const response = await providerModelsRoute[method](
        authRequest(method, token ? { [CLI_TOKEN_HEADER]: token } : {}, "127.0.0.1")
      );
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.type, "invalid_request");
    });
  }
}

test("provider-models auth rejects invalid and inference-only API keys", async () => {
  requireAuth();
  const inference = await apiKeysDb.createApiKey("inference-only", "fixture-machine");
  for (const key of ["sk-invalid-fixture", inference.key]) {
    const response = await providerModelsRoute.GET(
      authRequest("GET", { authorization: `Bearer ${key}` })
    );
    assert.equal(response.status, 403);
  }
});

for (const scope of ["manage", "admin"]) {
  test(`provider-models auth preserves ${scope} API-key access`, async () => {
    requireAuth();
    const key = await apiKeysDb.createApiKey("management", "fixture-machine", [scope]);
    assert.equal(
      (await providerModelsRoute.GET(authRequest("GET", { authorization: `Bearer ${key.key}` })))
        .status,
      200
    );
  });
}

test("provider-models auth preserves dashboard sessions", async () => {
  requireAuth();
  process.env.JWT_SECRET = "provider-model-auth-fixture-jwt";
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  const response = await providerModelsRoute.GET(
    authRequest("GET", { cookie: `auth_token=${token}` })
  );
  assert.equal(response.status, 200);
});

test("provider-models auth rejects a valid CLI token from remote, forwarded, unknown and disabled contexts", async () => {
  requireAuth();
  const token = getMachineTokenSync();
  assert.ok(token.length > 0);
  const headers = { [CLI_TOKEN_HEADER]: token };
  for (const request of [
    authRequest("GET", { ...headers, host: "127.0.0.1" }, "203.0.113.9"),
    authRequest("GET", {
      ...headers,
      "x-forwarded-for": "203.0.113.9",
      "x-omniroute-peer-locality": "loopback",
    }),
    authRequest("GET", headers),
  ]) {
    assert.equal((await providerModelsRoute.GET(request)).status, 401);
  }
  process.env.OMNIROUTE_DISABLE_CLI_TOKEN = "true";
  assert.equal(
    (await providerModelsRoute.GET(authRequest("GET", headers, "127.0.0.1"))).status,
    401
  );
});

test("provider-models GET returns an empty hiddenModelsByProvider map with no hidden models", async () => {
  const response = await providerModelsRoute.GET(buildGetRequest());
  const body = await getBody(response);

  assert.equal(response.status, 200);
  assert.deepEqual(body.hiddenModelsByProvider, {});
  assert.ok(typeof body.models === "object" && body.models !== null);
  assert.ok(Array.isArray(body.modelCompatOverrides));
});

test("provider-models GET surfaces hidden custom and catalog-override models per provider", async () => {
  // Hidden custom model (customModels namespace).
  await modelsDb.addCustomModel(
    "openai",
    "gpt-hidden",
    "GPT Hidden",
    "manual",
    "chat-completions",
    ["chat"]
  );
  await providerModelsRoute.PATCH(
    buildPatchRequest("http://localhost/api/provider-models?provider=openai&modelId=gpt-hidden", {
      isHidden: true,
    })
  );
  // Hidden catalog override (modelCompatOverrides namespace) + a visible sibling.
  await providerModelsRoute.PATCH(
    buildPatchRequest(
      "http://localhost/api/provider-models?provider=claude&modelId=claude-sonnet-4-6",
      { isHidden: true }
    )
  );
  await modelsDb.addCustomModel("claude", "claude-visible", "Claude Visible", "manual", "chat", [
    "chat",
  ]);

  const response = await providerModelsRoute.GET(buildGetRequest());
  const body = await getBody(response);

  assert.equal(response.status, 200);
  // `models` is keyed by provider (getAllCustomModels shape) — assert the hidden
  // custom row landed under its provider, and that the hidden map only carries
  // hidden ids (custom + catalog-override), never the visible sibling.
  const modelsByProvider = body.models as Record<string, Array<{ id: string }>>;
  assert.ok(Array.isArray(modelsByProvider.openai));
  assert.ok(modelsByProvider.openai.some((model) => model.id === "gpt-hidden"));
  assert.deepEqual(body.hiddenModelsByProvider, {
    openai: ["gpt-hidden"],
    claude: ["claude-sonnet-4-6"],
  });
  assert.equal(body.hiddenModelsByProvider!.claude.includes("claude-visible"), false);
});

test("provider-models GET keeps the original models and modelCompatOverrides contract", async () => {
  await modelsDb.addCustomModel("openai", "gpt-test", "GPT Test", "manual", "chat-completions", [
    "chat",
  ]);
  await providerModelsRoute.PATCH(
    buildPatchRequest(
      "http://localhost/api/provider-models?provider=claude&modelId=claude-sonnet-4-6",
      { isHidden: true }
    )
  );

  // Per-provider GET keeps the array-shaped models + modelCompatOverrides contract
  // while still returning the global hidden map (#9203).
  const response = await providerModelsRoute.GET(
    buildGetRequest("http://localhost/api/provider-models?provider=claude")
  );
  const body = await getBody(response);

  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.models));
  assert.ok(Array.isArray(body.modelCompatOverrides));
  assert.ok(
    body.modelCompatOverrides!.some(
      (override) => override.id === "claude-sonnet-4-6" && override.isHidden
    )
  );
  assert.deepEqual(body.hiddenModelsByProvider, {
    claude: ["claude-sonnet-4-6"],
  });
});

test("provider-models PATCH updates hidden flag for custom models", async () => {
  await modelsDb.addCustomModel("openai", "gpt-test", "GPT Test", "manual", "chat-completions", [
    "chat",
  ]);

  const response = await providerModelsRoute.PATCH(
    buildPatchRequest("http://localhost/api/provider-models?provider=openai&modelId=gpt-test", {
      isHidden: true,
    })
  );
  const body = await getBody(response);

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);

  const models = await modelsDb.getCustomModels("openai");
  assert.equal(models.find((model) => model.id === "gpt-test")?.isHidden, true);
});

test("provider-models PATCH persists visibility overrides for catalog models", async () => {
  const response = await providerModelsRoute.PATCH(
    buildPatchRequest(
      "http://localhost/api/provider-models?provider=claude&modelId=claude-sonnet-4-6",
      { isHidden: true }
    )
  );
  const body = await getBody(response);

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);

  const overrides = modelsDb.getModelCompatOverrides("claude");
  assert.equal(overrides.find((model) => model.id === "claude-sonnet-4-6")?.isHidden, true);
});

test("provider-models PATCH supports bulk visibility updates", async () => {
  await providerModelsRoute.PATCH(
    buildPatchRequest("http://localhost/api/provider-models?provider=claude", {
      isHidden: true,
      modelIds: ["claude-opus-4-6", "claude-sonnet-4-6"],
    })
  );

  const response = await providerModelsRoute.PATCH(
    buildPatchRequest("http://localhost/api/provider-models?provider=claude", {
      isHidden: false,
      modelIds: ["claude-opus-4-6", "claude-sonnet-4-6"],
    })
  );
  const body = await getBody(response);

  assert.equal(response.status, 200);
  assert.equal(body.updated, 2);

  const overrides = modelsDb.getModelCompatOverrides("claude");
  assert.equal(overrides.find((model) => model.id === "claude-opus-4-6")?.isHidden, false);
  assert.equal(overrides.find((model) => model.id === "claude-sonnet-4-6")?.isHidden, false);
});

test("provider-models PATCH validates required fields", async () => {
  const response = await providerModelsRoute.PATCH(
    buildPatchRequest("http://localhost/api/provider-models?provider=claude", {
      modelIds: ["claude-sonnet-4-6"],
    })
  );
  const body = await getBody(response);

  assert.equal(response.status, 400);
  assert.equal(body.error.message, "isHidden boolean is required");
});
