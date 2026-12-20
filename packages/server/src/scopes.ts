import type pg from "pg";
import { z } from "zod";
import { requireScope, type Principal } from "./auth.js";
import type { Queryable } from "./db.js";
import { ForbiddenError, ValidationError } from "./errors.js";
import { withTenantTx } from "./rls.js";
import { parseWith } from "./schemas.js";

export const SCOPE_TYPES = ["user", "session", "agent", "org", "shared"] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

export const SCOPE_PERMISSIONS = ["read", "write", "admin"] as const;
export type ScopePermission = (typeof SCOPE_PERMISSIONS)[number];

const PERMISSION_RANK: Record<ScopePermission, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

export function permissionSatisfies(granted: ScopePermission, required: ScopePermission): boolean {
  return PERMISSION_RANK[granted] >= PERMISSION_RANK[required];
}

export function allowedPermissionsFor(required: ScopePermission): ScopePermission[] {
  return SCOPE_PERMISSIONS.filter((p) => permissionSatisfies(p, required));
}

export const scopeTypeSchema = z.enum(SCOPE_TYPES);
export const scopePermissionSchema = z.enum(SCOPE_PERMISSIONS);

export const grantScopeSchema = z
  .object({
    subjectType: z.string().trim().min(1).max(64),
    subjectId: z.string().trim().min(1).max(256),
    scopeType: scopeTypeSchema,
    scopeId: z.string().trim().min(1).max(256),
    permission: scopePermissionSchema,
    grantedBy: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type GrantScopeInput = z.infer<typeof grantScopeSchema>;

export const listGrantsSchema = z
  .object({
    subjectType: z.string().trim().min(1).max(64).optional(),
    subjectId: z.string().trim().min(1).max(256).optional(),
    scopeType: scopeTypeSchema.optional(),
    scopeId: z.string().trim().min(1).max(256).optional(),
    permission: scopePermissionSchema.optional(),
  })
  .strict();
export type ListGrantsFilter = z.infer<typeof listGrantsSchema>;

export const revokeScopeByTargetSchema = z
  .object({
    subjectType: z.string().trim().min(1).max(64),
    subjectId: z.string().trim().min(1).max(256),
    scopeType: scopeTypeSchema,
    scopeId: z.string().trim().min(1).max(256),
  })
  .strict();

export interface ScopeSubject {
  subjectType: string;
  subjectId: string;
}

export interface ScopeTarget {
  scopeType: ScopeType;
  scopeId: string;
}

export interface ScopeActor {
  tenantId: string;
  keyId?: string;
  keyName?: string;
  scopes?: Principal["scopes"];
  userId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  orgId?: string | null;
  subjectType?: string;
  subjectId?: string;
  extraSubjects?: readonly ScopeSubject[];
}

export interface ScopeGrant {
  id: string;
  tenantId: string;
  subjectType: string;
  subjectId: string;
  scopeType: ScopeType;
  scopeId: string;
  permission: ScopePermission;
  grantedBy: string;
  createdAt: string;
}

export interface BuildScopeFilterOptions {
  alias?: string;
  startParamIndex?: number;
  requiredPermission?: ScopePermission;
  requestedScopes?: readonly ScopeTarget[];
  allowUnscoped?: boolean;
  allowImplicitSelfUser?: boolean;
}

export interface SqlFilterResult {
  sql: string;
  params: unknown[];
}

export interface MemoryScopeFields {
  userId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  metadata?: Record<string, unknown> | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function toGrant(row: Record<string, unknown>): ScopeGrant {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    subjectType: String(row.subject_type),
    subjectId: String(row.subject_id),
    scopeType: row.scope_type as ScopeType,
    scopeId: String(row.scope_id),
    permission: row.permission as ScopePermission,
    grantedBy: String(row.granted_by),
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

/** Extract all ACL subjects represented by a Principal or ScopeActor. */
export function resolveActorSubjects(actor: Principal | ScopeActor): ScopeSubject[] {
  const seen = new Set<string>();
  const out: ScopeSubject[] = [];
  const push = (subjectType: string, subjectId: string | null | undefined) => {
    if (!subjectId) return;
    const k = `${subjectType}\0${subjectId}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ subjectType, subjectId });
  };

  push("key", actor.keyId);
  push("user", actor.userId);
  push("org", actor.orgId);
  if ("sessionId" in actor) push("session", actor.sessionId);
  if ("agentId" in actor) push("agent", actor.agentId);
  if ("subjectType" in actor && "subjectId" in actor && actor.subjectType && actor.subjectId) {
    push(actor.subjectType, actor.subjectId);
  }
  if ("extraSubjects" in actor && actor.extraSubjects) {
    for (const s of actor.extraSubjects) {
      push(s.subjectType, s.subjectId);
    }
  }
  push("tenant", actor.tenantId);

  return out;
}

/** Extract all scope targets attached to a memory record (columns + metadata org/shared tags). */
export function extractMemoryScopeTargets(memory: MemoryScopeFields): ScopeTarget[] {
  const targets: ScopeTarget[] = [];
  if (memory.userId) targets.push({ scopeType: "user", scopeId: memory.userId });
  if (memory.sessionId) targets.push({ scopeType: "session", scopeId: memory.sessionId });
  if (memory.agentId) targets.push({ scopeType: "agent", scopeId: memory.agentId });
  const orgId = memory.metadata?.orgId;
  if (typeof orgId === "string" && orgId.length > 0) {
    targets.push({ scopeType: "org", scopeId: orgId });
  }
  const sharedScope = memory.metadata?.sharedScope ?? memory.metadata?.sharedId;
  if (typeof sharedScope === "string" && sharedScope.length > 0) {
    targets.push({ scopeType: "shared", scopeId: sharedScope });
  }
  return targets;
}

export interface ScopeAuthorizerOptions {
  pool?: pg.Pool;
  useRls?: boolean;
}

/**
 * B6 Scope & ACL Authorizer enforcing user/session/agent/org/shared grants backed by `scope_grants`.
 */
export class ScopeAuthorizer {
  private readonly pool?: pg.Pool;
  private readonly useRls: boolean;

  constructor(opts: ScopeAuthorizerOptions = {}) {
    this.pool = opts.pool;
    this.useRls = opts.useRls ?? true;
  }

  private async runTx<T>(
    tenantId: string,
    fn: (q: Queryable) => Promise<T>,
    overridePool?: pg.Pool | Queryable,
  ): Promise<T> {
    if (overridePool && ("release" in overridePool || !("connect" in overridePool))) {
      return fn(overridePool);
    }
    const targetPool = (overridePool as pg.Pool | undefined) ?? this.pool;
    if (!targetPool) {
      throw new Error("ScopeAuthorizer requires a pg.Pool or Queryable");
    }
    if (this.useRls) {
      return withTenantTx(targetPool, tenantId, fn);
    }
    return fn(targetPool);
  }

  async grantScope(
    principal: Principal,
    rawInput: GrantScopeInput | unknown,
    dbOverride?: pg.Pool | Queryable,
  ): Promise<ScopeGrant> {
    requireScope(principal, "write");
    const input = parseWith(grantScopeSchema, rawInput);
    const grantedBy = input.grantedBy ?? principal.keyName ?? `key:${principal.keyId}`;

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `INSERT INTO scope_grants (tenant_id, subject_type, subject_id, scope_type, scope_id, permission, granted_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, subject_type, subject_id, scope_type, scope_id)
           DO UPDATE SET permission = EXCLUDED.permission,
                         granted_by = EXCLUDED.granted_by
           RETURNING id, tenant_id, subject_type, subject_id, scope_type, scope_id, permission, granted_by, created_at`,
          [
            principal.tenantId,
            input.subjectType,
            input.subjectId,
            input.scopeType,
            input.scopeId,
            input.permission,
            grantedBy,
          ],
        );
        return toGrant(rows[0] as Record<string, unknown>);
      },
      dbOverride,
    );
  }

  async revokeScope(
    principal: Principal,
    targetOrId: string | { id: string } | z.infer<typeof revokeScopeByTargetSchema>,
    dbOverride?: pg.Pool | Queryable,
  ): Promise<boolean> {
    requireScope(principal, "write");

    if (typeof targetOrId === "string" || "id" in targetOrId) {
      const id = typeof targetOrId === "string" ? targetOrId : targetOrId.id;
      if (!UUID_RE.test(id)) {
        throw new ValidationError("invalid scope grant id: expected UUID");
      }
      return this.runTx(
        principal.tenantId,
        async (c) => {
          const res = await c.query(
            "DELETE FROM scope_grants WHERE tenant_id = $1 AND id = $2",
            [principal.tenantId, id],
          );
          return (res.rowCount ?? 0) > 0;
        },
        dbOverride,
      );
    }

    const parsed = parseWith(revokeScopeByTargetSchema, targetOrId);
    return this.runTx(
      principal.tenantId,
      async (c) => {
        const res = await c.query(
          `DELETE FROM scope_grants
            WHERE tenant_id = $1
              AND subject_type = $2
              AND subject_id = $3
              AND scope_type = $4
              AND scope_id = $5`,
          [
            principal.tenantId,
            parsed.subjectType,
            parsed.subjectId,
            parsed.scopeType,
            parsed.scopeId,
          ],
        );
        return (res.rowCount ?? 0) > 0;
      },
      dbOverride,
    );
  }

  async listGrants(
    principal: Principal,
    rawFilter: ListGrantsFilter | unknown = {},
    dbOverride?: pg.Pool | Queryable,
  ): Promise<ScopeGrant[]> {
    requireScope(principal, "read");
    const filter = parseWith(listGrantsSchema, rawFilter ?? {});

    const clauses: string[] = ["tenant_id = $1"];
    const params: unknown[] = [principal.tenantId];
    const add = (col: string, val: unknown) => {
      if (val === undefined) return;
      params.push(val);
      clauses.push(`${col} = $${params.length}`);
    };

    add("subject_type", filter.subjectType);
    add("subject_id", filter.subjectId);
    add("scope_type", filter.scopeType);
    add("scope_id", filter.scopeId);
    add("permission", filter.permission);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, tenant_id, subject_type, subject_id, scope_type, scope_id, permission, granted_by, created_at
             FROM scope_grants
            WHERE ${clauses.join(" AND ")}
            ORDER BY created_at DESC, id ASC`,
          params,
        );
        return rows.map((r) => toGrant(r as Record<string, unknown>));
      },
      dbOverride,
    );
  }

  /**
   * Verify `actor` holds at least `requiredPermission` on `target` via `scope_grants`.
   * Throws `ForbiddenError` if no matching grant exists.
   */
  async assertCanAccessScope(
    actor: Principal | ScopeActor,
    target: ScopeTarget,
    requiredPermission: ScopePermission = "read",
    dbOverride?: pg.Pool | Queryable,
  ): Promise<ScopeGrant> {
    if (!SCOPE_TYPES.includes(target.scopeType)) {
      throw new ValidationError(`invalid scopeType: ${String(target.scopeType)}`);
    }
    if (!target.scopeId) {
      throw new ValidationError("scopeId is required");
    }

    if (actor.scopes) {
      const apiNeed = requiredPermission === "read" ? "read" : "write";
      if (!actor.scopes.includes(apiNeed)) {
        throw new ForbiddenError(`this API key lacks the "${apiNeed}" scope`);
      }
    }

    const subjects = resolveActorSubjects(actor);
    if (subjects.length === 0) {
      throw new ForbiddenError(`access denied to ${target.scopeType}:${target.scopeId}`);
    }

    const allowed = allowedPermissionsFor(requiredPermission);
    const subjectTypes = subjects.map((s) => s.subjectType);
    const subjectIds = subjects.map((s) => s.subjectId);

    const match = await this.runTx(
      actor.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, tenant_id, subject_type, subject_id, scope_type, scope_id, permission, granted_by, created_at
             FROM scope_grants
            WHERE tenant_id = $1
              AND scope_type = $2
              AND scope_id = $3
              AND permission = ANY($4::text[])
              AND (subject_type, subject_id) IN (
                SELECT * FROM unnest($5::text[], $6::text[])
              )
            ORDER BY CASE permission WHEN 'admin' THEN 3 WHEN 'write' THEN 2 ELSE 1 END DESC
            LIMIT 1`,
          [actor.tenantId, target.scopeType, target.scopeId, allowed, subjectTypes, subjectIds],
        );
        return rows[0] ? toGrant(rows[0] as Record<string, unknown>) : null;
      },
      dbOverride,
    );

    if (!match) {
      throw new ForbiddenError(
        `access denied: requires ${requiredPermission} grant on ${target.scopeType}:${target.scopeId}`,
      );
    }
    return match;
  }

  /**
   * Check whether `actor` can access every scope dimension attached to `memory`.
   * Returns `{ allowed: true }` or `{ allowed: false, deniedTarget }`.
   */
  async checkMemoryAccess(
    actor: Principal | ScopeActor,
    memory: MemoryScopeFields,
    requiredPermission: ScopePermission = "read",
    dbOverride?: pg.Pool | Queryable,
  ): Promise<{ allowed: boolean; deniedTarget?: ScopeTarget }> {
    const targets = extractMemoryScopeTargets(memory);
    if (targets.length === 0) {
      return { allowed: true };
    }

    const subjects = resolveActorSubjects(actor);
    if (subjects.length === 0) {
      return { allowed: false, deniedTarget: targets[0] };
    }

    const allowed = allowedPermissionsFor(requiredPermission);
    const subjectTypes = subjects.map((s) => s.subjectType);
    const subjectIds = subjects.map((s) => s.subjectId);

    const grantedPairs = await this.runTx(
      actor.tenantId,
      async (c) => {
        const { rows } = await c.query<{ scope_type: string; scope_id: string }>(
          `SELECT DISTINCT scope_type, scope_id
             FROM scope_grants
            WHERE tenant_id = $1
              AND permission = ANY($2::text[])
              AND (subject_type, subject_id) IN (
                SELECT * FROM unnest($3::text[], $4::text[])
              )`,
          [actor.tenantId, allowed, subjectTypes, subjectIds],
        );
        return new Set(rows.map((r) => `${r.scope_type}\0${r.scope_id}`));
      },
      dbOverride,
    );

    for (const target of targets) {
      if (!grantedPairs.has(`${target.scopeType}\0${target.scopeId}`)) {
        return { allowed: false, deniedTarget: target };
      }
    }
    return { allowed: true };
  }

  /**
   * Build a parameterized SQL predicate enforcing user/session/agent/org/shared ACLs
   * against `scope_grants` for a memories query aliased as `opts.alias` (default `"m"`).
   */
  buildScopeSqlFilter(
    actor: Principal | ScopeActor,
    opts: BuildScopeFilterOptions = {},
  ): SqlFilterResult {
    const alias = opts.alias ?? "m";
    if (!ALIAS_RE.test(alias)) {
      throw new ValidationError(`invalid SQL table alias: ${alias}`);
    }
    const startIdx = opts.startParamIndex ?? 1;
    const requiredPerm = opts.requiredPermission ?? "read";
    const allowedPerms = allowedPermissionsFor(requiredPerm);
    const allowUnscoped = opts.allowUnscoped ?? true;
    const allowSelfUser = opts.allowImplicitSelfUser ?? false;

    const subjects = resolveActorSubjects(actor);
    const subjectTypes = subjects.map((s) => s.subjectType);
    const subjectIds = subjects.map((s) => s.subjectId);

    const params: unknown[] = [allowedPerms, subjectTypes, subjectIds];
    const pPerms = `$${startIdx}`;
    const pSubTypes = `$${startIdx + 1}`;
    const pSubIds = `$${startIdx + 2}`;

    const grantMatchSql = (scopeTypeLiteral: ScopeType, scopeIdExpr: string): string =>
      `EXISTS (
        SELECT 1 FROM scope_grants sg
         WHERE sg.tenant_id = ${alias}.tenant_id
           AND sg.scope_type = '${scopeTypeLiteral}'
           AND sg.scope_id = ${scopeIdExpr}
           AND sg.permission = ANY(${pPerms}::text[])
           AND (sg.subject_type, sg.subject_id) IN (
             SELECT * FROM unnest(${pSubTypes}::text[], ${pSubIds}::text[])
           )
      )`;

    let selfUserClause = "";
    if (allowSelfUser && actor.userId) {
      params.push(actor.userId);
      const pSelf = `$${startIdx + params.length - 1}`;
      selfUserClause = ` OR ${alias}.user_id = ${pSelf}`;
    }

    const clauses: string[] = [
      `AND (${alias}.user_id IS NULL${selfUserClause} OR ${grantMatchSql("user", `${alias}.user_id`)})`,
      `AND (${alias}.session_id IS NULL OR ${grantMatchSql("session", `${alias}.session_id`)})`,
      `AND (${alias}.agent_id IS NULL OR ${grantMatchSql("agent", `${alias}.agent_id`)})`,
      `AND ((${alias}.metadata->>'orgId') IS NULL OR ${grantMatchSql("org", `(${alias}.metadata->>'orgId')`)})`,
      `AND ((COALESCE(${alias}.metadata->>'sharedScope', ${alias}.metadata->>'sharedId')) IS NULL OR ${grantMatchSql("shared", `COALESCE(${alias}.metadata->>'sharedScope', ${alias}.metadata->>'sharedId')`)})`,
    ];

    if (!allowUnscoped) {
      clauses.push(
        `AND (${alias}.user_id IS NOT NULL OR ${alias}.session_id IS NOT NULL OR ${alias}.agent_id IS NOT NULL OR (${alias}.metadata->>'orgId') IS NOT NULL OR COALESCE(${alias}.metadata->>'sharedScope', ${alias}.metadata->>'sharedId') IS NOT NULL)`,
      );
    }

    if (opts.requestedScopes && opts.requestedScopes.length > 0) {
      const reqParts: string[] = [];
      for (const reqScope of opts.requestedScopes) {
        params.push(reqScope.scopeId);
        const pId = `$${startIdx + params.length - 1}`;
        if (reqScope.scopeType === "user") reqParts.push(`${alias}.user_id = ${pId}`);
        else if (reqScope.scopeType === "session") reqParts.push(`${alias}.session_id = ${pId}`);
        else if (reqScope.scopeType === "agent") reqParts.push(`${alias}.agent_id = ${pId}`);
        else if (reqScope.scopeType === "org") reqParts.push(`(${alias}.metadata->>'orgId') = ${pId}`);
        else if (reqScope.scopeType === "shared") {
          reqParts.push(`COALESCE(${alias}.metadata->>'sharedScope', ${alias}.metadata->>'sharedId') = ${pId}`);
        }
      }
      if (reqParts.length > 0) {
        clauses.push(`AND (${reqParts.join(" OR ")})`);
      }
    }

    return {
      sql: clauses.join("\n"),
      params,
    };
  }
}
