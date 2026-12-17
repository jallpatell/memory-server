import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runEvaluation, type RunEvaluationResult } from "./index.js";
import type { BenchmarkName } from "./types.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export interface M1CompareOptions {
  databaseUrl?: string;
  adminDatabaseUrl?: string;
  benchmarks?: BenchmarkName[];
  outDir?: string;
  useConversationIngest?: boolean;
}

interface DynamicPool {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

/**
 * Runs an integrated M1 (`memory-server` via Fastify `app.inject` + Postgres `memory_test_eval`)
 * vs M0 (`no-memory`, `plain-rag`, `full-context`) benchmark comparison.
 * Refuses to run against the `memory` database to protect any local dev server.
 */
export async function runM1VsM0Comparison(
  opts: M1CompareOptions = {},
): Promise<RunEvaluationResult> {
  const dbUrl =
    opts.databaseUrl ??
    process.env["TEST_DATABASE_URL"] ??
    "postgres://postgres@127.0.0.1:5432/memory_test_eval";
  const adminUrl =
    opts.adminDatabaseUrl ??
    process.env["TEST_ADMIN_DATABASE_URL"] ??
    "postgres://postgres@127.0.0.1:5432/postgres";

  const dbName = new URL(dbUrl).pathname.slice(1);
  if (!dbName || dbName === "memory") {
    throw new Error(`Refusing to run eval benchmark against protected database "${dbName}".`);
  }

  const serverDistDir = resolve(THIS_DIR, "../../server/dist");
  const mod = async <T = Record<string, unknown>>(file: string): Promise<T> =>
    (await import(pathToFileURL(resolve(serverDistDir, file)).href)) as T;

  const pgMod = await import("pg");
  const admin = new pgMod.default.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }

  const [
    configMod,
    dbMod,
    logMod,
    embedMod,
    metricsMod,
    rlsMod,
    storeMod,
    authMod,
    httpMod,
    queueMod,
    jobsMod,
    llmMod,
    extractMod,
    trustMod,
  ] = await Promise.all([
    mod<any>("config.js"),
    mod<any>("db.js"),
    mod<any>("log.js"),
    mod<any>("embedding.js"),
    mod<any>("metrics.js"),
    mod<any>("rls.js"),
    mod<any>("store.js"),
    mod<any>("auth.js"),
    mod<any>("http.js"),
    mod<any>("queue.js"),
    mod<any>("jobs.js"),
    mod<any>("llm.js"),
    mod<any>("extraction.js"),
    mod<any>("trust.js"),
  ]);

  const dim = 64;
  const log = logMod.createLogger("silent");
  const config = configMod.loadConfig({
    DATABASE_URL: dbUrl,
    EMBEDDING_PROVIDER: "hash",
    EMBEDDING_DIM: String(dim),
    LLM_PROVIDER: "fake",
    LOG_LEVEL: "silent",
    RATE_LIMIT_PER_MINUTE: "100000",
    INGEST_RATE_LIMIT_PER_MIN: "100000",
  });
  const pool: DynamicPool = dbMod.createPool(config, log);
  await dbMod.migrate(pool, dim, log);

  const embedder = new embedMod.HashEmbedder(dim);
  const metrics = new metricsMod.MetricsRegistry();
  const store = new storeMod.MemoryStore({
    pool,
    embedder,
    log,
    queryTimeoutMs: 2000,
    withTenant: rlsMod.withTenantTx,
    metrics: {
      observeSearchLatency: (ms: number, status: string) =>
        metrics.recordSearch(ms / 1000, "hybrid", status),
    },
  });

  const app = await httpMod.buildApp({
    config,
    pool,
    store,
    embedder,
    log,
    metrics,
  });
  await app.ready();

  const { key } = await authMod.createApiKey(pool, {
    tenant: `eval-${randomUUID()}`,
    name: "eval-key",
    scopes: ["read", "write"],
  });

  const fakeLlm = new llmMod.FakeLlmProvider();
  const trustEvaluator = new trustMod.TrustEvaluator();
  const baseUpsert = extractMod.defaultUpsertMemory(pool);
  const extractJobHandler = extractMod.extractHandler({
    pool,
    llm: fakeLlm,
    log,
    batchSize: 50,
    searchMemories: (principal: unknown, input: unknown) => store.search(principal, input),
    upsertMemory: async (principal: unknown, input: any) => {
      const res = await baseUpsert(principal, input);
      const cls = trustEvaluator.classify(
        input.source,
        input.text,
        input.metadata?.trustLevel,
      );
      if (cls.trustLevel !== "trusted") {
        await pool.query(
          "UPDATE memories SET trust_level = $2, quarantined_reason = $3 WHERE id = $1",
          [res.memoryId, cls.trustLevel, cls.quarantinedReason],
        );
      }
      return res;
    },
  });
  const embedJobHandler = jobsMod.embedHandler({
    pool,
    embedder,
    batchSize: 100,
    log,
  });

  const drainQueues = async (): Promise<void> => {
    for (;;) {
      const jobs = await queueMod.claim(pool, "extract", "eval-worker", 50, 30);
      if (jobs.length === 0) break;
      const failures = (await extractJobHandler.handle(jobs)) ?? new Map();
      await queueMod.complete(
        pool,
        jobs.filter((j: { id: unknown }) => !failures.has(j.id)).map((j: { id: unknown }) => j.id),
        "eval-worker",
      );
    }
    for (;;) {
      const jobs = await queueMod.claim(pool, "embed", "eval-worker", 100, 30);
      if (jobs.length === 0) break;
      const failures = (await embedJobHandler.handle(jobs)) ?? new Map();
      await queueMod.complete(
        pool,
        jobs.filter((j: { id: unknown }) => !failures.has(j.id)).map((j: { id: unknown }) => j.id),
        "eval-worker",
      );
    }
  };

  const injectFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k.toLowerCase()] = String(v);
      } else {
        for (const [k, v] of Object.entries(init.headers)) headers[k.toLowerCase()] = String(v);
      }
    }
    const res = await app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST",
      url: `${url.pathname}${url.search}`,
      headers,
      payload: init?.body ? String(init.body) : undefined,
    });
    return new Response(res.body, {
      status: res.statusCode,
      headers: { "content-type": String(res.headers["content-type"] ?? "application/json") },
    });
  };

  try {
    return await runEvaluation({
      runId: `m1-vs-m0-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      benchmarks: opts.benchmarks ?? ["longmemeval-s", "locomo", "meme-dependency", "abstention"],
      systems: ["no-memory", "plain-rag", "full-context", "memory-server"],
      outDir: opts.outDir,
      memoryServer: {
        baseUrl: "http://127.0.0.1:0",
        apiKey: key,
        useConversationIngest: opts.useConversationIngest ?? true,
        onIngestComplete: drainQueues,
        fetchImpl: injectFetch,
      },
      gateThresholds: {
        requireBaselines: true,
        checkM1Targets: false,
      },
    });
  } finally {
    await app.close();
    await pool.end();
  }
}
