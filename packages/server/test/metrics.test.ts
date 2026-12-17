import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MetricsRegistry, UsageMeter } from "../src/metrics.js";
import { asRoleUrl, withTenantTx } from "../src/rls.js";
import { createGovernanceRoutes } from "../src/routes/governance.js";
import { clearJobs, makeEnv, newTenant, silent, type TestEnv } from "./helpers.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";

describe("Observability: Prometheus /metrics and per-tenant UsageMeter (D3)", () => {
  let env: TestEnv;
  let rlsPool: pg.Pool;

  beforeAll(async () => {
    env = makeEnv();
    rlsPool = new pg.Pool({ connectionString: asRoleUrl(TEST_DB_URL, "memory_app"), max: 5 });
    await clearJobs(env.pool);
  });

  afterAll(async () => {
    await clearJobs(env.pool);
    await rlsPool.end();
    await env.close();
  });

  it("exposes RED metrics, stage histograms, and live queue depth/age on GET /metrics", async () => {
    const metrics = new MetricsRegistry();
    metrics.recordHttpRequest("POST", "/v1/memories", 201, 0.015);
    metrics.recordHttpRequest("POST", "/v1/search", 500, 0.12);
    metrics.recordEmbed(0.04, "hash", "ok");
    metrics.recordExtract(0.25, "ok");
    metrics.recordSearch(0.08, "hybrid", "ok");

    await env.pool.query(
      `INSERT INTO jobs (queue, payload, status, created_at)
       VALUES ('embed', '{"memoryId":"1"}'::jsonb, 'queued', now() - interval '12 seconds'),
              ('extract', '{"batchId":"2"}'::jsonb, 'running', now() - interval '4 seconds')`,
    );

    const app = Fastify({ loggerInstance: silent });
    await app.register(
      createGovernanceRoutes({
        pool: env.pool,
        metrics,
        registerMetrics: true,
      }),
    );

    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("no server address");

    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/metrics`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/plain; version=0.0.4");
      const text = await res.text();

      expect(text).toContain("# TYPE memory_http_requests_total counter");
      expect(text).toContain('memory_http_requests_total{method="POST",route="/v1/memories",status="201"} 1');
      expect(text).toContain('memory_http_request_errors_total{method="POST",route="/v1/search",status="500"} 1');
      expect(text).toContain("# TYPE memory_http_request_duration_seconds histogram");
      expect(text).toContain("memory_embed_duration_seconds_count{provider=\"hash\",status=\"ok\"} 1");
      expect(text).toContain("memory_extract_duration_seconds_count{status=\"ok\"} 1");
      expect(text).toContain("memory_search_duration_seconds_count{mode=\"hybrid\",status=\"ok\"} 1");
      expect(text).toContain('memory_job_queue_depth{queue="embed",status="queued"} 1');
      expect(text).toContain('memory_job_queue_depth{queue="extract",status="running"} 1');
      expect(text).toMatch(/memory_job_queue_age_seconds\{queue="embed"\} 1[1-9]\./);
    } finally {
      await app.close();
    }
  });

  it("records and aggregates per-tenant usage, tokens, latency, and cost under RLS", async () => {
    const t1 = await newTenant(env.pool);
    const t2 = await newTenant(env.pool);
    const meter = new UsageMeter();

    await withTenantTx(rlsPool, t1.tenantId, async (c) => {
      await meter.record(c, {
        tenantId: t1.tenantId,
        operation: "extract",
        tokensIn: 1_200,
        tokensOut: 300,
        costUsdMicros: 450,
        latencyMs: 180,
        status: "ok",
      });
      await meter.record(c, {
        tenantId: t1.tenantId,
        operation: "extract",
        tokensIn: 800,
        tokensOut: 200,
        costUsdMicros: 300,
        latencyMs: 220,
        status: "error",
      });
      await meter.record(c, {
        tenantId: t1.tenantId,
        operation: "search",
        tokensIn: 40,
        tokensOut: 0,
        costUsdMicros: 5,
        latencyMs: 35,
        status: "ok",
      });
    });

    await withTenantTx(rlsPool, t2.tenantId, async (c) => {
      await meter.record(c, {
        tenantId: t2.tenantId,
        operation: "search",
        tokensIn: 999,
        tokensOut: 0,
        costUsdMicros: 99,
        latencyMs: 50,
        status: "ok",
      });
    });

    const summary1 = await withTenantTx(rlsPool, t1.tenantId, (c) => meter.summarize(c, t1.tenantId));
    expect(summary1.totalRequests).toBe(3);
    expect(summary1.totalTokensIn).toBe(2_040);
    expect(summary1.totalTokensOut).toBe(500);
    expect(summary1.totalCostUsdMicros).toBe(755);
    expect(summary1.byOperation).toHaveLength(2);

    const extractOp = summary1.byOperation.find((o) => o.operation === "extract")!;
    expect(extractOp.requests).toBe(2);
    expect(extractOp.errorCount).toBe(1);
    expect(extractOp.avgLatencyMs).toBe(200);

    const summary2 = await withTenantTx(rlsPool, t2.tenantId, (c) => meter.summarize(c, t2.tenantId));
    expect(summary2.totalRequests).toBe(1);
    expect(summary2.totalTokensIn).toBe(999);
  });
});
