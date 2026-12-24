import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BlueGreenEmbedder, PromptCanaryService } from "../src/bluegreen.js";
import { withTx } from "../src/db.js";
import { EmbeddingError, type Embedder } from "../src/embedding.js";
import { embedHandler } from "../src/jobs.js";
import { claim, complete, fail } from "../src/queue.js";
import { RLS_ROLE, asRoleUrl, assertRlsEnforced } from "../src/rls.js";
import { TEST_DB_URL, TEST_DIM, makeEnv, newTenant, silent, type TestEnv } from "./helpers.js";

/** Secondary deterministic embedder simulating a v2 model with distinct vector space. */
class ShadowHashEmbedder implements Embedder {
  readonly model = "hash-v2-shadow";
  constructor(readonly dim: number) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dim).fill(0);
      for (const term of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        const h = createHash("sha256").update(`v2:${term}`).digest();
        const bucket = h.readUInt32BE(0) % this.dim;
        v[bucket] = (v[bucket] ?? 0) + (h[4]! & 1 ? 1 : -1);
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      return norm === 0 ? v : v.map((x) => x / norm);
    });
  }
}

describe("D5.4, D5.5, D5.7: Blue-green re-embedding, prompt canaries, and chaos recovery", () => {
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

  it("enforces RLS on memory_embeddings under memory_app", async () => {
    await assertRlsEnforced(rlsPool, ["memory_embeddings"]);

    const { rows } = await rlsPool.query("SELECT count(*)::int AS cnt FROM memory_embeddings");
    expect(rows[0]?.cnt).toBe(0);
  });

  it("D5.4: supports dual-write, backfill, zero-downtime cutover, and rollback", async () => {
    const t1 = await newTenant(env.pool);
    const t2 = await newTenant(env.pool);
    const bg = new BlueGreenEmbedder({ pool: rlsPool, useRls: true });
    const shadow = new ShadowHashEmbedder(TEST_DIM);

    const m1 = await env.store.put(t1.principal, {
      namespace: "ns1",
      key: "k1",
      text: "User prefers dark mode and vim keybindings",
      source: "chat",
    });
    const m2 = await env.store.put(t1.principal, {
      namespace: "ns1",
      key: "k2",
      text: "User lives in Seattle and drinks espresso",
      source: "chat",
    });
    await env.store.put(t2.principal, {
      namespace: "ns1",
      key: "k-other",
      text: "Tenant 2 secret memory",
      source: "chat",
    });

    // Dual-write m1 with primary + shadow
    const dw = await bg.dualWrite(
      t1.tenantId,
      m1.memory.id!,
      "User prefers dark mode and vim keybindings",
      env.embedder,
      shadow,
    );
    expect(dw.primaryModel).toBe(env.embedder.model);
    expect(dw.shadowModel).toBe(shadow.model);

    // Backfill remaining t1 memories for both primary and shadow
    const bfPrimary = await bg.backfill(t1.tenantId, env.embedder, { batchSize: 1, markActive: true });
    expect(bfPrimary.processed).toBe(1); // m2 only (m1 already dual-written)
    expect(bfPrimary.remaining).toBe(0);

    const bfShadow = await bg.backfill(t1.tenantId, shadow, { batchSize: 1, markActive: false });
    expect(bfShadow.processed).toBe(1); // m2 only
    expect(bfShadow.remaining).toBe(0);

    // Cutover before backfill on unpopulated model fails cleanly
    await expect(bg.cutover(t1.tenantId, "nonexistent-model")).rejects.toMatchObject({ status: 400 });

    // Search on currently active model (hash-v1)
    const v1Hits = await bg.searchActive(t1.tenantId, "ns1", "dark mode vim", env.embedder, 5);
    expect(v1Hits.length).toBe(2);
    expect(v1Hits[0]?.key).toBe("k1");
    expect(v1Hits[0]?.model).toBe(env.embedder.model);

    // Cutover to shadow model
    const cut = await bg.cutover(t1.tenantId, shadow.model);
    expect(cut.previousModel).toBe(env.embedder.model);
    expect(cut.activeModel).toBe(shadow.model);
    expect(cut.updatedMemories).toBe(2);

    const statusAfterCutover = await bg.getStatus(t1.tenantId);
    const v1Stat = statusAfterCutover.find((s) => s.model === env.embedder.model);
    const v2Stat = statusAfterCutover.find((s) => s.model === shadow.model);
    expect(v1Stat?.active).toBe(false);
    expect(v2Stat?.active).toBe(true);
    expect(v2Stat?.count).toBe(2);

    // Search on new active model returns shadow results, isolated from t2
    const v2Hits = await bg.searchActive(t1.tenantId, "ns1", "Seattle espresso", shadow, 5);
    expect(v2Hits.length).toBe(2);
    expect(v2Hits[0]?.key).toBe("k2");
    expect(v2Hits[0]?.model).toBe(shadow.model);

    // Verify memories.embedding_model updated
    const { rows: memRows } = await env.pool.query<{ embedding_model: string }>(
      "SELECT embedding_model FROM memories WHERE id = $1",
      [m2.memory.id],
    );
    expect(memRows[0]?.embedding_model).toBe(shadow.model);

    // Rollback to v1
    const rb = await bg.rollback(t1.tenantId, env.embedder.model);
    expect(rb.activeModel).toBe(env.embedder.model);
    expect(rb.restoredMemories).toBe(2);

    const { rows: memRowsAfterRb } = await env.pool.query<{ embedding_model: string }>(
      "SELECT embedding_model FROM memories WHERE id = $1",
      [m2.memory.id],
    );
    expect(memRowsAfterRb[0]?.embedding_model).toBe(env.embedder.model);
  });

  it("D5.5: routes canary traffic deterministically and auto-rolls back on regression", async () => {
    const canaries = new PromptCanaryService(env.pool);
    const name = `extract-prompt-${randomUUID().slice(0, 8)}`;

    const created = await canaries.createOrUpdateCanary({
      name,
      baselineVersion: "v1.0",
      canaryVersion: "v2.0-rc1",
      trafficPercent: 25,
    });
    expect(created.status).toBe("active");

    // Deterministic routing split across 200 keys
    let canaryCount = 0;
    for (let i = 0; i < 200; i++) {
      const d1 = await canaries.route(name, `req-${i}`);
      const d2 = await canaries.route(name, `req-${i}`);
      expect(d1.version).toBe(d2.version);
      if (d1.variant === "canary") canaryCount += 1;
    }
    expect(canaryCount).toBeGreaterThan(20);
    expect(canaryCount).toBeLessThan(85);

    // Regression triggers automatic rollback
    const rolledBack = await canaries.evaluateAndMaybeRollback(name, 0.72, 0.85);
    expect(rolledBack.action).toBe("rolled_back");
    expect(rolledBack.canary.status).toBe("rolled_back");
    expect(rolledBack.canary.trafficPercent).toBe(0);
    expect(rolledBack.canary.lastEvalScore).toBe(0.72);

    // After rollback, 100% of traffic routes to baseline
    for (let i = 0; i < 30; i++) {
      const d = await canaries.route(name, `req-${i}`);
      expect(d.variant).toBe("baseline");
      expect(d.version).toBe("v1.0");
    }

    // Passing eval can promote canary to 100%
    const promoName = `rerank-prompt-${randomUUID().slice(0, 8)}`;
    await canaries.createOrUpdateCanary({
      name: promoName,
      baselineVersion: "v1.0",
      canaryVersion: "v2.0",
      trafficPercent: 10,
    });
    const promoted = await canaries.evaluateAndMaybeRollback(promoName, 0.93, 0.85, { promoteOnPass: true });
    expect(promoted.action).toBe("promoted");
    expect(promoted.canary.status).toBe("promoted");
    expect(promoted.canary.trafficPercent).toBe(100);
    expect((await canaries.route(promoName, "any-key")).version).toBe("v2.0");
  });

  it("D5.7 chaos: recovers from worker crash (expired lease) and transient embedding outage without data loss", async () => {
    const t = await newTenant(env.pool);
    const putRes = await env.store.put(t.principal, {
      namespace: "chaos",
      key: "crash-test",
      text: "Critical user preference surviving worker crash and outage",
      source: "chaos-suite",
    });

    // 1) Worker claims the embed job and crashes before calling complete()
    const crashedBatch = await claim(env.pool, "embed", "crashed-worker", 10, 1);
    const ourJob = crashedBatch.find((j) => (j.payload as { memoryId?: string }).memoryId === putRes.memory.id);
    expect(ourJob).toBeDefined();

    // Force lease expiration to simulate worker crash timeout
    await env.pool.query("UPDATE jobs SET locked_until = now() - interval '5 seconds' WHERE id = $1", [ourJob!.id]);

    // 2) Survivor worker reclaims the job while embedding provider has a transient 503 outage
    const reclaimed = await claim(env.pool, "embed", "survivor-worker", 10, 30);
    const reclaimedJob = reclaimed.find((j) => j.id === ourJob!.id);
    expect(reclaimedJob).toBeDefined();
    expect(reclaimedJob!.attempts).toBe(2);

    let failCount = 0;
    const flakyEmbedder: Embedder = {
      model: env.embedder.model,
      dim: env.embedder.dim,
      async embed(texts, opts) {
        failCount += 1;
        if (failCount === 1) {
          throw new EmbeddingError("upstream 503 unavailable", true, 503);
        }
        return env.embedder.embed(texts, opts);
      },
    };

    const flakyHandler = embedHandler({ pool: env.pool, embedder: flakyEmbedder, batchSize: 10, log: silent });
    await expect(flakyHandler.handle([reclaimedJob!])).rejects.toThrow(EmbeddingError);
    const retryStatus = await fail(env.pool, reclaimedJob!, "survivor-worker", new Error("upstream 503"));
    expect(retryStatus).toBe("retry");

    // Fast-forward run_at for immediate retry after provider recovers
    await env.pool.query("UPDATE jobs SET run_at = now() - interval '1 second' WHERE id = $1", [reclaimedJob!.id]);

    const recoveredBatch = await claim(env.pool, "embed", "survivor-worker", 10, 30);
    const recoveredJob = recoveredBatch.find((j) => j.id === reclaimedJob!.id);
    expect(recoveredJob).toBeDefined();

    const failures = await flakyHandler.handle([recoveredJob!]);
    expect(failures?.size ?? 0).toBe(0);
    await complete(env.pool, [recoveredJob!.id], "survivor-worker");

    // Verify memory survived and is searchable
    const search = await env.store.search(t.principal, {
      namespace: "chaos",
      query: "Critical user preference surviving worker crash",
      limit: 5,
    });
    expect(search.hits.length).toBe(1);
    expect(search.hits[0]?.memory.id).toBe(putRes.memory.id);

    // 3) DB transaction failure mid-flight rolls back cleanly without partial corruption
    await expect(
      withTx(env.pool, async (client) => {
        await client.query(
          `INSERT INTO prompt_canaries (name, baseline_version, canary_version, traffic_percent, status)
           VALUES ('chaos-tx-canary', 'v1', 'v2', 10, 'active')`,
        );
        throw new Error("simulated DB connection drop mid-tx");
      }),
    ).rejects.toThrow("simulated DB connection drop mid-tx");

    const canaries = new PromptCanaryService(env.pool);
    expect(await canaries.getCanary("chaos-tx-canary")).toBeNull();
  });
});
