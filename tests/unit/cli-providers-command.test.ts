// ENVIRONMENT NOTE (sandbox better-sqlite3 / glibc limitation, not a code defect):
// This test constructs or exercises a real better-sqlite3-backed SQLite database.
// better-sqlite3 is a native addon; production and CI load it normally, but some
// sandboxes/dev boxes ship a system glibc older than the prebuilt binary requires
// ("GLIBC_2.29 not found"), so the native module fails to dlopen and any test that
// reaches better-sqlite3 directly (or asserts stdout that the load-failure warning
// would pollute) fails HERE while passing in CI. This is a known environment
// limitation, not a defect in the code under test: the OmniRoute runtime itself
// cascades to node:sqlite/sql.js when better-sqlite3 is unavailable. See
// tests/unit/_helpers/betterSqlite3Availability.ts for a guard helper.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
const ORIGINAL_STORAGE_ENCRYPTION_KEY = process.env.STORAGE_ENCRYPTION_KEY;
const ORIGINAL_FETCH = globalThis.fetch;

function createTempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cli-providers-"));
}

async function withProvidersEnv(fn: (dataDir: string) => Promise<void>) {
  const dataDir = createTempDataDir();
  process.env.DATA_DIR = dataDir;
  delete process.env.STORAGE_ENCRYPTION_KEY;
  globalThis.fetch = ORIGINAL_FETCH;

  try {
    await fn(dataDir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    globalThis.fetch = ORIGINAL_FETCH;

    if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = ORIGINAL_DATA_DIR;

    if (ORIGINAL_STORAGE_ENCRYPTION_KEY === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
    else process.env.STORAGE_ENCRYPTION_KEY = ORIGINAL_STORAGE_ENCRYPTION_KEY;
  }
}

async function createProvider(dataDir: string) {
  const { ensureProviderSchema, upsertApiKeyProviderConnection } =
    await import("../../bin/cli/provider-store.mjs");
  const db = new Database(path.join(dataDir, "storage.sqlite"));
  ensureProviderSchema(db);
  const connection = upsertApiKeyProviderConnection(db, {
    provider: "openai",
    name: "OpenAI CLI",
    apiKey: "sk-test",
  });
  db.close();
  return connection;
}

test("providers list succeeds with configured providers", async () => {
  await withProvidersEnv(async (dataDir) => {
    await createProvider(dataDir);
    const { runListCommand } = await import("../../bin/cli/commands/providers.mjs");

    const exitCode = await runListCommand({ json: true });

    assert.equal(exitCode, 0);
  });
});

test("providers available lists supported provider catalog", async () => {
  await withProvidersEnv(async () => {
    const { runAvailableCommand } = await import("../../bin/cli/commands/providers.mjs");
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };

    try {
      const exitCode = await runAvailableCommand({ json: true, search: "openai" });
      assert.equal(exitCode, 0);
    } finally {
      console.log = originalLog;
    }

    const result = JSON.parse(logs.join("\n")) as {
      providers: Array<{ id: string; category: string }>;
    };
    assert.ok(result.providers.some((provider) => provider.id === "openai"));
    assert.ok(result.providers.some((provider) => provider.category === "api-key"));
  });
});

test("providers test updates provider status from upstream result", async () => {
  await withProvidersEnv(async (dataDir) => {
    await createProvider(dataDir);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const { runTestCommand } = await import("../../bin/cli/commands/providers.mjs");
    const exitCode = await runTestCommand("OpenAI CLI", {});

    assert.equal(exitCode, 0);

    const db = new Database(path.join(dataDir, "storage.sqlite"));
    const row = db.prepare("SELECT test_status, last_error FROM provider_connections").get() as {
      test_status: string;
      last_error: string | null;
    };
    db.close();

    assert.equal(row.test_status, "active");
    assert.equal(row.last_error, null);
  });
});

test("providers validate fails encrypted API keys without storage key", async () => {
  await withProvidersEnv(async (dataDir) => {
    const db = new Database(path.join(dataDir, "storage.sqlite"));
    db.prepare(
      `CREATE TABLE provider_connections (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        auth_type TEXT,
        name TEXT,
        api_key TEXT,
        is_active INTEGER,
        priority INTEGER,
        created_at TEXT,
        updated_at TEXT
      )`
    ).run();
    db.prepare(
      `INSERT INTO provider_connections
        (id, provider, auth_type, name, api_key, is_active, priority, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`
    ).run(
      "conn-1",
      "openai",
      "apikey",
      "Encrypted OpenAI",
      "enc:v1:00112233445566778899aabbccddeeff:00:00112233445566778899aabbccddeeff",
      new Date().toISOString(),
      new Date().toISOString()
    );
    db.close();

    const { runValidateCommand } = await import("../../bin/cli/commands/providers.mjs");
    const exitCode = await runValidateCommand({ json: true });

    assert.equal(exitCode, 1);
  });
});

test("providers sync-models uses the loopback machine token and returns persisted discovery", async () => {
  const originalToken = process.env.OMNIROUTE_CLI_TOKEN;
  process.env.OMNIROUTE_CLI_TOKEN = "cli-machine-token-for-sync-test";
  const requests: Array<{ url: string; method: string; headers: Headers }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({
      url,
      method: String(init?.method || "GET"),
      headers: new Headers(init?.headers),
    });
    if (url.endsWith("/api/providers?limit=5000")) {
      return Response.json({
        connections: [
          {
            id: "local-connection",
            provider: "openai-compatible-chat-local",
            name: "Local vLLM",
          },
        ],
      });
    }
    if (url.endsWith("/api/providers/local-connection/sync-models?quiet=1")) {
      return Response.json({
        ok: true,
        provider: "openai-compatible-chat-local",
        connectionId: "local-connection",
        models: [{ id: "qwen38", inputTokenLimit: 250000 }],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const { runProviderSyncModelsCommand } =
      await import("../../bin/cli/commands/provider-crud.mjs");
    const exitCode = await runProviderSyncModelsCommand("Local vLLM", {
      baseUrl: "http://127.0.0.1:20128",
      json: true,
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(
      requests.map(({ url, method }) => [new URL(url).pathname + new URL(url).search, method]),
      [
        ["/api/providers?limit=5000", "GET"],
        ["/api/providers/local-connection/sync-models?quiet=1", "POST"],
      ]
    );
    for (const request of requests) {
      assert.equal(request.headers.get("x-omniroute-cli-token"), "cli-machine-token-for-sync-test");
    }
  } finally {
    globalThis.fetch = ORIGINAL_FETCH;
    if (originalToken === undefined) delete process.env.OMNIROUTE_CLI_TOKEN;
    else process.env.OMNIROUTE_CLI_TOKEN = originalToken;
  }
});

test("providers sync-models discovers the unique connection from its upstream base URL", async () => {
  const requests: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({ url, method: String(init?.method || "GET") });
    if (url.endsWith("/api/providers?limit=5000")) {
      return Response.json({
        connections: [
          {
            id: "remote-connection",
            provider: "openai-compatible-chat-remote",
            name: "Remote",
            providerSpecificData: { baseUrl: "https://example.invalid/v1" },
          },
          {
            id: "local-connection",
            provider: "openai-compatible-chat-local",
            name: "Local vLLM",
            providerSpecificData: { baseUrl: "http://localhost:8001/v1/" },
          },
        ],
      });
    }
    if (url.endsWith("/api/providers/local-connection/sync-models?quiet=1")) {
      return Response.json({ ok: true, syncedModels: 1 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const { runProviderSyncModelsCommand } =
      await import("../../bin/cli/commands/provider-crud.mjs");
    const exitCode = await runProviderSyncModelsCommand(undefined, {
      baseUrl: "http://127.0.0.1:20128",
      upstreamBaseUrl: "http://127.0.0.1:8001/v1",
      json: true,
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(
      requests.map(({ url, method }) => [new URL(url).pathname + new URL(url).search, method]),
      [
        ["/api/providers?limit=5000", "GET"],
        ["/api/providers/local-connection/sync-models?quiet=1", "POST"],
      ]
    );
  } finally {
    globalThis.fetch = ORIGINAL_FETCH;
  }
});
