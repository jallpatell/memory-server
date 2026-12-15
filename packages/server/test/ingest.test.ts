import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Authenticator, type Principal } from "../src/auth.js";
import { EXTRACT_QUEUE, IngestService, RateLimitError } from "../src/ingest.js";
import { ingestRoutes } from "../src/routes/ingest.js";
import { clearJobs, extraKey, makeEnv, newTenant, silent, type TestEnv, type TestTenant } from "./helpers.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

let env: TestEnv;
let app: FastifyInstance;
let t: TestTenant;
let ingestService: IngestService;

async function buildIngestApp(service: IngestService): Promise<FastifyInstance> {
  const f = Fastify({ loggerInstance: silent });
  f.decorateRequest("principal", null);
  const authenticator = new Authenticator(env.pool);
  await f.register(ingestRoutes, { ingestService: service, authenticator });
  return f as unknown as FastifyInstance;
}

beforeAll(async () => {
  env = makeEnv();
  ingestService = new IngestService({ pool: env.pool, log: silent });
  app = await buildIngestApp(ingestService);
  t = await newTenant(env.pool);
});

afterAll(async () => {
  await clearJobs(env.pool);
  await app.close();
  await env.close();
});

const auth = (key = t.key) => ({ authorization: `Bearer ${key}` });

