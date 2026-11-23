import { loadConfig } from "./config.js";
import { assertSchemaCompatible, createPool } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { embedHandler, enqueueStaleEmbeddings, runMaintenance } from "./jobs.js";
import { createLogger } from "./log.js";
import { Worker } from "./queue.js";

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const pool = createPool(config, log);
const embedder = createEmbedder(config);

await assertSchemaCompatible(pool, config.EMBEDDING_DIM);

// Catch up on anything that has no vector from the CURRENT model (model change, lost/dead jobs).
const requeued = await enqueueStaleEmbeddings(pool, embedder.model);
if (requeued > 0) log.info({ requeued, model: embedder.model }, "queued stale memories for embedding");

const worker = new Worker({
  pool,
  connectionString: config.DATABASE_URL,
  log,
  handlers: [embedHandler({ pool, embedder, batchSize: config.WORKER_BATCH_SIZE, log })],
  concurrency: config.WORKER_CONCURRENCY,
  pollMs: config.WORKER_POLL_MS,
  leaseSeconds: config.WORKER_LEASE_SECONDS,
});
await worker.start();

const sweeper = setInterval(() => {
  runMaintenance(pool, log).catch((err) => log.error({ err }, "maintenance failed"));
}, config.SWEEP_INTERVAL_MS);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "worker shutting down: finishing in-flight batches");
  clearInterval(sweeper);
  const force = setTimeout(() => process.exit(1), 30_000);
  force.unref();
  await worker.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (err) => {
  log.fatal({ err }, "unhandled rejection");
  process.exit(1);
});
