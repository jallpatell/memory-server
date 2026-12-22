import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "./auth.js";
import type { Queryable } from "./db.js";
import { ValidationError } from "./errors.js";
import { assertValidTenantId, withTenantTx } from "./rls.js";
import { identifier, parseWith } from "./schemas.js";
import type { MemoryStore } from "./store.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const registerWebhookSchema = z
  .object({
    url: z
      .string()
      .trim()
      .url()
      .refine((u) => {
        const parsed = new URL(u);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      }, "webhook url must use http or https"),
    events: z.array(z.string().trim().min(1).max(128)).min(1).max(50),
    secret: z.string().min(16).max(256).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

export type RegisterWebhookInput = z.infer<typeof registerWebhookSchema>;

export interface WebhookRecord {
  id: string;
  tenantId: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: string;
}

export interface RegisterWebhookResult {
  webhook: WebhookRecord;
  secret: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  webhookId: string;
  tenantId: string;
  event: string;
  payload: unknown;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface WebhookServiceOptions {
  pool: pg.Pool;
  useRls?: boolean;
  fetchFn?: typeof fetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

/** Sign a serialized JSON webhook payload with HMAC-SHA256 (`sha256=<hex>`). */
export function signWebhookPayload(secret: string, body: string): string {
  const hex = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${hex}`;
}

/** Constant-time verification of `X-Memory-Signature` against a webhook secret and raw body. */
export function verifyWebhookSignature(secret: string, body: string, signatureHeader: string | undefined): boolean {
  if (!signatureHeader) return false;
  const expected = signWebhookPayload(secret, body);
  const a = Buffer.from(signatureHeader.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function rowToWebhook(row: Record<string, unknown>): WebhookRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    url: String(row.url),
    events: Array.isArray(row.events) ? row.events.map(String) : [],
    enabled: Boolean(row.enabled),
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

function rowToDelivery(row: Record<string, unknown>): WebhookDeliveryRecord {
  return {
    id: String(row.id),
    webhookId: String(row.webhook_id),
    tenantId: String(row.tenant_id),
    event: String(row.event),
    payload: row.payload,
    status: row.status as WebhookDeliveryRecord["status"],
    attempts: Number(row.attempts),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
    deliveredAt: row.delivered_at ? new Date(row.delivered_at as string | Date).toISOString() : null,
  };
}

export class WebhookService {
  private readonly pool: pg.Pool;
  private readonly useRls: boolean;
  private readonly fetchFn: typeof fetch;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: WebhookServiceOptions) {
    this.pool = opts.pool;
    this.useRls = opts.useRls ?? true;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    this.baseDelayMs = Math.max(0, opts.baseDelayMs ?? 100);
    this.timeoutMs = Math.max(100, opts.timeoutMs ?? 5_000);
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async runForTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    assertValidTenantId(tenantId);
    if (this.useRls) {
      return withTenantTx(this.pool, tenantId, fn);
    }
    return fn(this.pool);
  }

  async register(tenantId: string, rawInput: unknown): Promise<RegisterWebhookResult> {
    assertValidTenantId(tenantId);
    const input = parseWith(registerWebhookSchema, rawInput);
    const secret = input.secret ?? `whsec_${randomBytes(24).toString("hex")}`;

    const webhook = await this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query(
        `INSERT INTO webhooks (tenant_id, url, secret, events, enabled)
         VALUES ($1, $2, $3, $4::text[], $5)
         RETURNING id, tenant_id, url, events, enabled, created_at`,
        [tenantId, input.url, secret, input.events, input.enabled],
      );
      return rowToWebhook(rows[0] as Record<string, unknown>);
    });

    return { webhook, secret };
  }

  async list(tenantId: string): Promise<WebhookRecord[]> {
    assertValidTenantId(tenantId);
    return this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query(
        `SELECT id, tenant_id, url, events, enabled, created_at
           FROM webhooks
          WHERE tenant_id = $1
          ORDER BY created_at DESC, id DESC`,
        [tenantId],
      );
      return rows.map((r) => rowToWebhook(r as Record<string, unknown>));
    });
  }

  async delete(tenantId: string, webhookId: string): Promise<boolean> {
    assertValidTenantId(tenantId);
    if (!UUID_RE.test(webhookId)) {
      throw new ValidationError("invalid webhookId: expected UUID");
    }
    return this.runForTenant(tenantId, async (q) => {
      const res = await q.query(
        `DELETE FROM webhooks
          WHERE id = $1 AND tenant_id = $2`,
        [webhookId, tenantId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async listDeliveries(
    tenantId: string,
    opts: { webhookId?: string; limit?: number } = {},
  ): Promise<WebhookDeliveryRecord[]> {
    assertValidTenantId(tenantId);
    if (opts.webhookId && !UUID_RE.test(opts.webhookId)) {
      throw new ValidationError("invalid webhookId: expected UUID");
    }
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    return this.runForTenant(tenantId, async (q) => {
      const params: unknown[] = [tenantId];
      let where = "tenant_id = $1";
      if (opts.webhookId) {
        params.push(opts.webhookId);
        where += ` AND webhook_id = $${params.length}`;
      }
      params.push(limit);
      const { rows } = await q.query(
        `SELECT id, webhook_id, tenant_id, event, payload, status, attempts, last_error, created_at, delivered_at
           FROM webhook_deliveries
          WHERE ${where}
          ORDER BY created_at DESC, id DESC
          LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => rowToDelivery(r as Record<string, unknown>));
    });
  }

  /**
   * Dispatch an event to all enabled tenant webhooks subscribed to `event` or `*`,
   * signing payloads with HMAC-SHA256 (`X-Memory-Signature`) and recording delivery attempts.
   */
  async dispatch(
    tenantId: string,
    event: string,
    payload: Record<string, unknown>,
  ): Promise<WebhookDeliveryRecord[]> {
    assertValidTenantId(tenantId);
    if (!event.trim()) {
      throw new ValidationError("webhook event name must not be empty");
    }

    const targets = await this.runForTenant(tenantId, async (q) => {
      const { rows } = await q.query<{ id: string; url: string; secret: string }>(
        `SELECT id, url, secret
           FROM webhooks
          WHERE tenant_id = $1
            AND enabled = true
            AND ($2 = ANY(events) OR '*' = ANY(events))
          ORDER BY created_at ASC`,
        [tenantId, event],
      );
      return rows;
    });

    const results: WebhookDeliveryRecord[] = [];
    for (const target of targets) {
      const envelope = {
        event,
        tenantId,
        timestamp: new Date().toISOString(),
        data: payload,
      };
      const body = JSON.stringify(envelope);

      const delivery = await this.runForTenant(tenantId, async (q) => {
        const { rows } = await q.query(
          `INSERT INTO webhook_deliveries (webhook_id, tenant_id, event, payload, status, attempts)
           VALUES ($1, $2, $3, $4::jsonb, 'pending', 0)
           RETURNING id, webhook_id, tenant_id, event, payload, status, attempts, last_error, created_at, delivered_at`,
          [target.id, tenantId, event, body],
        );
        return rowToDelivery(rows[0] as Record<string, unknown>);
      });

      const signature = signWebhookPayload(target.secret, body);
      let finalRecord = delivery;

      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        let errorMessage: string | null = null;
        let delivered = false;

        try {
          const res = await this.fetchFn(target.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-memory-event": event,
              "x-memory-delivery": delivery.id,
              "x-memory-signature": signature,
            },
            body,
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          if (res.ok) {
            delivered = true;
          } else {
            const respText = await res.text().catch(() => "");
            errorMessage = `HTTP ${res.status}${respText ? `: ${respText.slice(0, 200)}` : ""}`;
          }
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }

        if (delivered) {
          finalRecord = await this.runForTenant(tenantId, async (q) => {
            const { rows } = await q.query(
              `UPDATE webhook_deliveries
                  SET status = 'delivered',
                      attempts = $2,
                      last_error = NULL,
                      delivered_at = now()
                WHERE id = $1 AND tenant_id = $3
                RETURNING id, webhook_id, tenant_id, event, payload, status, attempts, last_error, created_at, delivered_at`,
              [delivery.id, attempt, tenantId],
            );
            return rowToDelivery(rows[0] as Record<string, unknown>);
          });
          break;
        }

        const isLast = attempt >= this.maxAttempts;
        finalRecord = await this.runForTenant(tenantId, async (q) => {
          const { rows } = await q.query(
            `UPDATE webhook_deliveries
                SET status = $2,
                    attempts = $3,
                    last_error = $4
              WHERE id = $1 AND tenant_id = $5
              RETURNING id, webhook_id, tenant_id, event, payload, status, attempts, last_error, created_at, delivered_at`,
            [delivery.id, isLast ? "failed" : "pending", attempt, (errorMessage ?? "delivery failed").slice(0, 1000), tenantId],
          );
          return rowToDelivery(rows[0] as Record<string, unknown>);
        });

        if (!isLast && this.baseDelayMs > 0) {
          await this.sleepFn(this.baseDelayMs * 2 ** (attempt - 1));
        }
      }

      results.push(finalRecord);
    }

    return results;
  }
}

