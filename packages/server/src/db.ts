import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { Config } from "./config.js";
import type { Logger } from "./log.js";

export type Queryable = Pick<pg.PoolClient, "query">;

export function createPool(config: Config, log: Logger): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    // Fail fast instead of queueing forever when the DB is down or saturated.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: 30_000,
    keepAlive: true,
    application_name: "memory-server",
  });
  // An idle client can error (DB restart, network blip). Without this handler Node would
  // crash on an unhandled 'error' event. The pool discards the client and reconnects lazily.
  pool.on("error", (err) => log.error({ err }, "idle postgres client error"));
  return pool;
}

/** Run `fn` in a transaction. Commits on success, rolls back on any thrown error. */
export async function withTx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true; // the connection is unusable; make the pool drop it
    }
    throw err;
  } finally {
    client.release(broken ? true : undefined);
  }
}

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

/** Apply pending SQL files in order. Safe to run concurrently (guarded by an advisory lock). */
export async function migrate(pool: pg.Pool, embeddingDim: number, log: Logger): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = (await readFile(new URL(file, MIGRATIONS_DIR), "utf8")).replaceAll("{{EMBEDDING_DIM}}", String(embeddingDim));
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
      log.info({ file }, "applied migration");
      applied.push(file);
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => undefined);
    client.release();
  }
  return applied;
}

/** Refuse to start if the DB was created for a different vector size than the config says. */
export async function assertSchemaCompatible(pool: pg.Pool, embeddingDim: number): Promise<void> {
  let value: string | undefined;
  try {
    value = (await pool.query("SELECT value FROM meta WHERE key = 'embedding_dim'")).rows[0]?.value;
  } catch {
    throw new Error("database schema not found. Run migrations first: npm run migrate");
  }
  if (value !== String(embeddingDim)) {
    throw new Error(
      `EMBEDDING_DIM=${embeddingDim} but the database was created with ${value}. ` +
        "Changing dimensions needs a new column/migration and a full re-embed.",
    );
  }
}

/** pgvector's extension version, e.g. "0.8.0" -> [0, 8]. */
export async function vectorVersion(pool: pg.Pool): Promise<[number, number]> {
  const v = (await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).rows[0]?.extversion as string | undefined;
  const [major, minor] = (v ?? "0.0").split(".").map(Number);
  return [major ?? 0, minor ?? 0];
}
