import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { generateApiKey, hashKey, type Principal, type Scope } from "./auth.js";
import { withTx, type Queryable } from "./db.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "./errors.js";
import { withTenantTx } from "./rls.js";
import { identifier, parseWith } from "./schemas.js";

// ---- Shared Zod schemas for governance endpoints -----------------------------------------

export const forgetSchema = z
  .object({
    namespace: identifier.optional(),
    key: identifier.optional(),
    userId: z.string().trim().min(1).max(256).optional(),
    query: z.string().trim().min(1).max(1_000).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Boolean(v.namespace || v.userId), {
    message: "at least one of namespace or userId is required",
  });

export type ForgetInput = z.infer<typeof forgetSchema>;

const queryBoolean = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return v;
}, z.boolean());

export const exportQuerySchema = z
  .object({
    namespace: identifier.optional(),
    userId: z.string().trim().min(1).max(256).optional(),
    includeAudit: queryBoolean.default(true),
  })
  .strict();

export const auditQuerySchema = z
  .object({
    action: z.string().trim().min(1).max(128).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: z.string().regex(/^\d+$/).optional(),
  })
  .strict();

export const rotateKeySchema = z
  .object({
    keyId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(128).optional(),
    expiresPreviousInSeconds: z.number().int().min(0).max(30 * 24 * 3600).optional(),
    newKeyExpiresInSeconds: z.number().int().min(60).max(365 * 24 * 3600).optional(),
  })
  .strict();

export type RotateKeyInput = z.infer<typeof rotateKeySchema>;

// ---- Opaque reference & PII-free AuditRecorder (C2) --------------------------------------

const SHA256_REF_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_AUDIT_KEYS = new Set([
  "text",
  "content",
  "memory",
  "memories",
  "email",
  "phone",
  "ssn",
  "name",
  "key",
  "rawkey",
  "apikey",
  "api_key",
  "authorization",
  "password",
  "secret",
  "token",
  "query",
  "payload",
  "userid",
  "user_id",
  "namespace",
  "source",
  "pii",
]);

/** Convert any identifier/key/query into a deterministic one-way opaque SHA-256 reference. */
export function opaqueRef(raw: string): string {
  if (SHA256_REF_RE.test(raw)) return raw;
  return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

/** Strip any raw text, keys, queries, or PII-bearing fields from audit metadata. */
export function sanitizeAuditMetadata(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_AUDIT_KEYS.has(k.toLowerCase())) continue;
    if (typeof v === "number" || typeof v === "boolean") {
      clean[k] = v;
    } else if (typeof v === "string") {
      // Only allow short enum-like strings or opaque hashes/UUIDs; never arbitrary prose.
      if (SHA256_REF_RE.test(v) || /^[A-Za-z0-9._:-]{1,64}$/.test(v)) {
        clean[k] = v;
      }
    }
  }
  return clean;
}

