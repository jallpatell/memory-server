import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type pg from "pg";
import { Authenticator, requireScope, type Principal } from "../auth.js";
import { AppError, NotFoundError, UnauthorizedError } from "../errors.js";
import {
  buildProtectedResourceMetadata,
  type OAuthTokenVerifier,
  type ProtectedResourceMetadata,
  type ProtectedResourceMetadataOptions,
} from "../oauth.js";
import { buildOpenApiSpec, type BuildOpenApiOptions } from "../openapi.js";
import { QuotaExceededError, QuotaService } from "../quotas.js";
import type { MemoryStore } from "../store.js";
import { ImportService, WebhookService } from "../webhooks.js";

export interface PlatformRoutesDeps {
  pool: pg.Pool;
  rlsPool?: pg.Pool;
  store?: Pick<MemoryStore, "put">;
  quotaService?: QuotaService;
  webhookService?: WebhookService;
  importService?: ImportService;
  oauthVerifier?: OAuthTokenVerifier;
  authenticator?: Authenticator;
  openApiOptions?: BuildOpenApiOptions;
  protectedResourceMetadata?: ProtectedResourceMetadata;
  oauthResourceOptions?: Partial<ProtectedResourceMetadataOptions>;
  /** Register unauthenticated `GET /openapi.json` and `GET /.well-known/oauth-protected-resource` (default true). */
  registerDiscovery?: boolean;
  /** Attach Bearer auth hook on `/v1/*` routes when mounted standalone (default false). */
  enableAuthHook?: boolean;
}

function getPrincipal(req: { principal?: Principal | null }): Principal {
  if (!req.principal) throw new UnauthorizedError();
  return req.principal;
}

function looksLikeJwt(header: string | undefined): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) return false;
  return m[1]!.split(".").length === 3;
}

export function createPlatformRoutes(deps: PlatformRoutesDeps): FastifyPluginAsync {
  const dataPool = deps.rlsPool ?? deps.pool;
  const quotaService = deps.quotaService ?? new QuotaService({ pool: dataPool, useRls: true });
  const webhookService = deps.webhookService ?? new WebhookService({ pool: dataPool, useRls: true });
  const importService =
    deps.importService ?? (deps.store ? new ImportService({ store: deps.store }) : undefined);

  return async (app: FastifyInstance): Promise<void> => {
    if (deps.registerDiscovery ?? true) {
      app.get("/openapi.json", async (req) => {
        const host = req.headers.host;
        const serverUrl = deps.openApiOptions?.serverUrl ?? (host ? `${req.protocol}://${host}` : undefined);
        return buildOpenApiSpec({ ...deps.openApiOptions, ...(serverUrl ? { serverUrl } : {}) });
      });

      app.get("/.well-known/oauth-protected-resource", async (req) => {
        if (deps.protectedResourceMetadata) {
          return deps.protectedResourceMetadata;
        }
        const host = req.headers.host ?? "127.0.0.1:8788";
        const baseUrl = `${req.protocol}://${host}`;
        return buildProtectedResourceMetadata({
          resource: deps.oauthResourceOptions?.resource ?? baseUrl,
          authorizationServers: deps.oauthResourceOptions?.authorizationServers ?? [baseUrl],
          scopesSupported: deps.oauthResourceOptions?.scopesSupported,
          bearerMethodsSupported: deps.oauthResourceOptions?.bearerMethodsSupported,
          resourceDocumentation: deps.oauthResourceOptions?.resourceDocumentation ?? `${baseUrl}/openapi.json`,
          jwksUri: deps.oauthResourceOptions?.jwksUri,
          resourceName: deps.oauthResourceOptions?.resourceName ?? "Memory Server",
          tlsClientCertificateBoundAccessTokens:
            deps.oauthResourceOptions?.tlsClientCertificateBoundAccessTokens,
        });
      });
    }

    await app.register(async (authed) => {
      // Allow plain-text / NDJSON bodies for POST /v1/import without breaking JSON routes.
      authed.addContentTypeParser(["application/x-ndjson", "text/plain"], { parseAs: "string" }, (_req, body, done) => {
        done(null, body);
      });

      authed.setErrorHandler((err, req, reply) => {
        if (err instanceof QuotaExceededError) {
          if (err.retryAfterSeconds !== undefined) {
            reply.header("retry-after", String(err.retryAfterSeconds));
          }
          return reply.status(err.status).send({
            error: {
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
          });
        }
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
        req.log.error({ err }, "unhandled platform route error");
        return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
      });

      if (deps.enableAuthHook) {
        const authenticator = deps.authenticator ?? new Authenticator(deps.pool);
        if (!authed.hasRequestDecorator("principal")) {
          authed.decorateRequest("principal", null);
        }
        authed.addHook("onRequest", async (req, reply) => {
          if (req.principal) return;
          const header = req.headers.authorization;
          try {
            if (deps.oauthVerifier && looksLikeJwt(header)) {
              req.principal = await deps.oauthVerifier.authenticate(header);
              return;
            }
            try {
              req.principal = await authenticator.authenticate(header);
            } catch (apiKeyErr) {
              if (deps.oauthVerifier) {
                req.principal = await deps.oauthVerifier.authenticate(header);
                return;
              }
              throw apiKeyErr;
            }
          } catch (err) {
            reply.header("www-authenticate", 'Bearer realm="memory-server"');
            throw err;
          }
        });
      }

      authed.get("/v1/quotas", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        const quota = await quotaService.getQuota(p.tenantId);
        return { quota };
      });

      authed.put("/v1/quotas", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        const quota = await quotaService.setQuota(p.tenantId, req.body);
        return { quota };
      });

      authed.post("/v1/webhooks", async (req, reply) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        const created = await webhookService.register(p.tenantId, req.body);
        return reply.status(201).send(created);
      });

      authed.get("/v1/webhooks", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "read");
        const webhooks = await webhookService.list(p.tenantId);
        return { webhooks };
      });

      authed.delete<{ Params: { id: string } }>("/v1/webhooks/:id", async (req, reply) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        const deleted = await webhookService.delete(p.tenantId, req.params.id);
        if (!deleted) {
          throw new NotFoundError("webhook not found");
        }
        return reply.status(204).send();
      });

      authed.post("/v1/import", async (req) => {
        const p = getPrincipal(req);
        requireScope(p, "write");
        if (!importService) {
          throw new Error("importService or store is required for POST /v1/import");
        }
        return importService.importData(p, req.body);
      });
    });
  };
}

export const platformRoutes: FastifyPluginAsync<PlatformRoutesDeps> = async (app, deps) => {
  await createPlatformRoutes(deps)(app, {});
};
