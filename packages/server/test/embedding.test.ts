import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddingError, HashEmbedder, OpenAICompatibleEmbedder, QueryCachingEmbedder, isPermanent } from "../src/embedding.js";

let server: Server;
let baseUrl: string;
let requests: Array<{ headers: IncomingMessage["headers"]; body: any }> = [];
let respond: (body: any) => { status: number; json: unknown } = () => ({ status: 200, json: {} });

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ headers: req.headers, body });
      const { status, json } = respond(body);
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
});
afterAll(() => new Promise((r) => server.close(r)));

const make = (over: Partial<ConstructorParameters<typeof OpenAICompatibleEmbedder>[0]> = {}) =>
  new OpenAICompatibleEmbedder({ baseUrl, apiKey: "sk-secret", model: "m", dim: 3, sendDimensions: false, queryPrefix: "", documentPrefix: "", batchSize: 2, timeoutMs: 2000, ...over });

const ok = (body: any) => ({ status: 200, json: { data: body.input.map((_: string, i: number) => ({ index: i, embedding: [3, 0, 4] })) } });

describe("OpenAICompatibleEmbedder", () => {
  it("sends the expected request, batches, applies prefixes and L2-normalises", async () => {
    requests = [];
    respond = ok;
    const e = make({ queryPrefix: "search_query: ", documentPrefix: "search_document: " });
    const out = await e.embed(["a", "b", "c"], { kind: "document" });
    expect(requests).toHaveLength(2); // batchSize 2 => 2 calls
    expect(requests[0]!.body).toMatchObject({ model: "m", input: ["search_document: a", "search_document: b"], encoding_format: "float" });
    expect(requests[0]!.body.dimensions).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBe("Bearer sk-secret");
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual([0.6, 0, 0.8]);
    await e.embed(["q"], { kind: "query" });
    expect(requests.at(-1)!.body.input).toEqual(["search_query: q"]);
  });

  it("restores input order using the response `index`", async () => {
    respond = (b) => ({ status: 200, json: { data: [{ index: 1, embedding: [0, 1, 0] }, { index: 0, embedding: [1, 0, 0] }].slice(0, b.input.length) } });
    const out = await make().embed(["first", "second"], { kind: "document" });
    expect(out).toEqual([[1, 0, 0], [0, 1, 0]]);
  });

  it("sends `dimensions` only when asked", async () => {
    requests = [];
    respond = ok;
    await make({ sendDimensions: true }).embed(["a"], { kind: "document" });
    expect(requests[0]!.body.dimensions).toBe(3);
  });

  it("classifies errors: 429/5xx retryable, other 4xx and wrong dimensions permanent", async () => {
    respond = () => ({ status: 429, json: { error: "slow down" } });
    const rate = await make().embed(["a"], { kind: "document" }).catch((e) => e);
    expect(rate).toBeInstanceOf(EmbeddingError);
    expect(isPermanent(rate)).toBe(false);

    respond = () => ({ status: 503, json: {} });
    expect(isPermanent(await make().embed(["a"], { kind: "document" }).catch((e) => e))).toBe(false);

    respond = () => ({ status: 400, json: { error: "input too long" } });
    expect(isPermanent(await make().embed(["a"], { kind: "document" }).catch((e) => e))).toBe(true);

    respond = ok;
    const wrongDim = await make({ dim: 5 }).embed(["a"], { kind: "document" }).catch((e) => e);
    expect(wrongDim.message).toContain("returned 3 dimensions but EMBEDDING_DIM=5");
    expect(isPermanent(wrongDim)).toBe(true);
  });

  it("treats malformed responses and network failures as transient, and never echoes the API key", async () => {
    respond = () => ({ status: 200, json: { data: [] } });
    const bad = await make().embed(["a"], { kind: "document" }).catch((e) => e);
    expect(isPermanent(bad)).toBe(false);

    const down = await make({ baseUrl: "http://127.0.0.1:1/v1" }).embed(["a"], { kind: "document" }).catch((e) => e);
    expect(down).toBeInstanceOf(EmbeddingError);
    expect(isPermanent(down)).toBe(false);
    expect(down.message).not.toContain("sk-secret");
  });
});

describe("HashEmbedder and cache", () => {
  it("is deterministic, normalised, and similar for overlapping text", async () => {
    const h = new HashEmbedder(64);
    const [a, b, c] = await h.embed(["cache policy expires", "cache policy expires", "totally different words here"]);
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(dot(a!, b!)).toBeCloseTo(1, 6);
    expect(dot(a!, c!)).toBeLessThan(0.5);
  });

  it("caches repeated query embeddings but never documents", async () => {
    let calls = 0;
    const inner = new HashEmbedder(8);
    const counting = { model: inner.model, dim: inner.dim, embed: (t: string[], o: any) => (calls++, inner.embed(t)) };
    const cached = new QueryCachingEmbedder(counting as any, 2);
    await cached.embed(["q1"], { kind: "query" });
    await cached.embed(["q1"], { kind: "query" });
    expect(calls).toBe(1);
    await cached.embed(["d1"], { kind: "document" });
    await cached.embed(["d1"], { kind: "document" });
    expect(calls).toBe(3);
  });
});