export interface AuditEventInput {
  tenantId: string;
  keyId?: string | null;
  actor: string;
  action: string;
  resourceType: string;
  resourceRef: string;
  outcome: string;
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditLogEntry {
  id: string;
  tenantId: string;
  keyId: string | null;
  actor: string;
  action: string;
  resourceType: string;
  resourceRef: string;
  outcome: string;
  requestId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AuditPage {
  items: AuditLogEntry[];
  nextCursor: string | null;
}

function toAuditEntry(r: Record<string, unknown>): AuditLogEntry {
  return {
    id: String(r.id),
    tenantId: r.tenant_id as string,
    keyId: (r.key_id as string | null) ?? null,
    actor: r.actor as string,
    action: r.action as string,
    resourceType: r.resource_type as string,
    resourceRef: r.resource_ref as string,
    outcome: r.outcome as string,
    requestId: (r.request_id as string | null) ?? null,
    metadata: (r.metadata as Record<string, unknown>) ?? {},
    createdAt: new Date(r.created_at as string | Date).toISOString(),
  };
}

export class AuditRecorder {
  async record(q: Queryable, event: AuditEventInput): Promise<AuditLogEntry> {
    const safeActor = event.actor.startsWith("key:") || event.actor === "system"
      ? event.actor
      : opaqueRef(event.actor);
    const safeRef = opaqueRef(event.resourceRef);
    const safeMeta = sanitizeAuditMetadata(event.metadata);

    const { rows } = await q.query(
      `INSERT INTO audit_logs
         (tenant_id, key_id, actor, action, resource_type, resource_ref, outcome, request_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       RETURNING id, tenant_id, key_id, actor, action, resource_type, resource_ref, outcome, request_id, metadata, created_at`,
      [
        event.tenantId,
        event.keyId ?? null,
        safeActor,
        event.action,
        event.resourceType,
        safeRef,
        event.outcome,
        event.requestId ?? null,
        JSON.stringify(safeMeta),
      ],
    );
    return toAuditEntry(rows[0]!);
  }

  async query(
    q: Queryable,
    tenantId: string,
    rawOpts: unknown = {},
  ): Promise<AuditPage> {
    const opts = parseWith(auditQuerySchema, rawOpts);
    const params: unknown[] = [tenantId];
    const where: string[] = ["tenant_id = $1"];

    if (opts.action) {
      params.push(opts.action);
      where.push(`action = $${params.length}`);
    }
    if (opts.from) {
      params.push(opts.from);
      where.push(`created_at >= $${params.length}`);
    }
    if (opts.to) {
      params.push(opts.to);
      where.push(`created_at <= $${params.length}`);
    }
    if (opts.after) {
      params.push(opts.after);
      where.push(`id < $${params.length}::bigint`);
    }

    params.push(opts.limit + 1);
    const { rows } = await q.query(
      `SELECT id, tenant_id, key_id, actor, action, resource_type, resource_ref, outcome, request_id, metadata, created_at
       FROM audit_logs
       WHERE ${where.join(" AND ")}
       ORDER BY id DESC
       LIMIT $${params.length}`,
      params,
    );

    const hasMore = rows.length > opts.limit;
    const slice = hasMore ? rows.slice(0, opts.limit) : rows;
    const items = slice.map((r) => toAuditEntry(r));
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
    return { items, nextCursor };
  }
}

// ---- Query Cache abstraction & ForgetService (C1) ----------------------------------------

export interface QueryCacheInvalidator {
  invalidate(scope: { tenantId: string; namespace?: string; keys?: string[] }): number | Promise<number>;
  countResidue?(scope: { tenantId: string; namespace?: string; keys?: string[]; needleText?: string }): number | Promise<number>;
}

export interface ForgetBreakdown {
  memories: number;
  revisions: number;
  derivedArtifacts: number;
  idempotencyKeys: number;
  conversationMessages: number;
  jobs: number;
  cacheEntriesCleared: number;
}

export interface ForgetResult {
  deletedCount: number;
  keys: string[];
  derivedCleaned: number;
  dryRun: boolean;
  breakdown: ForgetBreakdown;
}

export interface ResidueScanResult {
  clean: boolean;
  residue: Record<string, number>;
}

export interface ForgetServiceDeps {
  pool: pg.Pool;
  audit?: AuditRecorder;
  cache?: QueryCacheInvalidator;
  useRls?: boolean;
}

async function tableExists(q: Queryable, table: string): Promise<boolean> {
  const { rows } = await q.query("SELECT to_regclass($1) IS NOT NULL AS exists", [`public.${table}`]);
  return Boolean(rows[0]?.exists);
}

async function columnExists(q: Queryable, table: string, column: string): Promise<boolean> {
  const { rows } = await q.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return rows.length > 0;
}

export class ForgetService {
  private readonly pool: pg.Pool;
  private readonly audit: AuditRecorder;
  private readonly cache?: QueryCacheInvalidator;
  private readonly useRls: boolean;

  constructor(deps: ForgetServiceDeps) {
    this.pool = deps.pool;
    this.audit = deps.audit ?? new AuditRecorder();
    this.cache = deps.cache;
    this.useRls = deps.useRls ?? true;
  }

  /** Run a complete deletion (or dry-run preview) for the given principal and filter. */
  async forgetByQuery(
    principal: Principal,
    rawInput: unknown,
    opts: { requestId?: string; client?: Queryable } = {},
  ): Promise<ForgetResult> {
    const input = parseWith(forgetSchema, rawInput);
    if (opts.client) {
      return this.executeForget(opts.client, principal, input, opts.requestId);
    }
    if (this.useRls) {
      return withTenantTx(this.pool, principal.tenantId, (client) =>
        this.executeForget(client, principal, input, opts.requestId),
      );
    }
    return withTx(this.pool, (client) => this.executeForget(client, principal, input, opts.requestId));
  }

  private async executeForget(
    c: Queryable,
    principal: Principal,
    input: ForgetInput,
    requestId?: string,
  ): Promise<ForgetResult> {
    const dryRun = input.dryRun ?? false;
    const params: unknown[] = [principal.tenantId];
    const where: string[] = ["tenant_id = $1"];

    if (input.namespace) {
      params.push(input.namespace);
      where.push(`namespace = $${params.length}`);
    }
    if (input.key) {
      params.push(input.key);
      where.push(`key = $${params.length}`);
    }
    if (input.userId) {
      params.push(input.userId);
      where.push(`(user_id = $${params.length} OR metadata->>'userId' = $${params.length} OR metadata->>'user_id' = $${params.length})`);
    }
    if (input.query) {
      params.push(input.query);
      const qIdx = params.length;
      where.push(
        `(tsv @@ websearch_to_tsquery('english', $${qIdx}) OR tsv @@ plainto_tsquery('english', $${qIdx}) OR strpos(lower(text), lower($${qIdx})) > 0)`,
      );
    }

    const wholeNamespace = Boolean(input.namespace && !input.key && !input.userId && !input.query);
    const selectSql = `SELECT id, namespace, key FROM memories WHERE ${where.join(" AND ")}${dryRun ? "" : " FOR UPDATE"}`;
    const targetRows = (await c.query(selectSql, params)).rows as Array<{ id: string; namespace: string; key: string }>;

    const targetIds = targetRows.map((r) => r.id);
    const keys = targetRows.map((r) => r.key);

    const hasConvMessages = await tableExists(c, "conversation_messages");
    const hasBm25Stats = await tableExists(c, "bm25_namespace_stats");
    const hasSourceMsgCol = hasConvMessages ? await columnExists(c, "memories", "source_message_id") : false;

    let sourceMessageIds: string[] = [];
    if (hasSourceMsgCol && targetIds.length > 0) {
      const msgRows = (
        await c.query(
          "SELECT DISTINCT source_message_id FROM memories WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND source_message_id IS NOT NULL",
          [principal.tenantId, targetIds],
        )
      ).rows;
      sourceMessageIds = msgRows.map((r) => r.source_message_id as string);
    }

    if (dryRun) {
      const revisionsCount =
        targetIds.length > 0
          ? Number(
              (await c.query("SELECT count(*)::int AS cnt FROM memory_revisions WHERE memory_id = ANY($1::uuid[])", [targetIds])).rows[0]
                ?.cnt ?? 0,
            )
          : 0;
      const derivedCount = Number(
        (
          await c.query(
            `SELECT count(*)::int AS cnt FROM derived_artifacts
             WHERE tenant_id = $1 AND (memory_id = ANY($2::uuid[]) OR ($3::boolean AND namespace = $4))`,
            [principal.tenantId, targetIds, wholeNamespace, input.namespace ?? ""],
          )
        ).rows[0]?.cnt ?? 0,
      );
      const idempCount =
        targetIds.length > 0
          ? Number(
              (
                await c.query(
                  "SELECT count(*)::int AS cnt FROM idempotency_keys WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[])",
                  [principal.tenantId, targetIds],
                )
              ).rows[0]?.cnt ?? 0,
            )
          : 0;
      let convMsgCount = 0;
      if (hasConvMessages) {
        if (wholeNamespace && input.namespace) {
          convMsgCount = Number(
            (
              await c.query(
                "SELECT count(*)::int AS cnt FROM conversation_messages WHERE tenant_id = $1 AND namespace = $2",
                [principal.tenantId, input.namespace],
              )
            ).rows[0]?.cnt ?? 0,
          );
        } else if (sourceMessageIds.length > 0) {
          convMsgCount = Number(
            (
              await c.query(
                "SELECT count(*)::int AS cnt FROM conversation_messages WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
                [principal.tenantId, sourceMessageIds],
              )
            ).rows[0]?.cnt ?? 0,
          );
        }
      }

      await this.audit.record(c, {
        tenantId: principal.tenantId,
        keyId: principal.keyId,
        actor: `key:${principal.keyId}`,
        action: "memory.forget",
        resourceType: input.key ? "memory" : input.userId ? "user" : "namespace",
        resourceRef: `${principal.tenantId}:${input.namespace ?? "*"}:${input.key ?? input.userId ?? "*"}`,
        outcome: "dry_run",
        requestId,
        metadata: {
          dryRun: true,
          deletedCount: targetIds.length,
          derivedCleaned: derivedCount,
        },
      });

      return {
        deletedCount: targetIds.length,
        keys,
        derivedCleaned: derivedCount,
        dryRun: true,
        breakdown: {
          memories: targetIds.length,
          revisions: revisionsCount,
          derivedArtifacts: derivedCount,
          idempotencyKeys: idempCount,
          conversationMessages: convMsgCount,
          jobs: 0,
          cacheEntriesCleared: 0,
        },
      };
    }

    // Real delete path
    const revisionsCount =
      targetIds.length > 0
        ? Number(
            (await c.query("SELECT count(*)::int AS cnt FROM memory_revisions WHERE memory_id = ANY($1::uuid[])", [targetIds])).rows[0]
              ?.cnt ?? 0,
          )
        : 0;

    const derivedDel = await c.query(
      `DELETE FROM derived_artifacts
       WHERE tenant_id = $1 AND (memory_id = ANY($2::uuid[]) OR ($3::boolean AND namespace = $4))`,
      [principal.tenantId, targetIds, wholeNamespace, input.namespace ?? ""],
    );
    const derivedCleaned = derivedDel.rowCount ?? 0;

    let idempotencyKeysCleaned = 0;
    if (targetIds.length > 0) {
      const idempDel = await c.query(
        "DELETE FROM idempotency_keys WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[])",
        [principal.tenantId, targetIds],
      );
      idempotencyKeysCleaned = idempDel.rowCount ?? 0;
    }

    let jobsCleaned = 0;
    if (targetIds.length > 0) {
      const jobsDel = await c.query(
        "DELETE FROM jobs WHERE payload->>'memoryId' = ANY($1::text[])",
        [targetIds],
      );
      jobsCleaned = jobsDel.rowCount ?? 0;
    }

    let memoriesDeleted = 0;
    if (targetIds.length > 0) {
      const memDel = await c.query(
        "DELETE FROM memories WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [principal.tenantId, targetIds],
      );
      memoriesDeleted = memDel.rowCount ?? 0;
    }

    let convMsgsCleaned = 0;
    if (hasConvMessages) {
      if (wholeNamespace && input.namespace) {
        const cmDel = await c.query(
          "DELETE FROM conversation_messages WHERE tenant_id = $1 AND namespace = $2",
          [principal.tenantId, input.namespace],
        );
        convMsgsCleaned = cmDel.rowCount ?? 0;
      } else if (sourceMessageIds.length > 0) {
        const cmDel = await c.query(
          `DELETE FROM conversation_messages cm
           WHERE cm.tenant_id = $1 AND cm.id = ANY($2::uuid[])
             AND NOT EXISTS (
               SELECT 1 FROM memories m
               WHERE m.tenant_id = $1 AND m.source_message_id = cm.id
             )`,
          [principal.tenantId, sourceMessageIds],
        );
        convMsgsCleaned = cmDel.rowCount ?? 0;
      }
    }

    if (hasBm25Stats && wholeNamespace && input.namespace) {
      await c.query(
        "DELETE FROM bm25_namespace_stats WHERE tenant_id = $1 AND namespace = $2 AND doc_count = 0",
        [principal.tenantId, input.namespace],
      );
    }

    const cacheEntriesCleared = this.cache
      ? await this.cache.invalidate({
          tenantId: principal.tenantId,
          namespace: input.namespace,
          keys: keys.length > 0 ? keys : undefined,
        })
      : 0;

    await this.audit.record(c, {
      tenantId: principal.tenantId,
      keyId: principal.keyId,
      actor: `key:${principal.keyId}`,
      action: "memory.forget",
      resourceType: input.key ? "memory" : input.userId ? "user" : "namespace",
      resourceRef: `${principal.tenantId}:${input.namespace ?? "*"}:${input.key ?? input.userId ?? "*"}`,
      outcome: memoriesDeleted > 0 || derivedCleaned > 0 ? "success" : "not_found",
      requestId,
      metadata: {
        dryRun: false,
        deletedCount: memoriesDeleted,
        derivedCleaned,
        revisionsCleaned: revisionsCount,
        idempotencyKeysCleaned,
        cacheEntriesCleared,
      },
    });

    return {
      deletedCount: memoriesDeleted,
      keys,
      derivedCleaned,
      dryRun: false,
      breakdown: {
        memories: memoriesDeleted,
        revisions: revisionsCount,
        derivedArtifacts: derivedCleaned,
        idempotencyKeys: idempotencyKeysCleaned,
        conversationMessages: convMsgsCleaned,
        jobs: jobsCleaned,
        cacheEntriesCleared,
      },
    };
  }

  /** Verify zero residue across memories, revisions, derived artifacts, idempotency keys, jobs, audit logs, and caches. */
  async scanResidue(
    q: Queryable,
    tenantId: string,
    opts: { memoryIds?: string[]; namespace?: string; needleText?: string; keys?: string[] } = {},
  ): Promise<ResidueScanResult> {
    const residue: Record<string, number> = {
      memories: 0,
      memoryRevisions: 0,
      derivedArtifacts: 0,
      idempotencyKeys: 0,
      jobs: 0,
      auditLogsTextLeak: 0,
      cache: 0,
    };

    const ids = opts.memoryIds ?? [];
    if (ids.length > 0) {
      residue.memories += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM memories WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [tenantId, ids])).rows[0]?.cnt ?? 0,
      );
      residue.memoryRevisions += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM memory_revisions WHERE memory_id = ANY($1::uuid[])", [ids])).rows[0]?.cnt ?? 0,
      );
      residue.derivedArtifacts += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM derived_artifacts WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[])", [tenantId, ids])).rows[0]?.cnt ?? 0,
      );
      residue.idempotencyKeys += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM idempotency_keys WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[])", [tenantId, ids])).rows[0]?.cnt ?? 0,
      );
      residue.jobs += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM jobs WHERE payload->>'memoryId' = ANY($1::text[])", [ids])).rows[0]?.cnt ?? 0,
      );
    }

    if (opts.namespace) {
      residue.memories += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM memories WHERE tenant_id = $1 AND namespace = $2", [tenantId, opts.namespace])).rows[0]?.cnt ?? 0,
      );
      residue.derivedArtifacts += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM derived_artifacts WHERE tenant_id = $1 AND namespace = $2", [tenantId, opts.namespace])).rows[0]?.cnt ?? 0,
      );
    }

    if (opts.needleText) {
      residue.memories += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM memories WHERE tenant_id = $1 AND strpos(lower(text), lower($2)) > 0", [tenantId, opts.needleText])).rows[0]?.cnt ?? 0,
      );
      residue.memoryRevisions += Number(
        (
          await q.query(
            `SELECT count(*)::int AS cnt FROM memory_revisions mr
             JOIN memories m ON m.id = mr.memory_id
             WHERE m.tenant_id = $1 AND strpos(lower(mr.text), lower($2)) > 0`,
            [tenantId, opts.needleText],
          )
        ).rows[0]?.cnt ?? 0,
      );
      residue.derivedArtifacts += Number(
        (await q.query("SELECT count(*)::int AS cnt FROM derived_artifacts WHERE tenant_id = $1 AND strpos(lower(payload::text), lower($2)) > 0", [tenantId, opts.needleText])).rows[0]?.cnt ?? 0,
      );
      residue.auditLogsTextLeak += Number(
        (
          await q.query(
            `SELECT count(*)::int AS cnt FROM audit_logs
             WHERE tenant_id = $1
               AND (strpos(lower(resource_ref), lower($2)) > 0 OR strpos(lower(metadata::text), lower($2)) > 0)`,
            [tenantId, opts.needleText],
          )
        ).rows[0]?.cnt ?? 0,
      );
    }

    if (await tableExists(q, "memory_terms") && ids.length > 0) {
      residue.memoryTerms = Number(
        (await q.query("SELECT count(*)::int AS cnt FROM memory_terms WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[])", [tenantId, ids])).rows[0]?.cnt ?? 0,
      );
    }

    if (this.cache?.countResidue) {
      residue.cache = await this.cache.countResidue({
        tenantId,
        namespace: opts.namespace,
        keys: opts.keys,
        needleText: opts.needleText,
      });
    }

    const total = Object.values(residue).reduce((a, b) => a + b, 0);
    return { clean: total === 0, residue };
  }
}

