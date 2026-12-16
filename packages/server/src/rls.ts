import type pg from "pg";
import { withTx, type Queryable } from "./db.js";
import { ValidationError } from "./errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RLS_ROLE = "memory_app";

export const CORE_RLS_TABLES = [
  "memories",
  "memory_revisions",
  "idempotency_keys",
  "derived_artifacts",
  "audit_logs",
  "tenant_usage_events",
] as const;

export interface RoleInfo {
  currentUser: string;
  isSuperuser: boolean;
  bypassRls: boolean;
}

export interface TableRlsStatus {
  table: string;
  rowSecurityEnabled: boolean;
  forceRowSecurity: boolean;
}

export function assertValidTenantId(tenantId: string): void {
  if (!UUID_RE.test(tenantId)) {
    throw new ValidationError("invalid tenantId: expected UUID");
  }
}

/** Set transaction-local `app.tenant_id` inside an already-open transaction. */
export async function setTenantContext(client: Queryable, tenantId: string): Promise<void> {
  assertValidTenantId(tenantId);
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
}

/**
 * Execute `fn` in a PostgreSQL transaction with transaction-local `app.tenant_id` set.
 * When executed on a `memory_app` pool (NOBYPASSRLS + FORCE ROW LEVEL SECURITY),
 * PostgreSQL enforces fail-closed tenant isolation at the row level.
 */
export async function withTenantTx<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  assertValidTenantId(tenantId);
  return withTx(pool, async (client) => {
    await setTenantContext(client, tenantId);
    return fn(client);
  });
}

export async function getCurrentTenantSetting(q: Queryable): Promise<string | null> {
  const { rows } = await q.query("SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id");
  return (rows[0]?.tenant_id as string | null) ?? null;
}

export async function getConnectionRoleInfo(q: Queryable): Promise<RoleInfo> {
  const { rows } = await q.query(
    `SELECT current_user AS current_user, r.rolsuper AS is_superuser, r.rolbypassrls AS bypass_rls
     FROM pg_roles r
     WHERE r.rolname = current_user`,
  );
  const row = rows[0];
  if (!row) {
    throw new Error("failed to resolve current database role");
  }
  return {
    currentUser: row.current_user as string,
    isSuperuser: Boolean(row.is_superuser),
    bypassRls: Boolean(row.bypass_rls),
  };
}

export async function getTableRlsStatus(q: Queryable, tables: readonly string[] = CORE_RLS_TABLES): Promise<TableRlsStatus[]> {
  const { rows } = await q.query(
    `SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [tables],
  );
  const byName = new Map<string, TableRlsStatus>(
    rows.map((r) => [
      r.table_name as string,
      {
        table: r.table_name as string,
        rowSecurityEnabled: Boolean(r.rls_enabled),
        forceRowSecurity: Boolean(r.force_rls),
      },
    ]),
  );
  return tables.map(
    (table) => byName.get(table) ?? { table, rowSecurityEnabled: false, forceRowSecurity: false },
  );
}

/**
 * Verify the active connection cannot bypass RLS and that every required table
 * has both ENABLE and FORCE ROW LEVEL SECURITY active.
 */
export async function assertRlsEnforced(
  q: Queryable,
  tables: readonly string[] = CORE_RLS_TABLES,
): Promise<RoleInfo> {
  const role = await getConnectionRoleInfo(q);
  if (role.isSuperuser || role.bypassRls) {
    throw new Error(
      `RLS enforcement check failed: role "${role.currentUser}" has superuser=${role.isSuperuser}, bypassrls=${role.bypassRls}`,
    );
  }
  const statuses = await getTableRlsStatus(q, tables);
  const unguarded = statuses.filter((s) => !s.rowSecurityEnabled || !s.forceRowSecurity);
  if (unguarded.length > 0) {
    throw new Error(
      `RLS enforcement check failed on tables: ${unguarded.map((u) => u.table).join(", ")}`,
    );
  }
  return role;
}

/** Rewrite the username (and optionally password) on a Postgres connection URL for the RLS runtime role. */
export function asRoleUrl(connectionString: string, role = RLS_ROLE, password?: string): string {
  const u = new URL(connectionString);
  u.username = role;
  if (password !== undefined) {
    u.password = password;
  } else {
    u.password = "";
  }
  return u.toString();
}
