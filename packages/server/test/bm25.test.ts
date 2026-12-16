import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresBm25Backend, okapiIdf, okapiTermScore } from "../src/bm25.js";
import { makeEnv, newTenant, type TestEnv } from "./helpers.js";

let env: TestEnv;
const bm25 = new PostgresBm25Backend();

beforeAll(() => {
  env = makeEnv();
});

afterAll(() => env.close());

describe("Okapi BM25 math", () => {
  it("computes positive IDF even when df equals N", () => {
    expect(okapiIdf(1, 1)).toBeGreaterThan(0);
    expect(okapiIdf(10, 1)).toBeGreaterThan(okapiIdf(10, 8));
  });

  it("saturates term frequency (k1) and normalizes document length (b)", () => {
    const idf = okapiIdf(100, 5);
    const tf1 = okapiTermScore({ tf: 1, idf, docLen: 10, avgdl: 10, k1: 1.2, b: 0.75 });
    const tf2 = okapiTermScore({ tf: 2, idf, docLen: 10, avgdl: 10, k1: 1.2, b: 0.75 });
    const tf10 = okapiTermScore({ tf: 10, idf, docLen: 10, avgdl: 10, k1: 1.2, b: 0.75 });
    // Sublinear growth: tf=10 must be < 2.5x tf=1 (saturates at k1 + 1 = 2.2)
    expect(tf2).toBeGreaterThan(tf1);
    expect(tf10).toBeGreaterThan(tf2);
    expect(tf10 / tf1).toBeLessThan(2.2);

    const shortDoc = okapiTermScore({ tf: 1, idf, docLen: 4, avgdl: 10, k1: 1.2, b: 0.75 });
    const longDoc = okapiTermScore({ tf: 1, idf, docLen: 30, avgdl: 10, k1: 1.2, b: 0.75 });
    expect(shortDoc).toBeGreaterThan(longDoc);

    const noNormShort = okapiTermScore({ tf: 1, idf, docLen: 4, avgdl: 10, k1: 1.2, b: 0 });
    const noNormLong = okapiTermScore({ tf: 1, idf, docLen: 30, avgdl: 10, k1: 1.2, b: 0 });
    expect(noNormShort).toBeCloseTo(noNormLong, 8);
  });
});