// ---- ExportService (C2) ------------------------------------------------------------------

export interface ExportResult {
  exportedAt: string;
  tenantId: string;
  scope: { namespace: string | null; userId: string | null };
  memories: Array<Record<string, unknown>>;
  revisions: Array<Record<string, unknown>>;
  conversationMessages: Array<Record<string, unknown>>;
  derivedArtifacts: Array<Record<string, unknown>>;
  auditSummary?: {
    totalEvents: number;
    byAction: Record<string, number>;
    recentEvents: AuditLogEntry[];
  };
}

export class ExportService {
  private readonly pool: pg.Pool;
  private readonly audit: AuditRecorder;
  private readonly useRls: boolean;

  constructor(deps: { pool: pg.Pool; audit?: AuditRecorder; useRls?: boolean }) {
    this.pool = deps.pool;
    this.audit = deps.audit ?? new AuditRecorder();
    this.useRls = deps.useRls ?? true;
  }

  async exportData(
    principal: Principal,
    rawInput: unknown = {},
    opts: { requestId?: string; client?: Queryable } = {},
  ): Promise<ExportResult> {
    const input = parseWith(exportQuerySchema, rawInput);
    if (opts.client) {
      return this.executeExport(opts.client, principal, input, opts.requestId);
    }
    if (this.useRls) {
      return withTenantTx(this.pool, principal.tenantId, (client) =>
        this.executeExport(client, principal, input, opts.requestId),
      );
    }
    return withTx(this.pool, (client) => this.executeExport(client, principal, input, opts.requestId));
  }

