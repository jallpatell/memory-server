import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "../src/errors.js";
import {
  AuditRecorder,
  ExportService,
  ForgetService,
  KeyRotationService,
  type QueryCacheInvalidator,
} from "../src/governance.js";
import { asRoleUrl } from "../src/rls.js";
import { createGovernanceRoutes } from "../src/routes/governance.js";
import { extraKey, makeEnv, newTenant, silent, type TestEnv } from "./helpers.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";

class InMemoryTestCache implements QueryCacheInvalidator {
  entries = new Map<string, { tenantId: string; namespace: string; keys: string[]; text: string }>();

  invalidate(scope: { tenantId: string; namespace?: string; keys?: string[] }): number {
    let cleared = 0;
    for (const [cacheKey, val] of this.entries) {
      if (val.tenantId !== scope.tenantId) continue;
      if (scope.namespace && val.namespace !== scope.namespace) continue;
      if (scope.keys && scope.keys.length > 0 && !val.keys.some((k) => scope.keys!.includes(k))) continue;
      this.entries.delete(cacheKey);
      cleared += 1;
    }
    return cleared;
  }

  countResidue(scope: { tenantId: string; namespace?: string; keys?: string[]; needleText?: string }): number {
    let count = 0;
    for (const val of this.entries.values()) {
      if (val.tenantId !== scope.tenantId) continue;
      if (scope.namespace && val.namespace === scope.namespace) count += 1;
      else if (scope.keys?.some((k) => val.keys.includes(k))) count += 1;
      else if (scope.needleText && val.text.toLowerCase().includes(scope.needleText.toLowerCase())) count += 1;
    }
    return count;
  }
}

