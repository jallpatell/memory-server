import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import { IdempotencyError } from "./errors.js";
import { assertValidTenantId, withTenantTx } from "./rls.js";
import { identifier, LIMITS, parseWith } from "./schemas.js";

export type ProcedureOutcome = "success" | "failure" | "partial";

export interface ProcedureRecord {
  id: string;
  tenantId: string;
  namespace: string;
  task: string;
  action: string;
  outcome: ProcedureOutcome;
  lesson: string;
  metadata: Record<string, unknown>;
  embeddingModel: string | null;
  idempotencyKey: string | null;
  createdAt: string;
}

export interface ProcedureSearchHit extends ProcedureRecord {
  score: number;
  vectorScore: number;
  keywordScore: number;
}

export const recordOutcomeSchema = z
  .object({
    namespace: identifier,
    task: z.string().trim().min(1).max(LIMITS.text),
    action: z.string().trim().min(1).max(LIMITS.text),
    outcome: z.enum(["success", "failure", "partial"]),
    lesson: z.string().trim().min(1).max(LIMITS.text),
    metadata: z.record(z.string(), z.unknown()).optional(),
    idempotencyKey: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

export type RecordOutcomeInput = z.infer<typeof recordOutcomeSchema>;

export const searchLessonsSchema = z
  .object({
    namespace: identifier,
    query: z.string().trim().min(1).max(LIMITS.query),
    limit: z.number().int().min(1).max(50).default(10),
    outcome: z.enum(["success", "failure", "partial"]).optional(),
    minScore: z.number().min(0).max(1).optional(),
  })
  .strict();

export type SearchLessonsInput = z.infer<typeof searchLessonsSchema>;

export interface ProceduralServiceOptions {
  pool: pg.Pool;
  embedder: Embedder;
  useRls?: boolean;
}

function rowToProcedure(row: Record<string, unknown>): ProcedureRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    namespace: String(row.namespace),
    task: String(row.task),
    action: String(row.action),
    outcome: row.outcome as ProcedureOutcome,
    lesson: String(row.lesson),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    embeddingModel: (row.embedding_model as string | null) ?? null,
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

function lexicalOverlapScore(query: string, text: string): number {
  const qTokens = new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2));
  if (qTokens.size === 0) return 0;
  const tTokens = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  let matched = 0;
  for (const q of qTokens) {
    if (tTokens.has(q)) matched += 1;
  }
  return matched / qTokens.size;
}

/**
 * A6: Agent & procedural memory service.
 * Records task/action/outcome/lesson tuples and retrieves relevant lessons via
 * combined vector cosine similarity and keyword ranking.
 */
export class ProceduralService {
  private readonly pool: pg.Pool;
  private readonly embedder: Embedder;
  private readonly useRls: boolean;

  constructor(opts: ProceduralServiceOptions) {
    this.pool = opts.pool;
    this.embedder = opts.embedder;
    this.useRls = opts.useRls ?? true;
  }

