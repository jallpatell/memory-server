import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/http.js";
import { extraKey, makeEnv, newTenant, processEmbedJobs, silent, type TestEnv, type TestTenant } from "./helpers.js";

let env: TestEnv;
let app: FastifyInstance;
let t: TestTenant;
beforeAll(async () => {
  env = makeEnv({ config: { BODY_LIMIT_BYTES: "4096" } });
  app = await buildApp({ config: env.config, pool: env.pool, store: env.store, embedder: env.embedder, log: silent });
  t = await newTenant(env.pool);
});
afterAll(async () => {
  await app.close();
  await env.close();
});

const auth = (key = t.key) => ({ authorization: `Bearer ${key}` });
const body = { namespace: "docs", key: "cache-policy", text: "cache policy expires quickly", source: "policies/cache.md:12" };

describe("probes and auth", () => {
  it("serves /, /healthz, and /readyz without credentials", async () => {
    const rootJson = await app.inject({ method: "GET", url: "/" });
    expect(rootJson.statusCode).toBe(200);
    expect(rootJson.json()).toMatchObject({ service: "memory-server", status: "ok", links: { dashboard: "/dashboard" } });
    const rootHtml = await app.inject({ method: "GET", url: "/", headers: { accept: "text/html" } });
    expect(rootHtml.statusCode).toBe(302);
    expect(rootHtml.headers.location).toBe("/dashboard");
    expect((await app.inject("/healthz")).statusCode).toBe(200);
    const ready = await app.inject("/readyz");
    expect(ready.json()).toEqual({ status: "ready", embeddingModel: "hash-v1" });
  });

  it("rejects missing, malformed and unknown keys with 401 + WWW-Authenticate", async () => {
    for (const headers of [{}, { authorization: "Basic abc" }, { authorization: "Bearer mk_nope" }]) {
      const r = await app.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers });
      expect(r.statusCode).toBe(401);
      expect(r.headers["www-authenticate"]).toContain("Bearer");
      expect(r.json().error.code).toBe("unauthorized");
    }
  });

  it("enforces scopes: a read-only key can read but not write", async () => {
    const ro = await extraKey(env.pool, t, ["read"]);
    const w = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(ro.key), payload: body });
    expect(w.statusCode).toBe(403);
    const r = await app.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers: auth(ro.key) });
    expect(r.statusCode).toBe(200);
  });

  it("a revoked key stops working (after the auth cache expires)", async () => {
    const k = await extraKey(env.pool, t, ["read"]);
    // fresh app so the cache starts empty, with a 0ms-lived cache we can observe revocation immediately
    expect((await app.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers: auth(k.key) })).statusCode).toBe(200);
    await env.pool.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [k.principal.keyId]);
    const fresh = await buildApp({ config: env.config, pool: env.pool, store: env.store, embedder: env.embedder, log: silent });
    expect((await fresh.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers: auth(k.key) })).statusCode).toBe(401);
    await fresh.close();
  });
});

