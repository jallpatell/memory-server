import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { Authenticator, requireScope, type Principal } from "../auth.js";
import { ConsolidationService, type SummaryRecord } from "../consolidation.js";
import type { Embedder } from "../embedding.js";
import { EntityService } from "../entities.js";
import { AppError, UnauthorizedError, ValidationError } from "../errors.js";
import { identifier, parseWith } from "../schemas.js";

export interface EntitiesRoutesDeps {
  pool: pg.Pool;
  rlsPool?: pg.Pool;
  embedder?: Embedder;
  entityService?: EntityService;
  consolidationService?: ConsolidationService;
  authenticator?: Authenticator;
  /** When mounting standalone in tests without a parent auth hook, attach Bearer auth automatically. */
  enableAuthHook?: boolean;
}

const consolidateSchema = z
  .object({
    namespace: identifier,
    kind: z.enum(["session", "profile", "entity", "stale", "all"]).optional(),
    sessionId: z.string().trim().min(1).max(256).optional(),
    userId: z.string().trim().min(1).max(256).optional(),
    entityId: z.string().uuid().optional(),
    scope: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

function getPrincipal(req: { principal?: Principal | null }): Principal {
  if (!req.principal) throw new UnauthorizedError();
  return req.principal;
}

/**
 * Fastify plugin exposing M2 entity & consolidation routes:
 * - GET  /v1/entities
 * - GET  /v1/entities/:id
 * - POST /v1/entities/:id/merge
 * - POST /v1/entities/:id/split
 * - POST /v1/summaries/consolidate
 * - GET  /v1/summaries
 */
export function createEntitiesRoutes(deps: EntitiesRoutesDeps): FastifyPluginAsync {
  const dataPool = deps.rlsPool ?? deps.pool;
  const entityService = deps.entityService ?? new EntityService({ pool: dataPool, embedder: deps.embedder, useRls: true });
  const consolidationService = deps.consolidationService ?? new ConsolidationService({ pool: dataPool, useRls: true });

  return async (app: FastifyInstance): Promise<void> => {
    const authenticator = deps.authenticator ?? (deps.enableAuthHook ? new Authenticator(deps.pool) : undefined);

    if (authenticator) {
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
    }

    app.setErrorHandler((err, req, reply) => {
      if (err instanceof AppError) {
        return reply
          .status(err.status)
          .send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
      }
      req.log.error({ err }, "unhandled entities route error");
      return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
    });

    app.get("/v1/entities", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "read");
      return entityService.listEntities(p, req.query ?? {});
    });

    app.get<{ Params: { id: string } }>("/v1/entities/:id", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "read");
      return entityService.getEntity(p, req.params.id, req.query ?? {});
    });

    app.post<{ Params: { id: string } }>("/v1/entities/:id/merge", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "write");
      return entityService.mergeEntities(p, req.params.id, req.body ?? {});
    });

    app.post<{ Params: { id: string } }>("/v1/entities/:id/split", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "write");
      return entityService.splitEntity(p, req.params.id, req.body ?? {});
    });

    app.post("/v1/summaries/consolidate", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "write");
      const input = parseWith(consolidateSchema, req.body ?? {});
      const kind = input.kind ?? "all";

      if (kind === "session") {
        if (!input.sessionId) throw new ValidationError("sessionId is required when kind is 'session'");
        const summary = await consolidationService.buildSessionSummary(p, {
          namespace: input.namespace,
          sessionId: input.sessionId,
          scope: input.scope,
        });
        return { summary, summaries: [summary] };
      }

      if (kind === "profile") {
        const summary = await consolidationService.buildUserProfile(p, {
          namespace: input.namespace,
          userId: input.userId,
          scope: input.scope,
        });
        return { summary, summaries: [summary] };
      }

      if (kind === "entity") {
        if (!input.entityId) throw new ValidationError("entityId is required when kind is 'entity'");
        const summary = await consolidationService.buildEntityProfile(p, {
          namespace: input.namespace,
          entityId: input.entityId,
          scope: input.scope,
        });
        return { summary, summaries: [summary] };
      }

      if (kind === "stale") {
        const summaries = await consolidationService.rebuildStaleSummaries(p, input.namespace);
        return { summaries };
      }

      // kind === "all"
      const summaries: SummaryRecord[] = [];
      const rebuilt = await consolidationService.rebuildStaleSummaries(p, input.namespace);
      const seenIds = new Set(rebuilt.map((s) => s.id));
      summaries.push(...rebuilt);

      if (input.sessionId) {
        const s = await consolidationService.buildSessionSummary(p, {
          namespace: input.namespace,
          sessionId: input.sessionId,
          scope: input.scope,
        });
        if (!seenIds.has(s.id)) {
          summaries.push(s);
          seenIds.add(s.id);
        }
      }

      if (input.entityId) {
        const e = await consolidationService.buildEntityProfile(p, {
          namespace: input.namespace,
          entityId: input.entityId,
          scope: input.scope,
        });
        if (!seenIds.has(e.id)) {
          summaries.push(e);
          seenIds.add(e.id);
        }
      }

      const profile = await consolidationService.buildUserProfile(p, {
        namespace: input.namespace,
        userId: input.userId,
        scope: input.scope,
      });
      if (!seenIds.has(profile.id)) {
        summaries.push(profile);
      }

      return { summaries };
    });

    app.get("/v1/summaries", async (req) => {
      const p = getPrincipal(req);
      requireScope(p, "read");
      return consolidationService.listSummaries(p, req.query ?? {});
    });
  };
}
