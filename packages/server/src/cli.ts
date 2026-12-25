import { parseArgs } from "node:util";
import { createApiKey, revokeApiKey, type Scope } from "./auth.js";
import { loadConfig } from "./config.js";
import { ConsolidationService } from "./consolidation.js";
import { assertSchemaCompatible, createPool, migrate } from "./db.js";
import { createEmbedder } from "./embedding.js";
import { AuditRecorder, KeyRotationService } from "./governance.js";
import { IngestService } from "./ingest.js";
import { enqueueStaleEmbeddings } from "./jobs.js";
import { createLogger } from "./log.js";
import type { PiiPolicy } from "./pii.js";
import { QuotaService } from "./quotas.js";
import { ScopeAuthorizer, type ScopePermission, type ScopeType } from "./scopes.js";

const USAGE = `memory-server admin CLI

  migrate                                   apply database migrations
  create-key --tenant <name> [--name <label>] [--scopes read,write]
                                            create a tenant (if new) and print a new API key ONCE
  revoke-key <key-id>                       revoke an API key
  rotate-key --tenant <name> --key-id <uuid> [--grace-seconds <n>]
                                            rotate an existing API key and print the new key ONCE
  reembed                                   queue embedding jobs for memories lacking a vector from the current model
  purge-messages [--days <n>]               purge extracted/skipped raw conversation messages past retention window
  consolidate --tenant <name> [--namespace <ns>] [--kind all|stale|session|profile|entity] [--session-id <id>] [--user-id <id>] [--entity-id <uuid>]
                                            consolidate or rebuild stale session/profile/entity summaries
  set-quota --tenant <name> [--plan free|pro|enterprise] [--max-memories <n>] [--max-qps <n>] [--pii-policy allow|redact|tokenize]
                                            configure tenant plan, quota limits, and PII storage policy
  grant-scope --tenant <name> --subject-type <t> --subject-id <id> --scope-type <user|session|agent|org|shared> --scope-id <id> [--permission read|write|admin]
                                            grant fine-grained ACL access to a scope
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
    case "consolidate": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({
        args: rest,
        options: {
          tenant: { type: "string" },
          namespace: { type: "string" },
          kind: { type: "string" },
          "session-id": { type: "string" },
          "user-id": { type: "string" },
          "entity-id": { type: "string" },
        },
      });
      if (!values.tenant) throw new Error("--tenant is required");
      const tenantRow = (await pool.query<{ id: string }>("SELECT id FROM tenants WHERE name = $1", [values.tenant])).rows[0];
      if (!tenantRow) throw new Error(`tenant not found: ${values.tenant}`);
      const principal = { tenantId: tenantRow.id, keyId: "cli", keyName: "cli", scopes: ["read", "write"] as Scope[] };
      const consolidation = new ConsolidationService({ pool, useRls: true });
      const kind = values.kind ?? "stale";
      if (kind === "stale" || kind === "all") {
        const rebuilt = await consolidation.rebuildStaleSummaries(principal, values.namespace);
        console.log(`rebuilt=${rebuilt.length}`);
      }
      if (kind === "session" && values.namespace && values["session-id"]) {
        const s = await consolidation.buildSessionSummary(principal, { namespace: values.namespace, sessionId: values["session-id"] });
        console.log(`summary=${s.id} version=${s.version}`);
      }
      if (kind === "profile" && values.namespace) {
        const s = await consolidation.buildUserProfile(principal, { namespace: values.namespace, userId: values["user-id"] });
        console.log(`summary=${s.id} version=${s.version}`);
      }
      if (kind === "entity" && values["entity-id"]) {
        const s = await consolidation.buildEntityProfile(principal, { namespace: values.namespace, entityId: values["entity-id"] });
        console.log(`summary=${s.id} version=${s.version}`);
      }
      break;
    }
    case "set-quota": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({
        args: rest,
        options: {
          tenant: { type: "string" },
          plan: { type: "string" },
          "max-memories": { type: "string" },
          "max-qps": { type: "string" },
          "pii-policy": { type: "string" },
        },
      });
      if (!values.tenant) throw new Error("--tenant is required");
      const tenantRow = (await pool.query<{ id: string }>("SELECT id FROM tenants WHERE name = $1", [values.tenant])).rows[0];
      if (!tenantRow) throw new Error(`tenant not found: ${values.tenant}`);
      const quotas = new QuotaService({ pool, useRls: true });
      const updated = await quotas.setQuota(tenantRow.id, {
        ...(values.plan ? { planName: values.plan } : {}),
        ...(values["max-memories"] !== undefined ? { maxMemories: Number(values["max-memories"]) } : {}),
        ...(values["max-qps"] !== undefined ? { maxQps: Number(values["max-qps"]) } : {}),
        ...(values["pii-policy"] ? { piiPolicy: values["pii-policy"] as PiiPolicy } : {}),
      });
      console.log(JSON.stringify(updated));
      break;
    }
    case "grant-scope": {
      await assertSchemaCompatible(pool, config.EMBEDDING_DIM);
      const { values } = parseArgs({
        args: rest,
        options: {
          tenant: { type: "string" },
          "subject-type": { type: "string" },
          "subject-id": { type: "string" },
          "scope-type": { type: "string" },
          "scope-id": { type: "string" },
          permission: { type: "string" },
        },
      });
      if (!values.tenant || !values["subject-type"] || !values["subject-id"] || !values["scope-type"] || !values["scope-id"]) {
        throw new Error("--tenant, --subject-type, --subject-id, --scope-type, and --scope-id are required");
      }
      const tenantRow = (await pool.query<{ id: string }>("SELECT id FROM tenants WHERE name = $1", [values.tenant])).rows[0];
      if (!tenantRow) throw new Error(`tenant not found: ${values.tenant}`);
      const authz = new ScopeAuthorizer({ pool, useRls: true });
      const grant = await authz.grantScope(
        { tenantId: tenantRow.id, keyId: "cli", keyName: "cli", scopes: ["read", "write"] },
        {
          subjectType: values["subject-type"],
          subjectId: values["subject-id"],
          scopeType: values["scope-type"] as ScopeType,
          scopeId: values["scope-id"],
          permission: (values.permission ?? "read") as ScopePermission,
        },
      );
      console.log(JSON.stringify(grant));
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