  private async executeExport(
    c: Queryable,
    principal: Principal,
    input: { namespace?: string; userId?: string; includeAudit: boolean },
    requestId?: string,
  ): Promise<ExportResult> {
    const params: unknown[] = [principal.tenantId];
    const where: string[] = ["tenant_id = $1"];
    if (input.namespace) {
      params.push(input.namespace);
      where.push(`namespace = $${params.length}`);
    }
    if (input.userId) {
      params.push(input.userId);
      where.push(`(user_id = $${params.length} OR metadata->>'userId' = $${params.length} OR metadata->>'user_id' = $${params.length})`);
    }

    const memRows = (
      await c.query(
        `SELECT id, namespace, key, text, source, metadata, revision, trust_level, quarantined_reason,
                user_id, session_id, agent_id, created_at, updated_at, expires_at,
                (embedding_model IS NOT NULL) AS embedded
         FROM memories
         WHERE ${where.join(" AND ")}
         ORDER BY namespace, key`,
        params,
      )
    ).rows;

    const memoryIds = memRows.map((r) => r.id as string);
    const revRows =
      memoryIds.length > 0
        ? (
            await c.query(
              `SELECT memory_id, revision, text, source, metadata, actor, created_at
               FROM memory_revisions
               WHERE memory_id = ANY($1::uuid[])
               ORDER BY memory_id, revision DESC`,
              [memoryIds],
            )
          ).rows
        : [];

    const derivedRows = (
      await c.query(
        `SELECT id, namespace, memory_id, kind, payload, created_at
         FROM derived_artifacts
         WHERE tenant_id = $1
           AND ($2::text IS NULL OR namespace = $2)
           AND (memory_id IS NULL OR memory_id = ANY($3::uuid[]) OR $4::boolean)
         ORDER BY created_at ASC`,
        [principal.tenantId, input.namespace ?? null, memoryIds, !input.userId],
      )
    ).rows;

    let conversationMessages: Array<Record<string, unknown>> = [];
    if (await tableExists(c, "conversation_messages")) {
      const msgRows = (
        await c.query(
          `SELECT id, namespace, session_id, message_id, role, content, message_ts, source, trust_level, metadata, extraction_status, created_at
           FROM conversation_messages
           WHERE tenant_id = $1 AND ($2::text IS NULL OR namespace = $2)
           ORDER BY created_at ASC`,
          [principal.tenantId, input.namespace ?? null],
        )
      ).rows;
      conversationMessages = msgRows.map((r) => ({
        id: r.id,
        namespace: r.namespace,
        sessionId: r.session_id,
        messageId: r.message_id,
        role: r.role,
        content: r.content,
        messageTs: new Date(r.message_ts as string | Date).toISOString(),
        source: r.source,
        trustLevel: r.trust_level,
        metadata: r.metadata,
        extractionStatus: r.extraction_status,
        createdAt: new Date(r.created_at as string | Date).toISOString(),
      }));
    }

    await this.audit.record(c, {
      tenantId: principal.tenantId,
      keyId: principal.keyId,
      actor: `key:${principal.keyId}`,
      action: "memory.export",
      resourceType: input.userId ? "user" : "namespace",
      resourceRef: `${principal.tenantId}:${input.namespace ?? "*"}:${input.userId ?? "*"}`,
      outcome: "success",
      requestId,
      metadata: {
        memoryCount: memRows.length,
        revisionCount: revRows.length,
        derivedCount: derivedRows.length,
      },
    });

    let auditSummary: ExportResult["auditSummary"];
    if (input.includeAudit) {
      const actionCounts = (
        await c.query(
          "SELECT action, count(*)::int AS cnt FROM audit_logs WHERE tenant_id = $1 GROUP BY action",
          [principal.tenantId],
        )
      ).rows;
      const byAction: Record<string, number> = {};
      let totalEvents = 0;
      for (const r of actionCounts) {
        const cnt = Number(r.cnt);
        byAction[r.action as string] = cnt;
        totalEvents += cnt;
      }
      const recentPage = await this.audit.query(c, principal.tenantId, { limit: 20 });
      auditSummary = {
        totalEvents,
        byAction,
        recentEvents: recentPage.items,
      };
    }

    return {
      exportedAt: new Date().toISOString(),
      tenantId: principal.tenantId,
      scope: { namespace: input.namespace ?? null, userId: input.userId ?? null },
      memories: memRows.map((r) => ({
        id: r.id,
        namespace: r.namespace,
        key: r.key,
        text: r.text,
        source: r.source,
        metadata: r.metadata,
        revision: r.revision,
        trustLevel: r.trust_level,
        quarantinedReason: r.quarantined_reason,
        userId: r.user_id,
        sessionId: r.session_id,
        agentId: r.agent_id,
        createdAt: new Date(r.created_at as string | Date).toISOString(),
        updatedAt: new Date(r.updated_at as string | Date).toISOString(),
        expiresAt: r.expires_at ? new Date(r.expires_at as string | Date).toISOString() : null,
        embedded: Boolean(r.embedded),
      })),
      revisions: revRows.map((r) => ({
        memoryId: r.memory_id,
        revision: r.revision,
        text: r.text,
        source: r.source,
        metadata: r.metadata,
        actor: r.actor,
        createdAt: new Date(r.created_at as string | Date).toISOString(),
      })),
      conversationMessages,
      derivedArtifacts: derivedRows.map((r) => ({
        id: r.id,
        namespace: r.namespace,
        memoryId: r.memory_id,
        kind: r.kind,
        payload: r.payload,
        createdAt: new Date(r.created_at as string | Date).toISOString(),
      })),
      ...(auditSummary ? { auditSummary } : {}),
    };
  }
}

