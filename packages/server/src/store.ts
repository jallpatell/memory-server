import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { Principal } from "./auth.js";
import { PostgresBm25Backend, type Bm25Backend, type Bm25Hit } from "./bm25.js";
import type { ConsolidationService, DedupeService } from "./consolidation.js";
import { vectorVersion, withTx, type Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import type { EntityService } from "./entities.js";
import { ConflictError, IdempotencyError, NotFoundError } from "./errors.js";
import type { ExplainService } from "./explain.js";
import { EMBED_QUEUE } from "./jobs.js";
import type { Logger } from "./log.js";
import { applyPiiPolicy, type PiiPolicy } from "./pii.js";
import {
  executeMultiHop,
  parseTimeIntent,
  rewriteQuery,
  type MultiHopExecutionResult,
  type TimeIntentResult,
} from "./query-intel.js";
import { enqueue } from "./queue.js";
import type { QuotaService } from "./quotas.js";
import type { RerankCache, Reranker, RerankResponse } from "./reranker.js";
import {
  DEFAULT_SIGNALS,
  extractQueryHints,
  scoreAndRankCandidates,
  type AssembledContext,
  type MemoryRecord,
  type RankedHit,
  type RetrievalCandidate,
  type RetrievalSignal,
} from "./retrieval.js";
import {
  contextSchema,
  listSchema,
  parseWith,
  putSchema,
  refSchema,
  searchSchema,
  type SearchInput,
} from "./schemas.js";
import type { ScopeAuthorizer } from "./scopes.js";
import type { WebhookService } from "./webhooks.js";

export type Memory = MemoryRecord;

export interface Revision {
  revision: number;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export type SearchHit = RankedHit;

export interface SearchResult {
  hits: SearchHit[];
  degraded: boolean;
  confidence: number;
  abstained: boolean;
  abstentionReason?: string;
  context?: AssembledContext;
  rewrittenQuery?: string;
  reranked?: boolean;
  rerankModel?: string;
  parsedTimeIntent?: Pick<TimeIntentResult, "asOf" | "timeRange" | "matchedExpression">;
  multiHop?: Pick<MultiHopExecutionResult<SearchHit>["plan"], "strategy" | "isMultiHop"> & {
    stages: MultiHopExecutionResult<SearchHit>["stages"];
  };
}

export interface PutResult {
  memory: Memory;
  created: boolean;
  replayed: boolean;
}

type Row = Record<string, any>;

interface MemoriesSchemaCaps {
  validFrom: boolean;
  validTo: boolean;
  ingestedAt: boolean;
  supersedesId: boolean;
  supersededById: boolean;
  speaker: boolean;
  category: boolean;
  confidence: boolean;
  contentHash: boolean;
  trustLevel: boolean;
  quarantinedReason: boolean;
  userId: boolean;
  sessionId: boolean;
  agentId: boolean;
  docLen: boolean;
  bm25Tables: boolean;
  scopeGrants: boolean;
  entities: boolean;
  summaries: boolean;
  tenantQuotas: boolean;
  webhooks: boolean;
}

const OPTIONAL_COLUMNS: Array<[keyof MemoriesSchemaCaps, string]> = [
  ["validFrom", "valid_from"],
  ["validTo", "valid_to"],
  ["ingestedAt", "ingested_at"],
  ["supersedesId", "supersedes_id"],
  ["supersededById", "superseded_by_id"],
  ["speaker", "speaker"],
  ["category", "category"],
  ["confidence", "confidence"],
  ["contentHash", "content_hash"],
  ["trustLevel", "trust_level"],
  ["quarantinedReason", "quarantined_reason"],
  ["userId", "user_id"],
  ["sessionId", "session_id"],
  ["agentId", "agent_id"],
  ["docLen", "doc_len"],
];

/** Column list for a Memory. Never selects the (large) embedding vector. */
function cols(alias = "", caps?: MemoriesSchemaCaps): string {
  const p = alias ? `${alias}.` : "";
  const base = [
    "namespace",
    "key",
    "text",
    "source",
    "metadata",
    "revision",
    "created_at",
    "updated_at",
    "expires_at",
  ];
  if (caps) {
    for (const [capKey, colName] of OPTIONAL_COLUMNS) {
      if (capKey !== "docLen" && capKey !== "contentHash" && caps[capKey]) {
        base.push(colName);
      }
    }
  }
  return base
    .map((c) => p + c)
    .concat(`(${p}embedding_model IS NOT NULL) AS embedded`)
    .join(", ");
}

function toIso(v: unknown): string | null {
  return v ? new Date(v as string | number | Date).toISOString() : null;
}

function toMemory(r: Row): Memory {
  const m: Memory = {
    namespace: r.namespace,
    key: r.key,
    text: r.text,
    source: r.source,
    metadata: r.metadata,
    revision: r.revision,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    embedded: Boolean(r.embedded),
  };
  if (r.id !== undefined) m.id = String(r.id);
  if (r.valid_from !== undefined) m.validFrom = toIso(r.valid_from);
  if (r.valid_to !== undefined) m.validTo = toIso(r.valid_to);
  if (r.ingested_at !== undefined) m.ingestedAt = new Date(r.ingested_at).toISOString();
  if (r.supersedes_id !== undefined) m.supersedesId = r.supersedes_id ? String(r.supersedes_id) : null;
  if (r.superseded_by_id !== undefined) m.supersededById = r.superseded_by_id ? String(r.superseded_by_id) : null;
  if (r.speaker !== undefined) m.speaker = r.speaker ?? null;
  if (r.category !== undefined) m.category = r.category ?? null;
  if (r.confidence !== undefined) m.confidence = r.confidence === null ? null : Number(r.confidence);
  if (r.trust_level !== undefined) m.trustLevel = r.trust_level;
  if (r.quarantined_reason !== undefined) m.quarantinedReason = r.quarantined_reason ?? null;
  if (r.user_id !== undefined) m.userId = r.user_id ?? null;
  if (r.session_id !== undefined) m.sessionId = r.session_id ?? null;
  if (r.agent_id !== undefined) m.agentId = r.agent_id ?? null;
  return m;
}

const NOT_EXPIRED = "(expires_at IS NULL OR expires_at > now())";

export type TenantTxRunner = <T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
) => Promise<T>;

export interface AuditHook {
  record(txOrPool: Queryable | pg.Pool, event: Record<string, unknown>): Promise<void>;
}

export interface MetricsHook {
  observeSearchLatency?(ms: number, status?: string): void;
}

export interface StoreDeps {
  pool: pg.Pool;
  embedder: Embedder;
  log: Logger;
  queryTimeoutMs?: number;
  bm25?: Bm25Backend;
  signals?: readonly RetrievalSignal[];
  withTenant?: TenantTxRunner;
  audit?: AuditHook;
  metrics?: MetricsHook;
  reranker?: Reranker;
  rerankCache?: RerankCache;
  entityService?: EntityService;
  scopeAuthorizer?: ScopeAuthorizer;
  explainService?: ExplainService;
  dedupeService?: DedupeService;
  quotaService?: QuotaService;
  consolidationService?: ConsolidationService;
  webhookService?: WebhookService;
  piiDefaultPolicy?: PiiPolicy;
  piiHmacSecret?: string;
  enforceQuotasOnPut?: boolean;
  enableWriteDedupe?: boolean;
}

/**
 * All memory operations. Every method takes the authenticated Principal and scopes EVERY query
 * by tenant_id: tenant isolation lives in one place instead of being sprinkled over routes.
 */
export class MemoryStore {
  private readonly pool: pg.Pool;
  private readonly embedder: Embedder;
  private readonly log: Logger;
  private readonly queryTimeoutMs: number;
  private readonly bm25: Bm25Backend;
  private readonly signals: readonly RetrievalSignal[];
  private readonly withTenant?: TenantTxRunner;
  private readonly audit?: AuditHook;
  private readonly metrics?: MetricsHook;
  private readonly reranker?: Reranker;
  private readonly rerankCache?: RerankCache;
  private readonly entityService?: EntityService;
  private readonly scopeAuthorizer?: ScopeAuthorizer;
  private readonly explainService?: ExplainService;
  private readonly dedupeService?: DedupeService;
  private readonly quotaService?: QuotaService;
  private readonly consolidationService?: ConsolidationService;
  private webhookService?: WebhookService;
  private readonly piiDefaultPolicy: PiiPolicy;
  private readonly piiHmacSecret?: string;
  private readonly enforceQuotasOnPut: boolean;
  private readonly enableWriteDedupe: boolean;
  private iterativeScan: Promise<boolean> | null = null;
  private schemaCaps: Promise<MemoriesSchemaCaps> | null = null;

  constructor(deps: StoreDeps) {
    this.pool = deps.pool;
    this.embedder = deps.embedder;
    this.log = deps.log;
    this.queryTimeoutMs = deps.queryTimeoutMs ?? 3_000;
    this.bm25 = deps.bm25 ?? new PostgresBm25Backend();
    this.signals = deps.signals ?? DEFAULT_SIGNALS;
    this.withTenant = deps.withTenant;
    this.audit = deps.audit;
    this.metrics = deps.metrics;
    this.reranker = deps.reranker;
    this.rerankCache = deps.rerankCache;
    this.entityService = deps.entityService;
    this.scopeAuthorizer = deps.scopeAuthorizer;
    this.explainService = deps.explainService;
    this.dedupeService = deps.dedupeService;
    this.quotaService = deps.quotaService;
    this.consolidationService = deps.consolidationService;
    this.webhookService = deps.webhookService;
    this.piiDefaultPolicy = deps.piiDefaultPolicy ?? "allow";
    this.piiHmacSecret = deps.piiHmacSecret;
    this.enforceQuotasOnPut = deps.enforceQuotasOnPut ?? false;
    this.enableWriteDedupe = deps.enableWriteDedupe ?? false;
  }

  private runTx<T>(tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    if (this.withTenant) return this.withTenant(this.pool, tenantId, fn);
    return withTx(this.pool, fn);
  }

  private async runRead<T>(tenantId: string, fn: (client: Queryable) => Promise<T>): Promise<T> {
    if (this.withTenant) return this.withTenant(this.pool, tenantId, fn);
    return fn(this.pool);
  }

  private getSchemaCaps(): Promise<MemoriesSchemaCaps> {
    this.schemaCaps ??= (async () => {
      const colRes = await this.pool.query(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'memories'`,
      );
      const present = new Set<string>(colRes.rows.map((r: Row) => String(r.column_name)));
      const tblRes = await this.pool.query(
        `SELECT (to_regclass('bm25_namespace_stats') IS NOT NULL
                 AND to_regclass('memory_terms') IS NOT NULL) AS has_bm25,
                (to_regclass('scope_grants') IS NOT NULL) AS has_scope_grants,
                (to_regclass('entities') IS NOT NULL AND to_regclass('memory_entities') IS NOT NULL) AS has_entities,
                (to_regclass('summaries') IS NOT NULL) AS has_summaries,
                (to_regclass('tenant_quotas') IS NOT NULL) AS has_quotas,
                (to_regclass('webhooks') IS NOT NULL) AS has_webhooks`,
      );
      const caps: MemoriesSchemaCaps = {
        validFrom: present.has("valid_from"),
        validTo: present.has("valid_to"),
        ingestedAt: present.has("ingested_at"),
        supersedesId: present.has("supersedes_id"),
        supersededById: present.has("superseded_by_id"),
        speaker: present.has("speaker"),
        category: present.has("category"),
        confidence: present.has("confidence"),
        contentHash: present.has("content_hash"),
        trustLevel: present.has("trust_level"),
        quarantinedReason: present.has("quarantined_reason"),
        userId: present.has("user_id"),
        sessionId: present.has("session_id"),
        agentId: present.has("agent_id"),
        docLen: present.has("doc_len"),
        bm25Tables: Boolean(tblRes.rows[0]?.has_bm25),
        scopeGrants: Boolean(tblRes.rows[0]?.has_scope_grants),
        entities: Boolean(tblRes.rows[0]?.has_entities),
        summaries: Boolean(tblRes.rows[0]?.has_summaries),
        tenantQuotas: Boolean(tblRes.rows[0]?.has_quotas),
        webhooks: Boolean(tblRes.rows[0]?.has_webhooks),
      };
      return caps;
    })().catch((err) => {
      this.schemaCaps = null;
      throw err;
    });
    return this.schemaCaps;
  }

  // ---- write ---------------------------------------------------------------------------

  async put(p: Principal, raw: unknown, opts: { idempotencyKey?: string } = {}): Promise<PutResult> {
    const parsedInput = parseWith(putSchema, raw);
    const caps = await this.getSchemaCaps();

    // C4: Apply per-tenant PII policy (allow / redact / tokenize) before storing.
    let piiPolicy: PiiPolicy = this.piiDefaultPolicy;
    if (this.quotaService && caps.tenantQuotas) {
      if (this.enforceQuotasOnPut && (parsedInput.expectedRevision ?? 0) === 0) {
        await this.quotaService.checkWriteQuota(p.tenantId, 1);
      }
      const quota = await this.quotaService.getQuota(p.tenantId).catch(() => null);
      if (quota) piiPolicy = quota.piiPolicy;
    }
    const piiRes = applyPiiPolicy(parsedInput.text, piiPolicy, this.piiHmacSecret);
    const input = piiRes.modified ? { ...parsedInput, text: piiRes.text } : parsedInput;

    const key = input.key ?? randomUUID();
    const expected = input.expectedRevision ?? 0;
    const ttlGiven = input.ttlSeconds !== undefined;

    const result = await this.runTx(p.tenantId, async (c) => {
      // 1. Idempotent replay: if we already did this exact request, return that result.
      let requestHash = "";
      if (opts.idempotencyKey) {
        requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const claimed = await c.query(
          "INSERT INTO idempotency_keys (tenant_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING key",
          [p.tenantId, opts.idempotencyKey, requestHash],
        );
        if (claimed.rowCount === 0) {
          const prior = (
            await c.query("SELECT request_hash, memory_id, revision FROM idempotency_keys WHERE tenant_id = $1 AND key = $2", [
              p.tenantId,
              opts.idempotencyKey,
            ])
          ).rows[0];
          if (prior) {
            if (prior.request_hash !== requestHash) throw new IdempotencyError();
            const snap = (
              await c.query(
                `SELECT m.namespace, m.key, r.text, r.source, r.metadata, r.revision, m.created_at, r.created_at AS updated_at,
                        m.expires_at, (m.embedding_model IS NOT NULL AND m.revision = r.revision) AS embedded
                   FROM memories m JOIN memory_revisions r ON r.memory_id = m.id
                  WHERE m.id = $1 AND r.revision = $2`,
                [prior.memory_id, prior.revision],
              )
            ).rows[0];
            if (snap) return { memory: toMemory(snap), created: snap.revision === 1, replayed: true };
          }
        }
      }

      // Resolve optional supersedesKey when 002 columns exist.
      let supersedesId: string | undefined;
      if (input.supersedesKey && caps.supersedesId) {
        const prev = await c.query(
          "SELECT id FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3",
          [p.tenantId, input.namespace, input.supersedesKey],
        );
        if (!prev.rows[0]) {
          throw new NotFoundError(`no memory ${input.namespace}/${input.supersedesKey} to supersede`);
        }
        supersedesId = String(prev.rows[0].id);
      }

      // 2. The write itself. Compare-and-swap on `revision` happens inside one SQL statement,
      //    so two racing writers cannot both succeed.
      let row: Row | undefined;
      let created = false;
      const colSql = cols("", caps);
      const extraInsertCols: string[] = [];
      const extraInsertVals: unknown[] = [];

      if (caps.validFrom && input.validFrom !== undefined) {
        extraInsertCols.push("valid_from");
        extraInsertVals.push(input.validFrom);
      }
      if (caps.validTo && input.validTo !== undefined) {
        extraInsertCols.push("valid_to");
        extraInsertVals.push(input.validTo);
      }
      if (caps.supersedesId && supersedesId !== undefined) {
        extraInsertCols.push("supersedes_id");
        extraInsertVals.push(supersedesId);
      }
      if (caps.speaker && input.speaker !== undefined) {
        extraInsertCols.push("speaker");
        extraInsertVals.push(input.speaker);
      }
      if (caps.category && input.category !== undefined) {
        extraInsertCols.push("category");
        extraInsertVals.push(input.category);
      }
      if (caps.confidence && input.confidence !== undefined) {
        extraInsertCols.push("confidence");
        extraInsertVals.push(input.confidence);
      }
      if (caps.contentHash) {
        extraInsertCols.push("content_hash");
        extraInsertVals.push(createHash("sha256").update(input.text).digest("hex"));
      }
      if (caps.trustLevel && input.trustLevel !== undefined) {
        extraInsertCols.push("trust_level");
        extraInsertVals.push(input.trustLevel);
      }
      if (caps.userId && input.userId !== undefined) {
        extraInsertCols.push("user_id");
        extraInsertVals.push(input.userId);
      }
      if (caps.sessionId && input.sessionId !== undefined) {
        extraInsertCols.push("session_id");
        extraInsertVals.push(input.sessionId);
      }
      if (caps.agentId && input.agentId !== undefined) {
        extraInsertCols.push("agent_id");
        extraInsertVals.push(input.agentId);
      }

      if (expected === 0) {
        // An expired-but-not-yet-swept row must not block re-creating the same key.
        await c.query(
          "DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND expires_at <= now()",
          [p.tenantId, input.namespace, key],
        );
        const baseParams: unknown[] = [
          p.tenantId,
          input.namespace,
          key,
          input.text,
          input.source,
          JSON.stringify(input.metadata ?? {}),
          input.ttlSeconds ?? null,
        ];
        const allCols = [
          "tenant_id",
          "namespace",
          "key",
          "text",
          "source",
          "metadata",
          "revision",
          "expires_at",
          ...extraInsertCols,
        ];
        const placeholders = [
          "$1",
          "$2",
          "$3",
          "$4",
          "$5",
          "$6",
          "1",
          "now() + make_interval(secs => $7::double precision)",
          ...extraInsertVals.map((_, idx) => `$${baseParams.length + idx + 1}`),
        ];
        row = (
          await c.query(
            `INSERT INTO memories (${allCols.join(", ")})
             VALUES (${placeholders.join(", ")})
             ON CONFLICT (tenant_id, namespace, key) DO NOTHING
             RETURNING id, ${colSql}`,
            [...baseParams, ...extraInsertVals],
          )
        ).rows[0];
        if (!row) {
          const current = await this.currentRevision(c, p, input.namespace, key);
          throw new ConflictError(
            `memory already exists at revision ${current}; pass expectedRevision=${current} to update it`,
            current ?? 0,
          );
        }
        created = true;
      } else {
        const updateParams: unknown[] = [
          p.tenantId,
          input.namespace,
          key,
          expected,
          input.text,
          input.source,
          JSON.stringify(input.metadata ?? {}),
          ttlGiven,
          input.ttlSeconds ?? null,
        ];
        const extraSets: string[] = [];
        for (let i = 0; i < extraInsertCols.length; i++) {
          extraSets.push(`${extraInsertCols[i]} = $${updateParams.length + 1}`);
          updateParams.push(extraInsertVals[i]);
        }
        const extraSetSql = extraSets.length > 0 ? `, ${extraSets.join(", ")}` : "";
        row = (
          await c.query(
            `UPDATE memories
                SET text = $5, source = $6, metadata = $7, revision = revision + 1, updated_at = now(),
                    -- keep the vector if the text did not change; otherwise it must be recomputed
                    embedding = CASE WHEN text IS DISTINCT FROM $5 THEN NULL ELSE embedding END,
                    embedding_model = CASE WHEN text IS DISTINCT FROM $5 THEN NULL ELSE embedding_model END,
                    expires_at = CASE WHEN $8::boolean THEN now() + make_interval(secs => $9::double precision) ELSE expires_at END${extraSetSql}
              WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND revision = $4
              RETURNING id, ${colSql}`,
            updateParams,
          )
        ).rows[0];
        if (!row) {
          const current = await this.currentRevision(c, p, input.namespace, key);
          if (current === null) throw new NotFoundError(`no memory ${input.namespace}/${key} to update`);
          throw new ConflictError(`stale write: expected revision ${expected} but it is at ${current}`, current);
        }
      }

      if (supersedesId && caps.supersededById && caps.validTo) {
        const closeAt = input.validFrom ?? null;
        await c.query(
          `UPDATE memories
              SET superseded_by_id = $2,
                  valid_to = COALESCE(valid_to, COALESCE($3::timestamptz, now()))
            WHERE id = $1 AND tenant_id = $4`,
          [supersedesId, row.id, closeAt, p.tenantId],
        );
      }

      // 3. History, idempotency pointer and the embed job: same transaction as the write.
      await c.query(
        "INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor) VALUES ($1, $2, $3, $4, $5, $6)",
        [row.id, row.revision, row.text, row.source, JSON.stringify(row.metadata), p.keyName],
      );
      if (opts.idempotencyKey) {
        await c.query(
          "UPDATE idempotency_keys SET memory_id = $3, revision = $4 WHERE tenant_id = $1 AND key = $2",
          [p.tenantId, opts.idempotencyKey, row.id, row.revision],
        );
      }
      if (!row.embedded) await enqueue(c, EMBED_QUEUE, { memoryId: row.id }, { dedupeKey: row.id });

      if (this.audit) {
        await this.audit.record(c, {
          tenantId: p.tenantId,
          keyId: p.keyId,
          actor: p.keyName,
          action: created ? "memory.create" : "memory.update",
          resourceType: "memory",
          resourceRef: createHash("sha256").update(`${input.namespace}:${key}`).digest("hex").slice(0, 32),
          outcome: "ok",
        });
      }

      if (this.entityService && caps.entities) {
        await c.query("SAVEPOINT sp_entity_link");
        try {
          await this.entityService.upsertAndLinkEntities(
            p,
            { namespace: row.namespace, memoryId: String(row.id), text: String(row.text) },
            { client: c },
          );
          await c.query("RELEASE SAVEPOINT sp_entity_link");
        } catch (err) {
          await c.query("ROLLBACK TO SAVEPOINT sp_entity_link");
          this.log.warn({ err: (err as Error).message }, "entity linking failed during put");
        }
      }

      const mem = toMemory(row);
      if (piiRes.piiFlags.length > 0) mem.piiFlags = piiRes.piiFlags;
      return { memory: mem, created, replayed: false };
    });

    if (!result.replayed && this.webhookService && caps.webhooks) {
      void this.webhookService
        .dispatch(p.tenantId, result.created ? "memory.created" : "memory.updated", {
          memoryId: result.memory.id,
          namespace: result.memory.namespace,
          key: result.memory.key,
          revision: result.memory.revision,
        })
        .catch(() => undefined);
    }

    return result;
  }

  private async currentRevision(c: Queryable, p: Principal, namespace: string, key: string): Promise<number | null> {
    const r = await c.query(
      "SELECT revision FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3",
      [p.tenantId, namespace, key],
    );
    return r.rows[0]?.revision ?? null;
  }

  // ---- read ----------------------------------------------------------------------------

  async get(p: Principal, raw: unknown): Promise<Memory> {
    const { namespace, key } = parseWith(refSchema, raw);
    const caps = await this.getSchemaCaps();
    const r = await this.runRead(p.tenantId, (c) =>
      c.query(
        `SELECT ${cols("", caps)} FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND ${NOT_EXPIRED}`,
        [p.tenantId, namespace, key],
      ),
    );
    if (!r.rows[0]) throw new NotFoundError(`no memory ${namespace}/${key}`);
    return toMemory(r.rows[0]);
  }

  /** Keyset pagination by key: stable under concurrent writes and O(log n) per page. */
  async list(p: Principal, raw: unknown): Promise<{ items: Memory[]; nextCursor: string | null }> {
    const { namespace, limit, after } = parseWith(listSchema, raw);
    const caps = await this.getSchemaCaps();
    const r = await this.runRead(p.tenantId, (c) =>
      c.query(
        `SELECT ${cols("", caps)} FROM memories
          WHERE tenant_id = $1 AND namespace = $2 AND ($3::text IS NULL OR key > $3) AND ${NOT_EXPIRED}
          ORDER BY key LIMIT $4`,
        [p.tenantId, namespace, after ?? null, limit + 1],
      ),
    );
    const page = r.rows.slice(0, limit).map(toMemory);
    return { items: page, nextCursor: r.rows.length > limit ? page[page.length - 1]!.key : null };
  }

  async history(p: Principal, raw: unknown): Promise<Revision[]> {
    const { namespace, key } = parseWith(refSchema, raw);
    const r = await this.runRead(p.tenantId, (c) =>
      c.query(
        `SELECT r.revision, r.text, r.source, r.metadata, r.actor, r.created_at
           FROM memory_revisions r JOIN memories m ON m.id = r.memory_id
          WHERE m.tenant_id = $1 AND m.namespace = $2 AND m.key = $3
          ORDER BY r.revision DESC`,
        [p.tenantId, namespace, key],
      ),
    );
    if (r.rows.length === 0) throw new NotFoundError(`no memory ${namespace}/${key}`);
    return r.rows.map((x: Row) => ({
      revision: x.revision,
      text: x.text,
      source: x.source,
      metadata: x.metadata,
      actor: x.actor,
      createdAt: new Date(x.created_at).toISOString(),
    }));
  }

  // ---- forget --------------------------------------------------------------------------

  /** Hard delete. Revisions and idempotency pointers go with it via ON DELETE CASCADE. */
  async delete(p: Principal, raw: unknown): Promise<boolean> {
    const { namespace, key } = parseWith(refSchema, raw);
    const caps = await this.getSchemaCaps();
    const deletedId = await this.runTx(p.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(
        "DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 RETURNING id",
        [p.tenantId, namespace, key],
      );
      const id = r.rows[0]?.id ? String(r.rows[0].id) : null;
      if (id && this.consolidationService && caps.summaries) {
        await c.query("SAVEPOINT sp_del_summary_inv");
        try {
          await this.consolidationService.invalidateSummariesForMemories(p, [id], { client: c });
          await c.query("RELEASE SAVEPOINT sp_del_summary_inv");
        } catch {
          await c.query("ROLLBACK TO SAVEPOINT sp_del_summary_inv");
        }
      }
      return id;
    });
    if (deletedId && this.webhookService && caps.webhooks) {
      void this.webhookService
        .dispatch(p.tenantId, "memory.deleted", { memoryId: deletedId, namespace, key })
        .catch(() => undefined);
    }
    return deletedId !== null;
  }

  async deleteNamespace(p: Principal, namespace: string): Promise<number> {
    const { namespace: ns } = parseWith(refSchema.pick({ namespace: true }), { namespace });
    const caps = await this.getSchemaCaps();
    const deletedIds = await this.runTx(p.tenantId, async (c) => {
      const r = await c.query<{ id: string }>(
        "DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2 RETURNING id",
        [p.tenantId, ns],
      );
      const ids = r.rows.map((x) => String(x.id));
      if (ids.length > 0 && this.consolidationService && caps.summaries) {
        await c.query("SAVEPOINT sp_del_ns_summary_inv");
        try {
          await this.consolidationService.invalidateSummariesForMemories(p, ids, { client: c });
          await c.query("RELEASE SAVEPOINT sp_del_ns_summary_inv");
        } catch {
          await c.query("ROLLBACK TO SAVEPOINT sp_del_ns_summary_inv");
        }
      }
      return ids;
    });
    if (deletedIds.length > 0 && this.webhookService && caps.webhooks) {
      void this.webhookService
        .dispatch(p.tenantId, "namespace.deleted", { namespace: ns, deletedCount: deletedIds.length })
        .catch(() => undefined);
    }
    return deletedIds.length;
  }

  // ---- multi-signal hybrid search & context assembly -----------------------------------

  async search(p: Principal, raw: unknown): Promise<SearchResult> {
    const t0 = performance.now();
    const q = parseWith(searchSchema, raw);

    if (q.enableMultiHop) {
      const mh = await executeMultiHop<SearchHit>(
        q.query,
        async (subquery) => {
          const sub = await this.runSingleSearch(p, { ...q, query: subquery, enableMultiHop: false });
          return sub.hits;
        },
        {
          maxHops: 3,
          dedupeKey: (h) => `${h.memory.namespace}:${h.memory.key}`,
        },
      );
      const firstPass = await this.runSingleSearch(p, { ...q, enableMultiHop: false });
      const seen = new Set(firstPass.hits.map((h) => `${h.memory.namespace}:${h.memory.key}`));
      const mergedHits = [...firstPass.hits];
      for (const h of mh.hits) {
        const k = `${h.memory.namespace}:${h.memory.key}`;
        if (!seen.has(k)) {
          seen.add(k);
          mergedHits.push(h);
        }
      }
      const trimmedHits = mergedHits.slice(0, q.limit);
      return {
        ...firstPass,
        hits: trimmedHits,
        abstained: trimmedHits.length === 0 ? true : firstPass.abstained && mh.hits.length === 0,
        multiHop: {
          strategy: mh.plan.strategy,
          isMultiHop: mh.plan.isMultiHop,
          stages: mh.stages,
        },
      };
    }

    return this.runSingleSearch(p, q, t0);
  }

  private async runSingleSearch(p: Principal, q: SearchInput, startedAt = performance.now()): Promise<SearchResult> {
    const caps = await this.getSchemaCaps();

    // B3: Query rewriting + time-intent parsing
    const rewrite = q.recentTurns?.length ? rewriteQuery(q.query, q.recentTurns) : null;
    const effectiveQuery = rewrite?.changed ? rewrite.rewrittenQuery : q.query;
    const timeIntent =
      q.asOf === undefined && q.timeRange === undefined ? parseTimeIntent(effectiveQuery, new Date()) : null;
    const effectiveQ: SearchInput = {
      ...q,
      query: effectiveQuery,
      ...(timeIntent?.asOf ? { asOf: timeIntent.asOf } : {}),
      ...(timeIntent?.timeRange ? { timeRange: timeIntent.timeRange } : {}),
    };

    let vector: string | null = null;
    let degraded = false;
    try {
      const [v] = await this.embedder.embed([effectiveQ.query], {
        kind: "query",
        signal: AbortSignal.timeout(this.queryTimeoutMs),
      });
      if (v) vector = toVectorLiteral(v);
    } catch (err) {
      degraded = true;
      this.log.warn({ err: (err as Error).message }, "query embedding failed; keyword-only search");
    }

    // A4: Resolve entities mentioned in the query (or explicit entityIds)
    const entityLinkedIds = new Set<string>();
    if (effectiveQ.entityIds?.length) {
      try {
        const res = await this.pool.query<{ memory_id: string }>(
          "SELECT DISTINCT memory_id FROM memory_entities WHERE tenant_id = $1 AND entity_id = ANY($2::uuid[])",
          [p.tenantId, effectiveQ.entityIds],
        );
        for (const r of res.rows) entityLinkedIds.add(String(r.memory_id));
      } catch {
        // ignore if memory_entities absent
      }
    }
    if (this.entityService && caps.entities) {
      try {
        const resolved = await this.entityService.resolveQueryEntityIds(p, effectiveQ.namespace, effectiveQ.query);
        for (const mid of resolved.memoryIds) entityLinkedIds.add(mid);
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, "entity query resolution failed");
      }
    }

    const candidatesLimit = Math.min(200, Math.max(30, effectiveQ.limit * 5));
    const maxDistance = effectiveQ.minSimilarity === undefined ? 2 : 1 - effectiveQ.minSimilarity;
    const iterative = vector ? await this.supportsIterativeScan() : false;

    const requestedScopes = (effectiveQ.scopes ?? [])
      .map((s) => {
        const idx = s.indexOf(":");
        if (idx <= 0) return null;
        const scopeType = s.slice(0, idx);
        const scopeId = s.slice(idx + 1);
        if (
          scopeType === "user" ||
          scopeType === "session" ||
          scopeType === "agent" ||
          scopeType === "org" ||
          scopeType === "shared"
        ) {
          return { scopeType, scopeId };
        }
        return null;
      })
      .filter((x): x is { scopeType: "user" | "session" | "agent" | "org" | "shared"; scopeId: string } => x !== null);

    const filterBuilt = buildFilterPredicates(effectiveQ, caps, 7);
    let extraWhereSql = filterBuilt.extraWhereSql;
    const extraParams = [...filterBuilt.extraParams];
    if (this.scopeAuthorizer && caps.scopeGrants && caps.userId && caps.sessionId && caps.agentId) {
      const scopeSql = this.scopeAuthorizer.buildScopeSqlFilter(p, {
        alias: "m",
        startParamIndex: 7 + extraParams.length,
        requiredPermission: "read",
        ...(requestedScopes.length > 0 ? { requestedScopes } : {}),
      });
      if (scopeSql.sql) {
        extraWhereSql = `${extraWhereSql}\n${scopeSql.sql}`;
        extraParams.push(...scopeSql.params);
      }
    }

    const { vecRows, bm25Res, memoryRows } = await this.runTx(p.tenantId, async (c) => {
      let vecHits: Array<{ id: string; dist: number }> = [];
      if (vector) {
        await c.query("SELECT set_config('hnsw.ef_search', $1, true)", [
          String(Math.min(1000, Math.max(100, candidatesLimit * 2))),
        ]);
        if (iterative) await c.query("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)");
        const vr = await c.query(
          `SELECT id, dist
             FROM (
               SELECT m.id, m.embedding <=> $3::vector AS dist
                 FROM memories m
                WHERE m.tenant_id = $1 AND m.namespace = $2
                  AND m.embedding IS NOT NULL AND m.embedding_model = $5
                  AND (m.expires_at IS NULL OR m.expires_at > now())
                  ${extraWhereSql}
                ORDER BY m.embedding <=> $3::vector
                LIMIT $4
             ) v
            WHERE dist <= $6`,
          [p.tenantId, effectiveQ.namespace, vector, candidatesLimit, this.embedder.model, maxDistance, ...extraParams],
        );
        vecHits = vr.rows.map((r: Row) => ({ id: String(r.id), dist: Number(r.dist) }));
      }

      let bm25Out: { hits: Bm25Hit[]; queryTermCount: number; sumQueryIdf: number };
      if (caps.bm25Tables && caps.docLen) {
        bm25Out = await this.bm25.search(c, {
          tenantId: p.tenantId,
          namespace: effectiveQ.namespace,
          query: effectiveQ.query,
          limit: candidatesLimit,
          extraWhereSql,
          extraParams,
        });
      } else {
        const terms = [...new Set((effectiveQ.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32))];
        const tsquery = terms.join(" | ");
        if (!tsquery) {
          bm25Out = { hits: [], queryTermCount: 0, sumQueryIdf: 0 };
        } else {
          const fr = await c.query(
            `SELECT m.id, ts_rank_cd(m.tsv, query) AS rank
               FROM memories m, to_tsquery('english', $3) query
              WHERE m.tenant_id = $1 AND m.namespace = $2 AND m.tsv @@ query
                AND (m.expires_at IS NULL OR m.expires_at > now())
                ${extraWhereSql.replaceAll(/\$([0-9]+)/g, (_, n) => `$${Number(n) - 2}`)}
              ORDER BY rank DESC
              LIMIT $4`,
            [p.tenantId, effectiveQ.namespace, tsquery, candidatesLimit, ...extraParams],
          );
          bm25Out = {
            hits: fr.rows.map((r: Row) => ({
              memoryId: String(r.id),
              score: Number(r.rank),
              matchedTerms: 1,
              docLen: 1,
            })),
            queryTermCount: terms.length,
            sumQueryIdf: terms.length,
          };
        }
      }

      const ids = [...new Set([...vecHits.map((v) => v.id), ...bm25Out.hits.map((b) => b.memoryId)])];
      let rows: Row[] = [];
      if (ids.length > 0) {
        rows = (
          await c.query(
            `SELECT m.id, ${cols("m", caps)}
               FROM memories m
              WHERE m.id = ANY($1::uuid[]) AND m.tenant_id = $2`,
            [ids, p.tenantId],
          )
        ).rows;
      }

      return { vecRows: vecHits, bm25Res: bm25Out, memoryRows: rows };
    });

    const vecById = new Map(vecRows.map((v) => [v.id, 1 - v.dist]));
    const bm25ById = new Map(bm25Res.hits.map((b) => [b.memoryId, b]));
    const candidates: RetrievalCandidate[] = memoryRows.map((r) => {
      const id = String(r.id);
      const sim = vecById.get(id);
      const b = bm25ById.get(id);
      return {
        id,
        memory: toMemory(r),
        similarity: sim === undefined ? null : sim,
        bm25Raw: b ? b.score : null,
        bm25MatchedTerms: b ? b.matchedTerms : 0,
        ...(entityLinkedIds.has(id) ? { entityBoost: 1 } : {}),
      };
    });

    const maxSimilarity = candidates.reduce((mx, c) => Math.max(mx, c.similarity ?? 0), 0);
    const maxBm25Raw = candidates.reduce((mx, c) => Math.max(mx, c.bm25Raw ?? 0), 0);

    const out = scoreAndRankCandidates(
      candidates,
      {
        query: effectiveQ.query,
        asOf: effectiveQ.asOf,
        timeRange: effectiveQ.timeRange,
        filters: effectiveQ.filters,
        vectorAvailable: Boolean(vector),
        bm25QueryTermCount: bm25Res.queryTermCount,
        bm25SumQueryIdf: bm25Res.sumQueryIdf,
        maxSimilarity,
        maxBm25Raw,
        nowMs: Date.now(),
        queryHints: extractQueryHints(effectiveQ.query),
        hasEntityBoost: entityLinkedIds.size > 0,
      },
      {
        limit: effectiveQ.rerank && this.reranker ? Math.max(effectiveQ.limit, 50) : effectiveQ.limit,
        weights: effectiveQ.weights,
        abstentionThreshold: effectiveQ.abstentionThreshold,
        explain: effectiveQ.explain,
        assembleContext: effectiveQ.assembleContext,
        tokenBudget: effectiveQ.tokenBudget,
        signals: this.signals,
      },
    );

    let finalHits = out.hits;
    let reranked = false;
    let rerankModel: string | undefined;
    let rerankResp: RerankResponse | undefined;
    if (effectiveQ.rerank && this.reranker && finalHits.length > 0) {
      rerankResp = await this.reranker.rerank(
        effectiveQ.query,
        finalHits.map((h) => ({
          id: h.memory.id ?? h.memory.key,
          text: h.memory.text,
          revision: h.memory.revision,
          baseScore: h.score,
          validFrom: h.memory.validFrom ?? null,
          updatedAt: h.memory.updatedAt,
          createdAt: h.memory.createdAt,
        })),
        { topK: effectiveQ.limit },
      );
      if (!rerankResp.degraded) {
        reranked = true;
        rerankModel = rerankResp.model;
        finalHits = rerankResp.results.slice(0, effectiveQ.limit).map((r, rankIdx) => {
          const hit = finalHits[r.index]!;
          return {
            ...hit,
            rerankScore: r.score,
            ...(hit.explain
              ? {
                  explain: {
                    ...hit.explain,
                    rerankScore: r.score,
                    rerankRank: rankIdx + 1,
                  },
                }
              : {}),
          };
        });
      }
    } else {
      finalHits = finalHits.slice(0, effectiveQ.limit);
    }

    if (effectiveQ.explain && this.explainService) {
      const explained = this.explainService.formatHits(finalHits, { rerankResults: rerankResp });
      finalHits = finalHits.map((h, i) => ({
        ...h,
        explain: {
          bm25Raw: explained[i]!.bm25Raw,
          bm25MatchedTerms: explained[i]!.bm25MatchedTerms,
          signals: explained[i]!.signals,
          weightsUsed: explained[i]!.weightsUsed,
          signalContributions: explained[i]!.signalContributions,
          whyIncluded: explained[i]!.whyIncluded,
          ...(explained[i]!.rerankScore !== undefined
            ? { rerankScore: explained[i]!.rerankScore, rerankRank: explained[i]!.rerankRank }
            : {}),
        },
      }));
    }

    if (this.metrics?.observeSearchLatency) {
      this.metrics.observeSearchLatency(performance.now() - startedAt, degraded ? "degraded" : "ok");
    }

    return {
      hits: finalHits,
      degraded,
      confidence: out.confidence,
      abstained: out.abstained,
      ...(out.abstentionReason ? { abstentionReason: out.abstentionReason } : {}),
      ...(out.context ? { context: out.context } : {}),
      ...(rewrite?.changed ? { rewrittenQuery: rewrite.rewrittenQuery } : {}),
      ...(reranked ? { reranked: true, rerankModel } : {}),
      ...(timeIntent?.matchedExpression
        ? {
            parsedTimeIntent: {
              ...(timeIntent.asOf ? { asOf: timeIntent.asOf } : {}),
              ...(timeIntent.timeRange ? { timeRange: timeIntent.timeRange } : {}),
              matchedExpression: timeIntent.matchedExpression,
            },
          }
        : {}),
    };
  }

  async assembleContext(p: Principal, raw: unknown): Promise<SearchResult> {
    const parsed = parseWith(contextSchema, raw);
    return this.search(p, parsed);
  }

  private supportsIterativeScan(): Promise<boolean> {
    this.iterativeScan ??= vectorVersion(this.pool).then(([major, minor]) => major > 0 || minor >= 8);
    return this.iterativeScan;
  }
}

function buildFilterPredicates(
  q: SearchInput,
  caps: MemoriesSchemaCaps,
  startParamIndex: number,
): { extraWhereSql: string; extraParams: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (expr: (idx: number) => string, val: unknown) => {
    const idx = startParamIndex + params.length;
    clauses.push(expr(idx));
    params.push(val);
  };

  if (caps.trustLevel) {
    if (!q.includeQuarantined && q.filters?.trustLevel !== "quarantined") {
      clauses.push("AND m.trust_level <> 'quarantined'");
    }
    if (q.filters?.trustLevel) {
      add((i) => `AND m.trust_level = $${i}`, q.filters.trustLevel);
    }
  }

  if (q.asOf) {
    if (caps.validFrom && caps.validTo) {
      add(
        (i) =>
          `AND COALESCE(m.valid_from, m.created_at) <= $${i}::timestamptz AND (m.valid_to IS NULL OR m.valid_to > $${i}::timestamptz)`,
        q.asOf,
      );
    } else {
      add((i) => `AND m.created_at <= $${i}::timestamptz`, q.asOf);
    }
  }

  if (q.timeRange?.from) {
    if (caps.validTo) {
      add((i) => `AND (m.valid_to IS NULL OR m.valid_to >= $${i}::timestamptz)`, q.timeRange.from);
    } else {
      add((i) => `AND m.updated_at >= $${i}::timestamptz`, q.timeRange.from);
    }
  }
  if (q.timeRange?.to) {
    if (caps.validFrom) {
      add((i) => `AND COALESCE(m.valid_from, m.created_at) <= $${i}::timestamptz`, q.timeRange.to);
    } else {
      add((i) => `AND m.created_at <= $${i}::timestamptz`, q.timeRange.to);
    }
  }

  const f = q.filters;
  if (f?.category) {
    add(
      (i) => (caps.category ? `AND m.category = $${i}` : `AND m.metadata->>'category' = $${i}`),
      f.category,
    );
  }
  if (f?.speaker) {
    add(
      (i) => (caps.speaker ? `AND m.speaker = $${i}` : `AND m.metadata->>'speaker' = $${i}`),
      f.speaker,
    );
  }
  if (f?.userId) {
    add(
      (i) => (caps.userId ? `AND m.user_id = $${i}` : `AND m.metadata->>'userId' = $${i}`),
      f.userId,
    );
  }
  if (f?.sessionId) {
    add(
      (i) => (caps.sessionId ? `AND m.session_id = $${i}` : `AND m.metadata->>'sessionId' = $${i}`),
      f.sessionId,
    );
  }
  if (f?.agentId) {
    add(
      (i) => (caps.agentId ? `AND m.agent_id = $${i}` : `AND m.metadata->>'agentId' = $${i}`),
      f.agentId,
    );
  }
  if (f?.metadata) {
    add((i) => `AND m.metadata @> $${i}::jsonb`, JSON.stringify(f.metadata));
  }

  return { extraWhereSql: clauses.join("\n"), extraParams: params };
}
