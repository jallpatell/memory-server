import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./db.js";
import { AppError, NotFoundError, ValidationError } from "./errors.js";
import { PLAN_DEFAULTS, type QuotaLimits } from "./quotas.js";
import { assertValidTenantId, withTenantTx } from "./rls.js";
import { isoTimestamp, parseWith } from "./schemas.js";

// ---- X1.5: Plan definitions -------------------------------------------------------------

export type PlanTier = "free" | "pro" | "enterprise";

export interface PlanDefinition {
  id: PlanTier;
  name: string;
  displayName: string;
  description: string;
  monthlyBaseUsdCents: number;
  limits: QuotaLimits;
  includedUnits: {
    memories: number;
    monthlyTokens: number;
    requests: number;
  };
  overageRatesUsdMicros: {
    per1kTokens: number;
    per1kRequests: number;
    per1kMemories: number;
  };
  features: string[];
}

export const PLANS: Record<PlanTier, PlanDefinition> = {
  free: {
    id: "free",
    name: "free",
    displayName: "Free",
    description: "Developer sandbox tier for prototyping and local/small workloads.",
    monthlyBaseUsdCents: 0,
    limits: { ...PLAN_DEFAULTS.free },
    includedUnits: {
      memories: PLAN_DEFAULTS.free.maxMemories,
      monthlyTokens: PLAN_DEFAULTS.free.maxMonthlyTokens,
      requests: 100_000,
    },
    overageRatesUsdMicros: {
      per1kTokens: 0,
      per1kRequests: 0,
      per1kMemories: 0,
    },
    features: [
      "Hybrid vector + BM25 search",
      "Bitemporal validity & provenance",
      "Row-level tenant isolation",
      "MCP & REST API access",
    ],
  },
  pro: {
    id: "pro",
    name: "pro",
    displayName: "Pro",
    description: "Production tier with PII redaction, webhooks, cross-encoder reranking, and metered overages.",
    monthlyBaseUsdCents: 4_900,
    limits: { ...PLAN_DEFAULTS.pro },
    includedUnits: {
      memories: PLAN_DEFAULTS.pro.maxMemories,
      monthlyTokens: PLAN_DEFAULTS.pro.maxMonthlyTokens,
      requests: 2_000_000,
    },
    overageRatesUsdMicros: {
      per1kTokens: 1_500, // $0.0015 / 1k tokens
      per1kRequests: 50_000, // $0.05 / 1k requests
      per1kMemories: 20_000, // $0.02 / 1k extra memories
    },
    features: [
      "Everything in Free",
      "Automatic PII redaction",
      "Signed webhooks & bulk import",
      "OAuth 2.1 MCP resource server",
      "Blue-green re-embedding & canary evals",
    ],
  },
  enterprise: {
    id: "enterprise",
    name: "enterprise",
    displayName: "Enterprise",
    description: "Dedicated scale, data-residency pinning, PII tokenization, and custom SLAs.",
    monthlyBaseUsdCents: 49_900,
    limits: { ...PLAN_DEFAULTS.enterprise },
    includedUnits: {
      memories: PLAN_DEFAULTS.enterprise.maxMemories,
      monthlyTokens: PLAN_DEFAULTS.enterprise.maxMonthlyTokens,
      requests: 25_000_000,
    },
    overageRatesUsdMicros: {
      per1kTokens: 1_000,
      per1kRequests: 30_000,
      per1kMemories: 10_000,
    },
    features: [
      "Everything in Pro",
      "Regional data-residency pinning",
      "Deterministic HMAC PII tokenization",
      "Priority fair-queue scheduling",
      "SOC 2 audit trail & PITR support",
    ],
  },
};

export function listPlans(): PlanDefinition[] {
  return [PLANS.free, PLANS.pro, PLANS.enterprise];
}

export function getPlanDefinition(planName: string): PlanDefinition {
  if (planName === "free" || planName === "pro" || planName === "enterprise") {
    return PLANS[planName];
  }
  return PLANS.free;
}

// ---- D8.3: Regional deployment & data-residency pinning ---------------------------------

export const VALID_DATA_REGIONS = [
  "global",
  "us-east",
  "us-west",
  "eu-west",
  "eu-central",
  "ap-southeast",
] as const;

