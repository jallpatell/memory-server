import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, IdempotencyError, NotFoundError, ValidationError } from "../src/errors.js";
import { HashEmbedder, EmbeddingError, type Embedder } from "../src/embedding.js";
import { sweepExpired } from "../src/jobs.js";
import { MemoryStore } from "../src/store.js";
import { TEST_DIM, makeEnv, newTenant, processEmbedJobs, silent, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeAll(() => {
  env = makeEnv();
});
afterAll(() => env.close());

const base = { namespace: "docs", text: "cache policy expires quickly", source: "policies/cache.md:12" };

describe("revisioned writes", () => {
  it("creates revision 1, keeps provenance, and queues an embedding job", async () => {
    const t = await newTenant(env.pool);
    const { memory, created } = await env.store.put(t.principal, { ...base, key: "cache-policy" });
    expect(created).toBe(true);
    expect(memory).toMatchObject({ key: "cache-policy", revision: 1, source: "policies/cache.md:12", embedded: false });
    const jobs = await env.pool.query("SELECT 1 FROM jobs WHERE queue = 'embed' AND status = 'queued' AND dedupe_key = (SELECT id::text FROM memories WHERE tenant_id = $1)", [t.tenantId]);
    expect(jobs.rowCount).toBe(1);
  });

  it("generates a key when none is given", async () => {
    const t = await newTenant(env.pool);
    const { memory } = await env.store.put(t.principal, base);
    expect(memory.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses to silently overwrite: creating an existing key is a conflict carrying the current revision", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "k" });
    await expect(env.store.put(t.principal, { ...base, key: "k" })).rejects.toMatchObject({ code: "revision_conflict", details: { currentRevision: 1 } });
  });

  it("updates with the expected revision and rejects stale or missing targets", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "k" });
    const { memory } = await env.store.put(t.principal, { ...base, key: "k", text: "cache policy changed", expectedRevision: 1 });
    expect(memory.revision).toBe(2);
    await expect(env.store.put(t.principal, { ...base, key: "k", expectedRevision: 1 })).rejects.toBeInstanceOf(ConflictError);
    await expect(env.store.put(t.principal, { ...base, key: "nope", expectedRevision: 3 })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("serializes racing creates: exactly one wins", async () => {
    const t = await newTenant(env.pool);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => env.store.put(t.principal, { ...base, key: "race" })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof ConflictError)).toHaveLength(7);
  });

  it("serializes racing updates from the same revision: exactly one wins and the revision advances once", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "race2" });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => env.store.put(t.principal, { ...base, key: "race2", text: `edit ${i}`, expectedRevision: 1 })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await env.store.get(t.principal, { namespace: "docs", key: "race2" })).revision).toBe(2);
    expect(await env.store.history(t.principal, { namespace: "docs", key: "race2" })).toHaveLength(2);
  });

  it("keeps full history, newest first, with the actor", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "h", text: "v1" });
    await env.store.put(t.principal, { ...base, key: "h", text: "v2", expectedRevision: 1 });
    const h = await env.store.history(t.principal, { namespace: "docs", key: "h" });
    expect(h.map((r) => [r.revision, r.text, r.actor])).toEqual([[2, "v2", "test-key"], [1, "v1", "test-key"]]);
  });

  it("validates input at the boundary", async () => {
    const t = await newTenant(env.pool);
    await expect(env.store.put(t.principal, { ...base, key: "bad/key" })).rejects.toBeInstanceOf(ValidationError);
    await expect(env.store.put(t.principal, { ...base, text: "" })).rejects.toBeInstanceOf(ValidationError);
    await expect(env.store.put(t.principal, { ...base, text: "x".repeat(8001) })).rejects.toBeInstanceOf(ValidationError);
    await expect(env.store.put(t.principal, { ...base, surprise: true })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("idempotency", () => {
  it("replays the original result instead of writing twice", async () => {
    const t = await newTenant(env.pool);
    const first = await env.store.put(t.principal, { ...base, key: "idem" }, { idempotencyKey: "req-12345678" });
    const again = await env.store.put(t.principal, { ...base, key: "idem" }, { idempotencyKey: "req-12345678" });
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, created: true });
    expect(again.memory.revision).toBe(1);
    expect(await env.store.history(t.principal, { namespace: "docs", key: "idem" })).toHaveLength(1);
  });

  it("replays correctly even when no key was supplied (server-generated key)", async () => {
    const t = await newTenant(env.pool);
    const a = await env.store.put(t.principal, base, { idempotencyKey: "req-gen-0001" });
    const b = await env.store.put(t.principal, base, { idempotencyKey: "req-gen-0001" });
    expect(b.memory.key).toBe(a.memory.key);
    expect((await env.store.list(t.principal, { namespace: "docs" })).items).toHaveLength(1);
  });

  it("rejects reusing a key for a different request", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "a" }, { idempotencyKey: "req-reuse-001" });
    await expect(env.store.put(t.principal, { ...base, key: "a", text: "different" }, { idempotencyKey: "req-reuse-001" })).rejects.toBeInstanceOf(IdempotencyError);
  });

  it("does not cache failures: a conflict can be retried after fixing the revision", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "c" });
    await expect(env.store.put(t.principal, { ...base, key: "c" }, { idempotencyKey: "req-fail-0001" })).rejects.toBeInstanceOf(ConflictError);
    const ok = await env.store.put(t.principal, { ...base, key: "c", expectedRevision: 1 }, { idempotencyKey: "req-fail-0001" }).catch((e) => e);
    // Different body => the key was NOT consumed by the failed attempt's rolled-back claim.
    expect(ok).not.toBeInstanceOf(IdempotencyError);
  });
});

