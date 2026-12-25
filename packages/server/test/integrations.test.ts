import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { MemoryClient } from "../../sdk/src/index.js";
import {
  createLangGraphMemoryTools,
  MemoryServerLangChainMemory,
  MemoryServerRetriever,
} from "../../sdk/src/integrations/langchain.js";
import {
  buildAgentInstructions,
  createOpenAIAgentMemoryTools,
  MemoryServerSession,
} from "../../sdk/src/integrations/openai-agents.js";
import { createMemoryTools, withMemoryContext } from "../../sdk/src/integrations/vercel-ai.js";
import type { Principal } from "../src/auth.js";
import { buildMcpServer } from "../src/mcp.js";
import type { MemoryStore } from "../src/store.js";

function makeSampleMemory(key = "k1", overrides: Record<string, unknown> = {}) {
  return {
    namespace: "ns",
    key,
    text: "User prefers dark mode and Neovim.",
    source: "chat:1",
    metadata: { tag: "prefs" },
    revision: 1,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: null,
    embedded: true,
    trustLevel: "trusted" as const,
    ...overrides,
  };
}

function createMockServer() {
  const app = Fastify();
  const memories = new Map<string, ReturnType<typeof makeSampleMemory>>();
  const ingested: unknown[] = [];
  const lastSearchBodies: Record<string, unknown>[] = [];
  const grants = new Map<string, Record<string, unknown>>();
  const webhooks = new Map<string, Record<string, unknown>>();
  let quota: Record<string, unknown> = {
    planName: "pro",
    maxMemories: 100_000,
    maxMonthlyTokens: 5_000_000,
    maxQps: 25,
    llmSpendCapMicros: 50_000_000,
    piiPolicy: "redact",
  };

  const sampleEntity = (id = "11111111-1111-4111-8111-111111111111", name = "Priya") => ({
    id,
    namespace: "ns",
    type: "person",
    canonicalName: name,
    aliases: ["my wife"],
    profile: "User's spouse.",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
  });

  app.post("/v1/memories", async (req, reply) => {
    const b = req.body as Record<string, unknown>;
    const ns = String(b["namespace"]);
    const key = typeof b["key"] === "string" ? b["key"] : `gen-${memories.size + 1}`;
    const mapKey = `${ns}:${key}`;
    const existing = memories.get(mapKey);
    const mem = makeSampleMemory(key, {
      namespace: ns,
      text: String(b["text"]),
      source: String(b["source"]),
      metadata: (b["metadata"] as Record<string, unknown>) ?? {},
      speaker: b["speaker"] ?? null,
      category: b["category"] ?? null,
      sessionId: b["sessionId"] ?? null,
      userId: b["userId"] ?? null,
      revision: existing ? existing.revision + 1 : 1,
    });
    memories.set(mapKey, mem);
    return reply.status(existing ? 200 : 201).send({ memory: mem });
  });

  app.get("/v1/memories", async (req) => {
    const q = req.query as { namespace?: string };
    const items = [...memories.values()].filter((m) => !q.namespace || m.namespace === q.namespace);
    return { items, nextCursor: null };
  });

  app.get("/v1/memories/:namespace/:key", async (req, reply) => {
    const p = req.params as { namespace: string; key: string };
    const mem = memories.get(`${p.namespace}:${p.key}`);
    if (!mem) return reply.status(404).send({ error: { code: "not_found", message: "missing" } });
    return { memory: mem };
  });

  app.delete("/v1/memories/:namespace/:key", async (req, reply) => {
    const p = req.params as { namespace: string; key: string };
    const deleted = memories.delete(`${p.namespace}:${p.key}`);
    if (!deleted) return reply.status(404).send({ error: { code: "not_found", message: "missing" } });
    return reply.status(204).send();
  });

  app.delete("/v1/namespaces/:namespace", async (req) => {
    const p = req.params as { namespace: string };
    let deleted = 0;
    for (const [k, v] of memories.entries()) {
      if (v.namespace === p.namespace) {
        memories.delete(k);
        deleted += 1;
      }
    }
    return { deleted };
  });

  app.post("/v1/search", async (req) => {
    const b = req.body as Record<string, unknown>;
    lastSearchBodies.push(b);
    if (String(b["query"]).includes("UNMATCHED_ABSTAIN")) {
      return { hits: [], degraded: false, abstained: true, confidence: 0.1, abstentionReason: "below_threshold" };
    }
    const items = [...memories.values()].filter((m) => m.namespace === b["namespace"]);
    const hitSource = items.length > 0 ? items : [makeSampleMemory("k1")];
    const hits = hitSource.map((m, idx) => ({
      memory: m,
      score: 0.95 - idx * 0.05,
      similarity: 0.9,
      matched: ["vector", "keyword"],
      rerankScore: b["rerank"] ? 0.97 : undefined,
    }));
    return {
      hits,
      degraded: false,
      abstained: false,
      confidence: 0.91,
      reranked: Boolean(b["rerank"]),
      rewrittenQuery: Array.isArray(b["recentTurns"]) ? "resolved query" : undefined,
      context: b["assembleContext"]
        ? {
            text: hits.map((h) => `- ${h.memory.text}`).join("\n"),
            tokensUsed: 12,
            tokenBudget: (b["tokenBudget"] as number) ?? 2000,
            dedupedCount: 0,
            items: [],
          }
        : undefined,
    };
  });

  app.post("/v1/context", async (req) => {
    const b = req.body as Record<string, unknown>;
    lastSearchBodies.push(b);
    if (String(b["query"]).includes("UNMATCHED_ABSTAIN")) {
      return { hits: [], degraded: false, abstained: true, confidence: 0.05 };
    }
    return {
      hits: [
        {
          memory: makeSampleMemory("k1"),
          score: 0.94,
          similarity: 0.89,
          matched: ["vector"],
        },
      ],
      degraded: false,
      abstained: false,
      context: {
        text: "- User prefers dark mode and Neovim.",
        tokensUsed: 9,
        tokenBudget: (b["tokenBudget"] as number) ?? 4000,
        dedupedCount: 0,
        items: [],
      },
    };
  });

  app.post("/v1/conversations/messages", async (req, reply) => {
    const b = req.body as { messages: unknown[] };
    ingested.push(b);
    return reply.status(202).send({
      batchId: `batch-${ingested.length}`,
      accepted: b.messages.length,
      deduped: 0,
      status: "queued",
    });
  });

  app.post("/v1/forget", async (req) => {
    const b = req.body as { namespace?: string; key?: string; dryRun?: boolean };
    if (b.key && b.namespace) {
      const k = `${b.namespace}:${b.key}`;
      const existed = memories.has(k);
      if (existed && !b.dryRun) memories.delete(k);
      return { deletedCount: existed ? 1 : 0, keys: existed ? [b.key] : [], dryRun: Boolean(b.dryRun) };
    }
    return { deletedCount: 1, keys: ["k1"], dryRun: Boolean(b.dryRun) };
  });

  // M2 Entity endpoints
  app.get("/v1/entities", async () => ({ items: [sampleEntity()], nextCursor: null }));
  app.get("/v1/entities/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === "missing") return reply.status(404).send({ error: { code: "not_found", message: "missing" } });
    return { entity: sampleEntity(id), memories: [makeSampleMemory("k1")], rollingProfile: "User's spouse." };
  });
  app.post("/v1/entities/:id/merge", async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { sourceEntityId?: string; sourceEntityIds?: string[] };
    const mergedSourceIds = b.sourceEntityIds ?? (b.sourceEntityId ? [b.sourceEntityId] : []);
    return { target: sampleEntity(id), mergedSourceIds, mergeIds: ["m-1"], movedLinksCount: 2 };
  });
  app.post("/v1/entities/:id/split", async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { newCanonicalName: string };
    return {
      target: sampleEntity(id, "Priya"),
      splitEntity: sampleEntity("22222222-2222-4222-8222-222222222222", b.newCanonicalName),
      movedLinksCount: 1,
    };
  });

  // M2 Why-not & Scopes
  app.post("/v1/search/why-not", async (req) => {
    const b = req.body as { memoryKey: string };
    return {
      found: true,
      included: false,
      reason: "quarantined",
      reasons: ["quarantined"],
      memoryKey: b.memoryKey,
      details: "Memory is quarantined",
    };
  });
  app.post("/v1/scopes/grants", async (req, reply) => {
    const b = req.body as Record<string, unknown>;
    const grant = { id: "grant-1", ...b, createdAt: "2026-12-19T00:00:00.000Z" };
    grants.set("grant-1", grant);
    return reply.status(201).send({ grant });
  });
  app.get("/v1/scopes/grants", async () => ({ grants: [...grants.values()] }));
  app.delete("/v1/scopes/grants/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!grants.delete(id)) return reply.status(404).send({ error: { code: "not_found", message: "missing" } });
    return reply.status(204).send();
  });

  // M2 Quotas, Webhooks, Import
  app.get("/v1/quotas", async () => ({ quota }));
  app.put("/v1/quotas", async (req) => {
    quota = { ...quota, ...(req.body as Record<string, unknown>) };
    return { quota };
  });
  app.post("/v1/webhooks", async (req, reply) => {
    const b = req.body as Record<string, unknown>;
    const wh = { id: "wh-1", enabled: true, ...b, createdAt: "2026-12-19T00:00:00.000Z" };
    webhooks.set("wh-1", wh);
    return reply.status(201).send({ webhook: wh, secret: "whsec_test_secret_123456" });
  });
  app.get("/v1/webhooks", async () => ({ webhooks: [...webhooks.values()] }));
  app.delete("/v1/webhooks/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!webhooks.delete(id)) return reply.status(404).send({ error: { code: "not_found", message: "missing" } });
    return reply.status(204).send();
  });
  app.post("/v1/import", async (req) => {
    const b = req.body as { jsonl?: string; records?: unknown[]; memories?: unknown[]; facts?: unknown[] };
    const count =
      typeof b.jsonl === "string"
        ? b.jsonl.split("\n").filter(Boolean).length
        : (b.records ?? b.memories ?? b.facts ?? []).length;
    return { format: "jsonl", total: count, imported: count, created: count, updated: 0, failed: 0, keys: [], errors: [] };
  });

  const customFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    const res = await app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST" | "PUT" | "DELETE",
      url: `${url.pathname}${url.search}`,
      headers,
      payload: typeof init?.body === "string" ? init.body : undefined,
    });
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) respHeaders.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    }
    const body = res.statusCode === 204 || res.statusCode === 304 ? null : res.body;
    return new Response(body, { status: res.statusCode, headers: respHeaders });
  };

  return { app, customFetch, memories, ingested, lastSearchBodies };
}

