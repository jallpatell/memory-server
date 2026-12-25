import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyError } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type pg from "pg";
import { Authenticator, requireScope, type Principal } from "./auth.js";
import type { Config } from "./config.js";
import { ConsolidationService, type DedupeService } from "./consolidation.js";
import type { Embedder } from "./embedding.js";
import { EntityService } from "./entities.js";
import { AppError, ValidationError } from "./errors.js";
import { ExplainService } from "./explain.js";
import {
  AuditRecorder,
  ExportService,
  ForgetService,
  KeyRotationService,
  opaqueRef,
} from "./governance.js";
import { IngestService, RateLimitError } from "./ingest.js";
import type { Logger } from "./log.js";
import { buildMcpServer } from "./mcp.js";
import { MetricsRegistry, UsageMeter } from "./metrics.js";
import { OAuthTokenVerifier } from "./oauth.js";
import { QuotaExceededError, QuotaService } from "./quotas.js";
import {
  DeterministicCrossEncoderReranker,
  HttpCrossEncoderReranker,
  RerankCache,
  type Reranker,
} from "./reranker.js";
import { withTenantTx } from "./rls.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { createEntitiesRoutes } from "./routes/entities.js";
import { createExplainRoutes } from "./routes/explain.js";
import { createGaRoutes } from "./routes/ga.js";
import { createGovernanceRoutes } from "./routes/governance.js";
import { ingestRoutes } from "./routes/ingest.js";
import { createPlatformRoutes } from "./routes/platform.js";
import { searchRoutes, type SearchRouteAudit } from "./routes/search.js";
import { idempotencyKeySchema, parseWith, refSchema } from "./schemas.js";
import { ScopeAuthorizer } from "./scopes.js";
import type { MemoryStore } from "./store.js";
import { TrustEvaluator, type TrustLevel } from "./trust.js";
import { registerTracingHooks } from "./tracing.js";
import { ImportService, WebhookService } from "./webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  store: MemoryStore;
  embedder: Embedder;
  log: Logger;
  rlsPool?: pg.Pool;
  ingestService?: IngestService;
  audit?: AuditRecorder;
  metrics?: MetricsRegistry;
  usageMeter?: UsageMeter;
  trustEvaluator?: TrustEvaluator;
  forgetService?: ForgetService;
  exportService?: ExportService;
  keyRotationService?: KeyRotationService;
  authenticator?: Authenticator;
  reranker?: Reranker;
  rerankCache?: RerankCache;
  entityService?: EntityService;
  consolidationService?: ConsolidationService;
  scopeAuthorizer?: ScopeAuthorizer;
  explainService?: ExplainService;
  quotaService?: QuotaService;
  webhookService?: WebhookService;
  importService?: ImportService;
  oauthVerifier?: OAuthTokenVerifier;
  dedupeService?: DedupeService;
}

const VALID_TRUST_LEVELS = new Set<string>(["trusted", "untrusted", "quarantined"]);