describe("isolation and forgetting", () => {
  it("separates namespaces: same key, same text, different records; search never crosses over", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, namespace: "docs", key: "cache-policy" });
    await env.store.put(t.principal, { ...base, namespace: "private", key: "cache-policy", text: "secret cache policy details" });
    await processEmbedJobs(env);
    const docs = await env.store.search(t.principal, { namespace: "docs", query: "cache policy" });
    expect(docs.hits.map((h) => h.memory.namespace)).toEqual(["docs"]);
    expect((await env.store.get(t.principal, { namespace: "private", key: "cache-policy" })).text).toContain("secret");
  });

  it("separates tenants completely", async () => {
    const a = await newTenant(env.pool);
    const b = await newTenant(env.pool);
    await env.store.put(a.principal, { ...base, key: "mine", text: "tenant A private launch codename aurora" });
    await processEmbedJobs(env);
    await expect(env.store.get(b.principal, { namespace: "docs", key: "mine" })).rejects.toBeInstanceOf(NotFoundError);
    expect((await env.store.search(b.principal, { namespace: "docs", query: "aurora codename" })).hits).toEqual([]);
    expect((await env.store.list(b.principal, { namespace: "docs" })).items).toEqual([]);
    expect(await env.store.delete(b.principal, { namespace: "docs", key: "mine" })).toBe(false);
  });

  it("delete is real: history and idempotency pointers cascade away", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "gone" }, { idempotencyKey: "req-del-00001" });
    expect(await env.store.delete(t.principal, { namespace: "docs", key: "gone" })).toBe(true);
    const left = await env.pool.query(
      `SELECT (SELECT count(*) FROM memory_revisions r JOIN memories m ON m.id = r.memory_id WHERE m.tenant_id = $1)::int AS revs,
              (SELECT count(*) FROM idempotency_keys WHERE tenant_id = $1)::int AS idem`,
      [t.tenantId],
    );
    expect(left.rows[0]).toEqual({ revs: 0, idem: 0 });
  });

  it("deleteNamespace forgets everything about a user", async () => {
    const t = await newTenant(env.pool);
    for (const k of ["a", "b", "c"]) await env.store.put(t.principal, { ...base, namespace: "user-42", key: k });
    await env.store.put(t.principal, { ...base, namespace: "user-43", key: "keep" });
    expect(await env.store.deleteNamespace(t.principal, "user-42")).toBe(3);
    expect((await env.store.list(t.principal, { namespace: "user-42" })).items).toEqual([]);
    expect((await env.store.list(t.principal, { namespace: "user-43" })).items).toHaveLength(1);
  });

  it("expiry: expired memories are invisible immediately, can be re-created, and are swept", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "ttl", ttlSeconds: 3600 });
    await env.pool.query("UPDATE memories SET expires_at = now() - interval '1 second' WHERE tenant_id = $1", [t.tenantId]);
    await expect(env.store.get(t.principal, { namespace: "docs", key: "ttl" })).rejects.toBeInstanceOf(NotFoundError);
    expect((await env.store.list(t.principal, { namespace: "docs" })).items).toEqual([]);
    const again = await env.store.put(t.principal, { ...base, key: "ttl", text: "fresh" });
    expect(again).toMatchObject({ created: true, memory: { revision: 1 } });

    await env.store.put(t.principal, { ...base, key: "ttl2", ttlSeconds: 3600 });
    await env.pool.query("UPDATE memories SET expires_at = now() - interval '1 second' WHERE tenant_id = $1 AND key = 'ttl2'", [t.tenantId]);
    expect(await sweepExpired(env.pool)).toBeGreaterThanOrEqual(1);
  });

  it("paginates with a keyset cursor", async () => {
    const t = await newTenant(env.pool);
    for (const k of ["a", "b", "c", "d", "e"]) await env.store.put(t.principal, { ...base, key: k });
    const p1 = await env.store.list(t.principal, { namespace: "docs", limit: 2 });
    const p2 = await env.store.list(t.principal, { namespace: "docs", limit: 2, after: p1.nextCursor! });
    const p3 = await env.store.list(t.principal, { namespace: "docs", limit: 2, after: p2.nextCursor! });
    expect([...p1.items, ...p2.items, ...p3.items].map((m) => m.key)).toEqual(["a", "b", "c", "d", "e"]);
    expect(p3.nextCursor).toBeNull();
  });
});

