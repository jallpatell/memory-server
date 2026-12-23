import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildOpenApiSpec } from "../src/openapi.js";
import { RLS_ROLE, asRoleUrl, assertRlsEnforced, withTenantTx } from "../src/rls.js";
import { createPlatformRoutes } from "../src/routes/platform.js";
import {
  ImportService,
  WebhookService,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/webhooks.js";
import { TEST_DB_URL, extraKey, makeEnv, newTenant, type TestEnv } from "./helpers.js";

describe("D7: Signed webhooks, JSONL/Mem0/Zep importers, and OpenAPI 3.1", () => {
  let env: TestEnv;
  let rlsPool: pg.Pool;

  beforeAll(async () => {
    env = makeEnv();
    rlsPool = new pg.Pool({ connectionString: asRoleUrl(TEST_DB_URL, RLS_ROLE), max: 5 });
  });

  afterAll(async () => {
    await rlsPool.end();
    await env.close();
  });

  it("registers, lists, dispatches with HMAC-SHA256 X-Memory-Signature, retries, and enforces RLS", async () => {
    await assertRlsEnforced(rlsPool, ["webhooks", "webhook_deliveries"]);

    const t1 = await newTenant(env.pool);
    const t2 = await newTenant(env.pool);

    const received: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    let attemptCounter = 0;

    const webhooks = new WebhookService({
      pool: rlsPool,
      useRls: true,
      maxAttempts: 3,
      baseDelayMs: 1,
      sleepFn: async () => {},
      fetchFn: async (input, init) => {
        attemptCounter++;
        const url = String(input);
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        const body = String(init?.body ?? "");
        received.push({ url, headers, body });

        if (url.includes("flaky") && attemptCounter <= 2) {
          return new Response("upstream timeout", { status: 503 });
        }
        if (url.includes("always-fail")) {
          return new Response("gone", { status: 500 });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const reg1 = await webhooks.register(t1.tenantId, {
      url: "https://hooks.example.com/flaky",
      events: ["memory.created"],
      secret: "whsec_test_secret_1234567890",
    });
    const reg2 = await webhooks.register(t1.tenantId, {
      url: "https://hooks.example.com/always-fail",
      events: ["*"],
      secret: "whsec_fail_secret_1234567890",
    });
    const regOther = await webhooks.register(t2.tenantId, {
      url: "https://hooks.example.com/tenant2",
      events: ["*"],
    });

    const t1List = await webhooks.list(t1.tenantId);
    expect(t1List.map((w) => w.id)).toEqual([reg2.webhook.id, reg1.webhook.id]);
    expect((t1List[0] as unknown as Record<string, unknown>).secret).toBeUndefined();

    // RLS prevents t1 from seeing t2's webhook
    const crossCheck = await withTenantTx(rlsPool, t1.tenantId, async (c) => {
      const { rows } = await c.query("SELECT id FROM webhooks WHERE id = $1", [regOther.webhook.id]);
      return rows;
    });
    expect(crossCheck).toEqual([]);

    // Dispatch event: flaky succeeds on 3rd attempt; always-fail ends in failed after 3 attempts
    const deliveries = await webhooks.dispatch(t1.tenantId, "memory.created", {
      namespace: "ns1",
      key: "k1",
    });
    expect(deliveries).toHaveLength(2);

    const flakyDelivery = deliveries.find((d) => d.webhookId === reg1.webhook.id)!;
    expect(flakyDelivery.status).toBe("delivered");
    expect(flakyDelivery.attempts).toBe(3);
    expect(flakyDelivery.deliveredAt).not.toBeNull();

    const failDelivery = deliveries.find((d) => d.webhookId === reg2.webhook.id)!;
    expect(failDelivery.status).toBe("failed");
    expect(failDelivery.attempts).toBe(3);
    expect(failDelivery.lastError).toContain("HTTP 500");

    // Verify HMAC-SHA256 X-Memory-Signature on the delivered request
    const flakyReq = received.find((r) => r.url.includes("flaky"))!;
    expect(flakyReq.headers["x-memory-event"]).toBe("memory.created");
    expect(flakyReq.headers["x-memory-signature"]).toBe(
      signWebhookPayload("whsec_test_secret_1234567890", flakyReq.body),
    );
    expect(
      verifyWebhookSignature(
        "whsec_test_secret_1234567890",
        flakyReq.body,
        flakyReq.headers["x-memory-signature"],
      ),
    ).toBe(true);
    expect(
      verifyWebhookSignature("wrong-secret-key-123456", flakyReq.body, flakyReq.headers["x-memory-signature"]),
    ).toBe(false);

    // Delete webhook
    expect(await webhooks.delete(t1.tenantId, reg2.webhook.id)).toBe(true);
    expect(await webhooks.delete(t1.tenantId, reg2.webhook.id)).toBe(false);
    expect((await webhooks.list(t1.tenantId)).map((w) => w.id)).toEqual([reg1.webhook.id]);
  });

  it("imports generic JSONL, Mem0, and Zep formats preserving timestamps and sources", async () => {
    const t = await newTenant(env.pool);
    const importer = new ImportService({ store: env.store });

    // 1. Generic JSONL
    const jsonlPayload = [
      JSON.stringify({
        key: "jsonl-1",
        text: "User prefers dark mode in all IDEs.",
        source: "chat:session-9",
        timestamp: "2024-06-15T10:30:00.000Z",
        category: "preference",
        speaker: "user",
      }),
      JSON.stringify({
        key: "jsonl-2",
        content: "User moved to Zurich.",
        validFrom: "2025-01-10T00:00:00.000Z",
        metadata: { city: "Zurich" },
      }),
    ].join("\n");

    const jsonlRes = await importer.importData(t.principal, {
      format: "jsonl",
      namespace: "import-ns",
      jsonl: jsonlPayload,
    });
    expect(jsonlRes.format).toBe("jsonl");
    expect(jsonlRes.imported).toBe(2);
    expect(jsonlRes.failed).toBe(0);

    const m1 = await env.store.get(t.principal, { namespace: "import-ns", key: "jsonl-1" });
    expect(m1.source).toBe("chat:session-9");
    expect(m1.validFrom).toBe("2024-06-15T10:30:00.000Z");
    expect(m1.category).toBe("preference");
    expect(m1.speaker).toBe("user");

    const m2 = await env.store.get(t.principal, { namespace: "import-ns", key: "jsonl-2" });
    expect(m2.source).toBe("import:jsonl");
    expect(m2.validFrom).toBe("2025-01-10T00:00:00.000Z");
    expect(m2.metadata.city).toBe("Zurich");

    // 2. Mem0 format
    const mem0Res = await importer.importData(t.principal, {
      format: "mem0",
      namespace: "import-ns",
      memories: [
        {
          id: "abc123",
          memory: "User is allergic to peanuts.",
          user_id: "alice",
          agent_id: "concierge",
          run_id: "run-77",
          categories: ["health"],
          created_at: "2024-09-01T08:00:00Z",
          metadata: { source: "mem0:chat-42" },
        },
      ],
    });
    expect(mem0Res.format).toBe("mem0");
    expect(mem0Res.imported).toBe(1);
    const mem0Stored = await env.store.get(t.principal, { namespace: "import-ns", key: "mem0-abc123" });
    expect(mem0Stored.text).toBe("User is allergic to peanuts.");
    expect(mem0Stored.source).toBe("mem0:chat-42");
    expect(mem0Stored.validFrom).toBe("2024-09-01T08:00:00.000Z");
    expect(mem0Stored.userId).toBe("alice");
    expect(mem0Stored.agentId).toBe("concierge");
    expect(mem0Stored.sessionId).toBe("run-77");
    expect(mem0Stored.category).toBe("health");

    // 3. Zep format
    const zepRes = await importer.importData(t.principal, {
      format: "zep",
      namespace: "import-ns",
      facts: [
        {
          uuid: "zep-fact-1",
          fact: "Alice works at Helvetia Labs.",
          source_description: "zep:episode-12",
          valid_at: "2024-11-20T12:00:00Z",
          invalid_at: "2025-11-20T12:00:00Z",
          role_type: "user",
          session_id: "sess-zep-1",
          user_id: "alice",
        },
      ],
    });
    expect(zepRes.format).toBe("zep");
    expect(zepRes.imported).toBe(1);
    const zepStored = await env.store.get(t.principal, { namespace: "import-ns", key: "zep-zep-fact-1" });
    expect(zepStored.text).toBe("Alice works at Helvetia Labs.");
    expect(zepStored.source).toBe("zep:episode-12");
    expect(zepStored.validFrom).toBe("2024-11-20T12:00:00.000Z");
    expect(zepStored.validTo).toBe("2025-11-20T12:00:00.000Z");
    expect(zepStored.speaker).toBe("user");
    expect(zepStored.sessionId).toBe("sess-zep-1");
  });

  it("builds a complete OpenAPI 3.1.0 spec covering v1, M1, and M2 endpoints", () => {
    const spec = buildOpenApiSpec({ serverUrl: "https://api.memory.local" }) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: { securitySchemes: Record<string, unknown>; schemas: Record<string, unknown> };
    };

    expect(spec.openapi).toBe("3.1.0");
    expect(spec.components.securitySchemes).toHaveProperty("bearerAuth");
    expect(spec.components.securitySchemes).toHaveProperty("oauth2");

    const requiredPaths = [
      "/healthz",
      "/readyz",
      "/metrics",
      "/openapi.json",
      "/.well-known/oauth-protected-resource",
      "/v1/memories",
      "/v1/memories/{namespace}/{key}",
      "/v1/memories/{namespace}/{key}/history",
      "/v1/namespaces/{namespace}",
      "/v1/search",
      "/v1/context",
      "/v1/search/why-not",
      "/v1/entities",
      "/v1/entities/{id}",
      "/v1/entities/{id}/merge",
      "/v1/entities/{id}/split",
      "/v1/summaries/consolidate",
      "/v1/summaries",
      "/v1/scopes/grants",
      "/v1/scopes/grants/{id}",
      "/v1/conversations/messages",
      "/v1/ingest/batches/{batchId}",
      "/v1/forget",
      "/v1/export",
      "/v1/audit",
      "/v1/keys/rotate",
      "/v1/quotas",
      "/v1/webhooks",
      "/v1/webhooks/{id}",
      "/v1/import",
      "/dashboard",
      "/mcp",
    ];
    for (const p of requiredPaths) {
      expect(spec.paths).toHaveProperty(p);
    }
  });

  it("serves /openapi.json, /v1/webhooks, and /v1/import over Fastify platform routes", async () => {
    const rw = await newTenant(env.pool, ["read", "write"]);
    const ro = await extraKey(env.pool, rw, ["read"]);

    const app = Fastify();
    await app.register(
      createPlatformRoutes({
        pool: env.pool,
        rlsPool,
        store: env.store,
        enableAuthHook: true,
      }),
    );

    const specRes = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(specRes.statusCode).toBe(200);
    expect(specRes.json().openapi).toBe("3.1.0");

    // Register webhook
    const createRes = await app.inject({
      method: "POST",
      url: "/v1/webhooks",
      headers: { authorization: `Bearer ${rw.key}` },
      payload: { url: "https://hooks.example.com/events", events: ["memory.created"] },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json();
    expect(createdBody.secret).toMatch(/^whsec_/);
    const webhookId = createdBody.webhook.id as string;

    // List webhooks with read-only key
    const listRes = await app.inject({
      method: "GET",
      url: "/v1/webhooks",
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().webhooks.some((w: { id: string }) => w.id === webhookId)).toBe(true);

    // Read-only key cannot delete webhook
    const delForbidden = await app.inject({
      method: "DELETE",
      url: `/v1/webhooks/${webhookId}`,
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(delForbidden.statusCode).toBe(403);

    // Delete webhook with write key
    const delRes = await app.inject({
      method: "DELETE",
      url: `/v1/webhooks/${webhookId}`,
      headers: { authorization: `Bearer ${rw.key}` },
    });
    expect(delRes.statusCode).toBe(204);

    // Import raw NDJSON body via POST /v1/import
    const ndjson = [
      JSON.stringify({ key: "http-imp-1", text: "Imported via HTTP", source: "http:ndjson", timestamp: "2025-02-01T00:00:00Z" }),
    ].join("\n");
    const impRes = await app.inject({
      method: "POST",
      url: "/v1/import",
      headers: {
        authorization: `Bearer ${rw.key}`,
        "content-type": "application/x-ndjson",
      },
      payload: ndjson,
    });
    expect(impRes.statusCode).toBe(200);
    expect(impRes.json().imported).toBe(1);

    const stored = await env.store.get(rw.principal, { namespace: "default", key: "http-imp-1" });
    expect(stored.source).toBe("http:ndjson");
    expect(stored.validFrom).toBe("2025-02-01T00:00:00.000Z");

    await app.close();
  });
});
