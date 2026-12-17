import { parseArgs } from "node:util";
import { createApiKey, revokeApiKey, type Scope } from "./auth.js";
import { loadConfig } from "./config.js";
import { assertSchemaCompatible, createPool, migrate } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { AuditRecorder, KeyRotationService } from "./governance.js";
import { IngestService } from "./ingest.js";
import { enqueueStaleEmbeddings } from "./jobs.js";
import { createLogger } from "./log.js";

const USAGE = `memory-server admin CLI

  migrate                                   apply database migrations
  create-key --tenant <name> [--name <label>] [--scopes read,write]
                                            create a tenant (if new) and print a new API key ONCE
  revoke-key <key-id>                       revoke an API key
  rotate-key --tenant <name> --key-id <uuid> [--grace-seconds <n>]
                                            rotate an existing API key and print the new key ONCE
  reembed                                   queue embedding jobs for memories lacking a vector from the current model
  purge-messages [--days <n>]               purge extracted/skipped raw conversation messages past retention window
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
    case "rotate-key": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({
        args: rest,
        options: {
          tenant: { type: "string" },
          "key-id": { type: "string" },
          "grace-seconds": { type: "string" },
        },
      });
      if (!values.tenant || !values["key-id"]) {
        throw new Error("--tenant and --key-id are required");
      }
      const tenantRow = (await pool.query<{ id: string }>("SELECT id FROM tenants WHERE name = $1", [values.tenant])).rows[0];
      if (!tenantRow) throw new Error(`tenant not found: ${values.tenant}`);
      const graceSeconds = values["grace-seconds"] !== undefined ? Number(values["grace-seconds"]) : 3600;
      const rotation = new KeyRotationService({ pool, audit: new AuditRecorder() });
      const res = await rotation.rotate(
        {
          tenantId: tenantRow.id,
          keyId: values["key-id"],
          keyName: "cli",
          scopes: ["read", "write"],
        },
        { keyId: values["key-id"], expiresPreviousInSeconds: graceSeconds },
      );
      console.log(
        `tenant: ${values.tenant}\nnew key id: ${res.keyId}\nversion: ${res.keyVersion}\nprevious expires: ${res.previousKeyExpiresAt}\n\nAPI key (shown once, store it safely):\n${res.key}`,
      );
      break;
    }
    case "reembed": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const n = await enqueueStaleEmbeddings(pool, createEmbedder(config).model);
      console.log(`queued ${n} memories for embedding`);
      break;
    }
    case "purge-messages": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({ args: rest, options: { days: { type: "string" } } });
      const days = values.days !== undefined ? Number(values.days) : config.INGEST_RAW_RETENTION_DAYS;
      const ingest = new IngestService({ pool, log });
      const res = await ingest.purgeExpiredMessages({ olderThanDays: days });
      console.log(`deletedMessages=${res.deletedMessages} deletedBatches=${res.deletedBatches}`);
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
