import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { requireScope, type Principal } from "../auth.js";
import { UnauthorizedError } from "../errors.js";
import type { MemoryStore } from "../store.js";

export interface SearchRouteAudit {
  record(
    txOrPool: unknown,
    event: {
      tenantId: string;
      keyId?: string;
      actor: string;
      action: string;
      resourceType: string;
      resourceRef: string;
      outcome: string;
      requestId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void>;
}

export interface SearchRoutesDeps {
  store: MemoryStore;
  pool?: unknown;
  audit?: SearchRouteAudit;
}

function getPrincipal(req: { principal?: Principal | null }): Principal {
  if (!req.principal) throw new UnauthorizedError();
  return req.principal;
}

export const searchRoutes: FastifyPluginAsync<SearchRoutesDeps> = async (
  app: FastifyInstance,
  deps: SearchRoutesDeps,
) => {
  const { store, pool, audit } = deps;

  app.post("/v1/search", async (req) => {
    const p = getPrincipal(req);
    requireScope(p, "read");
    const result = await store.search(p, req.body);
    if (audit && pool) {
      const ns = typeof (req.body as { namespace?: unknown })?.namespace === "string"
        ? (req.body as { namespace: string }).namespace
        : "unknown";
      await audit
        .record(pool, {
          tenantId: p.tenantId,
          keyId: p.keyId,
          actor: p.keyName,
          action: "memory.search",
          resourceType: "namespace",
          resourceRef: createHash("sha256").update(ns).digest("hex").slice(0, 32),
          outcome: result.abstained ? "abstained" : "ok",
          requestId: req.id,
          metadata: { hitCount: result.hits.length, degraded: result.degraded },
        })
        .catch(() => undefined);
    }
    return result;
  });

  app.post("/v1/context", async (req) => {
    const p = getPrincipal(req);
    requireScope(p, "read");
    const result = await store.assembleContext(p, req.body);
    if (audit && pool) {
      const ns = typeof (req.body as { namespace?: unknown })?.namespace === "string"
        ? (req.body as { namespace: string }).namespace
        : "unknown";
      await audit
        .record(pool, {
          tenantId: p.tenantId,
          keyId: p.keyId,
          actor: p.keyName,
          action: "memory.context",
          resourceType: "namespace",
          resourceRef: createHash("sha256").update(ns).digest("hex").slice(0, 32),
          outcome: result.abstained ? "abstained" : "ok",
          requestId: req.id,
          metadata: {
            hitCount: result.hits.length,
            tokensUsed: result.context?.tokensUsed ?? 0,
          },
        })
        .catch(() => undefined);
    }
    return result;
  });
};

