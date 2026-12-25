import type { Config } from "./config.js";
import { loadConfig } from "./config.js";
import { ConsolidationService } from "./consolidation.js";
import { assertSchemaCompatible, createPool } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { EntityService } from "./entities.js";
import { defaultUpsertMemory, extractHandler } from "./extraction.js";
import { IngestService } from "./ingest.js";
import { embedHandler, enqueueStaleEmbeddings, runMaintenance } from "./jobs.js";
import { FakeLlmProvider, OpenAICompatibleLlmProvider, type LlmProvider } from "./llm.js";
import { createLogger } from "./log.js";
import { MetricsRegistry, UsageMeter } from "./metrics.js";
import { applyPiiPolicy } from "./pii.js";
import { Worker } from "./queue.js";
import { QuotaService } from "./quotas.js";
import { withTenantTx } from "./rls.js";
import { MemoryStore } from "./store.js";
import { TrustEvaluator, type TrustLevel } from "./trust.js";
import { WebhookService } from "./webhooks.js";

export function createLlmProvider(config: Config): LlmProvider {
  if (config.LLM_PROVIDER === "openai") {
    return new OpenAICompatibleLlmProvider({
      baseUrl: config.LLM_BASE_URL,
      apiKey: config.LLM_API_KEY,
      model: config.LLM_MODEL,
      timeoutMs: config.LLM_TIMEOUT_MS,
    });
  }
  return new FakeLlmProvider({
    model: config.LLM_MODEL === "gpt-4o-mini" ? "fake-extractor-v1" : config.LLM_MODEL,
  });
}

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const pool = createPool(config, log);
const embedder = createEmbedder(config);
const llm = createLlmProvider(config);

await assertSchemaCompatible(pool, config.EMBEDDING_DIM);

// Catch up on anything that has no vector from the CURRENT model (model change, lost/dead jobs).
const requeued = await enqueueStaleEmbeddings(pool, embedder.model);
if (requeued > 0) log.info({ requeued, model: embedder.model }, "queued stale memories for embedding");

const metrics = new MetricsRegistry();
const usageMeter = new UsageMeter();
const trustEvaluator = new TrustEvaluator();
const entityService = new EntityService({ pool, embedder, useRls: true });
const consolidationService = new ConsolidationService({ pool, useRls: true });
const quotaService = new QuotaService({ pool, useRls: true });
const webhookService = new WebhookService({ pool, useRls: true });

const store = new MemoryStore({
  pool,
  embedder,
  log,
  queryTimeoutMs: config.EMBEDDING_QUERY_TIMEOUT_MS,
  withTenant: withTenantTx,
  entityService,
  quotaService,
  consolidationService,
  webhookService,
  piiDefaultPolicy: config.PII_DEFAULT_POLICY,
  piiHmacSecret: config.PII_HMAC_SECRET,
  enforceQuotasOnPut: config.QUOTAS_ENFORCED,
});
const ingestService = new IngestService({
  pool,
  log,
  maxBatchesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN,
  maxMessagesPerWindow: config.INGEST_RATE_LIMIT_PER_MIN * 20,
});
const baseUpsert = defaultUpsertMemory(pool);

const embedWorker = new Worker({
  pool,
  connectionString: config.DATABASE_URL,
  log,
  handlers: [embedHandler({ pool, embedder, batchSize: config.WORKER_BATCH_SIZE, log })],
  concurrency: config.WORKER_CONCURRENCY,
  pollMs: config.WORKER_POLL_MS,
  leaseSeconds: config.WORKER_LEASE_SECONDS,
  fairQueueing: config.FAIR_QUEUEING,
});

