import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { Authenticator, requireScope, type Principal } from "../auth.js";
import type { Embedder } from "../embedding.js";
import { AppError, NotFoundError, UnauthorizedError, ValidationError } from "../errors.js";
import { ExplainService } from "../explain.js";
import {
  identifier,
  isoTimestamp,
  parseWith,
  searchFiltersSchema,
  signalWeightsSchema,
  timeRangeSchema,
} from "../schemas.js";
import {
  ScopeAuthorizer,
  grantScopeSchema,
  listGrantsSchema,
  type ScopeActor,
} from "../scopes.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const whyNotBodySchema = z
  .object({
    namespace: identifier,
    query: z.string().trim().min(1).max(1_000),
    memoryKey: identifier.optional(),
    key: identifier.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    minSimilarity: z.number().min(0).max(1).optional(),
    asOf: isoTimestamp.optional(),
    timeRange: timeRangeSchema.optional(),
    weights: signalWeightsSchema.optional(),
    abstentionThreshold: z.number().min(0).max(1).optional(),
    includeQuarantined: z.boolean().optional(),
    filters: searchFiltersSchema.optional(),
    userId: identifier.optional(),
    sessionId: identifier.optional(),
    agentId: identifier.optional(),
    orgId: identifier.optional(),
  })
  .strict()
  .refine((v) => Boolean(v.memoryKey || v.key), {
    message: "memoryKey is required",
  });

export interface ExplainRoutesDeps {
  pool: pg.Pool;
  rlsPool?: pg.Pool;
  embedder?: Embedder;
  explainService?: ExplainService;
  scopeAuthorizer?: ScopeAuthorizer;
  /** Attach Bearer auth hook when mounted standalone in tests. */
  enableAuthHook?: boolean;
}

function getPrincipal(req: { principal?: Principal | null }): Principal {
  if (!req.principal) throw new UnauthorizedError();
  return req.principal;
}

/**
 * Fastify plugin registering M2 B6 & B7 endpoints:
 * - POST   /v1/search/why-not
 * - GET    /v1/scopes/grants
 * - POST   /v1/scopes/grants
 * - DELETE /v1/scopes/grants/:id
 */
export function createExplainRoutes(deps: ExplainRoutesDeps): FastifyPluginAsync {
  const dataPool = deps.rlsPool ?? deps.pool;
  const scopeAuthorizer = deps.scopeAuthorizer ?? new ScopeAuthorizer({ pool: dataPool, useRls: true });
  const explainService =
    deps.explainService ??
    new ExplainService({
      embedder: deps.embedder,
      scopeAuthorizer,
      useRls: true,
    });

  return async (app: FastifyInstance): Promise<void> => {
    if (deps.enableAuthHook) {
      const authenticator = new Authenticator(deps.pool);
      if (!app.hasRequestDecorator("principal")) {
        app.decorateRequest("principal", null);
      }
      app.addHook("onRequest", async (req, reply) => {
        if (req.principal) return;
        try {
          req.principal = await authenticator.authenticate(req.headers.authorization);
        } catch (err) {
          reply.header("www-authenticate", 'Bearer realm="memory-server"');
          throw err;
        }
      });

      app.setErrorHandler((err, req, reply) => {
        if (err instanceof AppError) {
          return reply.status(err.status).send({
            error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
          });
        }
        req.log.error({ err }, "unhandled explain route error");
        return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
      });
    }

    app.post("/v1/search/why-not", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "read");
      const body = parseWith(whyNotBodySchema, req.body);
      const memoryKey = (body.memoryKey ?? body.key)!;

      const actor: ScopeActor | undefined =
        body.userId || body.sessionId || body.agentId || body.orgId
          ? {
              tenantId: p.tenantId,
              keyId: p.keyId,
              keyName: p.keyName,
              scopes: p.scopes,
              userId: body.userId ?? p.userId,
              sessionId: body.sessionId,
              agentId: body.agentId,
              orgId: body.orgId ?? p.orgId,
            }
          : undefined;

      return explainService.whyNot(dataPool, p, body.query, memoryKey, body.namespace, {
        limit: body.limit,
        minSimilarity: body.minSimilarity,
        asOf: body.asOf,
        timeRange: body.timeRange,
        weights: body.weights,
        abstentionThreshold: body.abstentionThreshold,
        includeQuarantined: body.includeQuarantined,
        filters: body.filters,
        actor,
      });
    });

    app.get("/v1/scopes/grants", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "read");
      const filter = parseWith(listGrantsSchema, req.query ?? {});
      const grants = await scopeAuthorizer.listGrants(p, filter, dataPool);
      return { grants };
    });

    app.post("/v1/scopes/grants", async (req, reply) => {
      const p = getPrincipal(req);
      requireScope(p, "write");
      const body = parseWith(grantScopeSchema, req.body);
      const grant = await scopeAuthorizer.grantScope(p, body, dataPool);
      return reply.status(201).send({ grant });
    });

    app.delete<{ Params: { id: string } }>("/v1/scopes/grants/:id", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "write");
      const id = req.params.id;
      if (!UUID_RE.test(id)) {
        throw new ValidationError("invalid scope grant id: expected UUID");
      }
      const deleted = await scopeAuthorizer.revokeScope(p, { id }, dataPool);
      if (!deleted) {
        throw new NotFoundError("scope grant not found");
      }
      return { deleted: true, id };
    });
  };
}
