import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { Authenticator, requireScope, type Principal } from "../auth.js";
import {
  assertDataRegionAllowed,
  BillingService,
  getTenantDataRegion,
  listPlans,
  setTenantDataRegion,
} from "../billing.js";
import type { Embedder } from "../embedding.js";
import { AppError, UnauthorizedError } from "../errors.js";
import { applyPiiPolicy } from "../pii.js";
import { ProceduralService } from "../procedural.js";
import { queueStats } from "../queue.js";
import { assertValidTenantId, withTenantTx } from "../rls.js";
import { LIMITS, parseWith } from "../schemas.js";
import { getTraceContext, registerTracingHooks } from "../tracing.js";

export interface GaRoutesDeps {
  pool: pg.Pool;
  rlsPool?: pg.Pool;
  embedder: Embedder;
  proceduralService?: ProceduralService;
  billingService?: BillingService;
  authenticator?: Authenticator;
  /** Server deployment region for D8.3 data-residency pinning (default `process.env.SERVER_REGION ?? "global"`). */
  region?: string;
  /** Attach Bearer auth hook on authenticated `/v1/*` routes when mounted standalone (default true). */
  enableAuthHook?: boolean;
  /** Register tracing hooks (`traceparent` / `x-trace-id`) on the Fastify instance (default true). */
  enableTracing?: boolean;
}

const createFeedbackSchema = z
  .object({
    retrievalId: z.string().trim().min(1).max(256),
    memoryId: z.string().uuid().optional(),
    rating: z.union([z.literal(-1), z.literal(1)]),
    comment: z.string().trim().max(2_000).optional(),
    query: z.string().trim().max(LIMITS.query).optional(),
  })
  .strict();