describe("memories API", () => {
  it("create=201, update=200, stale update=409 with the current revision", async () => {
    const created = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: body });
    expect(created.statusCode).toBe(201);
    expect(created.json().memory).toMatchObject({ revision: 1, source: body.source });
    expect(created.headers["x-request-id"]).toBeTruthy();

    const updated = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, text: "v2", expectedRevision: 1 } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().memory.revision).toBe(2);

    const stale = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, text: "v3", expectedRevision: 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: "revision_conflict", details: { currentRevision: 2 } });
  });

  it("returns 400 with field-level issues for invalid input, including unknown fields", async () => {
    const bad = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, key: "a/b" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.details.issues[0].path).toBe("key");
    const extra = await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, key: "x1", admin: true } });
    expect(extra.statusCode).toBe(400);
    const malformed = await app.inject({ method: "POST", url: "/v1/memories", headers: { ...auth(), "content-type": "application/json" }, payload: "{not json" });
    expect(malformed.statusCode).toBe(400);
  });

  it("Idempotency-Key replays instead of duplicating, and flags the replay", async () => {
    const headers = { ...auth(), "idempotency-key": "http-idem-0001" };
    const payload = { ...body, key: "idem-http" };
    const a = await app.inject({ method: "POST", url: "/v1/memories", headers, payload });
    const b = await app.inject({ method: "POST", url: "/v1/memories", headers, payload });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers["idempotent-replay"]).toBe("true");
    expect(a.headers["idempotent-replay"]).toBeUndefined();
    const bad = await app.inject({ method: "POST", url: "/v1/memories", headers: { ...auth(), "idempotency-key": "short" }, payload });
    expect(bad.statusCode).toBe(400);
  });

  it("get / history / list / delete / delete-namespace", async () => {
    const ns = "lifecycle";
    for (const k of ["a", "b", "c"]) await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, namespace: ns, key: k } });
    await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, namespace: ns, key: "a", text: "a2", expectedRevision: 1 } });

    expect((await app.inject({ method: "GET", url: `/v1/memories/${ns}/a`, headers: auth() })).json().memory.text).toBe("a2");
    expect((await app.inject({ method: "GET", url: `/v1/memories/${ns}/a/history`, headers: auth() })).json().revisions).toHaveLength(2);

    const p1 = (await app.inject({ method: "GET", url: `/v1/memories?namespace=${ns}&limit=2`, headers: auth() })).json();
    expect(p1.items.map((m: { key: string }) => m.key)).toEqual(["a", "b"]);
    const p2 = (await app.inject({ method: "GET", url: `/v1/memories?namespace=${ns}&limit=2&after=${p1.nextCursor}`, headers: auth() })).json();
    expect(p2).toMatchObject({ items: [{ key: "c" }], nextCursor: null });

    expect((await app.inject({ method: "DELETE", url: `/v1/memories/${ns}/b`, headers: auth() })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/v1/memories/${ns}/b`, headers: auth() })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/v1/namespaces/${ns}`, headers: auth() })).json()).toEqual({ deleted: 2 });
    expect((await app.inject({ method: "GET", url: `/v1/memories/${ns}/a`, headers: auth() })).statusCode).toBe(404);
  });

  it("searches", async () => {
    await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, namespace: "searchable", key: "cache-policy" } });
    await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, namespace: "searchable", key: "lunch", text: "the cafeteria serves lunch at noon" } });
    await processEmbedJobs(env);
    const r = await app.inject({ method: "POST", url: "/v1/search", headers: auth(), payload: { namespace: "searchable", query: "cache policy" } });
    expect(r.statusCode).toBe(200);
    expect(r.json().hits[0].memory.key).toBe("cache-policy");
    const bad = await app.inject({ method: "POST", url: "/v1/search", headers: auth(), payload: { namespace: "searchable" } });
    expect(bad.statusCode).toBe(400);
  });

  it("404s unknown routes with a JSON error", async () => {
    const r = await app.inject({ method: "GET", url: "/nope", headers: auth() });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("not_found");
  });
});

describe("hardening", () => {
  it("rejects oversized bodies with 413 and closes the connection", async () => {
    const r = await app.inject({ method: "POST", url: "/v1/memories", headers: { ...auth(), "content-type": "application/json" }, payload: JSON.stringify({ ...body, text: "x".repeat(10_000) }) });
    expect(r.statusCode).toBe(413);
    expect(r.headers.connection).toBe("close");
    expect(r.json().error.code).toBe("body_too_large");
  });

  it("keeps a multi-byte character intact in a stored memory", async () => {
    const text = "用户喜欢素食餐厅 🌱 — prefers café";
    await app.inject({ method: "POST", url: "/v1/memories", headers: auth(), payload: { ...body, key: "utf8", text } });
    expect((await app.inject({ method: "GET", url: "/v1/memories/docs/utf8", headers: auth() })).json().memory.text).toBe(text);
  });

  it("rate limits per API key with a JSON 429", async () => {
    const limited = makeEnv({ config: { RATE_LIMIT_PER_MINUTE: "3" } });
    const a = await buildApp({ config: limited.config, pool: limited.pool, store: limited.store, embedder: limited.embedder, log: silent });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await a.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers: auth() })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    expect((await a.inject("/healthz")).statusCode).toBe(200); // probes are exempt
    await a.close();
    await limited.close();
  });

  it("never leaks internals on unexpected failures", async () => {
    const broken = makeEnv();
    const a = await buildApp({ config: broken.config, pool: broken.pool, store: broken.store, embedder: broken.embedder, log: silent });
    await broken.pool.end(); // simulate the database going away
    const r = await a.inject({ method: "GET", url: "/v1/memories?namespace=docs", headers: auth() });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: { code: "internal_error", message: "internal error" } });
    expect((await a.inject("/readyz")).statusCode).toBe(503);
    await a.close();
  });
});
