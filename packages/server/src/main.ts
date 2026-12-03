import { loadConfig } from "./config.js";
import { assertSchemaCompatible, createPool } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { buildApp } from "./http.js";
import { createLogger } from "./log.js";
import { MemoryStore } from "./store.js";

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const pool = createPool(config, log);
const embedder = createEmbedder(config);

await assertSchemaCompatible(pool, config.EMBEDDING_DIM);

const store = new MemoryStore({ pool, embedder, log, queryTimeoutMs: config.EMBEDDING_QUERY_TIMEOUT_MS });
const app = await buildApp({ config, pool, store, embedder, log });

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
log.info({ host: config.HOST, port: config.PORT, tls: Boolean(config.TLS_CERT_FILE), embeddingModel: embedder.model }, "memory-server listening");
