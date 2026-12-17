import pg from "pg";
import { loadConfig } from "../src/config.js";
import { createPool, migrate } from "../src/db.js";
import { createLogger } from "../src/log.js";

export const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/postgres";
export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/memory_test";
export const TEST_DIM = 64;

/** Recreate a clean database and apply all migrations (001..005) once for the whole run. */
export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  const dbName = new URL(TEST_DB_URL).pathname.slice(1);
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const log = createLogger("silent");
  const config = loadConfig({
    DATABASE_URL: TEST_DB_URL,
    EMBEDDING_PROVIDER: "hash",
    EMBEDDING_DIM: String(TEST_DIM),
    LLM_PROVIDER: "fake",
  });
  const pool = createPool(config, log);
  await migrate(pool, TEST_DIM, log);
  const { rows } = await pool.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
  if (rows.length < 5) {
    await pool.end();
    throw new Error(`expected at least 5 migrations (001..005), found ${rows.map((r) => r.name).join(", ")}`);
  }
  await pool.end();
}