export type DataRegion = (typeof VALID_DATA_REGIONS)[number] | (string & {});

const REGION_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;

export function validateDataRegion(region: string): string {
  const normalized = region.trim().toLowerCase();
  if (!REGION_RE.test(normalized)) {
    throw new ValidationError("invalid dataRegion: expected lowercase region slug (e.g. 'global', 'eu-west', 'us-east')");
  }
  return normalized;
}

export function assertDataRegionAllowed(tenantRegion: string, serverRegion: string): void {
  const t = tenantRegion.trim().toLowerCase();
  const s = serverRegion.trim().toLowerCase();
  if (t !== "global" && s !== "global" && t !== s) {
    throw new AppError(403, "region_mismatch", `tenant data is pinned to region "${t}" and cannot be processed in "${s}"`, {
      tenantRegion: t,
      serverRegion: s,
    });
  }
}

export async function getTenantDataRegion(q: Queryable, tenantId: string): Promise<string> {
  assertValidTenantId(tenantId);
  const { rows } = await q.query<{ data_region: string }>(
    `SELECT data_region FROM tenants WHERE id = $1`,
    [tenantId],
  );
  if (!rows[0]) {
    throw new NotFoundError("tenant not found");
  }
  return rows[0].data_region;
}

export async function setTenantDataRegion(q: Queryable, tenantId: string, region: string): Promise<string> {
  assertValidTenantId(tenantId);
  const normalized = validateDataRegion(region);
  const { rows } = await q.query<{ data_region: string }>(
    `UPDATE tenants SET data_region = $2 WHERE id = $1 RETURNING data_region`,
    [tenantId, normalized],
  );
  if (!rows[0]) {
    throw new NotFoundError("tenant not found");
  }
  return rows[0].data_region;
}

// ---- D4.3: Billing integration & Stripe-compatible export -------------------------------

export interface InvoiceLineItem {
  code: string;
  description: string;
  quantity: number;
  unit: string;
  unitAmountMicros: number;
  amountCents: number;
}

export interface UsageInvoice {
  invoiceId: string;
  tenantId: string;
  planName: string;
  dataRegion: string;
  periodStart: string;
  periodEnd: string;
  currency: "usd";
  lineItems: InvoiceLineItem[];
  byOperation: Array<{
    operation: string;
    requests: number;
    tokensIn: number;
    tokensOut: number;
    costUsdMicros: number;
  }>;
  totals: {
    requests: number;
    tokensIn: number;
    tokensOut: number;
    totalTokens: number;
    activeMemories: number;
    llmCostUsdMicros: number;
    baseFeeCents: number;
    overageCents: number;
    llmPassthroughCents: number;
    totalCents: number;
  };
  generatedAt: string;
}

export interface StripeMeterEvent {
  event_name: string;
  identifier: string;
  timestamp: number;
  payload: {
    stripe_customer_id: string;
    value: string;
  };
}

export interface StripeInvoiceItemPayload {
  customer: string;
  amount: number;
  currency: "usd";
  description: string;
  metadata: Record<string, string>;
}

export interface StripeBillingExport {
  invoice: UsageInvoice;
  stripeCustomerId: string;
  stripeMeterEvents: StripeMeterEvent[];
  stripeInvoiceItems: StripeInvoiceItemPayload[];
}