describe("A1 conversation ingest API & idempotency", () => {
  it("ingests a message batch in one transaction, queues extraction, and serves batch status", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: {
        namespace: "chat-main",
        sessionId: "sess-1",
        messages: [
          {
            messageId: "m-1",
            role: "user",
            content: "I moved to Seattle last Friday.",
            timestamp: "2026-04-10T12:00:00.000Z",
          },
          {
            messageId: "m-2",
            role: "assistant",
            content: "Your onboarding ticket is #4821.",
            timestamp: "2026-04-10T12:01:00.000Z",
          },
        ],
      },
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({
      accepted: 2,
      deduped: 0,
      status: "queued",
    });
    expect(typeof body.batchId).toBe("string");

    const statusRes = await app.inject({
      method: "GET",
      url: `/v1/ingest/batches/${body.batchId}`,
      headers: auth(),
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().batch).toMatchObject({
      id: body.batchId,
      namespace: "chat-main",
      sessionId: "sess-1",
      status: "queued",
      messageCount: 2,
      dedupedCount: 0,
      extractedCount: 0,
    });

    const jobs = await env.pool.query(
      "SELECT queue, payload FROM jobs WHERE queue = $1 AND payload->>'batchId' = $2",
      [EXTRACT_QUEUE, body.batchId],
    );
    expect(jobs.rowCount).toBe(1);
  });

  it("is idempotent on (tenant_id, namespace, session_id, message_id): full and partial replays create zero duplicates", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: {
        namespace: "replay-ns",
        sessionId: "sess-replay",
        messages: [
          { messageId: "msg-a", role: "user", content: "I like espresso.", timestamp: "2026-04-11T09:00:00Z" },
          { messageId: "msg-b", role: "user", content: "I work at Northwind.", timestamp: "2026-04-11T09:01:00Z" },
        ],
      },
    });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ accepted: 2, deduped: 0, status: "queued" });

    // Full replay of the exact same batch (plus intra-batch duplicate)
    const fullReplay = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: {
        namespace: "replay-ns",
        sessionId: "sess-replay",
        messages: [
          { messageId: "msg-a", role: "user", content: "I like espresso.", timestamp: "2026-04-11T09:00:00Z" },
          { messageId: "msg-b", role: "user", content: "I work at Northwind.", timestamp: "2026-04-11T09:01:00Z" },
          { messageId: "msg-b", role: "user", content: "I work at Northwind.", timestamp: "2026-04-11T09:01:00Z" },
        ],
      },
    });
    expect(fullReplay.statusCode).toBe(202);
    expect(fullReplay.json()).toMatchObject({ accepted: 0, deduped: 3, status: "completed" });

    // No extract job should be queued for the full replay
    const replayJobs = await env.pool.query(
      "SELECT 1 FROM jobs WHERE queue = $1 AND payload->>'batchId' = $2",
      [EXTRACT_QUEUE, fullReplay.json().batchId],
    );
    expect(replayJobs.rowCount).toBe(0);

    // Partial overlap: msg-b is duplicate, msg-c is new
    const partial = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: {
        namespace: "replay-ns",
        sessionId: "sess-replay",
        messages: [
          { messageId: "msg-b", role: "user", content: "I work at Northwind.", timestamp: "2026-04-11T09:01:00Z" },
          { messageId: "msg-c", role: "user", content: "My dog is named Milo.", timestamp: "2026-04-11T09:02:00Z" },
        ],
      },
    });
    expect(partial.statusCode).toBe(202);
    expect(partial.json()).toMatchObject({ accepted: 1, deduped: 1, status: "queued" });

    const stored = await env.pool.query(
      "SELECT message_id FROM conversation_messages WHERE tenant_id = $1 AND namespace = 'replay-ns' AND session_id = 'sess-replay' ORDER BY message_id",
      [t.tenantId],
    );
    expect(stored.rows.map((r) => r.message_id)).toEqual(["msg-a", "msg-b", "msg-c"]);
  });

  it("isolates message identity and batch visibility across namespaces and tenants", async () => {
    const t2 = await newTenant(env.pool);

    const r1 = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(t.key),
      payload: {
        namespace: "ns-one",
        sessionId: "shared-sess",
        messages: [{ messageId: "same-id", role: "user", content: "Tenant 1 ns-one", timestamp: "2026-04-11T10:00:00Z" }],
      },
    });
    expect(r1.statusCode).toBe(202);
    expect(r1.json().accepted).toBe(1);

    // Different namespace for same tenant -> accepted
    const r2 = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(t.key),
      payload: {
        namespace: "ns-two",
        sessionId: "shared-sess",
        messages: [{ messageId: "same-id", role: "user", content: "Tenant 1 ns-two", timestamp: "2026-04-11T10:00:00Z" }],
      },
    });
    expect(r2.statusCode).toBe(202);
    expect(r2.json().accepted).toBe(1);

    // Different tenant with same namespace/session/messageId -> accepted
    const r3 = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(t2.key),
      payload: {
        namespace: "ns-one",
        sessionId: "shared-sess",
        messages: [{ messageId: "same-id", role: "user", content: "Tenant 2 ns-one", timestamp: "2026-04-11T10:00:00Z" }],
      },
    });
    expect(r3.statusCode).toBe(202);
    expect(r3.json().accepted).toBe(1);

    // Tenant 2 cannot read Tenant 1's batch
    const crossRead = await app.inject({
      method: "GET",
      url: `/v1/ingest/batches/${r1.json().batchId}`,
      headers: auth(t2.key),
    });
    expect(crossRead.statusCode).toBe(404);
  });

  it("supports extract: false by marking messages skipped without queueing extraction", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: {
        namespace: "no-extract",
        sessionId: "sess-skip",
        extract: false,
        messages: [{ messageId: "m-skip", role: "user", content: "Archive only.", timestamp: "2026-04-11T11:00:00Z" }],
      },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 1, deduped: 0, status: "completed" });

    const row = await env.pool.query(
      "SELECT extraction_status FROM conversation_messages WHERE tenant_id = $1 AND namespace = 'no-extract' AND message_id = 'm-skip'",
      [t.tenantId],
    );
    expect(row.rows[0].extraction_status).toBe("skipped");
  });

  it("enforces auth, scopes, and request validation", async () => {
    const noAuth = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      payload: { namespace: "x", sessionId: "s", messages: [{ messageId: "1", role: "user", content: "hi", timestamp: "2026-04-11T00:00:00Z" }] },
    });
    expect(noAuth.statusCode).toBe(401);

    const ro = await extraKey(env.pool, t, ["read"]);
    const forbidden = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(ro.key),
      payload: { namespace: "x", sessionId: "s", messages: [{ messageId: "1", role: "user", content: "hi", timestamp: "2026-04-11T00:00:00Z" }] },
    });
    expect(forbidden.statusCode).toBe(403);

    const badPayload = await app.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(),
      payload: { namespace: "bad/ns", sessionId: "s", messages: [] },
    });
    expect(badPayload.statusCode).toBe(400);

    const badBatchId = await app.inject({
      method: "GET",
      url: "/v1/ingest/batches/not-a-uuid",
      headers: auth(),
    });
    expect(badBatchId.statusCode).toBe(400);
  });

  it("returns 429 with Retry-After on per-tenant rate limit and queue-depth backpressure", async () => {
    let clock = 1_000_000;
    const rateLimitedSvc = new IngestService({
      pool: env.pool,
      log: silent,
      rateLimitWindowMs: 60_000,
      maxBatchesPerWindow: 2,
      maxMessagesPerWindow: 100,
      now: () => clock,
    });
    const rlApp = await buildIngestApp(rateLimitedSvc);
    const rlTenant = await newTenant(env.pool);

    const send = (id: string) =>
      rlApp.inject({
        method: "POST",
        url: "/v1/conversations/messages",
        headers: auth(rlTenant.key),
        payload: {
          namespace: "rl-ns",
          sessionId: "s1",
          messages: [{ messageId: id, role: "user", content: `msg ${id}`, timestamp: "2026-04-11T12:00:00Z" }],
        },
      });

    expect((await send("1")).statusCode).toBe(202);
    expect((await send("2")).statusCode).toBe(202);

    const blocked = await send("3");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.json().error.code).toBe("rate_limited");

    // Advance past window -> succeeds again
    clock += 61_000;
    expect((await send("3")).statusCode).toBe(202);
    await rlApp.close();

    // Queue-depth backpressure test
    const qTenant = await newTenant(env.pool);
    const depthSvc = new IngestService({
      pool: env.pool,
      log: silent,
      maxQueueDepthPerTenant: 1,
    });
    const depthApp = await buildIngestApp(depthSvc);

    const q1 = await depthApp.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(qTenant.key),
      payload: {
        namespace: "depth-ns",
        sessionId: "s1",
        messages: [{ messageId: "d1", role: "user", content: "queued 1", timestamp: "2026-04-11T12:00:00Z" }],
      },
    });
    expect(q1.statusCode).toBe(202);

    const q2 = await depthApp.inject({
      method: "POST",
      url: "/v1/conversations/messages",
      headers: auth(qTenant.key),
      payload: {
        namespace: "depth-ns",
        sessionId: "s1",
        messages: [{ messageId: "d2", role: "user", content: "queued 2", timestamp: "2026-04-11T12:00:01Z" }],
      },
    });
    expect(q2.statusCode).toBe(429);
    expect(Number(q2.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(q2.json().error.code).toBe("rate_limited");
    await depthApp.close();
  });

  it("purges raw conversation messages past retention while preserving extracted memories", async () => {
    const rtTenant = await newTenant(env.pool);
    const res = await ingestService.ingestBatch(rtTenant.principal, {
      namespace: "retention-ns",
      sessionId: "s-ret",
      extract: false,
      messages: [
        { messageId: "old-msg", role: "user", content: "User likes hiking.", timestamp: "2025-01-01T00:00:00Z" },
      ],
    });
    expect(res.accepted).toBe(1);

    const msgRow = (
      await env.pool.query(
        "SELECT id FROM conversation_messages WHERE tenant_id = $1 AND namespace = 'retention-ns' AND message_id = 'old-msg'",
        [rtTenant.tenantId],
      )
    ).rows[0]!;

    // Link a memory to this source_message_id and backdate message + batch created_at
    const mem = await env.pool.query(
      `INSERT INTO memories (tenant_id, namespace, key, text, source, revision, source_message_id)
       VALUES ($1, 'retention-ns', 'hiking-pref', 'User likes hiking.', 'session:s-ret#old-msg', 1, $2)
       RETURNING id`,
      [rtTenant.tenantId, msgRow.id],
    );

    await env.pool.query(
      "UPDATE conversation_messages SET created_at = now() - interval '40 days' WHERE id = $1",
      [msgRow.id],
    );
    await env.pool.query(
      "UPDATE ingest_batches SET created_at = now() - interval '40 days' WHERE id = $1",
      [res.batchId],
    );

    const purged = await ingestService.purgeExpiredMessages({
      olderThanDays: 30,
      tenantId: rtTenant.tenantId,
      namespace: "retention-ns",
    });
    expect(purged.deletedMessages).toBe(1);
    expect(purged.deletedBatches).toBe(1);

    const memCheck = await env.pool.query("SELECT text, source_message_id FROM memories WHERE id = $1", [mem.rows[0].id]);
    expect(memCheck.rows[0].text).toBe("User likes hiking.");
    expect(memCheck.rows[0].source_message_id).toBeNull();
  });
});

describe("RateLimitError unit check", () => {
  it("carries HTTP 429 and retryAfterSeconds", () => {
    const err = new RateLimitError("slow down", 12);
    expect(err.status).toBe(429);
    expect(err.retryAfterSeconds).toBe(12);
  });
});