// ---- ImportService (JSONL + Mem0 + Zep adapters) -----------------------------------------

export type ImportFormat = "auto" | "jsonl" | "mem0" | "zep";

export interface ImportMemoryPutInput {
  namespace: string;
  key?: string;
  text: string;
  source: string;
  metadata?: Record<string, unknown>;
  validFrom?: string;
  validTo?: string | null;
  speaker?: string;
  category?: string;
  confidence?: number;
  userId?: string;
  sessionId?: string;
  agentId?: string;
}

export interface ImportServiceOptions {
  store?: Pick<MemoryStore, "put">;
  putMemory?: (
    principal: Principal,
    input: ImportMemoryPutInput,
  ) => Promise<{ memory: { key: string }; created: boolean }>;
  defaultNamespace?: string;
}

export interface ImportErrorItem {
  index: number;
  message: string;
}

export interface ImportResult {
  format: Exclude<ImportFormat, "auto">;
  total: number;
  imported: number;
  created: number;
  updated: number;
  failed: number;
  keys: string[];
  errors: ImportErrorItem[];
}

const importRequestSchema = z
  .object({
    format: z.enum(["auto", "jsonl", "mem0", "zep"]).default("auto"),
    namespace: identifier.optional(),
    jsonl: z.string().optional(),
    records: z.array(z.record(z.string(), z.unknown())).optional(),
    memories: z.array(z.record(z.string(), z.unknown())).optional(),
    results: z.array(z.record(z.string(), z.unknown())).optional(),
    facts: z.array(z.record(z.string(), z.unknown())).optional(),
    episodes: z.array(z.record(z.string(), z.unknown())).optional(),
    messages: z.array(z.record(z.string(), z.unknown())).optional(),
    dryRun: z.boolean().default(false),
    continueOnError: z.boolean().default(true),
  })
  .strict();

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const d = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(d.getTime())) {
    throw new ValidationError(`invalid timestamp: ${String(raw)}`);
  }
  return d.toISOString();
}

