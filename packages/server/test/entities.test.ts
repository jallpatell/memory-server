import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EntityService,
  extractEntitiesFromText,
} from "../src/entities.js";
import { asRoleUrl, assertRlsEnforced } from "../src/rls.js";
import { createEntitiesRoutes } from "../src/routes/entities.js";
import { extraKey, makeEnv, newTenant, processEmbedJobs, type TestEnv } from "./helpers.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";

describe("Entity layer (A4)", () => {
  let env: TestEnv;
  let rlsPool: pg.Pool;

  beforeAll(async () => {
    env = makeEnv();
    rlsPool = new pg.Pool({ connectionString: asRoleUrl(TEST_DB_URL, "memory_app"), max: 5 });
  });

  afterAll(async () => {
    await rlsPool.end();
    await env.close();
  });

  describe("extractEntitiesFromText", () => {
    it("extracts persons, organizations, places, projects, and relational aliases", () => {
      const extracted = extractEntitiesFromText(
        "My wife Priya works at Stripe in San Francisco while building Project Atlas.",
      );

      const priya = extracted.find((e) => e.canonicalName === "Priya");
      expect(priya).toBeDefined();
      expect(priya?.type).toBe("person");
      expect(priya?.aliases).toContain("my wife");

      const stripe = extracted.find((e) => e.canonicalName === "Stripe");
      expect(stripe).toBeDefined();
      expect(stripe?.type).toBe("organization");

      const sf = extracted.find((e) => e.canonicalName === "San Francisco");
      expect(sf).toBeDefined();
      expect(sf?.type).toBe("place");

      const atlas = extracted.find((e) => e.canonicalName === "Project Atlas");
      expect(atlas).toBeDefined();
      expect(atlas?.type).toBe("project");
    });

    it("resolves relational aliases like 'my wife' against existing entities", () => {
      const existing = [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "person",
          canonicalName: "Priya",
          aliases: ["my wife"],
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          type: "organization",
          canonicalName: "Acme Corp",
          aliases: ["Acme"],
        },
      ];

      const extracted = extractEntitiesFromText(
        "My wife loves sushi and lives in Austin, TX after leaving Acme.",
        existing,
      );

      const priya = extracted.find((e) => e.resolvedEntityId === "11111111-1111-4111-8111-111111111111");
      expect(priya).toBeDefined();
      expect(priya?.canonicalName).toBe("Priya");
      expect(priya?.matchedAlias?.toLowerCase()).toBe("my wife");

      const acme = extracted.find((e) => e.resolvedEntityId === "22222222-2222-4222-8222-222222222222");
      expect(acme).toBeDefined();
      expect(acme?.canonicalName).toBe("Acme Corp");

      const austin = extracted.find((e) => e.type === "place" && e.canonicalName.includes("Austin"));
      expect(austin).toBeDefined();
    });

    it("handles honorifics and possessive relational introductions", () => {
      const extracted = extractEntitiesFromText(
        "Dr. Elena Rostova moved from Boston to Seattle. My husband's name is Marcus Vance.",
      );
      const elena = extracted.find((e) => e.canonicalName === "Elena Rostova");
      expect(elena?.type).toBe("person");
      expect(elena?.aliases).toContain("Dr. Elena Rostova");

      const marcus = extracted.find((e) => e.canonicalName === "Marcus Vance");
      expect(marcus?.type).toBe("person");
      expect(marcus?.aliases).toContain("my husband");

      expect(extracted.some((e) => e.type === "place" && e.canonicalName === "Boston")).toBe(true);
      expect(extracted.some((e) => e.type === "place" && e.canonicalName === "Seattle")).toBe(true);
    });
  });

  describe("EntityService & RLS", () => {
    it("enforces FORCE ROW LEVEL SECURITY on entity tables via memory_app", async () => {
      await assertRlsEnforced(rlsPool, ["entities", "memory_entities", "entity_merges"]);

      const t1 = await newTenant(env.pool);
      const t2 = await newTenant(env.pool);
      const svc = new EntityService({ pool: rlsPool, embedder: env.embedder, useRls: true });

      const putRes = await env.store.put(t1.principal, {
        namespace: "ns1",
        key: "k1",
        text: "My wife Priya works at Stripe.",
        source: "chat:1",
      });

      const linked = await svc.upsertAndLinkEntities(t1.principal, {
        namespace: "ns1",
        memoryId: putRes.memory.id!,
        text: putRes.memory.text,
      });
      expect(linked.entities.length).toBeGreaterThanOrEqual(2);

      // Tenant 2 cannot see Tenant 1's entities.
      const t2List = await svc.listEntities(t2.principal, { namespace: "ns1" });
      expect(t2List.items).toHaveLength(0);

      // Direct memory_app query without app.tenant_id fails closed.
      const rawRes = await rlsPool.query("SELECT count(*)::int AS cnt FROM entities");
      expect(rawRes.rows[0]?.cnt).toBe(0);
    });

    it("upserts, links memories, resolves relational queries, and builds rolling profile", async () => {
      const t = await newTenant(env.pool);
      const svc = new EntityService({ pool: rlsPool, embedder: env.embedder, useRls: true });

      const m1 = await env.store.put(t.principal, {
        namespace: "life",
        key: "wife-job",
        text: "My wife Priya works at Stripe.",
        source: "msg:1",
      });
      await svc.upsertAndLinkEntities(t.principal, {
        namespace: "life",
        memoryId: m1.memory.id!,
        text: m1.memory.text,
      });

      // Follow-up memory only mentions "My wife", which resolves to Priya.
      const m2 = await env.store.put(t.principal, {
        namespace: "life",
        key: "wife-hobby",
        text: "My wife enjoys hiking in Yosemite.",
        source: "msg:2",
      });
      await svc.upsertAndLinkEntities(t.principal, {
        namespace: "life",
        memoryId: m2.memory.id!,
        text: m2.memory.text,
      });

      await processEmbedJobs(env);

      // Query with relational alias resolves to Priya's entity ID and both linked memory IDs!
      const resolved = await svc.resolveQueryEntityIds(t.principal, "life", "Where does my wife work?");
      expect(resolved.entities.some((e) => e.canonicalName === "Priya")).toBe(true);
      expect(resolved.memoryIds).toContain(m1.memory.id);
      expect(resolved.memoryIds).toContain(m2.memory.id);

      const priyaEntity = resolved.entities.find((e) => e.canonicalName === "Priya")!;
      const detail = await svc.getEntity(t.principal, priyaEntity.id);
      expect(detail.entity.aliases).toContain("my wife");
      expect(detail.memories.map((m) => m.id).sort()).toEqual([m1.memory.id!, m2.memory.id!].sort());
      expect(detail.rollingProfile).toContain("Priya");
      expect(detail.rollingProfile).toContain("Stripe");
    });

    it("merges entities with reversible history and supports both undo-split and ad-hoc split", async () => {
      const t = await newTenant(env.pool);
      const svc = new EntityService({ pool: rlsPool, embedder: env.embedder, useRls: true });

      const m1 = await env.store.put(t.principal, {
        namespace: "work",
        key: "m1",
        text: "Priya led the API review.",
        source: "msg:1",
      });
      const m2 = await env.store.put(t.principal, {
        namespace: "work",
        key: "m2",
        text: "Priya Sharma presented the Q4 roadmap.",
        source: "msg:2",
      });

      const r1 = await svc.upsertAndLinkEntities(t.principal, {
        namespace: "work",
        memoryId: m1.memory.id!,
        entities: [{ canonicalName: "Priya", type: "person", aliases: ["my wife"], role: "actor" }],
      });
      const r2 = await svc.upsertAndLinkEntities(t.principal, {
        namespace: "work",
        memoryId: m2.memory.id!,
        entities: [{ canonicalName: "Priya Sharma", type: "person", aliases: ["P. Sharma"], role: "presenter" }],
      });

      const targetId = r1.entities[0]!.id;
      const sourceId = r2.entities[0]!.id;
      expect(targetId).not.toBe(sourceId);

      // Merge Priya Sharma into Priya
      const mergeRes = await svc.mergeEntities(t.principal, targetId, {
        sourceEntityId: sourceId,
        reason: "same person",
      });
      expect(mergeRes.mergedSourceIds).toEqual([sourceId]);
      expect(mergeRes.target.aliases).toContain("Priya Sharma");
      expect(mergeRes.target.aliases).toContain("P. Sharma");
      expect(mergeRes.target.aliases).toContain("my wife");
      expect(Array.isArray(mergeRes.target.metadata.mergeHistory)).toBe(true);

      const mergedDetail = await svc.getEntity(t.principal, targetId);
      expect(mergedDetail.memories.map((m) => m.id).sort()).toEqual([m1.memory.id!, m2.memory.id!].sort());

      // Reversible split (undo merge) restores source entity and its exact link
      const undoRes = await svc.splitEntity(t.principal, targetId, {
        mergeId: mergeRes.mergeIds[0]!,
      });
      expect(undoRes.revertedMergeId).toBe(mergeRes.mergeIds[0]);
      expect(undoRes.splitEntity.id).toBe(sourceId);
      expect(undoRes.splitEntity.canonicalName).toBe("Priya Sharma");
      expect(undoRes.splitEntity.aliases).toContain("P. Sharma");
      expect(undoRes.target.aliases).not.toContain("Priya Sharma");
      expect(undoRes.target.aliases).toContain("my wife");

      const targetAfterUndo = await svc.getEntity(t.principal, targetId);
      expect(targetAfterUndo.memories.map((m) => m.id)).toEqual([m1.memory.id!]);
      const sourceAfterUndo = await svc.getEntity(t.principal, sourceId);
      expect(sourceAfterUndo.memories.map((m) => m.id)).toEqual([m2.memory.id!]);

      // Ad-hoc split of a subset of links/aliases into a new entity
      const m3 = await env.store.put(t.principal, {
        namespace: "work",
        key: "m3",
        text: "Priya contractor alias handled design.",
        source: "msg:3",
      });
      await svc.upsertAndLinkEntities(t.principal, {
        namespace: "work",
        memoryId: m3.memory.id!,
        entities: [{ canonicalName: "Priya", type: "person", aliases: ["Priya Design"] }],
      });

      const adhocSplit = await svc.splitEntity(t.principal, targetId, {
        newCanonicalName: "Priya Designer",
        aliases: ["Priya Design"],
        memoryIds: [m3.memory.id!],
      });
      expect(adhocSplit.splitEntity.canonicalName).toBe("Priya Designer");
      expect(adhocSplit.movedLinksCount).toBe(1);
      expect(adhocSplit.target.aliases).not.toContain("Priya Design");

      const designerDetail = await svc.getEntity(t.principal, adhocSplit.splitEntity.id);
      expect(designerDetail.memories.map((m) => m.id)).toEqual([m3.memory.id!]);
    });
  });

  describe("HTTP entity routes", () => {
    it("serves GET /v1/entities, GET /v1/entities/:id, POST merge & split with scope checks", async () => {
      const t = await newTenant(env.pool);
      const readOnly = await extraKey(env.pool, t, ["read"]);

      const svc = new EntityService({ pool: rlsPool, embedder: env.embedder, useRls: true });
      const m1 = await env.store.put(t.principal, {
        namespace: "api",
        key: "k1",
        text: "Alice Chen works at Anthropic.",
        source: "chat:1",
      });
      const m2 = await env.store.put(t.principal, {
        namespace: "api",
        key: "k2",
        text: "A. Chen lives in Seattle.",
        source: "chat:2",
      });
      const e1 = await svc.upsertAndLinkEntities(t.principal, {
        namespace: "api",
        memoryId: m1.memory.id!,
        entities: [{ canonicalName: "Alice Chen", type: "person" }],
      });
      const e2 = await svc.upsertAndLinkEntities(t.principal, {
        namespace: "api",
        memoryId: m2.memory.id!,
        entities: [{ canonicalName: "A. Chen", type: "person" }],
      });

      const app = Fastify();
      await app.register(createEntitiesRoutes({ pool: env.pool, rlsPool, embedder: env.embedder, enableAuthHook: true }));

      const listRes = await app.inject({
        method: "GET",
        url: "/v1/entities?namespace=api&q=Alice",
        headers: { authorization: `Bearer ${readOnly.key}` },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().items).toHaveLength(1);
      expect(listRes.json().items[0].canonicalName).toBe("Alice Chen");

      const detailRes = await app.inject({
        method: "GET",
        url: `/v1/entities/${e1.entities[0]!.id}`,
        headers: { authorization: `Bearer ${readOnly.key}` },
      });
      expect(detailRes.statusCode).toBe(200);
      expect(detailRes.json().memories).toHaveLength(1);
      expect(detailRes.json().rollingProfile).toContain("Alice Chen");

      // Read-only key cannot merge
      const forbiddenMerge = await app.inject({
        method: "POST",
        url: `/v1/entities/${e1.entities[0]!.id}/merge`,
        headers: { authorization: `Bearer ${readOnly.key}` },
        payload: { sourceEntityId: e2.entities[0]!.id },
      });
      expect(forbiddenMerge.statusCode).toBe(403);

      // Write key merges then splits
      const mergeRes = await app.inject({
        method: "POST",
        url: `/v1/entities/${e1.entities[0]!.id}/merge`,
        headers: { authorization: `Bearer ${t.key}` },
        payload: { sourceEntityId: e2.entities[0]!.id, reason: "alias" },
      });
      expect(mergeRes.statusCode).toBe(200);
      const mergeId = mergeRes.json().mergeIds[0] as string;

      const splitRes = await app.inject({
        method: "POST",
        url: `/v1/entities/${e1.entities[0]!.id}/split`,
        headers: { authorization: `Bearer ${t.key}` },
        payload: { mergeId },
      });
      expect(splitRes.statusCode).toBe(200);
      expect(splitRes.json().splitEntity.canonicalName).toBe("A. Chen");

      const missingRes = await app.inject({
        method: "GET",
        url: `/v1/entities/${randomUUID()}`,
        headers: { authorization: `Bearer ${t.key}` },
      });
      expect(missingRes.statusCode).toBe(404);

      await app.close();
    });
  });
});
