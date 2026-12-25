import { loadConfig } from "./config.js";
import { ConsolidationService, DedupeService } from "./consolidation.js";
import { assertSchemaCompatible, createPool } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { EntityService } from "./entities.js";
import { ExplainService } from "./explain.js";
import { AuditRecorder, ExportService, ForgetService, KeyRotationService } from "./governance.js";
import { buildApp } from "./http.js";
import { IngestService } from "./ingest.js";
import { createLogger } from "./log.js";
import { MetricsRegistry, UsageMeter } from "./metrics.js";
import { OAuthTokenVerifier } from "./oauth.js";
import { QuotaService } from "./quotas.js";
import {
  DeterministicCrossEncoderReranker,
  HttpCrossEncoderReranker,
  RerankCache,
  type Reranker,
} from "./reranker.js";
import { withTenantTx } from "./rls.js";
import { ScopeAuthorizer } from "./scopes.js";
import { MemoryStore } from "./store.js";
import { TrustEvaluator } from "./trust.js";
import { WebhookService } from "./webhooks.js";

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const pool = createPool(config, log);
const embedder = createEmbedder(config);

await assertSchemaCompatible(pool, config.EMBEDDING_DIM);

const metrics = new MetricsRegistry();
const usageMeter = new UsageMeter();
const audit = new AuditRecorder();
const trustEvaluator = new TrustEvaluator();
const rerankCache = new RerankCache();
const reranker: Reranker | undefined =
  config.RERANKER_PROVIDER === "deterministic"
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
      : undefined;

const scopeAuthorizer = new ScopeAuthorizer({ pool, useRls: true });
const entityService = new EntityService({ pool, embedder, useRls: true });
const consolidationService = new ConsolidationService({ pool, useRls: true });
const dedupeService = new DedupeService({ pool, embedder, useRls: true });
const explainService = new ExplainService({ embedder, scopeAuthorizer, useRls: true });
const quotaService = new QuotaService({ pool, useRls: true });
const webhookService = new WebhookService({ pool, useRls: true });
const oauthVerifier = config.OAUTH_ENABLED
  ? new OAuthTokenVerifier({
      issuer: config.OAUTH_ISSUER,
      audience: config.OAUTH_AUDIENCE,
      jwksUri: config.OAUTH_JWKS_URL,
      hs256Secret: config.OAUTH_HS256_SECRET,
    })
  : undefined;

const ingestService = new IngestService({
  pool,
  log,
  maxBatchesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN,
  maxMessagesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN * 20,
});
const forgetService = new ForgetService({
  pool,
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
const exportService = new ExportService({ pool, audit, useRls: true });
const keyRotationService = new KeyRotationService({ pool, audit });

const store = new MemoryStore({
  pool,
  embedder,
  log,
  queryTimeoutMs: config.EMBEDDING_QUERY_TIMEOUT_MS,
  withTenant: withTenantTx,
  metrics: {
    observeSearchLatency: (ms, status) => metrics.recordSearch(ms / 1000, "hybrid", status),
  },
  reranker,
  rerankCache,
  entityService,
  scopeAuthorizer,
  explainService,
  dedupeService,
  quotaService,
  consolidationService,
  webhookService,
  piiDefaultPolicy: config.PII_DEFAULT_POLICY,
  piiHmacSecret: config.PII_HMAC_SECRET,
  enforceQuotasOnPut: config.QUOTAS_ENFORCED,
});

const app = await buildApp({
  config,
  pool,
  store,
  embedder,
  log,
  ingestService,
  audit,
  metrics,
  usageMeter,
  trustEvaluator,
  forgetService,
  exportService,
  keyRotationService,
  reranker,
  rerankCache,
  entityService,
  consolidationService,
  scopeAuthorizer,
  explainService,
  quotaService,
  webhookService,
  oauthVerifier,
  dedupeService,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "shutting down: draining in-flight requests");
  // Hard stop if draining takes too long (orchestrators send SIGKILL after their own grace period anyway).
  const force = setTimeout(() => {
    log.error("shutdown grace period exceeded; exiting");
    process.exit(1);
  }, config.SHUTDOWN_GRACE_MS);
  force.unref();
  try {
    await app.close(); // stops accepting, closes idle keep-alive sockets, waits for in-flight requests
    await pool.end();
    process.exit(0);
  } catch (err) {
    log.error({ err }, "error during shutdown");
    process.exit(1);
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
// A crash is better than running in an unknown state; the supervisor restarts us.
process.on("unhandledRejection", (err) => {
  log.fatal({ err }, "unhandled rejection");
  process.exit(1);
});

await app.listen({ host: config.HOST, port: config.PORT });
log.info(
  {
    host: config.HOST,
    port: config.PORT,
    tls: Boolean(config.TLS_CERT_FILE),
    embeddingModel: embedder.model,
    llmProvider: config.LLM_PROVIDER,
  },
  "memory-server listening",
);