function sanitizeKey(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._:@-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "");
  if (!cleaned) return undefined;
  return cleaned.slice(0, 128);
}

function asObjectMetadata(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function detectRecordFormat(record: Record<string, unknown>): Exclude<ImportFormat, "auto"> {
  if ("fact" in record || "valid_at" in record || "invalid_at" in record || "source_description" in record || "role_type" in record || "uuid" in record) {
    return "zep";
  }
  if ("memory" in record || "run_id" in record || "categories" in record || "app_id" in record || "hash" in record) {
    return "mem0";
  }
  return "jsonl";
}

function parseJsonlLines(raw: string): Record<string, unknown>[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) {
    throw new ValidationError("JSONL payload contains no records");
  }
  return lines.map((line, idx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new ValidationError(`invalid JSON on JSONL line ${idx + 1}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError(`JSONL line ${idx + 1} must be a JSON object`);
    }
    return parsed as Record<string, unknown>;
  });
}

function adaptRecord(
  record: Record<string, unknown>,
  format: Exclude<ImportFormat, "auto">,
  fallbackNamespace: string,
): ImportMemoryPutInput {
  const nsRaw = typeof record.namespace === "string" && record.namespace.trim() ? record.namespace.trim() : fallbackNamespace;
  const namespace = parseWith(identifier, nsRaw);
  const metadata = asObjectMetadata(record.metadata);

  if (format === "mem0") {
    const textRaw = record.memory ?? record.text ?? record.content;
    if (typeof textRaw !== "string" || !textRaw.trim()) {
      throw new ValidationError("mem0 record missing memory/text");
    }
    const createdAt = normalizeIsoTimestamp(record.created_at ?? record.createdAt ?? record.timestamp);
    const updatedAt = normalizeIsoTimestamp(record.updated_at ?? record.updatedAt);
    const rawId = typeof record.id === "string" ? record.id : undefined;
    const key = sanitizeKey(record.key ?? (rawId ? `mem0-${rawId}` : undefined));
    const categories = Array.isArray(record.categories) ? record.categories.filter((c): c is string => typeof c === "string") : [];
    const category = typeof record.category === "string" ? record.category : categories[0];
    const source =
      typeof record.source === "string" && record.source.trim()
        ? record.source.trim()
        : typeof metadata.source === "string" && metadata.source.trim()
          ? metadata.source.trim()
          : "import:mem0";

    if (rawId) metadata.importedId = rawId;
    if (createdAt) metadata.originalTimestamp = createdAt;
    if (updatedAt) metadata.updatedAt = updatedAt;
    if (categories.length > 0) metadata.categories = categories;
    if (typeof record.hash === "string") metadata.mem0Hash = record.hash;
    metadata.importFormat = "mem0";

    return {
      namespace,
      ...(key ? { key } : {}),
      text: textRaw.trim(),
      source,
      metadata,
      ...(createdAt ? { validFrom: createdAt } : {}),
      ...(category ? { category } : {}),
      ...(typeof record.user_id === "string" ? { userId: sanitizeKey(record.user_id) } : {}),
      ...(typeof record.agent_id === "string" ? { agentId: sanitizeKey(record.agent_id) } : {}),
      ...(typeof record.run_id === "string" ? { sessionId: sanitizeKey(record.run_id) } : {}),
    };
  }

  if (format === "zep") {
    const textRaw = record.fact ?? record.content ?? record.text ?? record.memory;
    if (typeof textRaw !== "string" || !textRaw.trim()) {
      throw new ValidationError("zep record missing fact/content/text");
    }
    const validFrom = normalizeIsoTimestamp(record.valid_at ?? record.created_at ?? record.createdAt ?? record.timestamp);
    const validTo = normalizeIsoTimestamp(record.invalid_at ?? record.expired_at);
    const rawId = typeof record.uuid === "string" ? record.uuid : typeof record.id === "string" ? record.id : undefined;
    const key = sanitizeKey(record.key ?? (rawId ? `zep-${rawId}` : undefined));
    const role = typeof record.role === "string" ? record.role : typeof record.role_type === "string" ? record.role_type : undefined;
    const source =
      typeof record.source_description === "string" && record.source_description.trim()
        ? record.source_description.trim()
        : typeof record.source === "string" && record.source.trim()
          ? record.source.trim()
          : role
            ? `zep:${role}`
            : "import:zep";

    if (rawId) metadata.importedId = rawId;
    if (validFrom) metadata.originalTimestamp = validFrom;
    if (typeof record.name === "string") metadata.episodeName = record.name;
    metadata.importFormat = "zep";

    return {
      namespace,
      ...(key ? { key } : {}),
      text: textRaw.trim(),
      source,
      metadata,
      ...(validFrom ? { validFrom } : {}),
      ...(validTo ? { validTo } : {}),
      ...(role ? { speaker: role } : {}),
      ...(typeof record.user_id === "string" ? { userId: sanitizeKey(record.user_id) } : {}),
      ...(typeof record.session_id === "string" ? { sessionId: sanitizeKey(record.session_id) } : {}),
    };
  }

  // Generic JSONL record
  const textRaw = record.text ?? record.content ?? record.memory ?? record.fact;
  if (typeof textRaw !== "string" || !textRaw.trim()) {
    throw new ValidationError("JSONL record missing text/content");
  }
  const validFrom = normalizeIsoTimestamp(
    record.validFrom ?? record.valid_from ?? record.timestamp ?? record.createdAt ?? record.created_at,
  );
  const validTo = normalizeIsoTimestamp(record.validTo ?? record.valid_to);
  const source =
    typeof record.source === "string" && record.source.trim() ? record.source.trim() : "import:jsonl";
  const key = sanitizeKey(record.key ?? record.id);
  if (typeof record.id === "string") metadata.importedId = record.id;
  if (validFrom) metadata.originalTimestamp = validFrom;
  metadata.importFormat = "jsonl";

  return {
    namespace,
    ...(key ? { key } : {}),
    text: textRaw.trim(),
    source,
    metadata,
    ...(validFrom ? { validFrom } : {}),
    ...(validTo ? { validTo } : {}),
    ...(typeof record.speaker === "string" ? { speaker: record.speaker } : {}),
    ...(typeof record.category === "string" ? { category: record.category } : {}),
    ...(typeof record.confidence === "number" ? { confidence: record.confidence } : {}),
    ...(typeof record.userId === "string" ? { userId: sanitizeKey(record.userId) } : {}),
    ...(typeof record.sessionId === "string" ? { sessionId: sanitizeKey(record.sessionId) } : {}),
    ...(typeof record.agentId === "string" ? { agentId: sanitizeKey(record.agentId) } : {}),
  };
}

export class ImportService {
  private readonly putMemoryFn: (
    principal: Principal,
    input: ImportMemoryPutInput,
  ) => Promise<{ memory: { key: string }; created: boolean }>;
  private readonly defaultNamespace: string;

  constructor(opts: ImportServiceOptions) {
    if (opts.putMemory) {
      this.putMemoryFn = opts.putMemory;
    } else if (opts.store) {
      this.putMemoryFn = (p, input) => opts.store!.put(p, input);
    } else {
      throw new Error("ImportService requires either store or putMemory");
    }
    this.defaultNamespace = opts.defaultNamespace ?? "default";
  }

  async importData(principal: Principal, rawInput: unknown): Promise<ImportResult> {
    let parsedInput: z.infer<typeof importRequestSchema>;
    if (typeof rawInput === "string") {
      parsedInput = parseWith(importRequestSchema, { format: "jsonl", jsonl: rawInput });
    } else {
      parsedInput = parseWith(importRequestSchema, rawInput);
    }

    const fallbackNamespace = parsedInput.namespace ?? this.defaultNamespace;

    let rawRecords: Record<string, unknown>[] = [];
    let inferredFormat: Exclude<ImportFormat, "auto"> | null =
      parsedInput.format === "auto" ? null : parsedInput.format;

    if (typeof parsedInput.jsonl === "string") {
      rawRecords = parseJsonlLines(parsedInput.jsonl);
    } else if (parsedInput.memories) {
      rawRecords = parsedInput.memories;
      inferredFormat ??= "mem0";
    } else if (parsedInput.results) {
      rawRecords = parsedInput.results;
      inferredFormat ??= "mem0";
    } else if (parsedInput.facts) {
      rawRecords = parsedInput.facts;
      inferredFormat ??= "zep";
    } else if (parsedInput.episodes) {
      rawRecords = parsedInput.episodes;
      inferredFormat ??= "zep";
    } else if (parsedInput.messages) {
      rawRecords = parsedInput.messages;
      inferredFormat ??= "zep";
    } else if (parsedInput.records) {
      rawRecords = parsedInput.records;
    } else {
      throw new ValidationError("import payload must provide jsonl, records, memories, results, facts, episodes, or messages");
    }

    if (rawRecords.length === 0) {
      throw new ValidationError("import payload must contain at least one record");
    }

    const resolvedFormat: Exclude<ImportFormat, "auto"> =
      inferredFormat ?? detectRecordFormat(rawRecords[0]!);

    let imported = 0;
    let created = 0;
    let updated = 0;
    let failed = 0;
    const keys: string[] = [];
    const errors: ImportErrorItem[] = [];

    for (let i = 0; i < rawRecords.length; i++) {
      try {
        const adapted = adaptRecord(rawRecords[i]!, resolvedFormat, fallbackNamespace);
        if (parsedInput.dryRun) {
          imported++;
          if (adapted.key) keys.push(adapted.key);
          continue;
        }
        const res = await this.putMemoryFn(principal, adapted);
        imported++;
        if (res.created) created++;
        else updated++;
        keys.push(res.memory.key);
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ index: i, message });
        if (!parsedInput.continueOnError) {
          throw err;
        }
      }
    }

    return {
      format: resolvedFormat,
      total: rawRecords.length,
      imported,
      created,
      updated,
      failed,
      keys,
      errors,
    };
  }
}