describe("Postgres Okapi BM25 trigger & ranking", () => {
  it("maintains doc_len, memory_terms, and bm25_namespace_stats across INSERT, UPDATE, and DELETE", async () => {
    const t = await newTenant(env.pool);
    const ns = "bm25-sync";

    await env.store.put(t.principal, {
      namespace: ns,
      key: "k1",
      text: "PostgreSQL indexes speed up queries",
      source: "doc:1",
    });

    const statsAfterInsert = await env.pool.query(
      "SELECT doc_count::int, total_doc_len::int FROM bm25_namespace_stats WHERE tenant_id = $1 AND namespace = $2",
      [t.tenantId, ns],
    );
    expect(statsAfterInsert.rows[0].doc_count).toBe(1);
    expect(statsAfterInsert.rows[0].total_doc_len).toBeGreaterThan(0);
    const firstLen = statsAfterInsert.rows[0].total_doc_len;

    // Non-text update (metadata only) preserves doc_len & stats
    await env.store.put(t.principal, {
      namespace: ns,
      key: "k1",
      text: "PostgreSQL indexes speed up queries",
      source: "doc:1",
      metadata: { checked: true },
      expectedRevision: 1,
    });
    const statsAfterMeta = await env.pool.query(
      "SELECT doc_count::int, total_doc_len::int FROM bm25_namespace_stats WHERE tenant_id = $1 AND namespace = $2",
      [t.tenantId, ns],
    );
    expect(statsAfterMeta.rows[0]).toEqual({ doc_count: 1, total_doc_len: firstLen });

    // Text update replaces terms and updates total_doc_len while keeping doc_count=1
    await env.store.put(t.principal, {
      namespace: ns,
      key: "k1",
      text: "quantum entanglement experiment",
      source: "doc:1",
      expectedRevision: 2,
    });
    const termsRes = await env.pool.query(
      "SELECT term FROM memory_terms WHERE tenant_id = $1 AND namespace = $2 ORDER BY term",
      [t.tenantId, ns],
    );
    expect(termsRes.rows.map((r) => r.term)).toContain("quantum");
    expect(termsRes.rows.map((r) => r.term)).not.toContain("postgresql");

    const statsAfterUpdate = await env.pool.query(
      "SELECT doc_count::int, total_doc_len::int FROM bm25_namespace_stats WHERE tenant_id = $1 AND namespace = $2",
      [t.tenantId, ns],
    );
    expect(statsAfterUpdate.rows[0].doc_count).toBe(1);
    expect(statsAfterUpdate.rows[0].total_doc_len).toBe(3);

    // Delete cleans up memory_terms and decrements stats
    await env.store.delete(t.principal, { namespace: ns, key: "k1" });
    const leftTerms = await env.pool.query(
      "SELECT count(*)::int AS c FROM memory_terms WHERE tenant_id = $1 AND namespace = $2",
      [t.tenantId, ns],
    );
    expect(leftTerms.rows[0].c).toBe(0);
    const statsAfterDelete = await env.pool.query(
      "SELECT doc_count::int, total_doc_len::int FROM bm25_namespace_stats WHERE tenant_id = $1 AND namespace = $2",
      [t.tenantId, ns],
    );
    expect(statsAfterDelete.rows[0]).toEqual({ doc_count: 0, total_doc_len: 0 });
  });

  it("ranks rarer IDF terms higher, penalizes bloated documents, and saturates stuffed terms", async () => {
    const t = await newTenant(env.pool);
    const ns = "bm25-rank";

    // Corpus where "system" is common (in all docs) and "aurora" is rare (1 doc)
    await env.store.put(t.principal, {
      namespace: ns,
      key: "common-stuffed",
      text: "system system system system system",
      source: "s:1",
    });
    await env.store.put(t.principal, {
      namespace: ns,
      key: "rare-match",
      text: "system aurora protocol",
      source: "s:2",
    });
    await env.store.put(t.principal, {
      namespace: ns,
      key: "long-noisy",
      text: "system protocol " + Array.from({ length: 25 }, (_, i) => `filler${i}`).join(" "),
      source: "s:3",
    });
    await env.store.put(t.principal, {
      namespace: ns,
      key: "short-focused",
      text: "system protocol",
      source: "s:4",
    });

    const idfRes = await bm25.search(env.pool, {
      tenantId: t.tenantId,
      namespace: ns,
      query: "system aurora",
      limit: 10,
    });
    const rareRow = await env.pool.query("SELECT id FROM memories WHERE tenant_id = $1 AND key = 'rare-match'", [t.tenantId]);
    expect(idfRes.hits[0]!.memoryId).toBe(rareRow.rows[0].id);

    // Length normalization: short-focused beats long-noisy for "protocol"
    const lenRes = await bm25.search(env.pool, {
      tenantId: t.tenantId,
      namespace: ns,
      query: "protocol",
      limit: 10,
      b: 0.75,
    });
    const shortRow = await env.pool.query("SELECT id FROM memories WHERE tenant_id = $1 AND key = 'short-focused'", [t.tenantId]);
    const longRow = await env.pool.query("SELECT id FROM memories WHERE tenant_id = $1 AND key = 'long-noisy'", [t.tenantId]);
    const shortHit = lenRes.hits.find((h) => h.memoryId === shortRow.rows[0].id)!;
    const longHit = lenRes.hits.find((h) => h.memoryId === longRow.rows[0].id)!;
    expect(shortHit.score).toBeGreaterThan(longHit.score);
  });

  it("isolates BM25 statistics and results by tenant and namespace, and handles stop-word-only queries", async () => {
    const a = await newTenant(env.pool);
    const b = await newTenant(env.pool);
    await env.store.put(a.principal, { namespace: "ns1", key: "k", text: "zephyr deployment secret", source: "s" });
    await env.store.put(b.principal, { namespace: "ns1", key: "k", text: "unrelated entry", source: "s" });

    const cross = await bm25.search(env.pool, {
      tenantId: b.tenantId,
      namespace: "ns1",
      query: "zephyr",
      limit: 10,
    });
    expect(cross.hits).toEqual([]);

    const empty = await bm25.search(env.pool, {
      tenantId: a.tenantId,
      namespace: "ns1",
      query: "the of and in",
      limit: 10,
    });
    expect(empty.hits).toEqual([]);
  });
});

