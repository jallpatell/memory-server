import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type pg from "pg";
import { Authenticator, requireScope, type Principal } from "../auth.js";
import {
  AuditRecorder,
  ExportService,
  ForgetService,
  KeyRotationService,
  type QueryCacheInvalidator,
} from "../governance.js";
import type { MetricsRegistry } from "../metrics.js";
import { withTenantTx } from "../rls.js";

export interface GovernanceRoutesDeps {
  pool: pg.Pool;
  rlsPool?: pg.Pool;
  audit?: AuditRecorder;
  forgetService?: ForgetService;
  exportService?: ExportService;
  keyRotationService?: KeyRotationService;
  metrics?: MetricsRegistry;
  cache?: QueryCacheInvalidator;
  /** When mounting standalone in tests without a parent auth hook, attach Bearer auth automatically. */
  enableAuthHook?: boolean;
  /** Register unauthenticated `GET /metrics` route (default true). */
  registerMetrics?: boolean;
}

/**
 * Fastify plugin exposing M1 governance & observability endpoints:
 * - POST /v1/forget
 * - GET  /v1/export
 * - GET  /v1/audit
 * - POST /v1/keys/rotate
 * - GET  /metrics
 */
export function createGovernanceRoutes(deps: GovernanceRoutesDeps): FastifyPluginAsync {
  const dataPool = deps.rlsPool ?? deps.pool;
  const audit = deps.audit ?? new AuditRecorder();
  const forgetService = deps.forgetService ?? new ForgetService({ pool: dataPool, audit, cache: deps.cache, useRls: true });
  const exportService = deps.exportService ?? new ExportService({ pool: dataPool, audit, useRls: true });
  const keyRotationService = deps.keyRotationService ?? new KeyRotationService({ pool: dataPool, audit });

  return async (app: FastifyInstance): Promise<void> => {
    if (deps.registerMetrics ?? true) {
      app.get("/metrics", async (_req, reply) => {
        if (!deps.metrics) {
          return reply.status(404).send({ error: { code: "not_found", message: "metrics not configured" } });
        }
        await deps.metrics.collectQueueMetrics(deps.pool).catch(() => undefined);
        return reply
          .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
          .send(deps.metrics.renderPrometheus());
      });
    }

    await app.register(async (authed) => {
      if (deps.enableAuthHook) {
        const authenticator = new Authenticator(deps.pool);
        if (!authed.hasRequestDecorator("principal")) {
          authed.decorateRequest("principal", null);
        }
        authed.addHook("onRequest", async (req, reply) => {
          if (req.principal) return;
          try {
            req.principal = await authenticator.authenticate(req.headers.authorization);
          } catch (err) {
            reply.header("www-authenticate", 'Bearer realm="memory-server"');
            throw err;
          }
        });
      }

      const who = (req: { principal?: Principal | null }): Principal => {
        if (!req.principal) {
          throw new Error("principal is missing on authenticated governance request");
        }
        return req.principal;
      };

      authed.post("/v1/forget", async (req) => {
        const p = who(req);
        requireScope(p, "write");
        return forgetService.forgetByQuery(p, req.body, { requestId: req.id });
      });

      authed.get("/v1/export", async (req) => {
        const p = who(req);
        requireScope(p, "read");
        return exportService.exportData(p, req.query, { requestId: req.id });
      });

      authed.get("/v1/audit", async (req) => {
        const p = who(req);
        requireScope(p, "read");
        return withTenantTx(dataPool, p.tenantId, (c) => audit.query(c, p.tenantId, req.query));
      });

      authed.post("/v1/keys/rotate", async (req) => {
        const p = who(req);
        requireScope(p, "write");
        return keyRotationService.rotate(p, req.body ?? {}, { requestId: req.id });
      });
    });
  };
}
