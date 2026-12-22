import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./db.js";
import { AppError } from "./errors.js";
import type { PiiPolicy } from "./pii.js";
import { NOTIFY_CHANNEL, type EnqueueOptions, type Job } from "./queue.js";
import { assertValidTenantId, withTenantTx } from "./rls.js";
import { parseWith } from "./schemas.js";

export type PlanName = "free" | "pro" | "enterprise" | (string & {});

export interface QuotaLimits {
  maxMemories: number;
  maxMonthlyTokens: number;
  maxQps: number;
  llmSpendCapMicros: number;
  piiPolicy: PiiPolicy;
}

export interface TenantQuota extends QuotaLimits {
  tenantId: string;
  planName: string;
  updatedAt: string;
}

export const PLAN_DEFAULTS: Record<"free" | "pro" | "enterprise", QuotaLimits> = {
  free: {
    maxMemories: 100_000,
    maxMonthlyTokens: 5_000_000,
    maxQps: 20,
    llmSpendCapMicros: 50_000_000,
    piiPolicy: "allow",
  },
  pro: {
    maxMemories: 1_000_000,
    maxMonthlyTokens: 50_000_000,
    maxQps: 100,
    llmSpendCapMicros: 500_000_000,
    piiPolicy: "redact",
  },
  enterprise: {
    maxMemories: 10_000_000,
    maxMonthlyTokens: 500_000_000,
    maxQps: 500,
    llmSpendCapMicros: 5_000_000_000,
    piiPolicy: "tokenize",
  },
};

export const setQuotaSchema = z
  .object({
    planName: z.string().trim().min(1).max(64).optional(),
    maxMemories: z.number().int().min(0).max(1_000_000_000).optional(),
    maxMonthlyTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    maxQps: z.number().int().min(0).max(1_000_000).optional(),
    llmSpendCapMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    piiPolicy: z.enum(["allow", "redact", "tokenize"]).optional(),
  })
  .strict();

export type SetQuotaInput = z.infer<typeof setQuotaSchema>;

export class QuotaExceededError extends AppError {
  constructor(
    message: string,
    readonly quotaType: "max_memories" | "monthly_tokens" | "llm_spend_cap" | "qps",
    readonly retryAfterSeconds?: number,
    details?: Record<string, unknown>,
  ) {
    super(429, "quota_exceeded", message, {
      quotaType,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...details,
    });
  }
}

export interface QuotaServiceOptions {
  pool: pg.Pool;
  useRls?: boolean;
  now?: () => number;
}

export interface WriteQuotaCheckResult {
  allowed: true;
  current: number;
  max: number;
  remaining: number;
}

export interface MonthlyQuotaCheckResult {
  allowed: true;
  monthlyTokens: number;
  maxMonthlyTokens: number;
  spendMicros: number;
  llmSpendCapMicros: number;
}

export interface QpsCheckResult {
  allowed: true;
  currentQps: number;
  maxQps: number;
}

function rowToQuota(row: Record<string, unknown>): TenantQuota {
  return {
    tenantId: String(row.tenant_id),
    planName: String(row.plan_name),
    maxMemories: Number(row.max_memories),
    maxMonthlyTokens: Number(row.max_monthly_tokens),
    maxQps: Number(row.max_qps),
    llmSpendCapMicros: Number(row.llm_spend_cap_micros),
    piiPolicy: row.pii_policy as PiiPolicy,
    updatedAt: new Date(row.updated_at as string | Date).toISOString(),
  };
}

export class QuotaService {
  private readonly pool: pg.Pool;
  private readonly useRls: boolean;
  private readonly nowFn: () => number;
  private readonly qpsWindows = new Map<string, number[]>();

  constructor(opts: QuotaServiceOptions) {
    this.pool = opts.pool;
    this.useRls = opts.useRls ?? true;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private async runForTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    assertValidTenantId(tenantId);
    if (this.useRls) {
      return withTenantTx(this.pool, tenantId, fn);
    }
    return fn(this.pool);
  }

