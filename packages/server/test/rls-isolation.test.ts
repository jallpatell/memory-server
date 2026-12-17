import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiKey } from "../src/auth.js";
import {
  AuditRecorder,
  KeyRotationService,
  authenticateActiveApiKey,
  setTenantHierarchy,
} from "../src/governance.js";
import { UsageMeter } from "../src/metrics.js";
import {
  CORE_RLS_TABLES,
  asRoleUrl,
  assertRlsEnforced,
  getConnectionRoleInfo,
  getCurrentTenantSetting,
  withTenantTx,
} from "../src/rls.js";
import { makeEnv, newTenant, type TestEnv } from "./helpers.js";

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";

describe("RLS isolation, hierarchy, and key rotation (D1)", () => {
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

  it("runs as non-superuser memory_app with NOBYPASSRLS and FORCE ROW LEVEL SECURITY", async () => {
    const info = await getConnectionRoleInfo(rlsPool);
    expect(info.currentUser).toBe("memory_app");
    expect(info.isSuperuser).toBe(false);
    expect(info.bypassRls).toBe(false);

    const verified = await assertRlsEnforced(rlsPool, CORE_RLS_TABLES);
    expect(verified.currentUser).toBe("memory_app");
  });

  it("fails closed when app.tenant_id is unset or empty", async () => {
    const t = await newTenant(env.pool);
    const memId = randomUUID();
    await env.pool.query(
      `INSERT INTO memories (id, tenant_id, namespace, key, text, source, revision)
       VALUES ($1, $2, 'ns1', 'k1', 'secret tenant fact', 'test', 1)`,
      [memId, t.tenantId],
    );
    await env.pool.query(
      `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
       VALUES ($1, 1, 'secret tenant fact', 'test', '{}'::jsonb, 'test')`,
      [memId],
    );
    await env.pool.query(
      `INSERT INTO derived_artifacts (tenant_id, namespace, memory_id, kind, payload)
       VALUES ($1, 'ns1', $2, 'summary', '{"ok":true}'::jsonb)`,
      [t.tenantId, memId],
    );
    await new AuditRecorder().record(env.pool, {
      tenantId: t.tenantId,
      keyId: t.principal.keyId,
      actor: `key:${t.principal.keyId}`,
      action: "memory.put",
      resourceType: "memory",
      resourceRef: "k1",
      outcome: "success",
    });
    await new UsageMeter().record(env.pool, {
      tenantId: t.tenantId,
      operation: "put",
      tokensIn: 10,
    });

    // Without app.tenant_id set on memory_app connection, all tenant tables yield 0 rows.
    const setting = await getCurrentTenantSetting(rlsPool);
    expect(setting).toBeNull();
    for (const table of CORE_RLS_TABLES) {
      const { rows } = await rlsPool.query(`SELECT count(*)::int AS cnt FROM ${table}`);
      expect(rows[0]?.cnt).toBe(0);
    }

    // With empty string '', still fails closed.
    const client = await rlsPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', '', true)");
      const { rows } = await client.query("SELECT count(*)::int AS cnt FROM memories");
      expect(rows[0]?.cnt).toBe(0);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    // Attempting to insert with unset app.tenant_id fails RLS WITH CHECK.
    await expect(
      rlsPool.query(
        `INSERT INTO memories (tenant_id, namespace, key, text, source, revision)
         VALUES ($1, 'ns1', 'k-unauth', 'should fail', 'test', 1)`,
        [t.tenantId],
      ),
    ).rejects.toThrow();
  });

  it("isolates all tenant tables with zero leaks across randomized fuzz cases", async () => {
    const tenants = [await newTenant(env.pool), await newTenant(env.pool), await newTenant(env.pool)];
    const memIdsByTenant = new Map<string, string[]>();

    for (const [idx, t] of tenants.entries()) {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const id = randomUUID();
        ids.push(id);
        await withTenantTx(rlsPool, t.tenantId, async (c) => {
          await c.query(
            `INSERT INTO memories (id, tenant_id, namespace, key, text, source, revision)
             VALUES ($1, $2, $3, $4, $5, 'fuzz', 1)`,
            [id, t.tenantId, `ns-${i % 2}`, `key-${idx}-${i}`, `secret-${t.tenantId}-${i}`],
          );
          await c.query(
            `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
             VALUES ($1, 1, $2, 'fuzz', '{}'::jsonb, 'fuzz')`,
            [id, `secret-${t.tenantId}-${i}`],
          );
          await c.query(
            `INSERT INTO idempotency_keys (tenant_id, key, request_hash, memory_id, revision)
             VALUES ($1, $2, 'hash', $3, 1)`,
            [t.tenantId, `idem-${idx}-${i}`, id],
          );
          await c.query(
            `INSERT INTO derived_artifacts (tenant_id, namespace, memory_id, kind, payload)
             VALUES ($1, $2, $3, 'entity', '{"v":1}'::jsonb)`,
            [t.tenantId, `ns-${i % 2}`, id],
          );
          await new AuditRecorder().record(c, {
            tenantId: t.tenantId,
            keyId: t.principal.keyId,
            actor: `key:${t.principal.keyId}`,
            action: "fuzz.write",
            resourceType: "memory",
            resourceRef: `key-${idx}-${i}`,
            outcome: "success",
          });
          await new UsageMeter().record(c, {
            tenantId: t.tenantId,
            operation: "fuzz",
            tokensIn: 5 + i,
          });
        });
      }
      memIdsByTenant.set(t.tenantId, ids);
    }

    // Fuzz 30 cross-tenant read/write/delete attempts as memory_app.
    for (let step = 0; step < 30; step++) {
      const actor = tenants[step % tenants.length]!;
      const victim = tenants[(step + 1 + (step % 2)) % tenants.length]!;

      await withTenantTx(rlsPool, actor.tenantId, async (c) => {
        const mems = (await c.query("SELECT tenant_id, text FROM memories")).rows;
        expect(mems.length).toBe(5);
        expect(mems.every((r) => r.tenant_id === actor.tenantId)).toBe(true);
        expect(mems.some((r) => (r.text as string).includes(victim.tenantId))).toBe(false);

        const revs = (
          await c.query(
            `SELECT mr.text FROM memory_revisions mr`,
          )
        ).rows;
        expect(revs.length).toBe(5);
        expect(revs.some((r) => (r.text as string).includes(victim.tenantId))).toBe(false);

        const derived = (await c.query("SELECT tenant_id FROM derived_artifacts")).rows;
        expect(derived.every((r) => r.tenant_id === actor.tenantId)).toBe(true);

        const idems = (await c.query("SELECT tenant_id FROM idempotency_keys")).rows;
        expect(idems.every((r) => r.tenant_id === actor.tenantId)).toBe(true);

        const audits = (await c.query("SELECT tenant_id FROM audit_logs")).rows;
        expect(audits.every((r) => r.tenant_id === actor.tenantId)).toBe(true);

        const usage = (await c.query("SELECT tenant_id FROM tenant_usage_events")).rows;
        expect(usage.every((r) => r.tenant_id === actor.tenantId)).toBe(true);

        // Trying to read victim by explicit tenant_id still returns 0 rows.
        const leakCheck = await c.query("SELECT id FROM memories WHERE tenant_id = $1", [victim.tenantId]);
        expect(leakCheck.rowCount).toBe(0);

        // Trying to UPDATE or DELETE victim's memory ID affects 0 rows.
        const victimMemId = memIdsByTenant.get(victim.tenantId)![0]!;
        const upd = await c.query("UPDATE memories SET text = 'pwned' WHERE id = $1", [victimMemId]);
        expect(upd.rowCount).toBe(0);
        const del = await c.query("DELETE FROM memories WHERE id = $1", [victimMemId]);
        expect(del.rowCount).toBe(0);
      });

      // Trying to INSERT a row claiming victim.tenantId inside actor's tx fails RLS WITH CHECK.
      await expect(
        withTenantTx(rlsPool, actor.tenantId, async (c) => {
          await c.query(
            `INSERT INTO memories (tenant_id, namespace, key, text, source, revision)
             VALUES ($1, 'ns-0', $2, 'forged', 'fuzz', 1)`,
            [victim.tenantId, `forged-${step}`],
          );
        }),
      ).rejects.toThrow();
    }
  });

  it("supports org/project hierarchy and API key rotation with grace & expiry", async () => {
    const t = await newTenant(env.pool);
    const hierarchy = await setTenantHierarchy(env.pool, t.tenantId, {
      orgId: "org_acme",
      projectId: "proj_alpha",
    });
    expect(hierarchy).toEqual({
      tenantId: t.tenantId,
      orgId: "org_acme",
      projectId: "proj_alpha",
    });

    const rotSvc = new KeyRotationService({ pool: rlsPool });

    // 1. Rotate with a 60s grace window: both old and new keys work.
    const rot1 = await rotSvc.rotate(t.principal, { expiresPreviousInSeconds: 60 });
    expect(rot1.key.startsWith("mk_")).toBe(true);
    expect(rot1.keyVersion).toBe(2);
    expect(rot1.rotatedFromId).toBe(t.principal.keyId);

    const oldAuth = await authenticateActiveApiKey(rlsPool, `Bearer ${t.key}`);
    expect(oldAuth.keyVersion).toBe(1);
    expect(oldAuth.orgId).toBe("org_acme");
    expect(oldAuth.projectId).toBe("proj_alpha");

    const newAuth = await authenticateActiveApiKey(rlsPool, `Bearer ${rot1.key}`);
    expect(newAuth.keyVersion).toBe(2);

    // 2. Rotate with immediate revocation (expiresPreviousInSeconds: 0): previous key stops working immediately.
    const rot2 = await rotSvc.rotate(
      { ...t.principal, keyId: rot1.keyId },
      { expiresPreviousInSeconds: 0 },
    );
    expect(rot2.keyVersion).toBe(3);
    expect(rot2.rotatedFromId).toBe(rot1.keyId);

    await expect(authenticateActiveApiKey(rlsPool, `Bearer ${rot1.key}`)).rejects.toThrow(/invalid, expired, or revoked/);
    const auth3 = await authenticateActiveApiKey(rlsPool, `Bearer ${rot2.key}`);
    expect(auth3.keyVersion).toBe(3);

    // 3. Expired key via expires_at in the past is also rejected.
    const extra = await createApiKey(env.pool, { tenant: t.name, name: "expiring" });
    await env.pool.query("UPDATE api_keys SET expires_at = now() - interval '10 seconds' WHERE id = $1", [extra.keyId]);
    await expect(authenticateActiveApiKey(rlsPool, `Bearer ${extra.key}`)).rejects.toThrow(/invalid, expired, or revoked/);
  });
});
