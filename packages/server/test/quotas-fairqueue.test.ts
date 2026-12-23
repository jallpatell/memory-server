import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { complete } from "../src/queue.js";
import {
  PLAN_DEFAULTS,
  QuotaExceededError,
  QuotaService,
  claimFair,
  enqueueForTenant,
} from "../src/quotas.js";
import { RLS_ROLE, asRoleUrl, assertRlsEnforced, withTenantTx } from "../src/rls.js";
import { createPlatformRoutes } from "../src/routes/platform.js";
import { TEST_DB_URL, clearJobs, extraKey, makeEnv, newTenant, type TestEnv } from "./helpers.js";

describe("D4: Plans, quotas, spend caps, and fair queueing", () => {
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

  it("enforces RLS on tenant_quotas under non-superuser memory_app", async () => {
    await assertRlsEnforced(rlsPool, ["tenant_quotas"]);

    const t1 = await newTenant(env.pool);
    const t2 = await newTenant(env.pool);
    const quotas = new QuotaService({ pool: rlsPool, useRls: true });

    await quotas.setQuota(t1.tenantId, { planName: "pro", piiPolicy: "redact" });
    await quotas.setQuota(t2.tenantId, { planName: "enterprise", piiPolicy: "tokenize" });

    const q1 = await quotas.getQuota(t1.tenantId);
    expect(q1.planName).toBe("pro");
    expect(q1.piiPolicy).toBe("redact");

    // Cross-tenant query inside t1's RLS transaction returns zero rows for t2
    const leaked = await withTenantTx(rlsPool, t1.tenantId, async (c) => {
      const { rows } = await c.query("SELECT tenant_id FROM tenant_quotas WHERE tenant_id = $1", [t2.tenantId]);
      return rows;
    });
    expect(leaked).toEqual([]);
  });

  it("supports default free quota, plan presets, and write quota enforcement", async () => {
    const t = await newTenant(env.pool);
    const quotas = new QuotaService({ pool: rlsPool, useRls: true });

    const def = await quotas.getQuota(t.tenantId);
    expect(def.planName).toBe("free");
    expect(def.maxMemories).toBe(PLAN_DEFAULTS.free.maxMemories);

    const updated = await quotas.setQuota(t.tenantId, {
      planName: "pro",
      maxMemories: 2,
      piiPolicy: "tokenize",
    });
    expect(updated.planName).toBe("pro");
    expect(updated.maxMemories).toBe(2);
    expect(updated.maxQps).toBe(PLAN_DEFAULTS.pro.maxQps);
    expect(updated.piiPolicy).toBe("tokenize");

    const ok1 = await quotas.checkWriteQuota(t.tenantId, 1);
    expect(ok1.allowed).toBe(true);
    expect(ok1.remaining).toBe(1);

    await env.store.put(t.principal, { namespace: "ns1", key: "k1", text: "first", source: "test" });
    await env.store.put(t.principal, { namespace: "ns1", key: "k2", text: "second", source: "test" });

    await expect(quotas.checkWriteQuota(t.tenantId, 1)).rejects.toThrow(QuotaExceededError);
  });

  it("enforces monthly token limits and LLM spend caps from tenant_usage_events", async () => {
    const t = await newTenant(env.pool);
    const quotas = new QuotaService({ pool: rlsPool, useRls: true });

    await quotas.setQuota(t.tenantId, {
      maxMonthlyTokens: 1_000,
      llmSpendCapMicros: 5_000,
    });

    // Previous month usage must NOT count toward the current month's quota
    await env.pool.query(
      `INSERT INTO tenant_usage_events (tenant_id, operation, tokens_in, tokens_out, cost_usd_micros, created_at)
       VALUES ($1, 'extract', 9000, 9000, 90000, date_trunc('month', now()) - interval '2 days')`,
      [t.tenantId],
    );

    const initial = await quotas.checkMonthlyTokensAndSpendCap(t.tenantId, 100, 500);
    expect(initial.monthlyTokens).toBe(0);
    expect(initial.spendMicros).toBe(0);

    // Current month usage within budget
    await env.pool.query(
      `INSERT INTO tenant_usage_events (tenant_id, operation, tokens_in, tokens_out, cost_usd_micros)
       VALUES ($1, 'extract', 500, 300, 2000)`,
      [t.tenantId],
    );

    const mid = await quotas.checkMonthlyTokensAndSpendCap(t.tenantId, 100, 1_000);
    expect(mid.monthlyTokens).toBe(800);
    expect(mid.spendMicros).toBe(2_000);

    // Exceeds monthly token quota (800 + 250 > 1000)
    await expect(quotas.checkMonthlyTokensAndSpendCap(t.tenantId, 250, 0)).rejects.toThrow(QuotaExceededError);

    // Exceeds LLM spend cap (2000 + 3500 > 5000)
    await expect(quotas.checkMonthlyTokensAndSpendCap(t.tenantId, 0, 3_500)).rejects.toThrow(QuotaExceededError);
  });

  it("enforces per-tenant QPS sliding-window limit", async () => {
    const t = await newTenant(env.pool);
    let nowMs = 1_000_000;
    const quotas = new QuotaService({ pool: rlsPool, useRls: true, now: () => nowMs });
    await quotas.setQuota(t.tenantId, { maxQps: 2 });

    expect((await quotas.checkQpsLimit(t.tenantId)).currentQps).toBe(1);
    nowMs += 200;
    expect((await quotas.checkQpsLimit(t.tenantId)).currentQps).toBe(2);

    try {
      await quotas.checkQpsLimit(t.tenantId);
      expect.unreachable("expected QPS limit error");
    } catch (err) {
      expect(err).toBeInstanceOf(QuotaExceededError);
      expect((err as QuotaExceededError).status).toBe(429);
      expect((err as QuotaExceededError).retryAfterSeconds).toBe(1);
    }

    // Once 1 second passes, window slides and requests succeed again
    nowMs += 900;
    expect((await quotas.checkQpsLimit(t.tenantId)).currentQps).toBe(2);
  });

  it("prevents noisy-neighbour starvation via claimFair round-robin and priority ordering", async () => {
    await clearJobs(env.pool);
    const noisy = await newTenant(env.pool);
    const quietB = await newTenant(env.pool);
    const quietC = await newTenant(env.pool);
    const vipD = await newTenant(env.pool);

    const earlier = new Date(Date.now() - 60_000);
    // Noisy neighbour floods queue with 40 earlier jobs
    for (let i = 0; i < 40; i++) {
      await enqueueForTenant(
        env.pool,
        "extract",
        { tenantId: noisy.tenantId, seq: i },
        { tenantId: noisy.tenantId, runAt: earlier, priority: 0 },
      );
    }

    // Quiet tenants B & C enqueue 2 jobs each AFTER noisy neighbour
    for (let i = 0; i < 2; i++) {
      await enqueueForTenant(
        env.pool,
        "extract",
        { tenantId: quietB.tenantId, seq: i },
        { tenantId: quietB.tenantId, priority: 0 },
      );
      await enqueueForTenant(
        env.pool,
        "extract",
        { tenantId: quietC.tenantId, seq: i },
        { tenantId: quietC.tenantId, priority: 0 },
      );
    }

    // High-priority tenant D job
    await enqueueForTenant(
      env.pool,
      "extract",
      { tenantId: vipD.tenantId, vip: true },
      { tenantId: vipD.tenantId, priority: 10 },
    );

    // Claim batch of 7: every tenant must get its first round (rn=1) before noisy gets rn=2/3!
    const batch1 = await claimFair(env.pool, "extract", "worker-1", 7, 30);
    expect(batch1).toHaveLength(7);

    const counts = new Map<string, number>();
    for (const j of batch1) {
      expect(j.tenantId).toBeTruthy();
      counts.set(j.tenantId!, (counts.get(j.tenantId!) ?? 0) + 1);
    }

    expect(counts.get(vipD.tenantId)).toBe(1);
    expect(counts.get(quietB.tenantId)).toBe(2);
    expect(counts.get(quietC.tenantId)).toBe(2);
    expect(counts.get(noisy.tenantId)).toBe(2);

    // Concurrent second worker never claims jobs locked by worker-1
    const batch2 = await claimFair(env.pool, "extract", "worker-2", 5, 30);
    const ids1 = new Set(batch1.map((j) => j.id));
    for (const j of batch2) {
      expect(ids1.has(j.id)).toBe(false);
    }

    await complete(env.pool, batch1.map((j) => j.id), "worker-1");
    await complete(env.pool, batch2.map((j) => j.id), "worker-2");
    await clearJobs(env.pool);
  });

  it("exposes GET /v1/quotas and PUT /v1/quotas with scope enforcement", async () => {
    const rw = await newTenant(env.pool, ["read", "write"]);
    const ro = await extraKey(env.pool, rw, ["read"]);

    const app = Fastify();
    await app.register(
      createPlatformRoutes({
        pool: env.pool,
        rlsPool,
        enableAuthHook: true,
      }),
    );

    const getRes = await app.inject({
      method: "GET",
      url: "/v1/quotas",
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().quota.planName).toBe("free");

    const forbiddenPut = await app.inject({
      method: "PUT",
      url: "/v1/quotas",
      headers: { authorization: `Bearer ${ro.key}` },
      payload: { planName: "pro" },
    });
    expect(forbiddenPut.statusCode).toBe(403);

    const putRes = await app.inject({
      method: "PUT",
      url: "/v1/quotas",
      headers: { authorization: `Bearer ${rw.key}` },
      payload: { planName: "pro", piiPolicy: "redact", maxQps: 75 },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().quota.planName).toBe("pro");
    expect(putRes.json().quota.piiPolicy).toBe("redact");
    expect(putRes.json().quota.maxQps).toBe(75);

    await app.close();
  });
});
