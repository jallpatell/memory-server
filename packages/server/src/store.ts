import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { Principal } from "./auth.js";
import { vectorVersion, withTx, type Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import { ConflictError, IdempotencyError, NotFoundError } from "./errors.js";
import type { Logger } from "./log.js";
import { EMBED_QUEUE } from "./jobs.js";
import { enqueue } from "./queue.js";
import { listSchema, parseWith, putSchema, refSchema, searchSchema } from "./schemas.js";

export interface Memory {
  namespace: string;
  key: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  embedded: boolean;
}

export interface Revision {
  revision: number;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export interface SearchHit {
  memory: Memory;
  score: number;
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
}

export interface PutResult {
  memory: Memory;
  created: boolean;
  replayed: boolean;
}

type Row = Record<string, any>;

/** Column list for a Memory. Never selects the (large) embedding vector. */
function cols(alias = ""): string {
  const p = alias ? `${alias}.` : "";
  return [
    "namespace", "key", "text", "source", "metadata", "revision", "created_at", "updated_at", "expires_at",
  ]
    .map((c) => p + c)
    .concat(`(${p}embedding_model IS NOT NULL) AS embedded`)
    .join(", ");
}

function toMemory(r: Row): Memory {
  return {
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
}

const NOT_EXPIRED = "(expires_at IS NULL OR expires_at > now())";
const RRF_K = 60; // Reciprocal Rank Fusion constant (the value from the original paper)

export interface StoreDeps {
  pool: pg.Pool;
  embedder: Embedder;
  log: Logger;
  queryTimeoutMs?: number;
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
  private iterativeScan: Promise<boolean> | null = null;

  constructor(deps: StoreDeps) {
    this.pool = deps.pool;
    this.embedder = deps.embedder;
    this.log = deps.log;
    this.queryTimeoutMs = deps.queryTimeoutMs ?? 3_000;
  }

  // ---- write ---------------------------------------------------------------------------

  async put(p: Principal, raw: unknown, opts: { idempotencyKey?: string } = {}): Promise<PutResult> {
    const input = parseWith(putSchema, raw);
    const key = input.key ?? randomUUID();
    const expected = input.expectedRevision ?? 0;
    const ttlGiven = input.ttlSeconds !== undefined;

    return withTx(this.pool, async (c) => {
      // 1. Idempotent replay: if we already did this exact request, return that result.
      let requestHash = "";
      if (opts.idempotencyKey) {
        requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const claimed = await c.query(
          "INSERT INTO idempotency_keys (tenant_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING key",
          [p.tenantId, opts.idempotencyKey, requestHash],
        );
        if (claimed.rowCount === 0) {
          const prior = (await c.query("SELECT request_hash, memory_id, revision FROM idempotency_keys WHERE tenant_id = $1 AND key = $2", [p.tenantId, opts.idempotencyKey])).rows[0];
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

      // 2. The write itself. Compare-and-swap on `revision` happens inside one SQL statement,
      //    so two racing writers cannot both succeed.
      let row: Row | undefined;
      let created = false;
      if (expected === 0) {
        // An expired-but-not-yet-swept row must not block re-creating the same key.
        await c.query("DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND expires_at <= now()", [p.tenantId, input.namespace, key]);
        row = (
          await c.query(
            `INSERT INTO memories (tenant_id, namespace, key, text, source, metadata, revision, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, 1, now() + make_interval(secs => $7::double precision))
             ON CONFLICT (tenant_id, namespace, key) DO NOTHING
             RETURNING id, ${cols()}`,
            [p.tenantId, input.namespace, key, input.text, input.source, JSON.stringify(input.metadata ?? {}), input.ttlSeconds ?? null],
          )
        ).rows[0];
        if (!row) {
          const current = await this.currentRevision(c, p, input.namespace, key);
          throw new ConflictError(`memory already exists at revision ${current}; pass expectedRevision=${current} to update it`, current ?? 0);
        }
        created = true;
      } else {
        row = (
          await c.query(
            `UPDATE memories
                SET text = $5, source = $6, metadata = $7, revision = revision + 1, updated_at = now(),
                    -- keep the vector if the text did not change; otherwise it must be recomputed
                    embedding = CASE WHEN text IS DISTINCT FROM $5 THEN NULL ELSE embedding END,
                    embedding_model = CASE WHEN text IS DISTINCT FROM $5 THEN NULL ELSE embedding_model END,
                    expires_at = CASE WHEN $8::boolean THEN now() + make_interval(secs => $9::double precision) ELSE expires_at END
              WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND revision = $4
              RETURNING id, ${cols()}`,
            [p.tenantId, input.namespace, key, expected, input.text, input.source, JSON.stringify(input.metadata ?? {}), ttlGiven, input.ttlSeconds ?? null],
          )
        ).rows[0];
        if (!row) {
          const current = await this.currentRevision(c, p, input.namespace, key);
          if (current === null) throw new NotFoundError(`no memory ${input.namespace}/${key} to update`);
          throw new ConflictError(`stale write: expected revision ${expected} but it is at ${current}`, current);
        }
      }

      // 3. History, idempotency pointer and the embed job: same transaction as the write.
      await c.query(
        "INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor) VALUES ($1, $2, $3, $4, $5, $6)",
        [row.id, row.revision, row.text, row.source, JSON.stringify(row.metadata), p.keyName],
      );
      if (opts.idempotencyKey) {
        await c.query("UPDATE idempotency_keys SET memory_id = $3, revision = $4 WHERE tenant_id = $1 AND key = $2", [p.tenantId, opts.idempotencyKey, row.id, row.revision]);
      }
      if (!row.embedded) await enqueue(c, EMBED_QUEUE, { memoryId: row.id }, { dedupeKey: row.id });

      return { memory: toMemory(row), created, replayed: false };
    });
  }

  private async currentRevision(c: Queryable, p: Principal, namespace: string, key: string): Promise<number | null> {
    const r = await c.query("SELECT revision FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3", [p.tenantId, namespace, key]);
    return r.rows[0]?.revision ?? null;
  }

  // ---- read ----------------------------------------------------------------------------

  async get(p: Principal, raw: unknown): Promise<Memory> {
    const { namespace, key } = parseWith(refSchema, raw);
    const r = await this.pool.query(
      `SELECT ${cols()} FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 AND ${NOT_EXPIRED}`,
      [p.tenantId, namespace, key],
    );
    if (!r.rows[0]) throw new NotFoundError(`no memory ${namespace}/${key}`);
    return toMemory(r.rows[0]);
  }

  /** Keyset pagination by key: stable under concurrent writes and O(log n) per page. */
  async list(p: Principal, raw: unknown): Promise<{ items: Memory[]; nextCursor: string | null }> {
    const { namespace, limit, after } = parseWith(listSchema, raw);
    const r = await this.pool.query(
      `SELECT ${cols()} FROM memories
        WHERE tenant_id = $1 AND namespace = $2 AND ($3::text IS NULL OR key > $3) AND ${NOT_EXPIRED}
        ORDER BY key LIMIT $4`,
      [p.tenantId, namespace, after ?? null, limit + 1],
    );
    const page = r.rows.slice(0, limit).map(toMemory);
    return { items: page, nextCursor: r.rows.length > limit ? page[page.length - 1]!.key : null };
  }

  async history(p: Principal, raw: unknown): Promise<Revision[]> {
    const { namespace, key } = parseWith(refSchema, raw);
    const r = await this.pool.query(
      `SELECT r.revision, r.text, r.source, r.metadata, r.actor, r.created_at
         FROM memory_revisions r JOIN memories m ON m.id = r.memory_id
        WHERE m.tenant_id = $1 AND m.namespace = $2 AND m.key = $3
        ORDER BY r.revision DESC`,
      [p.tenantId, namespace, key],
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
    const r = await this.pool.query("DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3", [p.tenantId, namespace, key]);
    return (r.rowCount ?? 0) > 0;
  }

  async deleteNamespace(p: Principal, namespace: string): Promise<number> {
    const { namespace: ns } = parseWith(refSchema.pick({ namespace: true }), { namespace });
    const r = await this.pool.query("DELETE FROM memories WHERE tenant_id = $1 AND namespace = $2", [p.tenantId, ns]);
    return r.rowCount ?? 0;
  }

  // ---- hybrid search -------------------------------------------------------------------

  /**
   * Keyword (Postgres full-text) and semantic (pgvector HNSW) search, fused with Reciprocal
   * Rank Fusion. RRF combines RANKS rather than raw scores, because BM25-style scores and
   * cosine similarities live on unrelated scales and cannot be added meaningfully.
   *
   * Scope (tenant + namespace) is applied inside both candidate queries, before ranking.
   * If the embedding provider is down or slow, we degrade to keyword-only instead of failing.
   */
  async search(p: Principal, raw: unknown): Promise<{ hits: SearchHit[]; degraded: boolean }> {
    const q = parseWith(searchSchema, raw);

    let vector: string | null = null;
    let degraded = false;
    try {
      const [v] = await this.embedder.embed([q.query], { kind: "query", signal: AbortSignal.timeout(this.queryTimeoutMs) });
      if (v) vector = toVectorLiteral(v);
    } catch (err) {
      degraded = true;
      this.log.warn({ err: (err as Error).message }, "query embedding failed; keyword-only search");
    }

    // OR the terms so natural-language questions match; Postgres drops stop-words and stems.
    const terms = [...new Set((q.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32))];
    const tsquery = terms.join(" | ");
    const candidates = Math.min(200, Math.max(20, q.limit * 4));
    const maxDistance = q.minSimilarity === undefined ? 2 : 1 - q.minSimilarity;
    const iterative = vector ? await this.supportsIterativeScan() : false;

    const rows = await withTx(this.pool, async (c) => {
      // HNSW is an approximate index that scans ef_search candidates and THEN applies our
      // tenant/namespace filter. Widen the scan (and use iterative scan on pgvector >= 0.8)
      // so filtering cannot starve the result list.
      await c.query("SELECT set_config('hnsw.ef_search', $1, true)", [String(Math.min(1000, Math.max(100, candidates * 2)))]);
      if (iterative) await c.query("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)");
      return (
        await c.query(
          `WITH vec AS (
             SELECT id, dist, row_number() OVER (ORDER BY dist) AS rnk FROM (
               SELECT id, embedding <=> $3::vector AS dist
                 FROM memories
                WHERE $3::vector IS NOT NULL
                  AND tenant_id = $1 AND namespace = $2
                  AND embedding IS NOT NULL AND embedding_model = $7
                  AND ${NOT_EXPIRED}
                ORDER BY embedding <=> $3::vector
                LIMIT $5
             ) v WHERE dist <= $8
           ), fts AS (
             SELECT id, row_number() OVER (ORDER BY rank DESC) AS rnk FROM (
               SELECT id, ts_rank_cd(tsv, query) AS rank
                 FROM memories, to_tsquery('english', $4) query
                WHERE tenant_id = $1 AND namespace = $2 AND tsv @@ query AND ${NOT_EXPIRED}
                ORDER BY rank DESC
                LIMIT $5
             ) f
           )
           SELECT ${cols("m")},
                  COALESCE(1.0 / (${RRF_K} + vec.rnk), 0) + COALESCE(1.0 / (${RRF_K} + fts.rnk), 0) AS rrf,
                  vec.dist AS dist, (vec.id IS NOT NULL) AS by_vec, (fts.id IS NOT NULL) AS by_fts
             FROM vec FULL OUTER JOIN fts ON fts.id = vec.id
             JOIN memories m ON m.id = COALESCE(vec.id, fts.id)
            ORDER BY rrf DESC, m.key ASC
            LIMIT $6`,
          [p.tenantId, q.namespace, vector, tsquery, candidates, q.limit, this.embedder.model, maxDistance],
        )
      ).rows as Row[];
    });

    // Scale to 0..1: the best possible RRF value is a rank-1 hit in every active leg.
    const best = (vector ? 2 : 1) / (RRF_K + 1);
    const hits = rows.map((r) => ({
      memory: toMemory(r),
      score: round(Number(r.rrf) / best),
      similarity: r.dist === null ? null : round(1 - Number(r.dist)),
      matched: [...(r.by_vec ? ["vector" as const] : []), ...(r.by_fts ? ["keyword" as const] : [])],
    }));
    return { hits, degraded };
  }

  private supportsIterativeScan(): Promise<boolean> {
    this.iterativeScan ??= vectorVersion(this.pool).then(([major, minor]) => major > 0 || minor >= 8);
    return this.iterativeScan;
  }
}

function round(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
