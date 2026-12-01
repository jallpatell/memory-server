import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyError } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type pg from "pg";
import { Authenticator, requireScope, type Principal } from "./auth.js";
import type { Config } from "./config.js";
import type { Embedder } from "./embedding.js";
import { AppError } from "./errors.js";
import type { Logger } from "./log.js";
import { buildMcpServer } from "./mcp.js";
import { idempotencyKeySchema, parseWith, refSchema } from "./schemas.js";
import type { MemoryStore } from "./store.js";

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
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, pool, store, embedder, log } = deps;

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

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  // ---- error handling: AppErrors are shown, everything else is a generic 500 --------------
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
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
    allowList: (req) => req.url === "/healthz" || req.url === "/readyz",
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      return auth ? createHash("sha256").update(auth).digest("hex").slice(0, 24) : req.ip;
    },
  });

  // ---- probes (no auth, no secrets) -------------------------------------------------------
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ready", embeddingModel: embedder.model };
    } catch {
      return reply.status(503).send({ status: "database_unavailable" });
    }
  });

  // ---- authenticated API ------------------------------------------------------------------
  const authenticator = new Authenticator(pool);

  await app.register(async (api) => {
    api.addHook("onRequest", async (req, reply) => {
      try {
        req.principal = await authenticator.authenticate(req.headers.authorization);
      } catch (err) {
        reply.header("www-authenticate", 'Bearer realm="memory-server"');
        throw err;
      }
    });
    const who = (req: { principal: Principal | null }): Principal => req.principal!;

    // Create or update. Status 201 = created, 200 = updated or idempotent replay.
    api.post("/v1/memories", async (req, reply) => {
      const p = who(req);
      requireScope(p, "write");
      const header = req.headers["idempotency-key"];
      const idempotencyKey = typeof header === "string" ? parseWith(idempotencyKeySchema, header) : undefined;
      const r = await store.put(p, req.body, { idempotencyKey });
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
      const deleted = await store.delete(p, req.params);
      if (!deleted) return reply.status(404).send({ error: { code: "not_found", message: "memory not found" } });
      return reply.status(204).send();
    });

    api.delete("/v1/namespaces/:namespace", async (req) => {
      const p = who(req);
      requireScope(p, "write");
      const { namespace } = parseWith(refSchema.pick({ namespace: true }), req.params);
      return { deleted: await store.deleteNamespace(p, namespace) };
    });

    api.post("/v1/search", async (req) => {
      const p = who(req);
      requireScope(p, "read");
      return store.search(p, req.body);
    });

    // ---- MCP over Streamable HTTP, stateless (see mcp.ts for why) ---------------------------
    api.post("/mcp", async (req, reply) => {
      const server = buildMcpServer({ store, principal: who(req), log: req.log });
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