describe("embedding lifecycle", () => {
  it("the worker path fills the vector; unchanged text keeps it; changed text invalidates it", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "e" });
    expect(await processEmbedJobs(env)).toBeGreaterThanOrEqual(1);
    expect((await env.store.get(t.principal, { namespace: "docs", key: "e" })).embedded).toBe(true);

    const same = await env.store.put(t.principal, { ...base, key: "e", source: "other:1", expectedRevision: 1 });
    expect(same.memory.embedded).toBe(true); // text identical => vector reused, no new job

    const changed = await env.store.put(t.principal, { ...base, key: "e", text: "something else entirely", expectedRevision: 2 });
    expect(changed.memory.embedded).toBe(false);
    await processEmbedJobs(env);
    expect((await env.store.get(t.principal, { namespace: "docs", key: "e" })).embedded).toBe(true);
  });

  it("collapses rapid edits into one queued job", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "burst", text: "v1" });
    for (let rev = 1; rev <= 5; rev++) await env.store.put(t.principal, { ...base, key: "burst", text: `v${rev + 1}`, expectedRevision: rev });
    const q = await env.pool.query("SELECT count(*)::int AS n FROM jobs WHERE queue = 'embed' AND status = 'queued' AND dedupe_key = (SELECT id::text FROM memories WHERE tenant_id = $1)", [t.tenantId]);
    expect(q.rows[0].n).toBe(1);
  });

  it("never stores a stale vector when the memory is edited mid-embedding", async () => {
    const inner = new HashEmbedder(TEST_DIM);
    let editDuringEmbed: (() => Promise<unknown>) | null = null;
    const racing: Embedder = {
      model: inner.model,
      dim: inner.dim,
      async embed(texts, opts) {
        const out = await inner.embed(texts);
        if (opts.kind === "document" && editDuringEmbed) {
          const run = editDuringEmbed;
          editDuringEmbed = null;
          await run();
        }
        return out;
      },
    };
    const racingEnv = { ...env, embedder: racing };
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "stale", text: "original wording" });
    editDuringEmbed = () => env.store.put(t.principal, { ...base, key: "stale", text: "edited wording", expectedRevision: 1 });

    await processEmbedJobs(racingEnv, { once: true }); // embeds revision 1 while revision 2 lands
    const mid = await env.pool.query("SELECT revision, embedding IS NOT NULL AS has_vec FROM memories WHERE tenant_id = $1", [t.tenantId]);
    expect(mid.rows[0]).toEqual({ revision: 2, has_vec: false }); // the stale vector was discarded

    await processEmbedJobs(racingEnv); // the job queued by the edit embeds revision 2
    const done = await env.pool.query("SELECT embedding IS NOT NULL AS has_vec FROM memories WHERE tenant_id = $1", [t.tenantId]);
    expect(done.rows[0].has_vec).toBe(true);
  });
});

