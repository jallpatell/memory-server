import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import { NotFoundError, ValidationError } from "./errors.js";
import { assertValidTenantId, withTenantTx } from "./rls.js";
import { identifier, LIMITS, parseWith } from "./schemas.js";

// ---- D5.4: Blue-green re-embedding ------------------------------------------------------

export interface BlueGreenEmbedderOptions {
  pool: pg.Pool;
  useRls?: boolean;
}

export interface DualWriteResult {
  memoryId: string;
  primaryModel: string;
  shadowModel: string | null;
}

export interface BackfillResult {
  model: string;
  dim: number;
  processed: number;
  remaining: number;
}

export interface CutoverResult {
  previousModel: string | null;
  activeModel: string;
  updatedMemories: number;
}

export interface RollbackResult {
  activeModel: string;
  restoredMemories: number;
}

export interface ModelEmbeddingStatus {
  model: string;
  dim: number;
  count: number;
  activeCount: number;
  active: boolean;
}

export interface ActiveModelSearchHit {
  memoryId: string;
  namespace: string;
  key: string;
  text: string;
  model: string;
  score: number;
}

/**
 * D5.4: Zero-downtime blue-green re-embedding via `memory_embeddings`.
 * Supports dual-write to primary + shadow models, chunked backfill, atomic cutover, and rollback.
 */
export class BlueGreenEmbedder {
  private readonly pool: pg.Pool;
  private readonly useRls: boolean;

  constructor(opts: BlueGreenEmbedderOptions) {
    this.pool = opts.pool;
    this.useRls = opts.useRls ?? true;
  }

