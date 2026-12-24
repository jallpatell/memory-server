import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BillingService, PLANS } from "../src/billing.js";
import { UsageMeter } from "../src/metrics.js";
import { ProceduralService } from "../src/procedural.js";
import { claim, complete, enqueue } from "../src/queue.js";
import { RLS_ROLE, asRoleUrl, assertRlsEnforced, withTenantTx } from "../src/rls.js";
import { createGaRoutes } from "../src/routes/ga.js";
import {
  formatTraceparent,
  getTraceContext,
  injectTraceIntoPayload,
  parseTraceparent,
  registerTracingHooks,
  runJobWithTrace,
  withChildSpan,
} from "../src/tracing.js";
import { TEST_DB_URL, extraKey, makeEnv, newTenant, type TestEnv } from "./helpers.js";

describe("A6, D3.2, D3.5, D4.3, D8.3, X1.2, X1.5: Procedural memory, tracing, feedback, billing, residency, plans, status", () => {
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

  it("enforces RLS on procedures and feedback under memory_app", async () => {
    await assertRlsEnforced(rlsPool, ["procedures", "feedback"]);

    const t1 = await newTenant(env.pool);
    const t2 = await newTenant(env.pool);
    const proc = new ProceduralService({ pool: rlsPool, embedder: env.embedder, useRls: true });

    await proc.recordOutcome(t1.tenantId, {
      namespace: "ops",
      task: "deploy api service",
      action: "run rolling restart",
      outcome: "success",
      lesson: "drain connections before SIGTERM",
    });

    const t2Search = await proc.searchLessons(t2.tenantId, {
      namespace: "ops",
      query: "deploy api service",
    });
    expect(t2Search.lessons).toEqual([]);

    // Fail-closed when app.tenant_id is unset
    const { rows: unguarded } = await rlsPool.query("SELECT count(*)::int AS cnt FROM procedures");
    expect(unguarded[0]?.cnt).toBe(0);
    const { rows: unguardedFb } = await rlsPool.query("SELECT count(*)::int AS cnt FROM feedback");
    expect(unguardedFb[0]?.cnt).toBe(0);
  });

  it("A6: records procedural outcomes idempotently and retrieves ranked lessons", async () => {
    const t = await newTenant(env.pool);
    const proc = new ProceduralService({ pool: rlsPool, embedder: env.embedder, useRls: true });

    const first = await proc.recordOutcome(t.tenantId, {
      namespace: "agent-1",
      task: "migrate postgres vector column",
      action: "create shadow column and backfill in batches",
      outcome: "success",
      lesson: "batch backfill avoids table locks during vector migration",
      metadata: { runbook: "db-04" },
      idempotencyKey: "proc-idem-1",
    });
    expect(first.deduplicated).toBe(false);
    expect(first.procedure.outcome).toBe("success");

    const replay = await proc.recordOutcome(t.tenantId, {
      namespace: "agent-1",
      task: "migrate postgres vector column",
      action: "create shadow column and backfill in batches",
      outcome: "success",
      lesson: "batch backfill avoids table locks during vector migration",
      idempotencyKey: "proc-idem-1",
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.procedure.id).toBe(first.procedure.id);

    await expect(
      proc.recordOutcome(t.tenantId, {
        namespace: "agent-1",
        task: "different task",
        action: "different action",
        outcome: "failure",
        lesson: "conflict",
        idempotencyKey: "proc-idem-1",
      }),
    ).rejects.toMatchObject({ status: 422, code: "idempotency_key_reused" });

    await proc.recordOutcome(t.tenantId, {
      namespace: "agent-1",
      task: "send welcome email",
      action: "call smtp relay without timeout",
      outcome: "failure",
      lesson: "always configure a 5s timeout on SMTP requests",
    });

    const found = await proc.searchLessons(t.tenantId, {
      namespace: "agent-1",
      query: "postgres vector migration table locks",
      limit: 5,
    });
    expect(found.lessons.length).toBe(2);
    expect(found.lessons[0]?.id).toBe(first.procedure.id);
    expect(found.lessons[0]?.score).toBeGreaterThan(0);

    const failureOnly = await proc.searchLessons(t.tenantId, {
      namespace: "agent-1",
      query: "smtp timeout",
      outcome: "failure",
    });
    expect(failureOnly.lessons.length).toBe(1);
    expect(failureOnly.lessons[0]?.outcome).toBe("failure");
  });

  it("D3.2: parses/formats W3C traceparent and propagates trace across HTTP -> jobs -> worker", async () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const parsed = parseTraceparent(valid);
    expect(parsed).toEqual({
      version: "00",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
      sampled: true,
    });
    expect(formatTraceparent(parsed!)).toBe(valid);
    expect(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull();

    const app = Fastify();
    const t = await newTenant(env.pool);
    registerTracingHooks(app);
    await app.register(createGaRoutes({ pool: env.pool, rlsPool, embedder: env.embedder, enableTracing: false }));

    let enqueuedTraceId: string | undefined;
    app.post("/test-enqueue", async () => {
      const ctx = getTraceContext();
      enqueuedTraceId = ctx?.traceId;
      await enqueue(env.pool, "trace_test_queue", injectTraceIntoPayload({ hello: "world" }));
      return { traceId: ctx?.traceId, spanId: ctx?.spanId };
    });

    const incomingTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const incomingParentSpan = "bbbbbbbbbbbbbbbb";
    const incomingTp = `00-${incomingTraceId}-${incomingParentSpan}-01`;

    const res = await app.inject({
      method: "POST",
      url: "/test-enqueue",
      headers: { traceparent: incomingTp },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.traceparent).toMatch(new RegExp(`^00-${incomingTraceId}-[0-9a-f]{16}-01$`));
    expect(res.headers["x-trace-id"]).toBe(incomingTraceId);
    expect(enqueuedTraceId).toBe(incomingTraceId);

    // Worker claims the job and executes inside runJobWithTrace
    const jobs = await claim(env.pool, "trace_test_queue", "trace-worker", 5, 30);
    expect(jobs.length).toBe(1);
    let workerTraceId: string | undefined;
    let workerChildParentSpanId: string | undefined;
    let workerSpanId: string | undefined;

    await runJobWithTrace(jobs[0]!.payload, async (jobCtx) => {
      workerTraceId = jobCtx.traceId;
      workerSpanId = jobCtx.spanId;
      await withChildSpan("embed.batch", async (childCtx) => {
        workerChildParentSpanId = childCtx.parentSpanId;
      });
    });
    await complete(
      env.pool,
      jobs.map((j) => j.id),
      "trace-worker",
    );

    expect(workerTraceId).toBe(incomingTraceId);
    expect(workerSpanId).not.toBe(incomingParentSpan);
    expect(workerChildParentSpanId).toBe(workerSpanId);

    // Cleanup dummy tenant reference if needed
    void t;
    await app.close();
  });

  it("D3.5, A6, D4.3, X1.2, X1.5: HTTP GA routes for procedures, feedback PII scrubbing, billing export, plans, and status", async () => {
    const t = await newTenant(env.pool);
    const readOnly = await extraKey(env.pool, t, ["read"]);
    const app = Fastify();
    await app.register(createGaRoutes({ pool: env.pool, rlsPool, embedder: env.embedder, region: "us-east" }));

    // X1.2: Public status endpoint
    const statusRes = await app.inject({ method: "GET", url: "/status" });
    expect(statusRes.statusCode).toBe(200);
    const statusBody = statusRes.json();
    expect(statusBody.status).toBe("ok");
    expect(statusBody.region).toBe("us-east");
    expect(statusBody.components.database).toBe("ok");

    // X1.5: Plans endpoint
    const plansRes = await app.inject({ method: "GET", url: "/v1/plans" });
    expect(plansRes.statusCode).toBe(200);
    const plansBody = plansRes.json();
    expect(plansBody.plans.map((p: { id: string }) => p.id)).toEqual(["free", "pro", "enterprise"]);
    expect(PLANS.pro.limits.piiPolicy).toBe("redact");

    // A6 HTTP endpoints & scope guard
    const forbiddenProc = await app.inject({
      method: "POST",
      url: "/v1/procedures",
      headers: { authorization: `Bearer ${readOnly.key}` },
      payload: {
        namespace: "ns",
        task: "t",
        action: "a",
        outcome: "success",
        lesson: "l",
      },
    });
    expect(forbiddenProc.statusCode).toBe(403);

    const createProc = await app.inject({
      method: "POST",
      url: "/v1/procedures",
      headers: { authorization: `Bearer ${t.key}` },
      payload: {
        namespace: "support",
        task: "handle refund request",
        action: "verify order age under 30 days",
        outcome: "success",
        lesson: "check order window before escalating to billing",
      },
    });
    expect(createProc.statusCode).toBe(201);

    const searchProc = await app.inject({
      method: "POST",
      url: "/v1/procedures/search",
      headers: { authorization: `Bearer ${readOnly.key}` },
      payload: {
        namespace: "support",
        query: "refund order window",
      },
    });
    expect(searchProc.statusCode).toBe(200);
    expect(searchProc.json().lessons.length).toBe(1);

    // D3.5: Feedback submission scrubs PII from query & comment
    const mem = await env.store.put(t.principal, {
      namespace: "support",
      key: "refund-policy",
      text: "Refunds are allowed within 30 days",
      source: "policy-doc",
    });

    const fbRes = await app.inject({
      method: "POST",
      url: "/v1/feedback",
      headers: { authorization: `Bearer ${t.key}` },
      payload: {
        retrievalId: "ret-123",
        memoryId: mem.memory.id,
        rating: 1,
        query: "Find refund details for alice@example.com SSN 123-45-6789",
        comment: "Helpful, contact sk-proj-abcdefghijklmnop1234",
      },
    });
    expect(fbRes.statusCode).toBe(201);
    const fbBody = fbRes.json();
    expect(fbBody.piiScrubbed).toBe(true);
    expect(fbBody.piiFlags).toContain("EMAIL");
    expect(fbBody.piiFlags).toContain("SSN");
    expect(fbBody.feedback.scrubbedQuery).not.toContain("alice@example.com");
    expect(fbBody.feedback.scrubbedQuery).not.toContain("123-45-6789");
    expect(fbBody.feedback.comment).not.toContain("sk-proj-abcdefghijklmnop1234");

    const listFb = await app.inject({
      method: "GET",
      url: "/v1/feedback?rating=1&retrievalId=ret-123",
      headers: { authorization: `Bearer ${readOnly.key}` },
    });
    expect(listFb.statusCode).toBe(200);
    expect(listFb.json().feedback.length).toBe(1);

    // D4.3: Billing rollup & Stripe-compatible export
    await env.quotaService.setQuota(t.tenantId, { planName: "pro" });
    const meter = new UsageMeter();
    await withTenantTx(rlsPool, t.tenantId, async (c) => {
      await meter.record(c, {
        tenantId: t.tenantId,
        operation: "extract",
        tokensIn: 1200,
        tokensOut: 300,
        costUsdMicros: 25_000,
        latencyMs: 42,
      });
      await meter.record(c, {
        tenantId: t.tenantId,
        operation: "search",
        tokensIn: 100,
        tokensOut: 0,
        costUsdMicros: 5_000,
        latencyMs: 12,
      });
    });

    const billingRes = await app.inject({
      method: "POST",
      url: "/v1/billing/export",
      headers: { authorization: `Bearer ${readOnly.key}` },
      payload: { stripeCustomerId: "cus_test_123" },
    });
    expect(billingRes.statusCode).toBe(200);
    const billingBody = billingRes.json();
    expect(billingBody.stripeCustomerId).toBe("cus_test_123");
    expect(billingBody.invoice.planName).toBe("pro");
    expect(billingBody.invoice.totals.totalTokens).toBe(1600);
    expect(billingBody.invoice.totals.requests).toBe(2);
    expect(billingBody.invoice.totals.baseFeeCents).toBe(PLANS.pro.monthlyBaseUsdCents);
    expect(billingBody.invoice.totals.llmPassthroughCents).toBe(3); // 30_000 micros = 3 cents
    expect(billingBody.stripeMeterEvents.length).toBe(3);
    expect(billingBody.stripeInvoiceItems.length).toBeGreaterThanOrEqual(2);

    await app.close();
  });

  it("D8.3: enforces tenant data_region residency pinning across regional deployments", async () => {
    const t = await newTenant(env.pool);
    const euApp = Fastify();
    await euApp.register(createGaRoutes({ pool: env.pool, rlsPool, embedder: env.embedder, region: "eu-west" }));

    const usApp = Fastify();
    await usApp.register(createGaRoutes({ pool: env.pool, rlsPool, embedder: env.embedder, region: "us-east" }));

    // Pin tenant to eu-west
    const pinRes = await euApp.inject({
      method: "PUT",
      url: "/v1/residency",
      headers: { authorization: `Bearer ${t.key}` },
      payload: { dataRegion: "eu-west" },
    });
    expect(pinRes.statusCode).toBe(200);
    expect(pinRes.json().dataRegion).toBe("eu-west");

    // Matching region succeeds
    const euOk = await euApp.inject({
      method: "POST",
      url: "/v1/procedures",
      headers: { authorization: `Bearer ${t.key}` },
      payload: {
        namespace: "eu-ns",
        task: "store eu data",
        action: "write in eu-west",
        outcome: "success",
        lesson: "pinned to eu-west",
      },
    });
    expect(euOk.statusCode).toBe(201);

    // Mismatched region is blocked with 403 region_mismatch
    const usBlocked = await usApp.inject({
      method: "POST",
      url: "/v1/procedures/search",
      headers: { authorization: `Bearer ${t.key}` },
      payload: { namespace: "eu-ns", query: "eu data" },
    });
    expect(usBlocked.statusCode).toBe(403);
    expect(usBlocked.json().error.code).toBe("region_mismatch");

    // BillingService directly also records tenant dataRegion
    const billing = new BillingService({ pool: rlsPool, useRls: true });
    const inv = await billing.buildUsageInvoice(t.tenantId);
    expect(inv.dataRegion).toBe("eu-west");

    await euApp.close();
    await usApp.close();
  });

  it("X1.2: GET /status returns 503 when database is unavailable", async () => {
    const fakePool = {
      query: async () => {
        throw new Error("connection refused");
      },
    } as unknown as pg.Pool;

    const app = Fastify();
    await app.register(createGaRoutes({ pool: fakePool, embedder: env.embedder, region: "eu-central" }));

    const res = await app.inject({ method: "GET", url: "/status" });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.status).toBe("unavailable");
    expect(body.components.database).toBe("error");
    expect(body.region).toBe("eu-central");

    await app.close();
  });

  void randomUUID;
});