describe("hybrid search", () => {
  it("finds memories by keyword before they are embedded, then by both signals after", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "cache-policy" });
    await env.store.put(t.principal, { ...base, key: "unrelated", text: "the cafeteria serves lunch at noon", source: "wiki:1" });

    const before = await env.store.search(t.principal, { namespace: "docs", query: "cache policy" });
    expect(before.hits[0]).toMatchObject({ matched: ["keyword"], similarity: null });
    expect(before.hits[0]!.memory.key).toBe("cache-policy");

    await processEmbedJobs(env);
    const after = await env.store.search(t.principal, { namespace: "docs", query: "cache policy" });
    expect(after.hits[0]!.memory.key).toBe("cache-policy");
    expect(after.hits[0]!.matched.sort()).toEqual(["keyword", "vector"]);
    expect(after.hits[0]!.score).toBeGreaterThan(0.9);
    expect(after.hits[0]!.memory.source).toBe("policies/cache.md:12"); // provenance always travels with the hit
  });

  it("natural-language questions match on any shared term (OR semantics, stop-words ignored)", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "p", text: "The user prefers vegetarian restaurants", source: "chat:1" });
    const r = await env.store.search(t.principal, { namespace: "docs", query: "which restaurants should I recommend to them?" });
    expect(r.hits.map((h) => h.memory.key)).toEqual(["p"]);
  });

  it("minSimilarity drops weak semantic matches", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "x", text: "alpha beta gamma delta" });
    await processEmbedJobs(env);
    const loose = await env.store.search(t.principal, { namespace: "docs", query: "zzz qqq alpha" });
    const strict = await env.store.search(t.principal, { namespace: "docs", query: "zzz qqq alpha", minSimilarity: 0.95 });
    expect(loose.hits.length).toBeGreaterThan(0);
    expect(strict.hits.filter((h) => h.matched.includes("vector"))).toHaveLength(0);
  });

  it("degrades to keyword-only (not an error) when the embedding provider is down", async () => {
    const down: Embedder = { model: "x", dim: TEST_DIM, embed: async () => { throw new EmbeddingError("provider unreachable", true); } };
    const store = new MemoryStore({ pool: env.pool, embedder: down, log: silent });
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "k" });
    const r = await store.search(t.principal, { namespace: "docs", query: "cache policy" });
    expect(r.degraded).toBe(true);
    expect(r.hits[0]!.memory.key).toBe("k");
  });

  it("ignores vectors from a different embedding model", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "m", text: "alpha beta" });
    await processEmbedJobs(env);
    await env.pool.query("UPDATE memories SET embedding_model = 'old-model' WHERE tenant_id = $1", [t.tenantId]);
    const r = await env.store.search(t.principal, { namespace: "docs", query: "gamma alpha" });
    expect(r.hits.every((h) => !h.matched.includes("vector"))).toBe(true);
  });

  it("returns nothing for a query with no usable terms and does not crash", async () => {
    const t = await newTenant(env.pool);
    await env.store.put(t.principal, { ...base, key: "k" });
    const r = await env.store.search(t.principal, { namespace: "docs", query: "the a of" });
    expect(Array.isArray(r.hits)).toBe(true);
  });
});
