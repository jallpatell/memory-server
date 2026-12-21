import { describe, expect, it } from "vitest";
import {
  DeterministicCrossEncoderReranker,
  HttpCrossEncoderReranker,
  MAX_CANDIDATE_WINDOW,
  MIN_CANDIDATE_WINDOW,
  RerankCache,
  buildRerankCacheKey,
  clampCandidateWindow,
  type RerankCandidate,
} from "../src/reranker.js";

describe("B2 Cross-Encoder Reranker", () => {
  it("clamps candidate window cap between 50 and 200", () => {
    expect(clampCandidateWindow(undefined)).toBe(100);
    expect(clampCandidateWindow(10)).toBe(MIN_CANDIDATE_WINDOW);
    expect(clampCandidateWindow(50)).toBe(50);
    expect(clampCandidateWindow(120)).toBe(120);
    expect(clampCandidateWindow(500)).toBe(MAX_CANDIDATE_WINDOW);
  });

  it("DeterministicCrossEncoderReranker promotes tight phrase/proximity matches and penalizes negations", async () => {
    const reranker = new DeterministicCrossEncoderReranker();
    const candidates: RerankCandidate[] = [
      {
        id: "m-neg",
        text: "Alice no longer lives in Seattle; she moved away years ago.",
        baseScore: 0.7,
        validFrom: "2025-01-01T00:00:00Z",
      },
      {
        id: "m-scattered",
        text: "Alice likes coffee. There are many parks and tech offices located in Seattle.",
        baseScore: 0.65,
        validFrom: "2024-06-01T00:00:00Z",
      },
      {
        id: "m-exact",
        text: "Alice currently lives in Seattle near Capitol Hill.",
        baseScore: 0.6,
        validFrom: "2026-01-15T00:00:00Z",
      },
    ];

    const res = await reranker.rerank("Where does Alice live in Seattle?", candidates, {
      referenceNow: "2026-03-01T00:00:00Z",
    });

    expect(res.degraded).toBe(false);
    expect(res.cached).toBe(false);
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(res.results[0]!.id).toBe("m-exact");
    expect(res.results[0]!.index).toBe(2);
    expect(res.indices[0]).toBe(2);
    // Negated candidate should rank below the positive exact match
    const exactScore = res.results.find((r) => r.id === "m-exact")!.score;
    const negScore = res.results.find((r) => r.id === "m-neg")!.score;
    expect(exactScore).toBeGreaterThan(negScore);
  });

  it("respects candidateWindow cap and topK slicing", async () => {
    const reranker = new DeterministicCrossEncoderReranker({ candidateWindow: 50 });
    const candidates: RerankCandidate[] = Array.from({ length: 80 }, (_, idx) => ({
      id: `doc-${idx}`,
      text: idx === 75 ? "exact query match target needle" : `filler document number ${idx}`,
      baseScore: 0.1,
    }));

    const res = await reranker.rerank("target needle", candidates, { topK: 5 });
    expect(res.results.length).toBe(5);
    // doc-75 is beyond candidateWindow=50, so it is capped out of the rerank window
    expect(res.results.some((r) => r.id === "doc-75")).toBe(false);

    // With candidateWindow=100, doc-75 is included and ranked #1
    const res100 = await reranker.rerank("target needle", candidates, { candidateWindow: 100, topK: 5 });
    expect(res100.results[0]!.id).toBe("doc-75");
  });

  it("RerankCache caches by query + candidate revisions/texts, enforces LRU eviction, and invalidates by id", async () => {
    const cache = new RerankCache({ maxEntries: 2, ttlMs: 60_000 });
    const reranker = new DeterministicCrossEncoderReranker({ cache });

    const candsV1: RerankCandidate[] = [
      { id: "a", revision: 1, text: "Alice works at Acme Corp" },
      { id: "b", revision: 1, text: "Bob works at Beta Labs" },
    ];

    const r1 = await reranker.rerank("Where does Alice work?", candsV1, { topK: 2 });
    expect(r1.cached).toBe(false);

    const r2 = await reranker.rerank("Where does Alice work?", candsV1, { topK: 1 });
    expect(r2.cached).toBe(true);
    expect(r2.results.length).toBe(1);
    expect(r2.results[0]!.id).toBe("a");

    // Changing revision invalidates the cache key
    const candsV2: RerankCandidate[] = [
      { id: "a", revision: 2, text: "Alice works at Acme Corp" },
      { id: "b", revision: 1, text: "Bob works at Beta Labs" },
    ];
    const r3 = await reranker.rerank("Where does Alice work?", candsV2);
    expect(r3.cached).toBe(false);

    // Adding a 3rd entry evicts oldest (LRU)
    const candsOther: RerankCandidate[] = [{ id: "c", revision: 1, text: "Charlie likes tea" }];
    await reranker.rerank("What does Charlie like?", candsOther);
    expect(cache.size).toBe(2);
    const k1 = buildRerankCacheKey(reranker.model, "Where does Alice work?", candsV1);
    expect(cache.get(k1)).toBeUndefined();

    // Invalidating by candidate id removes matching cache entries
    const removed = cache.invalidateByCandidateIds(["c"]);
    expect(removed).toBe(1);
    expect(cache.size).toBe(1);
  });

  it("HttpCrossEncoderReranker batches requests across Cohere/OpenAI and TEI payloads", async () => {
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchCohere: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenBodies.push({ url: String(input), body });
      const docs = body.documents as string[];
      return new Response(
        JSON.stringify({
          results: docs.map((d, i) => ({
            index: i,
            relevance_score: d.includes("match") ? 0.95 : 0.1 + i * 0.01,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const cohereClient = new HttpCrossEncoderReranker({
      baseUrl: "https://rerank.example.test/v1",
      apiKey: "secret-key",
      model: "rerank-english-v3.0",
      batchSize: 2,
      fetchImpl: fetchCohere,
      cache: new RerankCache(),
    });

    const candidates: RerankCandidate[] = [
      { id: "c0", text: "first doc" },
      { id: "c1", text: "second doc" },
      { id: "c2", text: "third doc with match" },
    ];

    const res = await cohereClient.rerank("find match", candidates, { topK: 2 });
    expect(seenBodies.length).toBe(2); // 3 candidates / batchSize 2 -> 2 HTTP calls
    expect(seenBodies[0]!.url).toBe("https://rerank.example.test/v1/rerank");
    expect(res.degraded).toBe(false);
    expect(res.results[0]!.id).toBe("c2");
    expect(res.results[0]!.index).toBe(2);
    expect(res.results[0]!.score).toBe(0.95);

    // Second identical call hits LRU cache without extra HTTP calls
    const resCached = await cohereClient.rerank("find match", candidates, { topK: 2 });
    expect(resCached.cached).toBe(true);
    expect(seenBodies.length).toBe(2);

    // TEI array response format + logit normalization
    const teiClient = new HttpCrossEncoderReranker({
      baseUrl: "http://tei.local:8080",
      protocol: "tei",
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            { index: 0, score: -1.5 },
            { index: 1, score: 2.5 },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const teiRes = await teiClient.rerank("query", [
      { id: "t0", text: "low" },
      { id: "t1", text: "high" },
    ]);
    expect(teiRes.results[0]!.id).toBe("t1");
    expect(teiRes.results[0]!.score).toBeGreaterThan(0.9);
    expect(teiRes.results[1]!.score).toBeLessThan(0.25);
  });

  it("HttpCrossEncoderReranker falls back gracefully when timeout budget expires or endpoint errors", async () => {
    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "TimeoutError";
          reject(err);
        });
      });

    const fallback = new DeterministicCrossEncoderReranker();
    const client = new HttpCrossEncoderReranker({
      baseUrl: "http://slow.local",
      timeoutMs: 30,
      fetchImpl: slowFetch,
      fallbackReranker: fallback,
    });

    const candidates: RerankCandidate[] = [
      { id: "a", text: "unrelated fact", baseScore: 0.9 },
      { id: "b", text: "PostgreSQL connection pooling guide", baseScore: 0.4 },
    ];

    const res = await client.rerank("PostgreSQL connection pooling", candidates, { timeoutMs: 25 });
    expect(res.degraded).toBe(true);
    expect(res.fallbackReason).toBeTruthy();
    expect(res.results[0]!.id).toBe("b");

    // Without custom fallbackReranker, falls back to baseScore ordering
    const errorClient = new HttpCrossEncoderReranker({
      baseUrl: "http://error.local",
      fetchImpl: async () => new Response("upstream error", { status: 503 }),
    });
    const errRes = await errorClient.rerank("anything", candidates);
    expect(errRes.degraded).toBe(true);
    expect(errRes.fallbackReason).toContain("503");
    expect(errRes.results[0]!.id).toBe("a");
  });
});