describe("Governance: complete deletion (C1), export & immutable audit (C2), key rotation (D1)", () => {
  let env: TestEnv;
  let rlsPool: pg.Pool;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let cache: InMemoryTestCache;
  let forgetService: ForgetService;

  beforeAll(async () => {
    env = makeEnv();
    rlsPool = new pg.Pool({ connectionString: asRoleUrl(TEST_DB_URL, "memory_app"), max: 5 });
    cache = new InMemoryTestCache();
    const audit = new AuditRecorder();
    forgetService = new ForgetService({ pool: rlsPool, audit, cache, useRls: true });
    const exportService = new ExportService({ pool: rlsPool, audit, useRls: true });
    const keyRotationService = new KeyRotationService({ pool: rlsPool, audit });

    const app = Fastify({ loggerInstance: silent });
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof AppError) {
        return reply.status(err.status).send({
          error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
        });
      }
      return reply.status(500).send({ error: { code: "internal_error", message: (err as Error).message } });
    });

    await app.register(
      createGovernanceRoutes({
        pool: env.pool,
        rlsPool,
        audit,
        forgetService,
        exportService,
        keyRotationService,
        enableAuthHook: true,
        registerMetrics: false,
      }),
    );

    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === "string") throw new Error("no server address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp();
    await rlsPool.end();
    await env.close();
  });

  async function seedMemory(
    tenantId: string,
    opts: { namespace: string; key: string; text: string; userId?: string; withDerived?: boolean; withIdem?: boolean; withJob?: boolean },
  ): Promise<string> {
    const id = randomUUID();
    await env.pool.query(
      `INSERT INTO memories (id, tenant_id, namespace, key, text, source, metadata, revision, user_id)
       VALUES ($1, $2, $3, $4, $5, 'test-seed', '{}'::jsonb, 2, $6)`,
      [id, tenantId, opts.namespace, opts.key, opts.text, opts.userId ?? null],
    );
    await env.pool.query(
      `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
       VALUES ($1, 1, $2, 'test-seed', '{}'::jsonb, 'seed'),
              ($1, 2, $3, 'test-seed', '{}'::jsonb, 'seed')`,
      [id, `${opts.text} (v1)`, opts.text],
    );
    if (opts.withDerived) {
      await env.pool.query(
        `INSERT INTO derived_artifacts (tenant_id, namespace, memory_id, kind, payload)
         VALUES ($1, $2, $3, 'summary', $4::jsonb)`,
        [tenantId, opts.namespace, id, JSON.stringify({ summary: opts.text })],
      );
    }
    if (opts.withIdem) {
      await env.pool.query(
        `INSERT INTO idempotency_keys (tenant_id, key, request_hash, memory_id, revision)
         VALUES ($1, $2, 'reqhash', $3, 2)`,
        [tenantId, `idem-${id}`, id],
      );
    }
    if (opts.withJob) {
      await env.pool.query(
        `INSERT INTO jobs (queue, payload, dedupe_key)
         VALUES ('embed', $1::jsonb, $2)`,
        [JSON.stringify({ memoryId: id, text: opts.text }), `embed:${id}`],
      );
    }
    cache.entries.set(`${tenantId}:${opts.namespace}:${opts.key}`, {
      tenantId,
      namespace: opts.namespace,
      keys: [opts.key],
      text: opts.text,
    });
    return id;
  }

  it("supports dryRun preview and complete deletion by key, userId, query, and namespace with zero residue", async () => {
    const t = await newTenant(env.pool);
    const sushiId = await seedMemory(t.tenantId, {
      namespace: "profile",
      key: "food-sushi",
      text: "User loves spicy salmon sushi in Seattle.",
      userId: "user-alice",
      withDerived: true,
      withIdem: true,
      withJob: true,
    });
    const teaId = await seedMemory(t.tenantId, {
      namespace: "profile",
      key: "drink-tea",
      text: "User prefers roasted oolong tea.",
      userId: "user-alice",
      withDerived: true,
    });
    const bobId = await seedMemory(t.tenantId, {
      namespace: "profile",
      key: "bob-note",
      text: "Bob lives in Austin.",
      userId: "user-bob",
      withDerived: true,
    });

    // 1. dryRun preview does not delete anything
    const dryRes = await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ namespace: "profile", key: "food-sushi", dryRun: true }),
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as { deletedCount: number; keys: string[]; dryRun: boolean; derivedCleaned: number };
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.deletedCount).toBe(1);
    expect(dryBody.keys).toEqual(["food-sushi"]);
    expect(dryBody.derivedCleaned).toBe(1);

    // Memory still exists after dryRun
    const stillThere = await env.pool.query("SELECT id FROM memories WHERE id = $1", [sushiId]);
    expect(stillThere.rowCount).toBe(1);

    // 2. Delete by (namespace, key)
    const delKeyRes = await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ namespace: "profile", key: "food-sushi" }),
    });
    expect(delKeyRes.status).toBe(200);
    const delKeyBody = (await delKeyRes.json()) as { deletedCount: number; keys: string[]; derivedCleaned: number; dryRun: boolean };
    expect(delKeyBody.dryRun).toBe(false);
    expect(delKeyBody.deletedCount).toBe(1);
    expect(delKeyBody.keys).toEqual(["food-sushi"]);
    expect(delKeyBody.derivedCleaned).toBe(1);

    const sushiScan = await forgetService.scanResidue(env.pool, t.tenantId, {
      memoryIds: [sushiId],
      keys: ["food-sushi"],
      needleText: "spicy salmon sushi",
    });
    expect(sushiScan.clean).toBe(true);
    expect(Object.values(sushiScan.residue).every((v) => v === 0)).toBe(true);

    // 3. Delete by query ("oolong")
    const delQueryRes = await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ namespace: "profile", query: "oolong" }),
    });
    expect(delQueryRes.status).toBe(200);
    const delQueryBody = (await delQueryRes.json()) as { deletedCount: number; keys: string[] };
    expect(delQueryBody.deletedCount).toBe(1);
    expect(delQueryBody.keys).toEqual(["drink-tea"]);

    const teaScan = await forgetService.scanResidue(env.pool, t.tenantId, {
      memoryIds: [teaId],
      keys: ["drink-tea"],
      needleText: "oolong",
    });
    expect(teaScan.clean).toBe(true);

    // Bob's memory was untouched
    const bobCheck = await env.pool.query("SELECT id FROM memories WHERE id = $1", [bobId]);
    expect(bobCheck.rowCount).toBe(1);

    // 4. Delete by userId
    const delUserRes = await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ userId: "user-bob" }),
    });
    expect(delUserRes.status).toBe(200);
    const delUserBody = (await delUserRes.json()) as { deletedCount: number; keys: string[] };
    expect(delUserBody.deletedCount).toBe(1);
    expect(delUserBody.keys).toEqual(["bob-note"]);

    const nsScan = await forgetService.scanResidue(env.pool, t.tenantId, {
      namespace: "profile",
      memoryIds: [sushiId, teaId, bobId],
      needleText: "Austin",
    });
    expect(nsScan.clean).toBe(true);
  });

  it("exports complete namespace/user data and enforces immutable opaque audit logs", async () => {
    const t = await newTenant(env.pool);
    const ro = await extraKey(env.pool, t, ["read"]);

    await seedMemory(t.tenantId, {
      namespace: "work",
      key: "project-x",
      text: "Project X launches in Q3 with strict PII controls.",
      userId: "u-99",
      withDerived: true,
    });

    // Read-only key cannot call forget or rotate
    const forbiddenForget = await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${ro.key}`, "content-type": "application/json" },
      body: JSON.stringify({ namespace: "work" }),
    });
    expect(forbiddenForget.status).toBe(403);

    // Read-only key CAN export
    const exportRes = await fetch(`${baseUrl}/v1/export?namespace=work&userId=u-99`, {
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as {
      tenantId: string;
      memories: Array<{ key: string; text: string }>;
      revisions: Array<{ revision: number }>;
      derivedArtifacts: Array<{ kind: string }>;
      auditSummary: { totalEvents: number; byAction: Record<string, number> };
    };
    expect(exported.tenantId).toBe(t.tenantId);
    expect(exported.memories).toHaveLength(1);
    expect(exported.memories[0]!.key).toBe("project-x");
    expect(exported.revisions).toHaveLength(2);
    expect(exported.derivedArtifacts).toHaveLength(1);
    expect(exported.auditSummary.totalEvents).toBeGreaterThanOrEqual(1);
    expect(exported.auditSummary.byAction["memory.export"]).toBe(1);

    const exportNoAuditRes = await fetch(`${baseUrl}/v1/export?namespace=work&userId=u-99&includeAudit=false`, {
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(exportNoAuditRes.status).toBe(200);
    const exportedNoAudit = (await exportNoAuditRes.json()) as { auditSummary?: unknown };
    expect(exportedNoAudit.auditSummary).toBeUndefined();

    // Audit query supports filtering and pagination, and stores opaque refs only
    await fetch(`${baseUrl}/v1/forget`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ namespace: "work" }),
    });

    const auditRes = await fetch(`${baseUrl}/v1/audit?limit=1`, {
      headers: { authorization: `Bearer ${ro.key}` },
    });
    expect(auditRes.status).toBe(200);
    const auditPage1 = (await auditRes.json()) as {
      items: Array<{ id: string; action: string; resourceRef: string; metadata: Record<string, unknown> }>;
      nextCursor: string | null;
    };
    expect(auditPage1.items).toHaveLength(1);
    expect(auditPage1.items[0]!.resourceRef).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(auditPage1)).not.toContain("Project X");
    expect(JSON.stringify(auditPage1)).not.toContain("u-99");
    expect(auditPage1.nextCursor).not.toBeNull();

    const auditPage2Res = await fetch(`${baseUrl}/v1/audit?limit=10&after=${auditPage1.nextCursor}`, {
      headers: { authorization: `Bearer ${ro.key}` },
    });
    const auditPage2 = (await auditPage2Res.json()) as { items: Array<{ action: string }> };
    expect(auditPage2.items.some((i) => i.action === "memory.export")).toBe(true);

    // Immutability trigger blocks UPDATE and DELETE even as postgres superuser
    await expect(
      env.pool.query("UPDATE audit_logs SET outcome = 'tampered' WHERE tenant_id = $1", [t.tenantId]),
    ).rejects.toThrow(/immutable/);
    await expect(
      env.pool.query("DELETE FROM audit_logs WHERE tenant_id = $1", [t.tenantId]),
    ).rejects.toThrow(/immutable/);
  });

  it("rotates API keys over HTTP", async () => {
    const t = await newTenant(env.pool);
    const rotRes = await fetch(`${baseUrl}/v1/keys/rotate`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.key}`, "content-type": "application/json" },
      body: JSON.stringify({ expiresPreviousInSeconds: 0 }),
    });
    expect(rotRes.status).toBe(200);
    const rotBody = (await rotRes.json()) as {
      key: string;
      keyVersion: number;
      rotatedFromId: string;
    };
    expect(rotBody.key.startsWith("mk_")).toBe(true);
    expect(rotBody.keyVersion).toBe(2);
    expect(rotBody.rotatedFromId).toBe(t.principal.keyId);
  });
});