// ---- API Key Rotation & Tenant Hierarchy (D1) --------------------------------------------

export interface RotateKeyResult {
  key: string;
  keyId: string;
  keyPrefix: string;
  keyVersion: number;
  rotatedFromId: string;
  previousKeyExpiresAt: string;
  scopes: Scope[];
  createdAt: string;
}

export class KeyRotationService {
  private readonly pool: pg.Pool;
  private readonly audit: AuditRecorder;

  constructor(deps: { pool: pg.Pool; audit?: AuditRecorder }) {
    this.pool = deps.pool;
    this.audit = deps.audit ?? new AuditRecorder();
  }

  async rotate(
    principal: Principal,
    rawInput: unknown = {},
    opts: { requestId?: string; client?: Queryable } = {},
  ): Promise<RotateKeyResult> {
    const input = parseWith(rotateKeySchema, rawInput);
    if (opts.client) {
      return this.executeRotate(opts.client, principal, input, opts.requestId);
    }
    return withTenantTx(this.pool, principal.tenantId, (client) =>
      this.executeRotate(client, principal, input, opts.requestId),
    );
  }

  private async executeRotate(
    c: Queryable,
    principal: Principal,
    input: RotateKeyInput,
    requestId?: string,
  ): Promise<RotateKeyResult> {
    const targetKeyId = input.keyId ?? principal.keyId;
    const { rows } = await c.query(
      `SELECT id, tenant_id, name, scopes, key_version, revoked_at, expires_at
       FROM api_keys
       WHERE id = $1 AND tenant_id = $2
       FOR UPDATE`,
      [targetKeyId, principal.tenantId],
    );
    const oldKey = rows[0];
    if (!oldKey) throw new NotFoundError("API key not found");
    if (oldKey.revoked_at !== null) throw new ValidationError("cannot rotate a revoked API key");
    if (oldKey.expires_at !== null && new Date(oldKey.expires_at as string | Date).getTime() <= Date.now()) {
      throw new ValidationError("cannot rotate an expired API key");
    }

    const graceSeconds = input.expiresPreviousInSeconds ?? 3600;
    let prevExpiryRow: { expires_at: string | Date };
    if (graceSeconds === 0) {
      prevExpiryRow = (
        await c.query(
          "UPDATE api_keys SET revoked_at = now(), expires_at = now() WHERE id = $1 RETURNING expires_at",
          [targetKeyId],
        )
      ).rows[0]!;
    } else {
      prevExpiryRow = (
        await c.query(
          "UPDATE api_keys SET expires_at = now() + ($2 * interval '1 second') WHERE id = $1 RETURNING expires_at",
          [targetKeyId, graceSeconds],
        )
      ).rows[0]!;
    }

    const { key, prefix, hash } = generateApiKey();
    const newVersion = Number(oldKey.key_version ?? 1) + 1;
    const newName = input.name ?? (oldKey.name as string);
    const inserted = (
      await c.query(
        `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scopes, key_version, expires_at, rotated_from_id)
         VALUES ($1, $2, $3, $4, $5, $6,
                 CASE WHEN $7::integer IS NULL THEN NULL ELSE now() + ($7::integer * interval '1 second') END,
                 $8)
         RETURNING id, key_prefix, key_version, rotated_from_id, scopes, created_at`,
        [
          principal.tenantId,
          newName,
          prefix,
          hash,
          oldKey.scopes,
          newVersion,
          input.newKeyExpiresInSeconds ?? null,
          targetKeyId,
        ],
      )
    ).rows[0]!;

    await this.audit.record(c, {
      tenantId: principal.tenantId,
      keyId: principal.keyId,
      actor: `key:${principal.keyId}`,
      action: "key.rotate",
      resourceType: "api_key",
      resourceRef: inserted.id as string,
      outcome: "success",
      requestId,
      metadata: {
        previousKeyVersion: Number(oldKey.key_version ?? 1),
        newKeyVersion: newVersion,
        graceSeconds,
      },
    });

    return {
      key,
      keyId: inserted.id as string,
      keyPrefix: inserted.key_prefix as string,
      keyVersion: Number(inserted.key_version),
      rotatedFromId: inserted.rotated_from_id as string,
      previousKeyExpiresAt: new Date(prevExpiryRow.expires_at).toISOString(),
      scopes: inserted.scopes as Scope[],
      createdAt: new Date(inserted.created_at as string | Date).toISOString(),
    };
  }
}

