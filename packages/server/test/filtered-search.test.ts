import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vectorVersion } from "../src/db.js";
import { makeEnv, newTenant, processEmbedJobs, type TestEnv } from "./helpers.js";

let env: TestEnv;
let iterative = false;
beforeAll(async () => {
  env = makeEnv();
  const [major, minor] = await vectorVersion(env.pool);
  iterative = major > 0 || minor >= 8;
});
afterAll(() => env.close());

/**
 * Smoke test for filtered vector search with a crowded neighbourhood.
 *
 * What this DOES check: on pgvector >= 0.8 the iterative-scan settings are accepted and the query
 * runs, and a small tenant gets its own results even when another tenant owns closer vectors.
 *
 * What it does NOT prove: at ~300 rows Postgres's planner bypasses HNSW and uses the btree index
 * on (tenant_id, namespace, key), so this test passes with or without iterative scan. The real
 * starvation problem only appears at scale, for mid-size tenants; see "Scaling notes" in the
 * README, which records a measured experiment (0 of 40 results without iterative scan, 17 with).
 */
describe("filtered vector search with a crowded neighbourhood", () => {
  it("a small tenant still gets semantic matches when a big tenant owns the closest vectors", async () => {
    const big = await newTenant(env.pool);
    const small = await newTenant(env.pool);
    // 300 vectors identical to the query, owned by a different tenant.
    await Promise.all(Array.from({ length: 300 }, (_, i) => env.store.put(big.principal, { namespace: "n", key: `b${i}`, text: "alpha beta", source: "s" })));
    await env.store.put(small.principal, { namespace: "n", key: "s1", text: "alpha beta delta", source: "s" });
    await processEmbedJobs(env);

    const { hits } = await env.store.search(small.principal, { namespace: "n", query: "alpha beta" });
    expect(hits.map((h) => h.memory.key)).toEqual(["s1"]);
    if (iterative) {
      expect(hits[0]!.matched).toContain("vector");
    } else {
      // pgvector < 0.8 has no iterative scan; the keyword leg still returns the result, which is one reason search is hybrid.
      console.warn("pgvector < 0.8: iterative scan unavailable");
    }
  }, 60_000);
});
