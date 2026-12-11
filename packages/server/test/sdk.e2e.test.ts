import { MemoryApiError, MemoryClient, MemoryConflictError } from "@memory/sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeEnv, newTenant, processEmbedJobs, startServer, type TestEnv, type TestTenant } from "./helpers.js";

let env: TestEnv;
let app: FastifyInstance;
let baseUrl: string;
let t: TestTenant;
let client: MemoryClient;

beforeAll(async () => {
  env = makeEnv();
  ({ app, baseUrl } = await startServer(env));
  t = await newTenant(env.pool);
  client = new MemoryClient({ baseUrl, apiKey: t.key, retryBaseMs: 5 });
});
afterAll(async () => {
  await app.close();
  await env.close();
});

describe("SDK against a real server", () => {
  it("full lifecycle with typed results and errors", async () => {
    const created = await client.put({ namespace: "sdk", key: "pref", text: "Prefers dark mode", source: "chat:1" });
    expect(created).toMatchObject({ created: true, replayed: false, memory: { revision: 1 } });

    const updated = await client.put({ namespace: "sdk", key: "pref", text: "Prefers light mode now", source: "chat:9", expectedRevision: 1 });
    expect(updated).toMatchObject({ created: false, memory: { revision: 2 } });

    const err = await client.put({ namespace: "sdk", key: "pref", text: "x", source: "s", expectedRevision: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(MemoryConflictError);
    expect(err.currentRevision).toBe(2);

    expect(await client.get("sdk", "missing")).toBeNull();
    expect((await client.history("sdk", "pref")).map((r) => r.revision)).toEqual([2, 1]);

    await processEmbedJobs(env);
    const { hits, degraded } = await client.search({ namespace: "sdk", query: "light mode" });
    expect(degraded).toBe(false);
    expect(hits[0]!.memory.key).toBe("pref");

    expect(await client.delete("sdk", "pref")).toBe(true);
    expect(await client.delete("sdk", "pref")).toBe(false);
  });

  it("iterates every page of a namespace", async () => {
    for (let i = 0; i < 7; i++) await client.put({ namespace: "paged", key: `k${i}`, text: `item ${i}`, source: "s" });
    const keys: string[] = [];
    for await (const m of client.iterate("paged", { pageSize: 3 })) keys.push(m.key);
    expect(keys).toEqual(["k0", "k1", "k2", "k3", "k4", "k5", "k6"]);
    expect(await client.deleteNamespace("paged")).toBe(7);
  });

  it("throws a typed error with status and code for auth failures (and does not retry them)", async () => {
    let calls = 0;
    const counting: typeof fetch = (...a) => (calls++, fetch(...a));
    const bad = new MemoryClient({ baseUrl, apiKey: "mk_wrong", fetch: counting });
    const e = await bad.get("a", "b").catch((x) => x);
    expect(e).toBeInstanceOf(MemoryApiError);
    expect(e).toMatchObject({ status: 401, code: "unauthorized" });
    expect(calls).toBe(1);
  });
});

describe("SDK resilience", () => {
  it("retries transient 503s and still succeeds", async () => {
    let calls = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (++calls <= 2) return new Response(JSON.stringify({ error: { code: "unavailable", message: "try later" } }), { status: 503, headers: { "retry-after": "0" } });
      return fetch(input, init);
    };
    const c = new MemoryClient({ baseUrl, apiKey: t.key, fetch: flaky, retryBaseMs: 1 });
    const r = await c.put({ namespace: "retry", key: "a", text: "hello", source: "s" });
    expect(r.memory.revision).toBe(1);
    expect(calls).toBe(3);
  });

  it("a LOST RESPONSE is safe to retry: the write happened once, the retry is a replay", async () => {
    let calls = 0;
    const lossy: typeof fetch = async (input, init) => {
      const res = await fetch(input, init); // the server really processes the request...
      if (++calls === 1) {
        await res.arrayBuffer();
        throw new TypeError("fetch failed (connection reset)"); // ...but the client never hears back
      }
      return res;
    };
    const c = new MemoryClient({ baseUrl, apiKey: t.key, fetch: lossy, retryBaseMs: 1 });
    const r = await c.put({ namespace: "retry", key: "lost", text: "only once please", source: "s" });
    expect(calls).toBe(2);
    expect(r).toMatchObject({ replayed: true, memory: { revision: 1 } });
    expect(await client.history("retry", "lost")).toHaveLength(1);
  });

  it("gives up after maxRetries and surfaces the last error", async () => {
    let calls = 0;
    const down: typeof fetch = async () => (calls++, Promise.reject(new TypeError("fetch failed")));
    const c = new MemoryClient({ baseUrl, apiKey: t.key, fetch: down, maxRetries: 2, retryBaseMs: 1 });
    await expect(c.get("a", "b")).rejects.toThrow("fetch failed");
    expect(calls).toBe(3);
  });

  it("times out a hung server per attempt instead of waiting forever", async () => {
    const hung: typeof fetch = (_i, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    const c = new MemoryClient({ baseUrl, apiKey: t.key, fetch: hung, timeoutMs: 50, maxRetries: 1, retryBaseMs: 1 });
    const t0 = Date.now();
    await expect(c.get("a", "b")).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("a caller's abort cancels immediately and is never retried", async () => {
    let calls = 0;
    const slow: typeof fetch = (_i, init) => (calls++, new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))));
    const c = new MemoryClient({ baseUrl, apiKey: t.key, fetch: slow, timeoutMs: 5000 });
    const ac = new AbortController();
    const p = c.get("a", "b", { signal: ac.signal });
    setTimeout(() => ac.abort(new Error("cancelled")), 20);
    await expect(p).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
  });
});