  async getQuota(tenantId: string): Promise<TenantQuota> {
    assertValidTenantId(tenantId);
    return this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query(
        `SELECT tenant_id, plan_name, max_memories, max_monthly_tokens, max_qps, llm_spend_cap_micros, pii_policy, updated_at
           FROM tenant_quotas
          WHERE tenant_id = $1`,
        [tenantId],
      );
      if (rows[0]) return rowToQuota(rows[0] as Record<string, unknown>);
      return {
        tenantId,
        planName: "free",
        ...PLAN_DEFAULTS.free,
        updatedAt: new Date(0).toISOString(),
      };
    });
  }

  async setQuota(tenantId: string, rawInput: unknown): Promise<TenantQuota> {
    assertValidTenantId(tenantId);
    const input = parseWith(setQuotaSchema, rawInput);
    return this.runForTenant(tenantId, async (q) => {
      const existingRes = await q.query(
        `SELECT tenant_id, plan_name, max_memories, max_monthly_tokens, max_qps, llm_spend_cap_micros, pii_policy, updated_at
           FROM tenant_quotas
          WHERE tenant_id = $1`,
        [tenantId],
      );
      const existing = existingRes.rows[0] ? rowToQuota(existingRes.rows[0] as Record<string, unknown>) : null;
      const planName = input.planName ?? existing?.planName ?? "free";
      const preset =
        input.planName && (input.planName === "free" || input.planName === "pro" || input.planName === "enterprise")
          ? PLAN_DEFAULTS[input.planName]
          : null;
      const base: QuotaLimits = preset ?? existing ?? PLAN_DEFAULTS.free;

      const maxMemories = input.maxMemories ?? base.maxMemories;
      const maxMonthlyTokens = input.maxMonthlyTokens ?? base.maxMonthlyTokens;
      const maxQps = input.maxQps ?? base.maxQps;
      const llmSpendCapMicros = input.llmSpendCapMicros ?? base.llmSpendCapMicros;
      const piiPolicy = input.piiPolicy ?? base.piiPolicy;

      const { rows } = await q.query(
        `INSERT INTO tenant_quotas (
           tenant_id, plan_name, max_memories, max_monthly_tokens, max_qps, llm_spend_cap_micros, pii_policy, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (tenant_id) DO UPDATE
           SET plan_name = EXCLUDED.plan_name,
               max_memories = EXCLUDED.max_memories,
               max_monthly_tokens = EXCLUDED.max_monthly_tokens,
               max_qps = EXCLUDED.max_qps,
               llm_spend_cap_micros = EXCLUDED.llm_spend_cap_micros,
               pii_policy = EXCLUDED.pii_policy,
               updated_at = now()
         RETURNING tenant_id, plan_name, max_memories, max_monthly_tokens, max_qps, llm_spend_cap_micros, pii_policy, updated_at`,
        [tenantId, planName, maxMemories, maxMonthlyTokens, maxQps, llmSpendCapMicros, piiPolicy],
      );
      return rowToQuota(rows[0] as Record<string, unknown>);
    });
  }

  async checkWriteQuota(tenantId: string, additionalMemories = 1): Promise<WriteQuotaCheckResult> {
    assertValidTenantId(tenantId);
    const delta = Math.max(0, Math.floor(additionalMemories));
    return this.runForTenant(tenantId, async (q) => {
      const quotaRes = await q.query(
        `SELECT tenant_id, plan_name, max_memories, max_monthly_tokens, max_qps, llm_spend_cap_micros, pii_policy, updated_at
           FROM tenant_quotas
          WHERE tenant_id = $1`,
        [tenantId],
      );
      const maxMemories = quotaRes.rows[0]
        ? Number((quotaRes.rows[0] as Record<string, unknown>).max_memories)
        : PLAN_DEFAULTS.free.maxMemories;

      const countRes = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM memories
          WHERE tenant_id = $1
            AND (expires_at IS NULL OR expires_at > now())`,
        [tenantId],
      );
      const current = countRes.rows[0]?.n ?? 0;

      if (current + delta > maxMemories) {
        throw new QuotaExceededError(
          `memory quota exceeded (${current}/${maxMemories})`,
          "max_memories",
          undefined,
          { current, max: maxMemories, requested: delta },
        );
      }

      return {
        allowed: true,
        current,
        max: maxMemories,
        remaining: Math.max(0, maxMemories - current - delta),
      };
    });
  }

  async checkMonthlyTokensAndSpendCap(
    tenantId: string,
    additionalTokens = 0,
    additionalCostMicros = 0,
  ): Promise<MonthlyQuotaCheckResult> {
    assertValidTenantId(tenantId);
    const tokenDelta = Math.max(0, Math.floor(additionalTokens));
    const costDelta = Math.max(0, Math.floor(additionalCostMicros));

    return this.runForTenant(tenantId, async (q) => {
      const quotaRes = await q.query(
        `SELECT max_monthly_tokens, llm_spend_cap_micros
           FROM tenant_quotas
          WHERE tenant_id = $1`,
        [tenantId],
      );
      const maxMonthlyTokens = quotaRes.rows[0]
        ? Number((quotaRes.rows[0] as Record<string, unknown>).max_monthly_tokens)
        : PLAN_DEFAULTS.free.maxMonthlyTokens;
      const llmSpendCapMicros = quotaRes.rows[0]
        ? Number((quotaRes.rows[0] as Record<string, unknown>).llm_spend_cap_micros)
        : PLAN_DEFAULTS.free.llmSpendCapMicros;

      const usageRes = await q.query<{ total_tokens: string; total_cost_micros: string }>(
        `SELECT COALESCE(SUM(tokens_in + tokens_out), 0)::bigint AS total_tokens,
                COALESCE(SUM(cost_usd_micros), 0)::bigint AS total_cost_micros
           FROM tenant_usage_events
          WHERE tenant_id = $1
            AND created_at >= date_trunc('month', now())`,
        [tenantId],
      );
      const monthlyTokens = Number(usageRes.rows[0]?.total_tokens ?? 0);
      const spendMicros = Number(usageRes.rows[0]?.total_cost_micros ?? 0);

      if (monthlyTokens + tokenDelta > maxMonthlyTokens) {
        throw new QuotaExceededError(
          `monthly token quota exceeded (${monthlyTokens}/${maxMonthlyTokens})`,
          "monthly_tokens",
          undefined,
          { monthlyTokens, maxMonthlyTokens, requestedTokens: tokenDelta },
        );
      }

      if (spendMicros + costDelta > llmSpendCapMicros) {
        throw new QuotaExceededError(
          `monthly LLM spend cap exceeded (${spendMicros}/${llmSpendCapMicros} micros)`,
          "llm_spend_cap",
          undefined,
          { spendMicros, llmSpendCapMicros, requestedCostMicros: costDelta },
        );
      }

      return {
        allowed: true,
        monthlyTokens,
        maxMonthlyTokens,
        spendMicros,
        llmSpendCapMicros,
      };
    });
  }

  async checkQpsLimit(tenantId: string): Promise<QpsCheckResult> {
    assertValidTenantId(tenantId);
    const quota = await this.getQuota(tenantId);
    const now = this.nowFn();
    const cutoff = now - 1_000;
    const recent = (this.qpsWindows.get(tenantId) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= quota.maxQps) {
      this.qpsWindows.set(tenantId, recent);
      throw new QuotaExceededError(
        `QPS limit exceeded (${recent.length}/${quota.maxQps} req/s)`,
        "qps",
        1,
        { currentQps: recent.length, maxQps: quota.maxQps },
      );
    }

    recent.push(now);
    this.qpsWindows.set(tenantId, recent);
    return {
      allowed: true,
      currentQps: recent.length,
      maxQps: quota.maxQps,
    };
  }
}

export interface FairJob<P = unknown> extends Job<P> {
  tenantId: string | null;
  priority: number;
}

export interface TenantEnqueueOptions extends EnqueueOptions {
  tenantId?: string;
  priority?: number;
}

/** Enqueue a job tagged with optional `tenant_id` and `priority` for fair queueing. */
export async function enqueueForTenant(
  db: Queryable,
  queue: string,
  payload: unknown,
  opts: TenantEnqueueOptions = {},
): Promise<void> {
  if (opts.tenantId !== undefined) {
    assertValidTenantId(opts.tenantId);
  }
  await db.query(
    `INSERT INTO jobs (queue, payload, dedupe_key, run_at, max_attempts, tenant_id, priority)
     VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5, $6::uuid, $7)
     ON CONFLICT (queue, dedupe_key) WHERE status = 'queued' AND dedupe_key IS NOT NULL DO NOTHING`,
    [
      queue,
      JSON.stringify(payload),
      opts.dedupeKey ?? null,
      opts.runAt ?? null,
      opts.maxAttempts ?? 8,
      opts.tenantId ?? null,
      opts.priority ?? 0,
    ],
  );
  await db.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, queue]);
}

interface FairJobRow {
  id: string;
  queue: string;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  tenant_id: string | null;
  priority: number;
}

/**
 * Per-tenant round-robin / priority-weighted fair job claiming using
 * `ROW_NUMBER() OVER (PARTITION BY COALESCE(tenant_id::text, '__global__') ORDER BY priority DESC, run_at, id)`
 * so a noisy neighbour flooding the queue cannot starve other tenants.
 */
export async function claimFair(
  pool: pg.Pool,
  queue: string,
  workerId: string,
  limit: number,
  leaseSeconds: number,
): Promise<FairJob[]> {
  if (limit <= 0) return [];
  const { rows } = await pool.query<FairJobRow>(
    `WITH ranked AS (
       SELECT id,
              priority,
              run_at,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(tenant_id::text, '__global__')
                ORDER BY priority DESC, run_at, id
              ) AS rn
         FROM jobs
        WHERE queue = $1
          AND ((status = 'queued' AND run_at <= now())
            OR (status = 'running' AND locked_until < now()))
     ),
     picked AS (
       SELECT j.id
         FROM jobs j
         JOIN ranked r ON r.id = j.id
        ORDER BY r.rn ASC, r.priority DESC, r.run_at ASC, j.id ASC
        LIMIT $2
        FOR UPDATE OF j SKIP LOCKED
     )
     UPDATE jobs j
        SET status = 'running',
            attempts = j.attempts + 1,
            locked_by = $3,
            locked_until = now() + make_interval(secs => $4::double precision)
       FROM picked
      WHERE j.id = picked.id
      RETURNING j.id, j.queue, j.payload, j.attempts, j.max_attempts, j.tenant_id, j.priority`,
    [queue, limit, workerId, leaseSeconds],
  );

  return rows.map((r) => ({
    id: r.id,
    queue: r.queue,
    payload: r.payload,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    tenantId: r.tenant_id,
    priority: r.priority,
  }));
}