export const buildInvoiceSchema = z
  .object({
    periodStart: isoTimestamp.optional(),
    periodEnd: isoTimestamp.optional(),
    planName: z.string().trim().min(1).max(64).optional(),
    stripeCustomerId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export interface BillingServiceOptions {
  pool: pg.Pool;
  useRls?: boolean;
}

function defaultPeriodBounds(): { start: Date; end: Date } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

function microsToCents(micros: number): number {
  return Math.round(micros / 10_000);
}

/**
 * D4.3 & X1.5: Usage rollup, invoice builder, and Stripe-compatible billing meter exporter.
 */
export class BillingService {
  private readonly pool: pg.Pool;
  private readonly useRls: boolean;

  constructor(opts: BillingServiceOptions) {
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

  async buildUsageInvoice(tenantId: string, rawInput: unknown = {}): Promise<UsageInvoice> {
    assertValidTenantId(tenantId);
    const input = parseWith(buildInvoiceSchema, rawInput ?? {});
    const defaults = defaultPeriodBounds();
    const periodStart = input.periodStart ? new Date(input.periodStart) : defaults.start;
    const periodEnd = input.periodEnd ? new Date(input.periodEnd) : defaults.end;

    if (periodEnd <= periodStart) {
      throw new ValidationError("periodEnd must be after periodStart");
    }

    return this.runForTenant(tenantId, async (q) => {
      const quotaRes = await q.query<{ plan_name: string }>(
        `SELECT plan_name FROM tenant_quotas WHERE tenant_id = $1`,
        [tenantId],
      );
      const resolvedPlanName = input.planName ?? quotaRes.rows[0]?.plan_name ?? "free";
      const plan = getPlanDefinition(resolvedPlanName);

      const tenantRes = await q.query<{ data_region: string }>(
        `SELECT data_region FROM tenants WHERE id = $1`,
        [tenantId],
      );
      const dataRegion = tenantRes.rows[0]?.data_region ?? "global";

      const usageRes = await q.query<{
        operation: string;
        requests: number;
        tokens_in: string;
        tokens_out: string;
        cost_usd_micros: string;
      }>(
        `SELECT operation,
                count(*)::int AS requests,
                COALESCE(sum(tokens_in), 0)::text AS tokens_in,
                COALESCE(sum(tokens_out), 0)::text AS tokens_out,
                COALESCE(sum(cost_usd_micros), 0)::text AS cost_usd_micros
           FROM tenant_usage_events
          WHERE tenant_id = $1
            AND created_at >= $2::timestamptz
            AND created_at < $3::timestamptz
          GROUP BY operation
          ORDER BY operation ASC`,
        [tenantId, periodStart.toISOString(), periodEnd.toISOString()],
      );

      const memRes = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM memories
          WHERE tenant_id = $1
            AND (expires_at IS NULL OR expires_at > now())`,
        [tenantId],
      );
      const activeMemories = memRes.rows[0]?.n ?? 0;

      const byOperation = usageRes.rows.map((r) => ({
        operation: r.operation,
        requests: Number(r.requests),
        tokensIn: Number(r.tokens_in),
        tokensOut: Number(r.tokens_out),
        costUsdMicros: Number(r.cost_usd_micros),
      }));

      const requests = byOperation.reduce((acc, o) => acc + o.requests, 0);
      const tokensIn = byOperation.reduce((acc, o) => acc + o.tokensIn, 0);
      const tokensOut = byOperation.reduce((acc, o) => acc + o.tokensOut, 0);
      const totalTokens = tokensIn + tokensOut;
      const llmCostUsdMicros = byOperation.reduce((acc, o) => acc + o.costUsdMicros, 0);

      const lineItems: InvoiceLineItem[] = [
        {
          code: `plan_${plan.id}_base`,
          description: `${plan.displayName} plan monthly base subscription`,
          quantity: 1,
          unit: "month",
          unitAmountMicros: plan.monthlyBaseUsdCents * 10_000,
          amountCents: plan.monthlyBaseUsdCents,
        },
      ];

      let overageCents = 0;

      const overageTokens = Math.max(0, totalTokens - plan.includedUnits.monthlyTokens);
      if (overageTokens > 0 && plan.overageRatesUsdMicros.per1kTokens > 0) {
        const units = Math.ceil(overageTokens / 1_000);
        const cents = microsToCents(units * plan.overageRatesUsdMicros.per1kTokens);
        overageCents += cents;
        lineItems.push({
          code: "overage_tokens",
          description: "Token overage beyond plan allowance",
          quantity: units,
          unit: "1k_tokens",
          unitAmountMicros: plan.overageRatesUsdMicros.per1kTokens,
          amountCents: cents,
        });
      }

      const overageRequests = Math.max(0, requests - plan.includedUnits.requests);
      if (overageRequests > 0 && plan.overageRatesUsdMicros.per1kRequests > 0) {
        const units = Math.ceil(overageRequests / 1_000);
        const cents = microsToCents(units * plan.overageRatesUsdMicros.per1kRequests);
        overageCents += cents;
        lineItems.push({
          code: "overage_requests",
          description: "API request overage beyond plan allowance",
          quantity: units,
          unit: "1k_requests",
          unitAmountMicros: plan.overageRatesUsdMicros.per1kRequests,
          amountCents: cents,
        });
      }

      const overageMemories = Math.max(0, activeMemories - plan.includedUnits.memories);
      if (overageMemories > 0 && plan.overageRatesUsdMicros.per1kMemories > 0) {
        const units = Math.ceil(overageMemories / 1_000);
        const cents = microsToCents(units * plan.overageRatesUsdMicros.per1kMemories);
        overageCents += cents;
        lineItems.push({
          code: "overage_memories",
          description: "Stored memory overage beyond plan allowance",
          quantity: units,
          unit: "1k_memories",
          unitAmountMicros: plan.overageRatesUsdMicros.per1kMemories,
          amountCents: cents,
        });
      }

      const llmPassthroughCents = microsToCents(llmCostUsdMicros);
      if (llmPassthroughCents > 0) {
        lineItems.push({
          code: "llm_usage",
          description: "Metered LLM & embedding compute usage",
          quantity: totalTokens > 0 ? totalTokens : requests,
          unit: totalTokens > 0 ? "tokens" : "requests",
          unitAmountMicros: llmCostUsdMicros,
          amountCents: llmPassthroughCents,
        });
      }

      const baseFeeCents = plan.monthlyBaseUsdCents;
      const totalCents = baseFeeCents + overageCents + llmPassthroughCents;

      return {
        invoiceId: `inv_${randomUUID()}`,
        tenantId,
        planName: resolvedPlanName,
        dataRegion,
        periodStart: periodStart.toISOString(),
        periodEnd: periodEnd.toISOString(),
        currency: "usd",
        lineItems,
        byOperation,
        totals: {
          requests,
          tokensIn,
          tokensOut,
          totalTokens,
          activeMemories,
          llmCostUsdMicros,
          baseFeeCents,
          overageCents,
          llmPassthroughCents,
          totalCents,
        },
        generatedAt: new Date().toISOString(),
      };
    });
  }

  async exportStripeCompatible(
    tenantId: string,
    rawInput: unknown = {},
  ): Promise<StripeBillingExport> {
    const input = parseWith(buildInvoiceSchema, rawInput ?? {});
    const invoice = await this.buildUsageInvoice(tenantId, input);
    const stripeCustomerId = input.stripeCustomerId ?? `cus_${tenantId.replaceAll("-", "").slice(0, 14)}`;
    const timestamp = Math.floor(new Date(invoice.periodEnd).getTime() / 1000);
    const periodKey = `${invoice.periodStart.slice(0, 10)}_${invoice.periodEnd.slice(0, 10)}`;

    const stripeMeterEvents: StripeMeterEvent[] = [
      {
        event_name: "memory_server_tokens",
        identifier: `${tenantId}:${periodKey}:tokens`,
        timestamp,
        payload: {
          stripe_customer_id: stripeCustomerId,
          value: String(invoice.totals.totalTokens),
        },
      },
      {
        event_name: "memory_server_requests",
        identifier: `${tenantId}:${periodKey}:requests`,
        timestamp,
        payload: {
          stripe_customer_id: stripeCustomerId,
          value: String(invoice.totals.requests),
        },
      },
      {
        event_name: "memory_server_active_memories",
        identifier: `${tenantId}:${periodKey}:memories`,
        timestamp,
        payload: {
          stripe_customer_id: stripeCustomerId,
          value: String(invoice.totals.activeMemories),
        },
      },
    ];

    const stripeInvoiceItems: StripeInvoiceItemPayload[] = invoice.lineItems.map((item) => ({
      customer: stripeCustomerId,
      amount: item.amountCents,
      currency: "usd",
      description: item.description,
      metadata: {
        invoice_id: invoice.invoiceId,
        tenant_id: tenantId,
        plan_name: invoice.planName,
        data_region: invoice.dataRegion,
        line_code: item.code,
        period_start: invoice.periodStart,
        period_end: invoice.periodEnd,
      },
    }));

    return {
      invoice,
      stripeCustomerId,
      stripeMeterEvents,
      stripeInvoiceItems,
    };
  }
}