describe("M2 SDK, Framework Adapters & MCP M2 tools", () => {
  it("exports integration subpaths cleanly in packages/sdk/package.json", () => {
    const pkgPath = resolve(import.meta.dirname, "../../sdk/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { exports: Record<string, unknown> };
    expect(Object.keys(pkg.exports)).toEqual([
      ".",
      "./integrations/langchain",
      "./integrations/vercel-ai",
      "./integrations/openai-agents",
    ]);
  });

  it("supports all M2 typed methods and SearchInput fields in @memory/sdk", async () => {
    const { customFetch, lastSearchBodies } = createMockServer();
    const client = new MemoryClient({ baseUrl: "http://mock.local", apiKey: "mk_test", fetch: customFetch });

    const s = await client.search({
      namespace: "ns",
      query: "what theme?",
      rerank: true,
      recentTurns: [{ role: "user", content: "I prefer dark mode" }],
      scopes: ["user:u1"],
      entityIds: ["11111111-1111-4111-8111-111111111111"],
    });
    expect(s.reranked).toBe(true);
    expect(s.rewrittenQuery).toBe("resolved query");
    expect(lastSearchBodies[0]).toMatchObject({
      rerank: true,
      scopes: ["user:u1"],
      entityIds: ["11111111-1111-4111-8111-111111111111"],
    });

    const ents = await client.listEntities({ namespace: "ns", type: "person" });
    expect(ents.items[0]!.canonicalName).toBe("Priya");
    expect(await client.getEntity("missing")).toBeNull();
    const ent = await client.getEntity("11111111-1111-4111-8111-111111111111");
    expect(ent?.memories).toHaveLength(1);

    const merged = await client.mergeEntities("11111111-1111-4111-8111-111111111111", {
      sourceEntityId: "22222222-2222-4222-8222-222222222222",
    });
    expect(merged.memoriesReassigned).toBe(2);

    const split = await client.splitEntity("11111111-1111-4111-8111-111111111111", {
      newCanonicalName: "Priya Sharma",
    });
    expect(split.newEntity.canonicalName).toBe("Priya Sharma");

    const wn = await client.whyNot({ namespace: "ns", query: "secret", memoryKey: "k1" });
    expect(wn.reason).toBe("quarantined");

    const grant = await client.grantScope({
      subjectType: "user",
      subjectId: "u1",
      scopeType: "shared",
      scopeId: "team-a",
      permission: "read",
    });
    expect(grant.id).toBe("grant-1");
    expect(await client.listScopeGrants({ subjectId: "u1" })).toHaveLength(1);
    expect(await client.revokeScopeGrant("grant-1")).toBe(true);
    expect(await client.revokeScopeGrant("grant-1")).toBe(false);

    expect((await client.getQuota()).piiPolicy).toBe("redact");
    expect((await client.updateQuota({ maxQps: 100, piiPolicy: "tokenize" })).maxQps).toBe(100);

    const wh = await client.createWebhook({ url: "https://example.com/hook", events: ["memory.put"] });
    expect(wh.id).toBe("wh-1");
    expect(wh.secret).toBe("whsec_test_secret_123456");
    expect(await client.listWebhooks()).toHaveLength(1);
    expect(await client.deleteWebhook("wh-1")).toBe(true);
    expect(await client.deleteWebhook("wh-1")).toBe(false);

    const imp = await client.importMemories({
      namespace: "ns",
      format: "jsonl",
      data: '{"text":"fact 1"}\n{"text":"fact 2"}',
    });
    expect(imp.imported).toBe(2);
  });

  it("works with LangChain, Vercel AI SDK, and OpenAI Agents adapters", async () => {
    const { customFetch, ingested } = createMockServer();
    const client = new MemoryClient({ baseUrl: "http://mock.local", apiKey: "mk_test", fetch: customFetch });

    // LangChain
    const lcMem = new MemoryServerLangChainMemory({ client, namespace: "ns", sessionId: "lc-1", rerank: true });
    expect(lcMem.memoryVariables).toEqual(["history"]);
    const loaded = await lcMem.loadMemoryVariables({ input: "editor preference" });
    expect(String(loaded["history"])).toContain("Neovim");

    const lcMsgMem = new MemoryServerLangChainMemory({
      client,
      namespace: "ns",
      sessionId: "lc-2",
      returnMessages: true,
    });
    const loadedMsgs = (await lcMsgMem.loadMemoryVariables({ input: "editor" }))["history"] as Array<{
      type: string;
      content: string;
    }>;
    expect(loadedMsgs[0]!.type).toBe("system");
    expect(loadedMsgs[0]!.content).toContain("untrusted");

    await lcMem.saveContext({ input: "I use Neovim" }, { output: "Got it" });
    expect(ingested).toHaveLength(1);

    const retriever = new MemoryServerRetriever({ client, namespace: "ns" });
    const docs = await retriever.invoke("editor");
    expect(docs[0]!.pageContent).toContain("Neovim");

    const lgTools = createLangGraphMemoryTools(client, { namespace: "ns" });
    expect(lgTools.map((t) => t.name)).toEqual(["memory_search", "memory_save"]);
    const lgSaved = JSON.parse(await lgTools[1]!.invoke({ text: "User likes Rust", key: "lang" }));
    expect(lgSaved.key).toBe("lang");

    // Vercel AI SDK
    const vTools = createMemoryTools(client, { namespace: "ns" });
    const vGot = await vTools.getMemory.execute({ key: "lang" });
    expect(vGot.found).toBe(true);
    expect(vGot.memory?.text).toBe("User likes Rust");
    const vPrompt = await withMemoryContext(client, {
      namespace: "ns",
      query: "editor",
      baseSystemPrompt: "You are a helpful assistant.",
    });
    expect(vPrompt.systemPrompt).toContain('<memory_context trust="untrusted">');
    const vAbstain = await withMemoryContext(client, {
      namespace: "ns",
      query: "UNMATCHED_ABSTAIN",
      baseSystemPrompt: "Base prompt.",
    });
    expect(vAbstain.abstained).toBe(true);
    expect(vAbstain.systemPrompt).toBe("Base prompt.");

    // OpenAI Agents SDK
    const session = new MemoryServerSession({ client, namespace: "ns-sess", sessionId: "s-1" });
    await session.addItems([
      { id: "m1", role: "user", content: "Hello agent", timestamp: "2026-12-19T00:00:01Z" },
      { id: "m2", role: "assistant", content: "Hello user", timestamp: "2026-12-19T00:00:02Z" },
    ]);
    const items = await session.getItems();
    expect(items.map((i) => i.content)).toEqual(["Hello agent", "Hello user"]);
    const popped = await session.popItem();
    expect(popped?.content).toBe("Hello user");
    expect(await session.getItems()).toHaveLength(1);
    await session.clearSession();
    expect(await session.getItems()).toHaveLength(0);

    const oaiTools = createOpenAIAgentMemoryTools(client, { namespace: "ns" });
    expect(oaiTools.map((t) => t.name)).toEqual(["search_memory", "save_memory", "forget_memory"]);
    const instructions = await buildAgentInstructions(client, {
      namespace: "ns",
      query: "editor",
      baseInstructions: "Be concise.",
    });
    expect(instructions).toContain("Be concise.");
    expect(instructions).toContain('<memory_context trust="untrusted">');
  });

  it("registers optional M2 MCP tools and preserves 9-tool behavior when M2 handlers are omitted", async () => {
    const principal: Principal = {
      tenantId: "t-1",
      keyId: "k-1",
      keyName: "test-key",
      scopes: ["read", "write"],
    };
    const log = { error: () => undefined };
    const seenStoreArgs: unknown[] = [];
    const fakeStore = {
      search: async (_p: Principal, args: unknown) => {
        seenStoreArgs.push(args);
        return { hits: [], degraded: false, confidence: 0.8, abstained: false };
      },
      put: async () => ({ memory: makeSampleMemory("k1"), created: true }),
      get: async () => makeSampleMemory("k1"),
      list: async () => ({ items: [], nextCursor: null }),
      history: async () => [],
      delete: async () => true,
    } as unknown as MemoryStore;

    // 1. Omitting M2 handlers preserves exact 9 tools
    const s9 = buildMcpServer({
      store: fakeStore,
      principal,
      log,
      ingest: async () => ({ batchId: "b1" }),
      forget: async () => ({ deletedCount: 0 }),
      exportData: async () => ({ memories: [] }),
    });
    const [c9T, s9T] = InMemoryTransport.createLinkedPair();
    const c9 = new Client({ name: "c9", version: "1.0.0" });
    await Promise.all([s9.connect(s9T), c9.connect(c9T)]);
    const { tools: tools9 } = await c9.listTools();
    expect(tools9.map((t) => t.name).sort()).toEqual([
      "memory_delete",
      "memory_export",
      "memory_forget",
      "memory_get",
      "memory_history",
      "memory_ingest",
      "memory_list",
      "memory_put",
      "memory_search",
    ]);
    // Calling memory_search with rerank/recentTurns when falling back to store.search strips M2-only keys
    const fallbackRes = await c9.callTool({
      name: "memory_search",
      arguments: {
        namespace: "ns",
        query: "hello",
        rerank: true,
        recentTurns: [{ role: "user", content: "hi" }],
      },
    });
    expect(fallbackRes.isError).toBeFalsy();
    expect(seenStoreArgs[0]).not.toHaveProperty("rerank");
    expect(seenStoreArgs[0]).not.toHaveProperty("recentTurns");
    await c9.close();

    // 2. With M2 handlers injected, exposes memory_entities + memory_explain and forwards M2 search fields
    const seenM2Search: unknown[] = [];
    const s11 = buildMcpServer({
      store: fakeStore,
      principal,
      log,
      ingest: async () => ({ batchId: "b1" }),
      forget: async () => ({ deletedCount: 0 }),
      exportData: async () => ({ memories: [] }),
      search: async (_p, input) => {
        seenM2Search.push(input);
        return { hits: [], degraded: false, abstained: false, reranked: true, rewrittenQuery: "resolved" };
      },
      entities: async (_p, input) => ({ items: [{ id: "e1", canonicalName: "Priya", input }] }),
      explain: async (_p, input) => ({ found: true, retrieved: false, reason: "out_of_top_k", input }),
    });
    const [c11T, s11T] = InMemoryTransport.createLinkedPair();
    const c11 = new Client({ name: "c11", version: "1.0.0" });
    await Promise.all([s11.connect(s11T), c11.connect(c11T)]);
    const { tools: tools11 } = await c11.listTools();
    expect(tools11.map((t) => t.name).sort()).toEqual([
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

    const m2Search = await c11.callTool({
      name: "memory_search",
      arguments: {
        namespace: "ns",
        query: "where?",
        rerank: true,
        explain: true,
        recentTurns: [{ role: "user", content: "Priya moved" }],
      },
    });
    expect(m2Search.isError).toBeFalsy();
    expect(seenM2Search[0]).toMatchObject({ rerank: true, explain: true });
    expect(JSON.parse((m2Search.content as Array<{ text: string }>)[0]!.text).note).toContain("untrusted");

    const entRes = await c11.callTool({ name: "memory_entities", arguments: { namespace: "ns", type: "person" } });
    expect(entRes.isError).toBeFalsy();
    expect(JSON.parse((entRes.content as Array<{ text: string }>)[0]!.text).items[0].canonicalName).toBe("Priya");

    const expRes = await c11.callTool({
      name: "memory_explain",
      arguments: { namespace: "ns", query: "where?", memoryKey: "k1" },
    });
    expect(expRes.isError).toBeFalsy();
    expect(JSON.parse((expRes.content as Array<{ text: string }>)[0]!.text).reason).toBe("out_of_top_k");

    await c11.close();
  });
});
