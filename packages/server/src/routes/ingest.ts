import type { FastifyInstance } from "fastify";
import { Authenticator, requireScope } from "../auth.js";
import { AppError, UnauthorizedError } from "../errors.js";
import { IngestService, RateLimitError } from "../ingest.js";

export interface IngestRouteOptions {
  ingestService: IngestService;
  authenticator?: Authenticator;
}

export async function ingestRoutes(app: FastifyInstance, opts: IngestRouteOptions): Promise<void> {
  const { ingestService, authenticator } = opts;

  if (authenticator) {
    app.addHook("onRequest", async (req, reply) => {
      try {
        req.principal = await authenticator.authenticate(req.headers.authorization);
      } catch (err) {
        reply.header("www-authenticate", 'Bearer realm="memory-server"');
        throw err;
      }
    });
  }

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof RateLimitError) {
      return reply
        .status(429)
        .header("retry-after", String(err.retryAfterSeconds))
        .send({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
    }
    if (err instanceof AppError) {
      return reply
        .status(err.status)
        .send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    req.log.error({ err }, "unhandled ingest route error");
    return reply.status(500).send({ error: { code: "internal_error", message: "internal error" } });
  });

  app.post("/v1/conversations/messages", async (req, reply) => {
    const p = req.principal;
    if (!p) throw new UnauthorizedError();
    requireScope(p, "write");
    const result = await ingestService.ingestBatch(p, req.body);
    return reply.status(202).send(result);
  });

  app.get<{ Params: { batchId: string } }>("/v1/ingest/batches/:batchId", async (req) => {
    const p = req.principal;
    if (!p) throw new UnauthorizedError();
    requireScope(p, "read");
    const batch = await ingestService.getBatch(p, req.params.batchId);
    return { batch };
  });
}