  private async runForTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    assertValidTenantId(tenantId);
    if (this.useRls) {
      return withTenantTx(this.pool, tenantId, fn);
    }
    return fn(this.pool);
  }

  async dualWrite(
    tenantId: string,
    memoryId: string,
    text: string,
    primaryEmbedder: Embedder,
    shadowEmbedder?: Embedder,
  ): Promise<DualWriteResult> {
    assertValidTenantId(tenantId);
    const [primaryVec] = await primaryEmbedder.embed([text], { kind: "document" });
    if (!primaryVec) {
      throw new ValidationError("primary embedder returned no vector");
    }

    const shadowVec = shadowEmbedder
      ? (await shadowEmbedder.embed([text], { kind: "document" }))[0]
      : undefined;

    await this.runForTenant(tenantId, async (q) => {
      await q.query(
        `INSERT INTO memory_embeddings (memory_id, tenant_id, model, dim, embedding, active)
         VALUES ($1, $2, $3, $4, $5::vector, true)
         ON CONFLICT (memory_id, model) DO UPDATE
           SET dim = EXCLUDED.dim,
               embedding = EXCLUDED.embedding,
               active = true`,
        [memoryId, tenantId, primaryEmbedder.model, primaryEmbedder.dim, toVectorLiteral(primaryVec)],
      );

      await q.query(
        `UPDATE memories
            SET embedding = $3::vector,
                embedding_model = $4
          WHERE id = $1 AND tenant_id = $2`,
        [memoryId, tenantId, toVectorLiteral(primaryVec), primaryEmbedder.model],
      );

      if (shadowEmbedder && shadowVec) {
        await q.query(
          `INSERT INTO memory_embeddings (memory_id, tenant_id, model, dim, embedding, active)
           VALUES ($1, $2, $3, $4, $5::vector, false)
           ON CONFLICT (memory_id, model) DO UPDATE
             SET dim = EXCLUDED.dim,
                 embedding = EXCLUDED.embedding`,
          [memoryId, tenantId, shadowEmbedder.model, shadowEmbedder.dim, toVectorLiteral(shadowVec)],
        );
      }
    });

    return {
      memoryId,
      primaryModel: primaryEmbedder.model,
      shadowModel: shadowEmbedder ? shadowEmbedder.model : null,
    };
  }

  async backfill(
    tenantId: string,
    targetEmbedder: Embedder,
    opts: { batchSize?: number; markActive?: boolean; namespace?: string } = {},
  ): Promise<BackfillResult> {
    assertValidTenantId(tenantId);
    const batchSize = Math.max(1, Math.min(opts.batchSize ?? 50, 500));
    const markActive = opts.markActive ?? false;
    let processed = 0;

    for (;;) {
      const pending = await this.runForTenant(tenantId, async (q) => {
        const { rows } = await q.query<{ id: string; text: string }>(
          `SELECT m.id, m.text
             FROM memories m
            WHERE m.tenant_id = $1
              AND ($3::text IS NULL OR m.namespace = $3)
              AND NOT EXISTS (
                SELECT 1 FROM memory_embeddings me
                 WHERE me.memory_id = m.id AND me.model = $2
              )
            ORDER BY m.created_at ASC, m.id ASC
            LIMIT $4`,
          [tenantId, targetEmbedder.model, opts.namespace ?? null, batchSize],
        );
        return rows;
      });

      if (pending.length === 0) break;

      const vectors = await targetEmbedder.embed(
        pending.map((p) => p.text),
        { kind: "document" },
      );

      await this.runForTenant(tenantId, async (q) => {
        const ids = pending.map((p) => p.id);
        const lits = vectors.map((v) => toVectorLiteral(v));
        await q.query(
          `INSERT INTO memory_embeddings (memory_id, tenant_id, model, dim, embedding, active)
           SELECT u.memory_id, $2, $3, $4, u.emb::vector, $5
             FROM unnest($1::uuid[], $6::text[]) AS u(memory_id, emb)
           ON CONFLICT (memory_id, model) DO UPDATE
             SET dim = EXCLUDED.dim,
                 embedding = EXCLUDED.embedding,
                 active = EXCLUDED.active`,
          [ids, tenantId, targetEmbedder.model, targetEmbedder.dim, markActive, lits],
        );
      });

      processed += pending.length;
    }

    const remaining = await this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM memories m
          WHERE m.tenant_id = $1
            AND ($3::text IS NULL OR m.namespace = $3)
            AND NOT EXISTS (
              SELECT 1 FROM memory_embeddings me
               WHERE me.memory_id = m.id AND me.model = $2
            )`,
        [tenantId, targetEmbedder.model, opts.namespace ?? null],
      );
      return rows[0]?.n ?? 0;
    });

    return {
      model: targetEmbedder.model,
      dim: targetEmbedder.dim,
      processed,
      remaining,
    };
  }

  async cutover(
    tenantId: string,
    targetModel: string,
    opts: { force?: boolean } = {},
  ): Promise<CutoverResult> {
    assertValidTenantId(tenantId);
    if (!targetModel.trim()) {
      throw new ValidationError("targetModel is required");
    }

    return this.runForTenant(tenantId, async (q) => {
      const prevRes = await q.query<{ model: string }>(
        `SELECT DISTINCT model
           FROM memory_embeddings
          WHERE tenant_id = $1 AND active = true AND model <> $2
          LIMIT 1`,
        [tenantId, targetModel],
      );
      const previousModel = prevRes.rows[0]?.model ?? null;

      const memCountRes = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memories WHERE tenant_id = $1`,
        [tenantId],
      );
      const memCount = memCountRes.rows[0]?.n ?? 0;

      const targetCountRes = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id = $1 AND model = $2`,
        [tenantId, targetModel],
      );
      const targetCount = targetCountRes.rows[0]?.n ?? 0;

      if (memCount > 0 && targetCount === 0 && !opts.force) {
        throw new ValidationError(
          `cannot cut over to "${targetModel}": no embeddings found for tenant (run backfill first)`,
        );
      }

      await q.query(
        `UPDATE memory_embeddings
            SET active = (model = $2)
          WHERE tenant_id = $1`,
        [tenantId, targetModel],
      );

      const updRes = await q.query(
        `UPDATE memories m
            SET embedding = me.embedding,
                embedding_model = me.model
           FROM memory_embeddings me
          WHERE m.id = me.memory_id
            AND m.tenant_id = $1
            AND me.tenant_id = $1
            AND me.model = $2`,
        [tenantId, targetModel],
      );

      return {
        previousModel,
        activeModel: targetModel,
        updatedMemories: updRes.rowCount ?? 0,
      };
    });
  }

  async rollback(tenantId: string, previousModel: string): Promise<RollbackResult> {
    const res = await this.cutover(tenantId, previousModel);
    return {
      activeModel: res.activeModel,
      restoredMemories: res.updatedMemories,
    };
  }

  async getStatus(tenantId: string): Promise<ModelEmbeddingStatus[]> {
    assertValidTenantId(tenantId);
    return this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query<{
        model: string;
        dim: number;
        total: number;
        active_count: number;
      }>(
        `SELECT model,
                max(dim)::int AS dim,
                count(*)::int AS total,
                count(*) FILTER (WHERE active)::int AS active_count
           FROM memory_embeddings
          WHERE tenant_id = $1
          GROUP BY model
          ORDER BY active_count DESC, model ASC`,
        [tenantId],
      );
      return rows.map((r) => ({
        model: r.model,
        dim: r.dim,
        count: r.total,
        activeCount: r.active_count,
        active: r.active_count > 0,
      }));
    });
  }

  async searchActive(
    tenantId: string,
    namespace: string,
    query: string,
    embedder: Embedder,
    limit = 10,
  ): Promise<ActiveModelSearchHit[]> {
    assertValidTenantId(tenantId);
    parseWith(z.object({ namespace: identifier, query: z.string().trim().min(1).max(LIMITS.query) }), {
      namespace,
      query,
    });
    const [vec] = await embedder.embed([query], { kind: "query" });
    if (!vec) return [];
    const vecLiteral = toVectorLiteral(vec);

    return this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query<{
        memory_id: string;
        namespace: string;
        key: string;
        text: string;
        model: string;
        score: number;
      }>(
        `SELECT m.id AS memory_id,
                m.namespace,
                m.key,
                m.text,
                me.model,
                GREATEST(0.0, 1.0 - (me.embedding <=> $3::vector)) AS score
           FROM memory_embeddings me
           JOIN memories m ON m.id = me.memory_id
          WHERE me.tenant_id = $1
            AND m.tenant_id = $1
            AND m.namespace = $2
            AND me.active = true
            AND me.model = $4
          ORDER BY me.embedding <=> $3::vector ASC
          LIMIT $5`,
        [tenantId, namespace, vecLiteral, embedder.model, Math.max(1, Math.min(limit, 50))],
      );

      return rows.map((r) => ({
        memoryId: r.memory_id,
        namespace: r.namespace,
        key: r.key,
        text: r.text,
        model: r.model,
        score: Number(Number(r.score).toFixed(6)),
      }));
    });
  }
}

// ---- D5.5: Prompt & model canary with auto-rollback -------------------------------------

export type CanaryStatus = "active" | "promoted" | "rolled_back";

export interface PromptCanary {
  id: string;
  name: string;
  baselineVersion: string;
  canaryVersion: string;
  trafficPercent: number;
  status: CanaryStatus;
  lastEvalScore: number | null;
  updatedAt: string;
}

export interface CanaryRouteDecision {
  name: string;
  variant: "baseline" | "canary";
  version: string;
  bucket: number;
  status: CanaryStatus;
}

export interface CanaryEvaluationResult {
  action: "rolled_back" | "promoted" | "kept_active";
  evalScore: number;
  minThreshold: number;
  canary: PromptCanary;
}

export const upsertCanarySchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    baselineVersion: z.string().trim().min(1).max(128),
    canaryVersion: z.string().trim().min(1).max(128),
    trafficPercent: z.number().int().min(0).max(100),
    status: z.enum(["active", "promoted", "rolled_back"]).optional(),
  })
  .strict();

function rowToCanary(row: Record<string, unknown>): PromptCanary {
  return {
    id: String(row.id),
    name: String(row.name),
    baselineVersion: String(row.baseline_version),
    canaryVersion: String(row.canary_version),
    trafficPercent: Number(row.traffic_percent),
    status: row.status as CanaryStatus,
    lastEvalScore: row.last_eval_score === null || row.last_eval_score === undefined ? null : Number(row.last_eval_score),
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  };
}

export function deterministicBucket(name: string, routingKey: string): number {
  const hash = createHash("sha256").update(`${name}:${routingKey}`).digest();
  return hash.readUInt32BE(0) % 100;
}

/**
 * D5.5: Canary router and automated regression rollback service backed by `prompt_canaries`.
 */
export class PromptCanaryService {
  constructor(private readonly pool: pg.Pool) {}

  async createOrUpdateCanary(rawInput: unknown): Promise<PromptCanary> {
    const input = parseWith(upsertCanarySchema, rawInput);
    const status: CanaryStatus = input.status ?? "active";
    const { rows } = await this.pool.query(
      `INSERT INTO prompt_canaries (name, baseline_version, canary_version, traffic_percent, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (name) DO UPDATE
         SET baseline_version = EXCLUDED.baseline_version,
             canary_version = EXCLUDED.canary_version,
             traffic_percent = EXCLUDED.traffic_percent,
             status = EXCLUDED.status,
             updated_at = now()
       RETURNING id, name, baseline_version, canary_version, traffic_percent, status, last_eval_score, updated_at`,
      [input.name, input.baselineVersion, input.canaryVersion, input.trafficPercent, status],
    );
    return rowToCanary(rows[0] as Record<string, unknown>);
  }

  async getCanary(name: string): Promise<PromptCanary | null> {
    const { rows } = await this.pool.query(
      `SELECT id, name, baseline_version, canary_version, traffic_percent, status, last_eval_score, updated_at
         FROM prompt_canaries
        WHERE name = $1`,
      [name],
    );
    return rows[0] ? rowToCanary(rows[0] as Record<string, unknown>) : null;
  }

  async listCanaries(): Promise<PromptCanary[]> {
    const { rows } = await this.pool.query(
      `SELECT id, name, baseline_version, canary_version, traffic_percent, status, last_eval_score, updated_at
         FROM prompt_canaries
        ORDER BY updated_at DESC, name ASC`,
    );
    return rows.map((r) => rowToCanary(r as Record<string, unknown>));
  }

  async route(name: string, routingKey: string): Promise<CanaryRouteDecision> {
    const canary = await this.getCanary(name);
    if (!canary) {
      throw new NotFoundError(`prompt canary "${name}" not found`);
    }
    const bucket = deterministicBucket(name, routingKey);
    if (canary.status === "promoted") {
      return {
        name,
        variant: "canary",
        version: canary.canaryVersion,
        bucket,
        status: canary.status,
      };
    }
    if (canary.status === "rolled_back" || canary.trafficPercent <= 0) {
      return {
        name,
        variant: "baseline",
        version: canary.baselineVersion,
        bucket,
        status: canary.status,
      };
    }
    const isCanary = bucket < canary.trafficPercent;
    return {
      name,
      variant: isCanary ? "canary" : "baseline",
      version: isCanary ? canary.canaryVersion : canary.baselineVersion,
      bucket,
      status: canary.status,
    };
  }

  async evaluateAndMaybeRollback(
    name: string,
    evalScore: number,
    minThreshold: number,
    opts: { promoteOnPass?: boolean } = {},
  ): Promise<CanaryEvaluationResult> {
    if (!Number.isFinite(evalScore) || !Number.isFinite(minThreshold)) {
      throw new ValidationError("evalScore and minThreshold must be finite numbers");
    }
    const existing = await this.getCanary(name);
    if (!existing) {
      throw new NotFoundError(`prompt canary "${name}" not found`);
    }

    let nextStatus: CanaryStatus = existing.status;
    let nextTraffic = existing.trafficPercent;
    let action: CanaryEvaluationResult["action"] = "kept_active";

    if (evalScore < minThreshold) {
      nextStatus = "rolled_back";
      nextTraffic = 0;
      action = "rolled_back";
    } else if (opts.promoteOnPass) {
      nextStatus = "promoted";
      nextTraffic = 100;
      action = "promoted";
    }

    const { rows } = await this.pool.query(
      `UPDATE prompt_canaries
          SET status = $2,
              traffic_percent = $3,
              last_eval_score = $4,
              updated_at = now()
        WHERE name = $1
        RETURNING id, name, baseline_version, canary_version, traffic_percent, status, last_eval_score, updated_at`,
      [name, nextStatus, nextTraffic, evalScore],
    );

    return {
      action,
      evalScore,
      minThreshold,
      canary: rowToCanary(rows[0] as Record<string, unknown>),
    };
  }
}
