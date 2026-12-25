import { randomUUID } from "node:crypto";
import type pg from "pg";
import { createApiKey, type Principal, type Scope } from "../src/auth.js";
import { loadConfig, type Config } from "../src/config.js";
import { ConsolidationService, DedupeService } from "../src/consolidation.js";
import { createPool } from "../src/db.js";
import { HashEmbedder, type Embedder } from "../src/embedding.js";
import { EntityService } from "../src/entities.js";
import { ExplainService } from "../src/explain.js";
import { defaultUpsertMemory, extractHandler } from "../src/extraction.js";
import { buildApp, type AppDeps } from "../src/http.js";
import { embedHandler } from "../src/jobs.js";
import { FakeLlmProvider, type LlmProvider } from "../src/llm.js";
import { createLogger } from "../src/log.js";
import { MetricsRegistry } from "../src/metrics.js";
import { claim, complete } from "../src/queue.js";
import { QuotaService } from "../src/quotas.js";
import {
  DeterministicCrossEncoderReranker,
  HttpCrossEncoderReranker,
  RerankCache,
  type Reranker,
} from "../src/reranker.js";
import { withTenantTx } from "../src/rls.js";
import { ScopeAuthorizer } from "../src/scopes.js";
import { MemoryStore } from "../src/store.js";
import { TrustEvaluator, type TrustLevel } from "../src/trust.js";
import { WebhookService } from "../src/webhooks.js";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";
export const TEST_DIM = 64;
export const silent = createLogger("silent");

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: TEST_DB_URL,
    EMBEDDING_PROVIDER: "hash",
    EMBEDDING_DIM: String(TEST_DIM),
    LLM_PROVIDER: "fake",
    LOG_LEVEL: "silent",
    RATE_LIMIT_PER_MINUTE: "100000",
    ...overrides,
  });
}

export interface TestEnv {
  config: Config;
  pool: pg.Pool;
  embedder: Embedder;
  store: MemoryStore;
  metrics: MetricsRegistry;
  rerankCache: RerankCache;
  reranker?: Reranker;
  entityService: EntityService;
  consolidationService: ConsolidationService;
  scopeAuthorizer: ScopeAuthorizer;
  explainService: ExplainService;
  quotaService: QuotaService;
  webhookService: WebhookService;
  dedupeService: DedupeService;
  close(): Promise<void>;
}

