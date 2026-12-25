import { z } from "zod";

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

const flag = (def: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .default(def ? "true" : "false")
    .transform((v) => v === "true" || v === "1");

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    DB_POOL_MAX: int(10, 1, 200),
    DB_STATEMENT_TIMEOUT_MS: int(15_000, 100),

    HOST: z.string().default("127.0.0.1"),
    PORT: int(8788, 0, 65535),
    /** Optional native TLS. Most deployments terminate TLS at a proxy (Caddy, nginx, a cloud LB). */
    TLS_CERT_FILE: z.string().optional(),
    TLS_KEY_FILE: z.string().optional(),
    /** Set when running behind a proxy so request.ip reflects X-Forwarded-For. */
    TRUST_PROXY: flag(false),
    BODY_LIMIT_BYTES: int(256 * 1024, 1024),
    RATE_LIMIT_PER_MINUTE: int(600, 1),
    /** Must be longer than your load balancer's idle timeout (AWS ALB default is 60s). */
    KEEP_ALIVE_TIMEOUT_MS: int(65_000, 1000),
    REQUEST_TIMEOUT_MS: int(30_000, 1000),
    SHUTDOWN_GRACE_MS: int(15_000, 0),

    EMBEDDING_PROVIDER: z.enum(["openai", "hash"]).default("openai"),
    /** Any OpenAI-compatible /embeddings endpoint: OpenAI, Ollama (http://localhost:11434/v1), vLLM, TEI, LiteLLM... */
    EMBEDDING_BASE_URL: z.string().default("https://api.openai.com/v1"),
    EMBEDDING_API_KEY: z.string().optional(),
    EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
    /** Must match the model's output size (or the `dimensions` you request). Max 2000 for HNSW on `vector`. */
    EMBEDDING_DIM: int(1536, 8, 2000),
    /** Send `dimensions` to the API (OpenAI text-embedding-3-* support shortening). */
    EMBEDDING_SEND_DIMENSIONS: flag(false),
    /** Some open models need task prefixes (e.g. nomic: "search_query: " / "search_document: "). */
    EMBEDDING_QUERY_PREFIX: z.string().default(""),
    EMBEDDING_DOCUMENT_PREFIX: z.string().default(""),
    EMBEDDING_BATCH_SIZE: int(64, 1, 2048),
    EMBEDDING_TIMEOUT_MS: int(20_000, 1000),
    /** Query-time budget. If embedding the query takes longer, search degrades to keyword-only. */
    EMBEDDING_QUERY_TIMEOUT_MS: int(3_000, 100),

    LLM_PROVIDER: z.enum(["openai", "fake"]).optional(),
    LLM_BASE_URL: z.string().default("https://api.openai.com/v1"),
    LLM_API_KEY: z.string().optional(),
    LLM_MODEL: z.string().default("gpt-4o-mini"),
    LLM_TIMEOUT_MS: int(30_000, 1000),
    EXTRACT_BATCH_SIZE: int(10, 1, 200),
    EXTRACT_CONCURRENCY: int(2, 1, 32),
    INGEST_RATE_LIMIT_PER_MIN: int(120, 1, 100_000),
    INGEST_RAW_RETENTION_DAYS: int(30, 0, 3650),

    WORKER_BATCH_SIZE: int(32, 1, 500),
    WORKER_CONCURRENCY: int(2, 1, 32),
    WORKER_POLL_MS: int(5_000, 100),
    WORKER_LEASE_SECONDS: int(60, 5),
    JOB_MAX_ATTEMPTS: int(8, 1, 50),
    SWEEP_INTERVAL_MS: int(60_000, 1000),

    RERANKER_PROVIDER: z.enum(["none", "deterministic", "http"]).default("none"),
    RERANKER_BASE_URL: z.string().optional(),
    RERANKER_API_KEY: z.string().optional(),
    RERANKER_MODEL: z.string().optional(),
    RERANKER_TIMEOUT_MS: int(600, 20),

    OAUTH_ENABLED: flag(false),
    OAUTH_ISSUER: z.string().optional(),
    OAUTH_AUDIENCE: z.string().optional(),
    OAUTH_JWKS_URL: z.string().optional(),
    OAUTH_HS256_SECRET: z.string().optional(),
    OAUTH_AUTHORIZATION_SERVER: z.string().optional(),

    PII_DEFAULT_POLICY: z.enum(["allow", "redact", "tokenize"]).default("allow"),
    PII_HMAC_SECRET: z.string().optional(),

    QUOTAS_ENFORCED: flag(false),
    FAIR_QUEUEING: flag(true),
  })
  .transform((c) => ({
    ...c,
    LLM_PROVIDER: c.LLM_PROVIDER ?? (c.LLM_API_KEY ? ("openai" as const) : ("fake" as const)),
  }))
  .superRefine((c, ctx) => {
    if (c.EMBEDDING_PROVIDER === "openai" && !c.EMBEDDING_API_KEY && c.EMBEDDING_BASE_URL.includes("api.openai.com")) {
      ctx.addIssue({ code: "custom", path: ["EMBEDDING_API_KEY"], message: "required for api.openai.com (or point EMBEDDING_BASE_URL at a local server)" });
    }
    if (c.LLM_PROVIDER === "openai" && !c.LLM_API_KEY && c.LLM_BASE_URL.includes("api.openai.com")) {
      ctx.addIssue({ code: "custom", path: ["LLM_API_KEY"], message: "required for api.openai.com (or point LLM_BASE_URL at a local server or set LLM_PROVIDER=fake)" });
    }
    if (c.RERANKER_PROVIDER === "http" && !c.RERANKER_BASE_URL) {
      ctx.addIssue({ code: "custom", path: ["RERANKER_BASE_URL"], message: "required when RERANKER_PROVIDER=http" });
    }
    if (Boolean(c.TLS_CERT_FILE) !== Boolean(c.TLS_KEY_FILE)) {
      ctx.addIssue({ code: "custom", path: ["TLS_CERT_FILE"], message: "set both TLS_CERT_FILE and TLS_KEY_FILE, or neither" });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty strings ("FOO=" in a .env file) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "(config)"}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