const extractWorker = new Worker({
  pool,
  connectionString: config.DATABASE_URL,
  log,
  handlers: [
    extractHandler({
      pool,
      llm,
      log,
      batchSize: config.EXTRACT_BATCH_SIZE,
      searchMemories: (principal, input) => store.search(principal, input),
      upsertMemory: async (principal, input) => {
        if (config.QUOTAS_ENFORCED) {
          await quotaService.checkWriteQuota(principal.tenantId, 1);
          await quotaService.checkMonthlyTokensAndSpendCap(principal.tenantId);
        }
        const quota = await quotaService.getQuota(principal.tenantId).catch(() => null);
        const policy = quota?.piiPolicy ?? config.PII_DEFAULT_POLICY;
        const piiRes = applyPiiPolicy(input.text, policy, config.PII_HMAC_SECRET);
        const sanitizedInput = piiRes.modified ? { ...input, text: piiRes.text } : input;

        const res = await baseUpsert(principal, sanitizedInput);
        const cls = trustEvaluator.classify(
          sanitizedInput.source,
          sanitizedInput.text,
          sanitizedInput.metadata?.trustLevel as TrustLevel | undefined,
        );
        if (cls.trustLevel !== "trusted") {
          await pool.query(
            `UPDATE memories SET trust_level = $2, quarantined_reason = $3 WHERE id = $1`,
            [res.memoryId, cls.trustLevel, cls.quarantinedReason],
          );
        }
        await entityService
          .upsertAndLinkEntities(principal, {
            namespace: sanitizedInput.namespace,
            memoryId: res.memoryId,
            text: sanitizedInput.text,
          })
          .catch((err) => log.warn({ err: (err as Error).message, memoryId: res.memoryId }, "worker entity linking failed"));

        void webhookService
          .dispatch(principal.tenantId, "memory.extracted", {
            memoryId: res.memoryId,
            key: res.key,
            namespace: sanitizedInput.namespace,
          })
          .catch((err) => log.warn({ err: (err as Error).message }, "worker webhook dispatch failed"));

        return res;
      },
      onUsage: async (tenantId, usage) => {
        metrics.recordExtract(usage.latencyMs / 1000, "ok");
        await usageMeter
          .record(pool, {
            tenantId,
            operation: "extract",
            tokensIn: usage.tokensIn,
            tokensOut: usage.tokensOut,
            costUsdMicros: usage.costUsdMicros,
            latencyMs: usage.latencyMs,
            status: "ok",
          })
          .catch(() => undefined);
      },
    }),
  ],
  concurrency: config.EXTRACT_CONCURRENCY,
  pollMs: config.WORKER_POLL_MS,
  leaseSeconds: config.WORKER_LEASE_SECONDS,
  fairQueueing: config.FAIR_QUEUEING,
});

await embedWorker.start();
await extractWorker.start();

const sweeper = setInterval(() => {
  void (async () => {
    await runMaintenance(pool, log);
    if (config.INGEST_RAW_RETENTION_DAYS > 0) {
      const purged = await ingestService.purgeExpiredMessages({ olderThanDays: config.INGEST_RAW_RETENTION_DAYS });
      if (purged.deletedMessages > 0 || purged.deletedBatches > 0) {
        log.info(purged, "purged expired raw conversation messages");
      }
    }
    const staleTenants = await pool
      .query<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM summaries WHERE stale = true LIMIT 50")
      .catch(() => ({ rows: [] as Array<{ tenant_id: string }> }));
    for (const r of staleTenants.rows) {
      await consolidationService
        .rebuildStaleSummaries({
          tenantId: String(r.tenant_id),
          keyId: "worker",
          keyName: "worker",
          scopes: ["read", "write"],
        })
        .catch((err) => log.warn({ err: (err as Error).message, tenantId: r.tenant_id }, "stale summary rebuild failed"));
    }
  })().catch((err) => log.error({ err }, "maintenance failed"));
}, config.SWEEP_INTERVAL_MS);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "worker shutting down: finishing in-flight batches");
  clearInterval(sweeper);
  const force = setTimeout(() => process.exit(1), 30_000);
  force.unref();
  await Promise.all([embedWorker.stop(), extractWorker.stop()]);
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (err) => {
  log.fatal({ err }, "unhandled rejection");
  process.exit(1);
});
