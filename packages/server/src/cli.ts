import { parseArgs } from "node:util";
import { createApiKey, revokeApiKey, type Scope } from "./auth.js";
import { loadConfig } from "./config.js";
import { assertSchemaCompatible, createPool, migrate } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { enqueueStaleEmbeddings } from "./jobs.js";
import { createLogger } from "./log.js";

const USAGE = `memory-server admin CLI

  migrate                                   apply database migrations
  create-key --tenant <name> [--name <label>] [--scopes read,write]
                                            create a tenant (if new) and print a new API key ONCE
  revoke-key <key-id>                       revoke an API key
  reembed                                   queue embedding jobs for memories lacking a vector from the current model
`;

const [command, ...rest] = process.argv.slice(2);
if (!command || command === "help" || command === "--help") {
  console.log(USAGE);
  process.exit(0);
}

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL === "info" ? "warn" : config.LOG_LEVEL);
const pool = createPool(config, log);

try {
  switch (command) {
    case "migrate": {
      const applied = await migrate(pool, config.EMBEDDING_DIM, createLogger("info"));
      console.log(applied.length ? `applied: ${applied.join(", ")}` : "database is up to date");
      break;
    }
    case "create-key": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({ args: rest, options: { tenant: { type: "string" }, name: { type: "string" }, scopes: { type: "string" } } });
      if (!values.tenant) throw new Error("--tenant is required");
      const scopes = (values.scopes ?? "read,write").split(",").map((s) => s.trim()) as Scope[];
      if (!scopes.every((s) => s === "read" || s === "write")) throw new Error("--scopes must be read, write or read,write");
      const r = await createApiKey(pool, { tenant: values.tenant, name: values.name, scopes });
      console.log(`tenant: ${values.tenant}\nkey id: ${r.keyId}\nscopes: ${scopes.join(",")}\n\nAPI key (shown once, store it safely):\n${r.key}`);
      break;
    }
    case "revoke-key": {
      const id = rest[0];
      if (!id) throw new Error("usage: revoke-key <key-id>");
      console.log((await revokeApiKey(pool, id)) ? "revoked" : "no active key with that id");
      break;
    }
    case "reembed": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const n = await enqueueStaleEmbeddings(pool, createEmbedder(config).model);
      console.log(`queued ${n} memories for embedding`);
      break;
    }
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      process.exitCode = 1;
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
