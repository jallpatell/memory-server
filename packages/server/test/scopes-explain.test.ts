import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForbiddenError } from "../src/errors.js";
import { ExplainService } from "../src/explain.js";
import { asRoleUrl, assertRlsEnforced, withTenantTx } from "../src/rls.js";
import { createExplainRoutes } from "../src/routes/explain.js";
import {
  ScopeAuthorizer,
  type ScopeActor,
  type ScopePermission,
  type ScopeType,
} from "../src/scopes.js";
import { extraKey, makeEnv, newTenant, processEmbedJobs, type TestEnv } from "./helpers.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";

describe("B6 Scopes & ACLs + B7 Explain & Why-Not", () => {
  let env: TestEnv;
  let rlsPool: pg.Pool;

  beforeAll(async () => {
    env = makeEnv();
    rlsPool = new pg.Pool({ connectionString: asRoleUrl(TEST_DB_URL, "memory_app"), max: 5 });
    await assertRlsEnforced(rlsPool, ["memories", "scope_grants"]);
  });

  afterAll(async () => {
    await rlsPool.end();
    await env.close();
  });

  describe("ScopeAuthorizer (B6)", () => {
    it("grants, lists, updates, checks permission hierarchy, and revokes across all 5 scope types", async () => {
      const t = await newTenant(env.pool);
      const authz = new ScopeAuthorizer({ pool: rlsPool, useRls: true });
      const scopeTypes: ScopeType[] = ["user", "session", "agent", "org", "shared"];

      const createdIds: string[] = [];
      for (const [idx, st] of scopeTypes.entries()) {
        const perm: ScopePermission = idx === 0 ? "read" : idx === 1 ? "write" : "admin";
        const g = await authz.grantScope(t.principal, {
          subjectType: "user",
          subjectId: "alice",
          scopeType: st,
          scopeId: `${st}-1`,
          permission: perm,
        });
        createdIds.push(g.id);
        expect(g.tenantId).toBe(t.tenantId);
        expect(g.permission).toBe(perm);
      }

      const listed = await authz.listGrants(t.principal, { subjectType: "user", subjectId: "alice" });
      expect(listed.length).toBe(5);

      const aliceActor: ScopeActor = {
        tenantId: t.tenantId,
        keyId: t.principal.keyId,
        scopes: t.principal.scopes,
        userId: "alice",
      };

      // Permission hierarchy: read-only on user-1 allows read, denies write & admin.
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "user", scopeId: "user-1" }, "read"),
      ).resolves.toMatchObject({ permission: "read" });
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "user", scopeId: "user-1" }, "write"),
      ).rejects.toThrow(ForbiddenError);

      // write on session-1 allows read & write, denies admin.
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "session", scopeId: "session-1" }, "read"),
      ).resolves.toMatchObject({ permission: "write" });
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "session", scopeId: "session-1" }, "admin"),
      ).rejects.toThrow(ForbiddenError);

      // admin on agent-1/org-1/shared-1 satisfies read, write, and admin.
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "agent", scopeId: "agent-1" }, "admin"),
      ).resolves.toMatchObject({ permission: "admin" });

      // Upsert upgrades user-1 to write.
      const upgraded = await authz.grantScope(t.principal, {
        subjectType: "user",
        subjectId: "alice",
        scopeType: "user",
        scopeId: "user-1",
        permission: "write",
      });
      expect(upgraded.permission).toBe("write");
      await expect(
        authz.assertCanAccessScope(aliceActor, { scopeType: "user", scopeId: "user-1" }, "write"),
      ).resolves.toMatchObject({ permission: "write" });

      // Unrelated actor bob has zero access.
      const bobActor: ScopeActor = {
        tenantId: t.tenantId,
        userId: "bob",
      };
      for (const st of scopeTypes) {
        await expect(
          authz.assertCanAccessScope(bobActor, { scopeType: st, scopeId: `${st}-1` }, "read"),
        ).rejects.toThrow(ForbiddenError);
      }

      // Revoke by ID and by target.
      expect(await authz.revokeScope(t.principal, createdIds[0]!)).toBe(true);
      expect(await authz.revokeScope(t.principal, createdIds[0]!)).toBe(false);
      expect(
        await authz.revokeScope(t.principal, {
          subjectType: "user",
          subjectId: "alice",
          scopeType: "session",
          scopeId: "session-1",
        }),
      ).toBe(true);
      const afterRevoke = await authz.listGrants(t.principal);
      expect(afterRevoke.length).toBe(3);
    });

    it("fuzz-tests buildScopeSqlFilter across tenants, users, sessions, agents, orgs, and shared scopes with zero leaks", async () => {
      const t1 = await newTenant(env.pool);
      const t2 = await newTenant(env.pool);
      const authz = new ScopeAuthorizer({ pool: rlsPool, useRls: true });

      const actors: Array<{ name: string; actor: ScopeActor; allowedKeys: Set<string> }> = [
        {
          name: "alice",
          actor: { tenantId: t1.tenantId, userId: "alice", orgId: "org-eng" },
          allowedKeys: new Set(["mem-alice", "mem-org-eng", "mem-shared-kb", "mem-unscoped"]),
        },
        {
          name: "bob",
          actor: { tenantId: t1.tenantId, userId: "bob", sessionId: "sess-b", agentId: "agent-b" },
          allowedKeys: new Set(["mem-bob-sess", "mem-agent-b", "mem-shared-kb", "mem-unscoped"]),
        },
        {
          name: "charlie-no-grants",
          actor: { tenantId: t1.tenantId, userId: "charlie" },
          allowedKeys: new Set(["mem-unscoped"]),
        },
      ];

      // Seed grants for alice & bob in t1 (none for charlie, and none shared with t2).
      await authz.grantScope(t1.principal, {
        subjectType: "user",
        subjectId: "alice",
        scopeType: "user",
        scopeId: "alice",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "org",
        subjectId: "org-eng",
        scopeType: "org",
        scopeId: "org-eng",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "user",
        subjectId: "alice",
        scopeType: "shared",
        scopeId: "team-kb",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "user",
        subjectId: "bob",
        scopeType: "shared",
        scopeId: "team-kb",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "user",
        subjectId: "bob",
        scopeType: "user",
        scopeId: "bob",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "session",
        subjectId: "sess-b",
        scopeType: "session",
        scopeId: "sess-b",
        permission: "read",
      });
      await authz.grantScope(t1.principal, {
        subjectType: "agent",
        subjectId: "agent-b",
        scopeType: "agent",
        scopeId: "agent-b",
        permission: "read",
      });

      // Seed memories in t1 across all scope dimensions + intersection trap (user=alice + agent=agent-b).
      const ns = "acl-fuzz";
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-alice",
        text: "Alice private note",
        source: "test",
        userId: "alice",
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-bob-sess",
        text: "Bob session note",
        source: "test",
        userId: "bob",
        sessionId: "sess-b",
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-agent-b",
        text: "Agent B note",
        source: "test",
        agentId: "agent-b",
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-alice-on-agent-b",
        text: "Alice private on agent-b (bob must NOT see!)",
        source: "test",
        userId: "alice",
        agentId: "agent-b",
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-org-eng",
        text: "Org engineering doc",
        source: "test",
        metadata: { orgId: "org-eng" },
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-shared-kb",
        text: "Shared team KB",
        source: "test",
        metadata: { sharedScope: "team-kb" },
      });
      await env.store.put(t1.principal, {
        namespace: ns,
        key: "mem-unscoped",
        text: "Unscoped tenant fact",
        source: "test",
      });
      // Seed a memory in t2 with identical keys/userId to test RLS cross-tenant isolation.
      await env.store.put(t2.principal, {
        namespace: ns,
        key: "mem-t2-secret",
        text: "Tenant 2 secret",
        source: "test",
        userId: "alice",
      });

      // Deterministic pseudo-random fuzz loop across actors and allowUnscoped flags (60 trials).
      for (let i = 0; i < 60; i++) {
        const entry = actors[i % actors.length]!;
        const allowUnscoped = i % 2 === 0;
        const filter = authz.buildScopeSqlFilter(entry.actor, {
          alias: "m",
          startParamIndex: 3,
          allowUnscoped,
        });

        const rows = await withTenantTx(rlsPool, t1.tenantId, async (c) => {
          const res = await c.query<{ key: string; tenant_id: string }>(
            `SELECT m.key, m.tenant_id
               FROM memories m
              WHERE m.tenant_id = $1 AND m.namespace = $2
                ${filter.sql}`,
            [t1.tenantId, ns, ...filter.params],
          );
          return res.rows;
        });

        const returnedKeys = new Set(rows.map((r) => r.key));
        expect(rows.every((r) => r.tenant_id === t1.tenantId)).toBe(true);
        expect(returnedKeys.has("mem-t2-secret")).toBe(false);
        expect(returnedKeys.has("mem-alice-on-agent-b")).toBe(false);

        const expected = new Set(
          [...entry.allowedKeys].filter((k) => allowUnscoped || k !== "mem-unscoped"),
        );
        expect(returnedKeys).toEqual(expected);
      }

      // RLS on scope_grants blocks t2 from seeing t1's grants.
      const t2Grants = await authz.listGrants(t2.principal);
      expect(t2Grants).toEqual([]);
    });
  });

  describe("ExplainService (B7)", () => {
    it("formats structured per-signal score/rank breakdown", async () => {
      const explain = new ExplainService({ embedder: env.embedder, useRls: true });
      const t = await newTenant(env.pool);
      const ns = "explain-fmt";

      await env.store.put(t.principal, {
        namespace: ns,
        key: "k1",
        text: "Alice works at Acme Robotics in Seattle",
        source: "chat:1",
        category: "work",
      });
      await processEmbedJobs(env);

      const searchRes = await env.store.search(t.principal, {
        namespace: ns,
        query: "Where does Alice work in Seattle?",
        explain: true,
      });
      expect(searchRes.hits.length).toBe(1);

      const formatted = explain.formatSearchExplain(
        {
          hits: searchRes.hits,
          confidence: searchRes.confidence,
          abstained: searchRes.abstained,
        },
        { rewrittenQuery: "Where does Alice work in Seattle?" },
      );

      expect(formatted.abstained).toBe(false);
      expect(formatted.rewrittenQuery).toBe("Where does Alice work in Seattle?");
      expect(formatted.hits[0]!.rank).toBe(1);
      expect(formatted.hits[0]!.key).toBe("k1");
      expect(formatted.hits[0]!.signals.bm25).toBeGreaterThan(0);
      expect(formatted.hits[0]!.signalContributions.bm25).toBeGreaterThan(0);
      expect(formatted.hits[0]!.whyIncluded).toContain("Matched via");
    });

    it("diagnoses all whyNot reasons accurately with signal scores", async () => {
      const t = await newTenant(env.pool);
      const authz = new ScopeAuthorizer({ pool: rlsPool, useRls: true });
      const explain = new ExplainService({ embedder: env.embedder, scopeAuthorizer: authz, useRls: true });
      const ns = "why-not-ns";

      // 1. Active matching memory (included)
      await env.store.put(t.principal, {
        namespace: ns,
        key: "active-fact",
        text: "Alice enjoys drinking ceremonial matcha tea every morning",
        source: "chat:1",
      });

      // 2. Expired memory
      await env.store.put(t.principal, {
        namespace: ns,
        key: "expired-fact",
        text: "Alice enjoys drinking green tea every morning",
        source: "chat:2",
        ttlSeconds: 1,
      });

      // 3. Quarantined memory
      await env.store.put(t.principal, {
        namespace: ns,
        key: "quarantined-fact",
        text: "Alice enjoys drinking oolong tea every morning",
        source: "web:untrusted",
        trustLevel: "quarantined",
      });

      // 4. Superseded memory chain
      await env.store.put(t.principal, {
        namespace: ns,
        key: "old-city",
        text: "Alice lives in Boston and drinks matcha tea",
        source: "chat:3",
        validFrom: "2023-01-01T00:00:00Z",
      });
      await env.store.put(t.principal, {
        namespace: ns,
        key: "new-city",
        text: "Alice lives in Seattle now",
        source: "chat:4",
        validFrom: "2025-06-01T00:00:00Z",
        supersedesKey: "old-city",
      });

      // 5. Scope-restricted memory
      await env.store.put(t.principal, {
        namespace: ns,
        key: "scoped-fact",
        text: "Alice secret matcha recipe",
        source: "chat:5",
        userId: "alice-only",
      });

      // 6. Extra matching memories to push low-rank one out_of_top_k
      await env.store.put(t.principal, {
        namespace: ns,
        key: "strong-match-1",
        text: "Matcha tea ceremony guide for Alice every morning",
        source: "chat:6",
      });
      await env.store.put(t.principal, {
        namespace: ns,
        key: "weak-match",
        text: "Alice occasionally drinks tea",
        source: "chat:7",
      });

      await processEmbedJobs(env);

      // Force expired-fact to be expired in the past deterministically.
      await env.pool.query(
        `UPDATE memories SET expires_at = now() - interval '10 minutes' WHERE tenant_id = $1 AND key = 'expired-fact'`,
        [t.tenantId],
      );

      // A. not_found
      const rNotFound = await explain.whyNot(rlsPool, t.principal, "matcha tea", "missing-key", ns);
      expect(rNotFound.found).toBe(false);
      expect(rNotFound.reason).toBe("not_found");
      expect(rNotFound.signals).toBeNull();

      // B. scope_denied
      const rScope = await explain.whyNot(rlsPool, t.principal, "matcha recipe", "scoped-fact", ns, {
        actor: { tenantId: t.tenantId, userId: "bob" },
      });
      expect(rScope.found).toBe(true);
      expect(rScope.reason).toBe("scope_denied");
      expect(rScope.signals).not.toBeNull();

      // C. expired
      const rExpired = await explain.whyNot(rlsPool, t.principal, "green tea", "expired-fact", ns);
      expect(rExpired.reason).toBe("expired");
      expect(rExpired.signals!.bm25).toBeGreaterThan(0);

      // D. quarantined
      const rQuarantined = await explain.whyNot(rlsPool, t.principal, "oolong tea", "quarantined-fact", ns);
      expect(rQuarantined.reason).toBe("quarantined");

      // E. superseded
      const rSuperseded = await explain.whyNot(rlsPool, t.principal, "Where does Alice live?", "old-city", ns);
      expect(rSuperseded.reason).toBe("superseded");
      expect(rSuperseded.supersededById).toBeTruthy();

      // F. below_min_similarity
      const rMinSim = await explain.whyNot(rlsPool, t.principal, "ceremonial matcha tea", "active-fact", ns, {
        minSimilarity: 0.9999,
      });
      expect(rMinSim.reason).toBe("below_min_similarity");

      // G. below_abstention
      const rAbstain = await explain.whyNot(
        rlsPool,
        t.principal,
        "quantum entanglement astrophysics",
        "active-fact",
        ns,
        { abstentionThreshold: 0.5 },
      );
      expect(rAbstain.reason).toBe("below_abstention");

      // H. out_of_top_k
      const rTopK = await explain.whyNot(rlsPool, t.principal, "ceremonial matcha tea", "weak-match", ns, {
        limit: 1,
      });
      expect(rTopK.reason).toBe("out_of_top_k");
      expect(rTopK.rank).toBeGreaterThan(1);

      // I. included
      const rIncluded = await explain.whyNot(rlsPool, t.principal, "ceremonial matcha tea", "active-fact", ns, {
        limit: 5,
      });
      expect(rIncluded.included).toBe(true);
      expect(rIncluded.reason).toBe("included");
      expect(rIncluded.rank).toBeLessThanOrEqual(5);
    });
  });

  describe("Explain & Scope HTTP Routes", () => {
    it("exposes /v1/scopes/grants and /v1/search/why-not with scope and tenant enforcement", async () => {
      const t1 = await newTenant(env.pool);
      const t1Read = await extraKey(env.pool, t1, ["read"]);
      const t2 = await newTenant(env.pool);

      await env.store.put(t1.principal, {
        namespace: "route-ns",
        key: "r1",
        text: "Alice works on the billing service",
        source: "chat:1",
        trustLevel: "quarantined",
      });
      await processEmbedJobs(env);

      const app = Fastify();
      await app.register(
        createExplainRoutes({
          pool: env.pool,
          rlsPool,
          embedder: env.embedder,
          enableAuthHook: true,
        }),
      );

      // Read-only key cannot POST or DELETE grants
      const forbiddenGrant = await app.inject({
        method: "POST",
        url: "/v1/scopes/grants",
        headers: { authorization: `Bearer ${t1Read.key}` },
        payload: {
          subjectType: "user",
          subjectId: "alice",
          scopeType: "org",
          scopeId: "acme",
          permission: "read",
        },
      });
      expect(forbiddenGrant.statusCode).toBe(403);

      // Write key creates grant
      const createRes = await app.inject({
        method: "POST",
        url: "/v1/scopes/grants",
        headers: { authorization: `Bearer ${t1.key}` },
        payload: {
          subjectType: "user",
          subjectId: "alice",
          scopeType: "org",
          scopeId: "acme",
          permission: "write",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<{ grant: { id: string; permission: string } }>().grant;
      expect(created.permission).toBe("write");

      // List grants for t1 vs t2 (zero cross-tenant visibility)
      const listT1 = await app.inject({
        method: "GET",
        url: "/v1/scopes/grants?scopeType=org",
        headers: { authorization: `Bearer ${t1Read.key}` },
      });
      expect(listT1.statusCode).toBe(200);
      expect(listT1.json<{ grants: unknown[] }>().grants.length).toBe(1);

      const listT2 = await app.inject({
        method: "GET",
        url: "/v1/scopes/grants",
        headers: { authorization: `Bearer ${t2.key}` },
      });
      expect(listT2.statusCode).toBe(200);
      expect(listT2.json<{ grants: unknown[] }>().grants.length).toBe(0);

      // Why-not endpoint
      const whyNotRes = await app.inject({
        method: "POST",
        url: "/v1/search/why-not",
        headers: { authorization: `Bearer ${t1Read.key}` },
        payload: {
          namespace: "route-ns",
          query: "billing service",
          memoryKey: "r1",
        },
      });
      expect(whyNotRes.statusCode).toBe(200);
      expect(whyNotRes.json<{ reason: string }>().reason).toBe("quarantined");

      // Tenant 2 cannot see Tenant 1's memory via why-not
      const whyNotCross = await app.inject({
        method: "POST",
        url: "/v1/search/why-not",
        headers: { authorization: `Bearer ${t2.key}` },
        payload: {
          namespace: "route-ns",
          query: "billing service",
          memoryKey: "r1",
        },
      });
      expect(whyNotCross.statusCode).toBe(200);
      expect(whyNotCross.json<{ reason: string }>().reason).toBe("not_found");

      // Tenant 2 cannot delete Tenant 1's grant
      const delCross = await app.inject({
        method: "DELETE",
        url: `/v1/scopes/grants/${created.id}`,
        headers: { authorization: `Bearer ${t2.key}` },
      });
      expect(delCross.statusCode).toBe(404);

      // Invalid UUID returns 400
      const delBad = await app.inject({
        method: "DELETE",
        url: "/v1/scopes/grants/not-a-uuid",
        headers: { authorization: `Bearer ${t1.key}` },
      });
      expect(delBad.statusCode).toBe(400);

      // Tenant 1 deletes own grant
      const delOk = await app.inject({
        method: "DELETE",
        url: `/v1/scopes/grants/${created.id}`,
        headers: { authorization: `Bearer ${t1.key}` },
      });
      expect(delOk.statusCode).toBe(200);
      expect(delOk.json<{ deleted: boolean }>().deleted).toBe(true);

      await app.close();
    });
  });
});