function looksLikeJwt(header: string | undefined): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) return false;
  return m[1]!.split(".").length === 3;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, pool, store, embedder, log } = deps;
  const dataPool = deps.rlsPool ?? pool;
  const audit = deps.audit ?? new AuditRecorder();
  const metrics = deps.metrics ?? new MetricsRegistry();
  const usageMeter = deps.usageMeter ?? new UsageMeter();
  const trustEvaluator = deps.trustEvaluator ?? new TrustEvaluator();
  const ingestService =
    deps.ingestService ??
    new IngestService({
      pool,
      log,
      maxBatchesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN,
      maxMessagesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN * 20,
    });
  const rerankCache = deps.rerankCache ?? new RerankCache();
  const reranker =
    deps.reranker ??
    (config.RERANKER_PROVIDER === "deterministic"
      ? new DeterministicCrossEncoderReranker({ cache: rerankCache })
      : config.RERANKER_PROVIDER === "http" && config.RERANKER_BASE_URL
        ? new HttpCrossEncoderReranker({
            baseUrl: config.RERANKER_BASE_URL,
            apiKey: config.RERANKER_API_KEY,
            model: config.RERANKER_MODEL,
            timeoutMs: config.RERANKER_TIMEOUT_MS,
            cache: rerankCache,
            fallbackReranker: new DeterministicCrossEncoderReranker({ cache: rerankCache }),
          })
        : undefined);
  const scopeAuthorizer = deps.scopeAuthorizer ?? new ScopeAuthorizer({ pool: dataPool, useRls: true });
  const entityService = deps.entityService ?? new EntityService({ pool: dataPool, embedder, useRls: true });
  const consolidationService = deps.consolidationService ?? new ConsolidationService({ pool: dataPool, useRls: true });
  const explainService = deps.explainService ?? new ExplainService({ embedder, scopeAuthorizer, useRls: true });
  const quotaService = deps.quotaService ?? new QuotaService({ pool: dataPool, useRls: true });
  const webhookService = deps.webhookService ?? new WebhookService({ pool: dataPool, useRls: true });
  const importService = deps.importService ?? new ImportService({ store });
  const oauthVerifier =
    deps.oauthVerifier ??
    (config.OAUTH_ENABLED
      ? new OAuthTokenVerifier({
          issuer: config.OAUTH_ISSUER,
          audience: config.OAUTH_AUDIENCE,
          jwksUri: config.OAUTH_JWKS_URL,
          hs256Secret: config.OAUTH_HS256_SECRET,
        })
      : undefined);

  const forgetService =
    deps.forgetService ??
    new ForgetService({
      pool: dataPool,
      audit,
      cache: {
        invalidate: async () => {
          const cleared = rerankCache.size;
          rerankCache.clear();
          return cleared;
        },
      },
      useRls: true,
    });
  const exportService = deps.exportService ?? new ExportService({ pool: dataPool, audit, useRls: true });
  const keyRotationService = deps.keyRotationService ?? new KeyRotationService({ pool: dataPool, audit });
  const authenticator = deps.authenticator ?? new Authenticator(pool);
  void reranker;

  const tls =
    config.TLS_CERT_FILE && config.TLS_KEY_FILE
      ? { cert: readFileSync(config.TLS_CERT_FILE), key: readFileSync(config.TLS_KEY_FILE) }
      : undefined;

  const app = Fastify({
    loggerInstance: log,
    bodyLimit: config.BODY_LIMIT_BYTES,
    trustProxy: config.TRUST_PROXY,
    ...(tls ? { https: tls } : {}),
    // --- connection hygiene: this is what keeps long-lived HTTP/S clients "steady" ---------
    // Keep-alive must outlive the load balancer's idle timeout, otherwise the LB reuses a
    // socket we have just closed and the client sees a random 502.
    keepAliveTimeout: config.KEEP_ALIVE_TIMEOUT_MS,
    // headersTimeout must exceed keepAliveTimeout (Node requirement) and stops slow-loris headers.
    http: { headersTimeout: config.KEEP_ALIVE_TIMEOUT_MS + 5_000 } as never,
    requestTimeout: config.REQUEST_TIMEOUT_MS,
    // On shutdown, close idle keep-alive sockets right away but let in-flight requests finish.
    forceCloseConnections: "idle",
    genReqId: (req) => (typeof req.headers["x-request-id"] === "string" ? req.headers["x-request-id"].slice(0, 64) : crypto.randomUUID()),
  }) as unknown as FastifyInstance;

  app.decorateRequest("principal", null);
  registerTracingHooks(app);

  const reqStartTimes = new WeakMap<object, number>();
  app.addHook("onRequest", async (req) => {
    reqStartTimes.set(req, performance.now());
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  app.addHook("onResponse", async (req, reply) => {
    const start = reqStartTimes.get(req) ?? performance.now();
    const durationMs = Math.max(0, performance.now() - start);
    const route = req.routeOptions?.url ?? req.url.split("?")[0] ?? "unknown";
    metrics.recordHttpRequest(req.method, route, reply.statusCode, durationMs / 1000);

    if (req.principal && (route.startsWith("/v1/") || route === "/mcp")) {
      const tenantId = req.principal.tenantId;
      void withTenantTx(dataPool, tenantId, (c) =>
        usageMeter.record(c, {
          tenantId,
          operation: `${req.method} ${route}`,
          latencyMs: Math.round(durationMs),
          status: reply.statusCode >= 400 ? "error" : "ok",
        }),
      ).catch(() => undefined);
    }
  });

  // ---- error handling: AppErrors are shown, everything else is a generic 500 --------------
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof QuotaExceededError) {
      if (err.retryAfterSeconds !== undefined) {
        reply.header("retry-after", String(err.retryAfterSeconds));
      }
      return reply
        .status(err.status)
        .send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (err instanceof RateLimitError) {
      return reply
        .status(429)
        .header("retry-after", String(err.retryAfterSeconds))
        .send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    const fe = err as FastifyError;
    if (fe.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      // Close the connection so an unfinished upload cannot keep a socket (and memory) busy.
      return reply.status(413).header("connection", "close").send({ error: { code: "body_too_large", message: "request body too large" } });
    }
    if (fe.statusCode === 429) {
      return reply.status(429).send({ error: { code: "rate_limited", message: "too many requests" } });
    }
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send({ error: { code: "invalid_request", message: fe.message } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "not_found", message: "route not found" } }));

  // ---- rate limiting (per API key; per IP if unauthenticated) -----------------------------
  // In-memory, so the limit is per instance. For a fleet, back it with Redis (store option).
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    allowList: (req) => {
      const path = req.url.split("?")[0];
      return (
        path === "/" ||
        path === "/healthz" ||
        path === "/readyz" ||
        path === "/status" ||
        path === "/v1/plans" ||
        path === "/metrics" ||
        path === "/dashboard" ||
        path === "/dashboard/" ||
        path === "/openapi.json" ||
        path === "/.well-known/oauth-protected-resource"
      );
    },
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      return auth ? createHash("sha256").update(auth).digest("hex").slice(0, 24) : req.ip;
    },
  });

  // ---- root landing & probes (no auth, no secrets) ----------------------------------------
  app.get("/", async (req, reply) => {
    const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
    if (accept.includes("text/html")) {
      return reply.redirect("/dashboard", 302);
    }
    return {
      service: "memory-server",
      status: "ok",
      links: {
        dashboard: "/dashboard",
        openapi: "/openapi.json",
        healthz: "/healthz",
        readyz: "/readyz",
        metrics: "/metrics",
        oauthProtectedResource: "/.well-known/oauth-protected-resource",
        mcp: "/mcp",
      },
    };
  });
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready", embeddingModel: embedder.model };
    } catch {
      return reply.status(503).send({ status: "database_unavailable" });
    }
  });
  app.get("/metrics", async (_req, reply) => {
    await metrics.collectQueueMetrics(pool).catch(() => undefined);
    return reply
      .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
      .send(metrics.renderPrometheus());
  });

  // ---- M2 unauthenticated dashboard & platform discovery/routes ---------------------------
  await app.register(dashboardRoutes);
  await app.register(
    createGaRoutes({
      pool,
      rlsPool: dataPool,
      embedder,
      authenticator,
      enableAuthHook: true,
      enableTracing: false,
    }),
  );
  const authServer = config.OAUTH_AUTHORIZATION_SERVER ?? config.OAUTH_ISSUER;
  await app.register(
    createPlatformRoutes({
      pool,
      rlsPool: dataPool,
      store,
      quotaService,
      webhookService,
      importService,
      oauthVerifier,
      authenticator,
      registerDiscovery: true,
      enableAuthHook: true,
      ...(authServer || config.OAUTH_JWKS_URL
        ? {
            oauthResourceOptions: {
              authorizationServers: [authServer ?? `http://${config.HOST}:${config.PORT}`],
              ...(config.OAUTH_JWKS_URL ? { jwksUri: config.OAUTH_JWKS_URL } : {}),
            },
          }
        : {}),
    }),
  );

  const recordAudit = async (
    p: Principal,
    event: { action: string; resourceType: string; resourceRef: string; outcome: string; requestId?: string; metadata?: Record<string, unknown> },
  ): Promise<void> => {
    await withTenantTx(dataPool, p.tenantId, (c) =>
      audit.record(c, {
        tenantId: p.tenantId,
        keyId: p.keyId,
        actor: `key:${p.keyId}`,
        ...event,
      }),
    ).catch(() => undefined);
  };

  const searchAudit: SearchRouteAudit = {
    record: async (_txOrPool, event) => {
      await withTenantTx(dataPool, event.tenantId, (c) => audit.record(c, event)).catch(() => undefined);
    },
  };

  // ---- authenticated API ------------------------------------------------------------------
  await app.register(async (api) => {
    api.addHook("onRequest", async (req, reply) => {
      const header = req.headers.authorization;
      try {
        if (oauthVerifier && looksLikeJwt(header)) {
          req.principal = await oauthVerifier.authenticate(header);
        } else {
          try {
            req.principal = await authenticator.authenticate(header);
          } catch (apiKeyErr) {
            if (oauthVerifier) {
              req.principal = await oauthVerifier.authenticate(header);
            } else {
              throw apiKeyErr;
            }
          }
        }
        if (config.QUOTAS_ENFORCED && req.principal) {
          await quotaService.checkQpsLimit(req.principal.tenantId);
        }
      } catch (err) {
        reply.header("www-authenticate", 'Bearer realm="memory-server"');
        throw err;
      }
    });

    api.addHook("onResponse", async (req, reply) => {
      if (req.method === "POST" && req.routeOptions?.url === "/v1/keys/rotate" && reply.statusCode === 200 && req.principal) {
        authenticator.invalidateKey(req.principal.keyId);
        const bodyKeyId = (req.body as { keyId?: unknown } | undefined)?.keyId;
        if (typeof bodyKeyId === "string") authenticator.invalidateKey(bodyKeyId);
      }
    });

    const who = (req: { principal: Principal | null }): Principal => req.principal!;

    // Create or update. Status 201 = created, 200 = updated or idempotent replay.
    api.post("/v1/memories", async (req, reply) => {
      const p = who(req);
      requireScope(p, "write");
      const header = req.headers["idempotency-key"];
      const idempotencyKey = typeof header === "string" ? parseWith(idempotencyKeySchema, header) : undefined;

      let payload = req.body;
      let quarantinedReason: string | null = null;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const b = payload as Record<string, unknown>;
        if (
          typeof b.source === "string" &&
          typeof b.text === "string" &&
          (b.trustLevel === undefined || (typeof b.trustLevel === "string" && VALID_TRUST_LEVELS.has(b.trustLevel)))
        ) {
          const cls = trustEvaluator.classify(b.source, b.text, b.trustLevel as TrustLevel | undefined);
          quarantinedReason = cls.quarantinedReason;
          if (cls.trustLevel !== (b.trustLevel ?? "trusted")) {
            payload = { ...b, trustLevel: cls.trustLevel };
          }
        }
      }

      const r = await store.put(p, payload, { idempotencyKey });
      if (quarantinedReason && r.memory.id) {
        await withTenantTx(dataPool, p.tenantId, (c) =>
          c.query(
            "UPDATE memories SET quarantined_reason = $2 WHERE id = $1 AND tenant_id = $3",
            [r.memory.id, quarantinedReason, p.tenantId],
          ),
        ).catch(() => undefined);
      }

      await recordAudit(p, {
        action: "memory.put",
        resourceType: "memory",
        resourceRef: opaqueRef(`${r.memory.namespace}:${r.memory.key}`),
        outcome: r.replayed ? "replayed" : r.created ? "created" : "updated",
        requestId: req.id,
        metadata: { revision: r.memory.revision, trustLevel: r.memory.trustLevel ?? "trusted" },
      });

      if (r.replayed) reply.header("idempotent-replay", "true");
      return reply.status(r.created ? 201 : 200).send({ memory: r.memory });
    });

    api.get("/v1/memories", async (req) => {
      const p = who(req);
      requireScope(p, "read");
      return store.list(p, req.query);
    });

    api.get("/v1/memories/:namespace/:key", async (req) => {
      const p = who(req);
      requireScope(p, "read");
      return { memory: await store.get(p, req.params) };
    });

    api.get("/v1/memories/:namespace/:key/history", async (req) => {
      const p = who(req);
      requireScope(p, "read");
      return { revisions: await store.history(p, req.params) };
    });

    api.delete("/v1/memories/:namespace/:key", async (req, reply) => {
      const p = who(req);
      requireScope(p, "write");
      const params = parseWith(refSchema, req.params);
      const deleted = await store.delete(p, params);
      if (!deleted) return reply.status(404).send({ error: { code: "not_found", message: "memory not found" } });
      await recordAudit(p, {
        action: "memory.delete",
        resourceType: "memory",
        resourceRef: opaqueRef(`${params.namespace}:${params.key}`),
        outcome: "success",
        requestId: req.id,
      });
      return reply.status(204).send();
    });

    api.delete("/v1/namespaces/:namespace", async (req) => {
      const p = who(req);
      requireScope(p, "write");
      const { namespace } = parseWith(refSchema.pick({ namespace: true }), req.params);
      const deleted = await store.deleteNamespace(p, namespace);
      await recordAudit(p, {
        action: "namespace.delete",
        resourceType: "namespace",
        resourceRef: opaqueRef(namespace),
        outcome: deleted > 0 ? "success" : "not_found",
        requestId: req.id,
        metadata: { deletedCount: deleted },
      });
      return { deleted };
    });

    await api.register(searchRoutes, { store, pool: dataPool, audit: searchAudit });
    await api.register(ingestRoutes, { ingestService });
    await api.register(
      createGovernanceRoutes({
        pool,
        rlsPool: dataPool,
        audit,
        forgetService,
        exportService,
        keyRotationService,
        metrics,
        enableAuthHook: false,
        registerMetrics: false,
      }),
    );
    await api.register(
      createEntitiesRoutes({
        pool,
        rlsPool: dataPool,
        embedder,
        entityService,
        consolidationService,
        enableAuthHook: false,
      }),
    );
    await api.register(
      createExplainRoutes({
        pool,
        rlsPool: dataPool,
        embedder,
        explainService,
        scopeAuthorizer,
        enableAuthHook: false,
      }),
    );

    // ---- MCP over Streamable HTTP, stateless (see mcp.ts for why) ---------------------------
    api.post("/mcp", async (req, reply) => {
      const server = buildMcpServer({
        store,
        principal: who(req),
        log: req.log,
        ingest: async (p, input) => (await ingestService.ingestBatch(p, input)) as unknown as Record<string, unknown>,
        forget: async (p, input) => (await forgetService.forgetByQuery(p, input, { requestId: req.id })) as unknown as Record<string, unknown>,
        exportData: async (p, input) => (await exportService.exportData(p, input, { requestId: req.id })) as unknown as Record<string, unknown>,
        search: async (p, input) => (await store.search(p, input)) as unknown as Record<string, unknown>,
        entities: async (p, input) => {
          const args = input as { namespace: string; entityId?: string; type?: string; query?: string; limit?: number };
          if (args.entityId) {
            return (await entityService.getEntity(p, args.entityId, { limit: args.limit })) as unknown as Record<string, unknown>;
          }
          return (await entityService.listEntities(p, {
            namespace: args.namespace,
            type: args.type,
            q: args.query,
            limit: args.limit,
          })) as unknown as Record<string, unknown>;
        },
        explain: async (p, input) => {
          const args = input as {
            namespace: string;
            query: string;
            memoryKey?: string;
            key?: string;
            limit?: number;
            minSimilarity?: number;
            asOf?: string;
            abstentionThreshold?: number;
            includeQuarantined?: boolean;
          };
          const memoryKey = args.memoryKey ?? args.key;
          if (!memoryKey) {
            throw new ValidationError("memoryKey is required");
          }
          return (await explainService.whyNot(dataPool, p, args.query, memoryKey, args.namespace, {
            limit: args.limit,
            minSimilarity: args.minSimilarity,
            asOf: args.asOf,
            abstentionThreshold: args.abstentionThreshold,
            includeQuarantined: args.includeQuarantined,
          })) as unknown as Record<string, unknown>;
        },
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.hijack(); // the MCP transport writes the raw response itself
      reply.raw.on("close", () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch (err) {
        req.log.error({ err }, "mcp request failed");
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { "content-type": "application/json" });
          reply.raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }));
        }
      }
    });

    // Stateless mode has no server-initiated streams and no sessions to terminate.
    const methodNotAllowed = async (_req: unknown, reply: import("fastify").FastifyReply) =>
      reply.status(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless; use POST." }, id: null });
    api.get("/mcp", methodNotAllowed);
    api.delete("/mcp", methodNotAllowed);
  });

  return app;
}
