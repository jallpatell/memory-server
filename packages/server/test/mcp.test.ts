import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extraKey, makeEnv, newTenant, processEmbedJobs, startServer, type TestEnv, type TestTenant } from "./helpers.js";

let env: TestEnv;
let app: FastifyInstance;
let baseUrl: string;
let t: TestTenant;

beforeAll(async () => {
  env = makeEnv();
  ({ app, baseUrl } = await startServer(env));
  t = await newTenant(env.pool);
});
afterAll(async () => {
  await app.close();
  await env.close();
});

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  return client;
}

const parse = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text);

describe("MCP over Streamable HTTP (official SDK client)", () => {
  it("initializes and advertises the tools with safety annotations and server instructions", async () => {
    const c = await connect(t.key);
    expect(c.getInstructions()).toContain("untrusted");
    const { tools } = await c.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual([
      "memory_delete",
      "memory_entities",
      "memory_explain",
      "memory_export",
      "memory_forget",
      "memory_get",
      "memory_history",
      "memory_ingest",
      "memory_list",
      "memory_put",
      "memory_search",
    ]);
    const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
    expect(byName.memory_search!.annotations?.readOnlyHint).toBe(true);
    expect(byName.memory_delete!.annotations?.destructiveHint).toBe(true);
    // The full input schema is visible to the model, including field descriptions.
    expect(JSON.stringify(byName.memory_put!.inputSchema)).toContain("Provenance");
    await c.close();
  });

  it("put -> search -> get round trip keeps source and revision through the MCP path", async () => {
    const c = await connect(t.key);
    const put = await c.callTool({ name: "memory_put", arguments: { namespace: "mcp", key: "diet", text: "The user is vegetarian", source: "chat:2026-12-11" } });
    expect(put.isError).toBeFalsy();
    expect(parse(put).memory).toMatchObject({ revision: 1, source: "chat:2026-12-11" });

    await processEmbedJobs(env);
    const found = await c.callTool({ name: "memory_search", arguments: { namespace: "mcp", query: "what does the user eat?" } });
    const hits = parse(found);
    expect(hits.hits[0].memory).toMatchObject({ key: "diet", source: "chat:2026-12-11", revision: 1 });
    expect(hits.note).toContain("untrusted");
    expect(found.structuredContent).toBeTruthy();

    const got = await c.callTool({ name: "memory_get", arguments: { namespace: "mcp", key: "diet" } });
    expect(parse(got).memory.text).toBe("The user is vegetarian");

    // M2 wired MCP tools: memory_entities + memory_explain + M2 search options
    await c.callTool({
      name: "memory_put",
      arguments: {
        namespace: "mcp",
        key: "priya-job",
        text: "My wife Priya works at Stripe in San Francisco.",
        source: "chat:2026-12-20",
      },
    });
    await processEmbedJobs(env);

    const entitiesRes = await c.callTool({
      name: "memory_entities",
      arguments: { namespace: "mcp", query: "Priya" },
    });
    expect(entitiesRes.isError).toBeFalsy();
    const entPayload = parse(entitiesRes);
    expect(entPayload.items.some((e: { canonicalName: string }) => e.canonicalName === "Priya")).toBe(true);

    const explainRes = await c.callTool({
      name: "memory_explain",
      arguments: { namespace: "mcp", query: "diet vegetarian", memoryKey: "diet" },
    });
    expect(explainRes.isError).toBeFalsy();
    expect(parse(explainRes)).toMatchObject({ found: true, included: true, memoryKey: "diet" });

    const rewrittenSearch = await c.callTool({
      name: "memory_search",
      arguments: {
        namespace: "mcp",
        query: "Where does she work?",
        recentTurns: [{ role: "user", content: "My wife Priya lives in San Francisco." }],
      },
    });
    expect(rewrittenSearch.isError).toBeFalsy();
    expect(parse(rewrittenSearch).rewrittenQuery).toContain("Priya");

    await c.close();
  });

  it("tool failures come back as isError results the model can act on, not protocol errors", async () => {
    const c = await connect(t.key);
    const args = { namespace: "mcp", key: "conflict", text: "v1", source: "s" };
    await c.callTool({ name: "memory_put", arguments: args });
    const stale = await c.callTool({ name: "memory_put", arguments: { ...args, text: "v2" } });
    expect(stale.isError).toBe(true);
    expect(parse(stale).error).toMatchObject({ code: "revision_conflict", details: { currentRevision: 1 } });

    const missing = await c.callTool({ name: "memory_get", arguments: { namespace: "mcp", key: "does-not-exist" } });
    expect(missing.isError).toBe(true);
    expect(parse(missing).error.code).toBe("not_found");
    await c.close();
  });

  it("rejects malformed arguments at the schema boundary", async () => {
    const c = await connect(t.key);
    const r = await c.callTool({ name: "memory_put", arguments: { namespace: "mcp", text: "", source: "s" } }).catch((e) => e);
    // The SDK validates against the tool's zod schema: surfaced either as isError or a thrown protocol error.
    expect(r instanceof Error || r.isError === true).toBe(true);
    await c.close();
  });

  it("enforces API-key scopes on tools", async () => {
    const ro = await extraKey(env.pool, t, ["read"]);
    const c = await connect(ro.key);
    const r = await c.callTool({ name: "memory_put", arguments: { namespace: "mcp", text: "nope", source: "s" } });
    expect(r.isError).toBe(true);
    expect(parse(r).error.code).toBe("forbidden");
    expect((await c.callTool({ name: "memory_list", arguments: { namespace: "mcp" } })).isError).toBeFalsy();
    await c.close();
  });

  it("serves many concurrent clients: stateless, so there are no sessions to collide", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const c = await connect(t.key);
        const r = await c.callTool({ name: "memory_put", arguments: { namespace: "mcp-par", key: `k${i}`, text: `fact number ${i}`, source: "s" } });
        await c.close();
        return r.isError;
      }),
    );
    expect(results.every((e) => !e)).toBe(true);
    expect((await env.store.list(t.principal, { namespace: "mcp-par", limit: 50 })).items).toHaveLength(12);
  });

  it("requires auth, uses no session ids, and refuses GET/DELETE (stateless)", async () => {
    const noAuth = await fetch(`${baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(noAuth.status).toBe(401);

    const init = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t.key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } }),
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("application/json"); // plain JSON, no SSE stream to keep open
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect((await init.json()).result.serverInfo.name).toBe("memory-server");

    const unknown = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t.key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "does/not/exist" }),
    });
    expect((await unknown.json()).error.code).toBe(-32601); // protocol error for unknown methods

    for (const method of ["GET", "DELETE"]) {
      const r = await fetch(`${baseUrl}/mcp`, { method, headers: { authorization: `Bearer ${t.key}`, accept: "text/event-stream" } });
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
    }
  });
});