  private async runForTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    assertValidTenantId(tenantId);
    if (this.useRls) {
      return withTenantTx(this.pool, tenantId, fn);
    }
    return fn(this.pool);
  }

  async recordOutcome(
    tenantId: string,
    rawInput: unknown,
  ): Promise<{ procedure: ProcedureRecord; deduplicated: boolean }> {
    assertValidTenantId(tenantId);
    const input = parseWith(recordOutcomeSchema, rawInput);
    const metadata = input.metadata ?? {};

    // Embed outside the transaction so no DB connection sits idle during API calls.
    const embedText = `${input.task}\n${input.action}\n${input.lesson}`;
    const [vector] = await this.embedder.embed([embedText], { kind: "document" });
    const vectorLiteral = vector ? toVectorLiteral(vector) : null;

    return this.runForTenant(tenantId, async (q) => {
      if (input.idempotencyKey) {
        const existingRes = await q.query(
          `SELECT id, tenant_id, namespace, task, action, outcome, lesson, metadata, embedding_model, idempotency_key, created_at
             FROM procedures
            WHERE tenant_id = $1 AND namespace = $2 AND idempotency_key = $3`,
          [tenantId, input.namespace, input.idempotencyKey],
        );
        if (existingRes.rows[0]) {
          const existing = rowToProcedure(existingRes.rows[0] as Record<string, unknown>);
          if (
            existing.task !== input.task ||
            existing.action !== input.action ||
            existing.outcome !== input.outcome ||
            existing.lesson !== input.lesson
          ) {
            throw new IdempotencyError();
          }
          return { procedure: existing, deduplicated: true };
        }
      }

      const { rows } = await q.query(
        `INSERT INTO procedures (
           tenant_id, namespace, task, action, outcome, lesson, metadata, embedding, embedding_model, idempotency_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::vector, $9, $10)
         RETURNING id, tenant_id, namespace, task, action, outcome, lesson, metadata, embedding_model, idempotency_key, created_at`,
        [
          tenantId,
          input.namespace,
          input.task,
          input.action,
          input.outcome,
          input.lesson,
          JSON.stringify(metadata),
          vectorLiteral,
          vectorLiteral ? this.embedder.model : null,
          input.idempotencyKey ?? null,
        ],
      );

      return {
        procedure: rowToProcedure(rows[0] as Record<string, unknown>),
        deduplicated: false,
      };
    });
  }

  async searchLessons(
    tenantId: string,
    rawInput: unknown,
  ): Promise<{ lessons: ProcedureSearchHit[]; query: string; namespace: string }> {
    assertValidTenantId(tenantId);
    const input = parseWith(searchLessonsSchema, rawInput);
    const [queryVector] = await this.embedder.embed([input.query], { kind: "query" });
    const vectorLiteral = queryVector ? toVectorLiteral(queryVector) : null;
    const candidateLimit = Math.max(input.limit * 4, 40);

    const lessons = await this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query(
        `SELECT
           id,
           tenant_id,
           namespace,
           task,
           action,
           outcome,
           lesson,
           metadata,
           embedding_model,
           idempotency_key,
           created_at,
           CASE
             WHEN embedding IS NOT NULL AND $3::vector IS NOT NULL AND embedding_model = $4
             THEN GREATEST(0.0, 1.0 - (embedding <=> $3::vector))
             ELSE 0.0
           END AS vector_score,
           ts_rank_cd(
             to_tsvector('english', task || ' ' || action || ' ' || lesson),
             plainto_tsquery('english', $5)
           ) AS fts_rank
         FROM procedures
         WHERE tenant_id = $1
           AND namespace = $2
           AND ($6::text IS NULL OR outcome = $6)
         ORDER BY
           (CASE
             WHEN embedding IS NOT NULL AND $3::vector IS NOT NULL AND embedding_model = $4
             THEN GREATEST(0.0, 1.0 - (embedding <=> $3::vector))
             ELSE 0.0
           END * 0.65)
           + (LEAST(1.0, ts_rank_cd(
               to_tsvector('english', task || ' ' || action || ' ' || lesson),
               plainto_tsquery('english', $5)
             )) * 0.35) DESC,
           created_at DESC
         LIMIT $7`,
        [
          tenantId,
          input.namespace,
          vectorLiteral,
          this.embedder.model,
          input.query,
          input.outcome ?? null,
          candidateLimit,
        ],
      );

      const hits: ProcedureSearchHit[] = rows.map((raw) => {
        const row = raw as Record<string, unknown>;
        const proc = rowToProcedure(row);
        const vectorScore = Number(row.vector_score ?? 0);
        const ftsRank = Math.min(1, Number(row.fts_rank ?? 0));
        const overlap = lexicalOverlapScore(input.query, `${proc.task} ${proc.action} ${proc.lesson}`);
        const keywordScore = Math.max(ftsRank, overlap);
        const score = Number((vectorScore * 0.6 + keywordScore * 0.4).toFixed(6));
        return {
          ...proc,
          score,
          vectorScore: Number(vectorScore.toFixed(6)),
          keywordScore: Number(keywordScore.toFixed(6)),
        };
      });

      hits.sort((a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt));
      const filtered =
        input.minScore !== undefined ? hits.filter((h) => h.score >= input.minScore!) : hits;
      return filtered.slice(0, input.limit);
    });

    return {
      lessons,
      query: input.query,
      namespace: input.namespace,
    };
  }
}