export function makeEnv(opts: { embedder?: Embedder; config?: Record<string, string>; reranker?: Reranker; webhookService?: WebhookService } = {}): TestEnv {
  const config = testConfig(opts.config);
  const pool = createPool(config, silent);
  const embedder = opts.embedder ?? new HashEmbedder(TEST_DIM);
  const metrics = new MetricsRegistry();
  const rerankCache = new RerankCache();
  const reranker =
    opts.reranker ??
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
  const scopeAuthorizer = new ScopeAuthorizer({ pool, useRls: true });
  const entityService = new EntityService({ pool, embedder, useRls: true });
  const consolidationService = new ConsolidationService({ pool, useRls: true });
  const explainService = new ExplainService({ embedder, scopeAuthorizer, useRls: true });
  const quotaService = new QuotaService({ pool, useRls: true });
  const webhookService = opts.webhookService ?? new WebhookService({ pool, useRls: true });
  const dedupeService = new DedupeService({ pool, embedder, useRls: true });

  const store = new MemoryStore({
    pool,
    embedder,
    log: silent,
    queryTimeoutMs: 1000,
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
  return {
    config,
    pool,
    embedder,
    store,
    metrics,
    rerankCache,
    reranker,
    entityService,
    consolidationService,
    scopeAuthorizer,
    explainService,
    quotaService,
    webhookService,
    dedupeService,
    close: () => pool.end(),
  };
}

export interface TestTenant {
  principal: Principal;
  key: string;
  tenantId: string;
  name: string;
}

/** Each test gets its own tenant, so tests cannot see each other's data. */
export async function newTenant(pool: pg.Pool, scopes: Scope[] = ["read", "write"]): Promise<TestTenant> {
  const name = `t-${randomUUID()}`;
  const { key, keyId, tenantId } = await createApiKey(pool, { tenant: name, name: "test-key", scopes });
  return { principal: { tenantId, keyId, keyName: "test-key", scopes }, key, tenantId, name };
}

/** A second key for an existing tenant (e.g. a read-only key). */
export async function extraKey(pool: pg.Pool, t: TestTenant, scopes: Scope[]): Promise<TestTenant> {
  const { key, keyId } = await createApiKey(pool, { tenant: t.name, name: "extra-key", scopes });
  return { ...t, key, principal: { ...t.principal, keyId, keyName: "extra-key", scopes } };
}

/** Process queued embed jobs synchronously (what the worker does, minus the loop). `once` = a single batch only. */
export async function processEmbedJobs(env: Pick<TestEnv, "pool" | "embedder">, opts: { once?: boolean } = {}): Promise<number> {
  const handler = embedHandler({ pool: env.pool, embedder: env.embedder, batchSize: 100, log: silent });
  let total = 0;
  for (;;) {
    const jobs = await claim(env.pool, "embed", "test-worker", 100, 30);
    if (jobs.length === 0) return total;
    const failures = (await handler.handle(jobs)) ?? new Map();
    await complete(env.pool, jobs.filter((j) => !failures.has(j.id)).map((j) => j.id), "test-worker");
    total += jobs.length;
    if (opts.once) return total;
  }
}

/** Process queued extract jobs synchronously with FakeLlmProvider (or a custom LlmProvider). */
export async function processExtractJobs(
  env: Pick<TestEnv, "pool" | "store">,
  opts: { llm?: LlmProvider; once?: boolean } = {},
): Promise<number> {
  const llm = opts.llm ?? new FakeLlmProvider();
  const trustEvaluator = new TrustEvaluator();
  const baseUpsert = defaultUpsertMemory(env.pool);
  const handler = extractHandler({
    pool: env.pool,
    llm,
    log: silent,
    batchSize: 20,
    searchMemories: (principal, input) => env.store.search(principal, input),
    upsertMemory: async (principal, input) => {
      const res = await baseUpsert(principal, input);
      const cls = trustEvaluator.classify(
        input.source,
        input.text,
        input.metadata?.trustLevel as TrustLevel | undefined,
      );
      if (cls.trustLevel !== "trusted") {
        await env.pool.query(
          `UPDATE memories SET trust_level = $2, quarantined_reason = $3 WHERE id = $1`,
          [res.memoryId, cls.trustLevel, cls.quarantinedReason],
        );
      }
      return res;
    },
  });
  let total = 0;
  for (;;) {
    const jobs = await claim(env.pool, "extract", "test-extract-worker", 20, 30);
    if (jobs.length === 0) return total;
    const failures = (await handler.handle(jobs)) ?? new Map();
    await complete(env.pool, jobs.filter((j) => !failures.has(j.id)).map((j) => j.id), "test-extract-worker");
    total += jobs.length;
    if (opts.once) return total;
  }
}

export async function startServer(env: TestEnv, overrides: Partial<AppDeps> = {}) {
  const app = await buildApp({
    config: env.config,
    pool: env.pool,
    store: env.store,
    embedder: env.embedder,
    log: silent,
    metrics: env.metrics,
    reranker: env.reranker,
    rerankCache: env.rerankCache,
    entityService: env.entityService,
    consolidationService: env.consolidationService,
    scopeAuthorizer: env.scopeAuthorizer,
    explainService: env.explainService,
    quotaService: env.quotaService,
    webhookService: env.webhookService,
    dedupeService: env.dedupeService,
    ...overrides,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return { app, baseUrl: `http://127.0.0.1:${addr.port}` };
}

export async function clearJobs(pool: pg.Pool): Promise<void> {
  await pool.query("DELETE FROM jobs");
}