const listFeedbackQuerySchema = z
  .object({
    rating: z.coerce.number().int().refine((n) => n === -1 || n === 1, "rating must be -1 or 1").optional(),
    retrievalId: z.string().trim().min(1).max(256).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();

const updateResidencySchema = z
  .object({
    dataRegion: z.string().trim().min(2).max(32),
  })
  .strict();

interface RequestWithPrincipal {
  principal?: Principal | null;
}

function getPrincipal(req: unknown): Principal {
  const principal = (req as RequestWithPrincipal).principal;
  if (!principal) throw new UnauthorizedError();
  return principal;
}

function rowToFeedback(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    retrievalId: String(row.retrieval_id),
    memoryId: (row.memory_id as string | null) ?? null,
    rating: Number(row.rating) as -1 | 1,
    comment: (row.comment as string | null) ?? null,
    scrubbedQuery: (row.scrubbed_query as string | null) ?? null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

/**
 * GA & Post-GA Fastify plugin registering:
 * - Public: `GET /status`, `GET /v1/plans`
 * - Authenticated: `POST /v1/procedures`, `POST /v1/procedures/search`,
 *   `POST /v1/feedback`, `GET /v1/feedback`, `POST /v1/billing/export`,
 *   `GET /v1/residency`, `PUT /v1/residency`
 */
export function createGaRoutes(deps: GaRoutesDeps): FastifyPluginAsync {
  const dataPool = deps.rlsPool ?? deps.pool;
  const proceduralService =
    deps.proceduralService ??
    new ProceduralService({ pool: dataPool, embedder: deps.embedder, useRls: true });
  const billingService = deps.billingService ?? new BillingService({ pool: dataPool, useRls: true });
  const serverRegion = (deps.region ?? process.env.SERVER_REGION ?? "global").trim().toLowerCase();
  const startedAt = Date.now();

  return async (app: FastifyInstance): Promise<void> => {
    if (deps.enableTracing ?? true) {
      registerTracingHooks(app);
    }

    app.setErrorHandler((err, req, reply) => {
      if (err instanceof AppError) {
        return reply.status(err.status).send({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
      }
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode && statusCode >= 400 && statusCode < 500) {
        return reply.status(statusCode).send({
          error: {
            code: "invalid_request",
            message: err instanceof Error ? err.message : "invalid request",
          },
        });
      }
      req.log.error({ err }, "unhandled GA route error");
      return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
    });

    // X1.2: Public status endpoint
    app.get("/status", async (_req, reply) => {
      const trace = getTraceContext();
      let dbStatus: "ok" | "error" = "ok";
      let queues: Record<string, Record<string, number>> = {};
      try {
        await deps.pool.query("SELECT 1");
        queues = await queueStats(deps.pool).catch(() => ({}));
      } catch {
        dbStatus = "error";
      }

      const deadJobs = Object.values(queues).reduce((n, q) => n + (q["dead"] ?? 0), 0);
      const status = dbStatus === "ok" ? (deadJobs > 0 ? "degraded" : "ok") : "unavailable";
      const httpCode = dbStatus === "ok" ? 200 : 503;

      return reply.status(httpCode).send({
        service: "memory-server",
        status,
        region: serverRegion,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        components: {
          database: dbStatus,
          embeddingModel: deps.embedder.model,
        },
        queues,
        ...(trace ? { traceId: trace.traceId } : {}),
        timestamp: new Date().toISOString(),
      });
    });

    // X1.5: Plan definitions
    app.get("/v1/plans", async () => {
      return { plans: listPlans() };
    });

    // Authenticated tenant-scoped GA endpoints
    await app.register(async (authed) => {
      if (deps.enableAuthHook ?? true) {
        const authenticator = deps.authenticator ?? new Authenticator(deps.pool);
        if (!authed.hasRequestDecorator("principal")) {
          authed.decorateRequest("principal", null);
        }
        authed.addHook("onRequest", async (req, reply) => {
          const r = req as unknown as RequestWithPrincipal;
          if (r.principal) return;
          try {
            r.principal = await authenticator.authenticate(req.headers.authorization);
          } catch (err) {
            reply.header("www-authenticate", 'Bearer realm="memory-server"');
            throw err;
          }
        });
      }

      const enforceResidency = async (tenantId: string): Promise<string> => {
        const tenantRegion = await getTenantDataRegion(deps.pool, tenantId);
        assertDataRegionAllowed(tenantRegion, serverRegion);
        return tenantRegion;
      };

      // A6.2: Record procedural outcome & lesson
      authed.post("/v1/procedures", async (req, reply) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        await enforceResidency(p.tenantId);
        const result = await proceduralService.recordOutcome(p.tenantId, req.body);
        return reply.status(result.deduplicated ? 200 : 201).send(result);
      });

      // A6.3: Search relevant lessons
      authed.post("/v1/procedures/search", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        await enforceResidency(p.tenantId);
        return proceduralService.searchLessons(p.tenantId, req.body);
      });

      // D3.5: Submit production retrieval feedback (PII-scrubbed query stored for eval set)
      authed.post("/v1/feedback", async (req, reply) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        assertValidTenantId(p.tenantId);
        await enforceResidency(p.tenantId);
        const input = parseWith(createFeedbackSchema, req.body);

        const scrubbedQueryResult = input.query
          ? applyPiiPolicy(input.query, "redact")
          : null;
        const scrubbedCommentResult = input.comment
          ? applyPiiPolicy(input.comment, "redact")
          : null;

        const feedback = await withTenantTx(dataPool, p.tenantId, async (q) => {
          const { rows } = await q.query(
            `INSERT INTO feedback (tenant_id, retrieval_id, memory_id, rating, comment, scrubbed_query)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, tenant_id, retrieval_id, memory_id, rating, comment, scrubbed_query, created_at`,
            [
              p.tenantId,
              input.retrievalId,
              input.memoryId ?? null,
              input.rating,
              scrubbedCommentResult ? scrubbedCommentResult.text : null,
              scrubbedQueryResult ? scrubbedQueryResult.text : null,
            ],
          );
          return rowToFeedback(rows[0] as Record<string, unknown>);
        });

        return reply.status(201).send({
          feedback,
          piiScrubbed: Boolean(scrubbedQueryResult?.modified || scrubbedCommentResult?.modified),
          piiFlags: [
            ...new Set([
              ...(scrubbedQueryResult?.piiFlags ?? []),
              ...(scrubbedCommentResult?.piiFlags ?? []),
            ]),
          ],
        });
      });

      // D3.5: Query production feedback
      authed.get("/v1/feedback", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        assertValidTenantId(p.tenantId);
        await enforceResidency(p.tenantId);
        const query = parseWith(listFeedbackQuerySchema, req.query ?? {});

        const feedback = await withTenantTx(dataPool, p.tenantId, async (q) => {
          const { rows } = await q.query(
            `SELECT id, tenant_id, retrieval_id, memory_id, rating, comment, scrubbed_query, created_at
               FROM feedback
              WHERE tenant_id = $1
                AND ($2::int IS NULL OR rating = $2)
                AND ($3::text IS NULL OR retrieval_id = $3)
              ORDER BY created_at DESC, id DESC
              LIMIT $4 OFFSET $5`,
            [p.tenantId, query.rating ?? null, query.retrievalId ?? null, query.limit, query.offset],
          );
          return rows.map((r) => rowToFeedback(r as Record<string, unknown>));
        });

        return { feedback };
      });

      // D4.3: Billing rollup & Stripe-compatible export
      authed.post("/v1/billing/export", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        await enforceResidency(p.tenantId);
        return billingService.exportStripeCompatible(p.tenantId, req.body ?? {});
      });

      // D8.3: Inspect & pin tenant data region
      authed.get("/v1/residency", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        const dataRegion = await getTenantDataRegion(deps.pool, p.tenantId);
        return { tenantId: p.tenantId, dataRegion, serverRegion };
      });

      authed.put("/v1/residency", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        const input = parseWith(updateResidencySchema, req.body);
        const dataRegion = await setTenantDataRegion(deps.pool, p.tenantId, input.dataRegion);
        return { tenantId: p.tenantId, dataRegion, serverRegion };
      });
    });
  };
}