/** Validate an API key honoring `revoked_at` and `expires_at` (for rotated keys). */
export async function authenticateActiveApiKey(
  q: Queryable,
  header: string | undefined,
): Promise<Principal & { keyVersion: number; orgId: string | null; projectId: string | null }> {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) throw new UnauthorizedError();
  const hash = hashKey(m[1]!);
  const { rows } = await q.query(
    `SELECT k.id, k.tenant_id, k.name, k.scopes, k.key_version, t.org_id, t.project_id
     FROM api_keys k
     JOIN tenants t ON t.id = k.tenant_id
     WHERE k.key_hash = $1
       AND k.revoked_at IS NULL
       AND (k.expires_at IS NULL OR k.expires_at > now())`,
    [hash],
  );
  const row = rows[0];
  if (!row) throw new UnauthorizedError("invalid, expired, or revoked API key");
  return {
    tenantId: row.tenant_id as string,
    keyId: row.id as string,
    keyName: row.name as string,
    scopes: row.scopes as Scope[],
    keyVersion: Number(row.key_version ?? 1),
    orgId: (row.org_id as string | null) ?? null,
    projectId: (row.project_id as string | null) ?? null,
  };
}

export async function setTenantHierarchy(
  q: Queryable,
  tenantId: string,
  hierarchy: { orgId?: string | null; projectId?: string | null },
): Promise<{ tenantId: string; orgId: string | null; projectId: string | null }> {
  const { rows } = await q.query(
    `UPDATE tenants
     SET org_id = COALESCE($2, org_id),
         project_id = COALESCE($3, project_id)
     WHERE id = $1
     RETURNING id, org_id, project_id`,
    [tenantId, hierarchy.orgId ?? null, hierarchy.projectId ?? null],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError("tenant not found");
  return {
    tenantId: row.id as string,
    orgId: (row.org_id as string | null) ?? null,
    projectId: (row.project_id as string | null) ?? null,
  };
}
