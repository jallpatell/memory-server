import type pg from "pg";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { withTx } from "./db.js";
import { AppError, NotFoundError, ValidationError } from "./errors.js";
import type { Logger } from "./log.js";
import { enqueue } from "./queue.js";
import { identifier, LIMITS, parseWith } from "./schemas.js";

export const EXTRACT_QUEUE = "extract";

export class RateLimitError extends AppError {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
    details?: Record<string, unknown>,
  ) {
    super(429, "rate_limited", message, { retryAfterSeconds, ...details });
  }
}

const metadataSchema = z
  .record(z.string(), z.unknown())
  .refine((m) => Buffer.byteLength(JSON.stringify(m)) <= LIMITS.metadataBytes, `metadata must be at most ${LIMITS.metadataBytes} bytes`);

const timestampSchema = z.union([
  z.date(),
  z
    .string()
    .trim()
    .min(1)
    .refine((v) => !Number.isNaN(Date.parse(v)), "must be a valid ISO-8601 timestamp"),
]);

export const ingestMessageSchema = z
  .object({
    messageId: z.string().trim().min(1).max(256),
    role: z.enum(["user", "assistant", "system", "tool"]),
    content: z.string().trim().min(1).max(32_000),
    timestamp: timestampSchema,
    source: z.string().trim().min(1).max(LIMITS.source).optional(),
    trustLevel: z.enum(["trusted", "untrusted", "quarantined"]).optional(),
    metadata: metadataSchema.optional(),
  })
  .strict();

export function createIngestBatchSchema(maxBatchSize = 100) {
  return z
    .object({
      namespace: identifier,
      sessionId: z.string().trim().min(1).max(128),
      messages: z.array(ingestMessageSchema).min(1).max(maxBatchSize),
      extract: z.boolean().default(true),
    })
    .strict();
}

export const ingestBatchSchema = createIngestBatchSchema(100);
export type IngestBatchInput = z.infer<typeof ingestBatchSchema>;
export type IngestMessageInput = z.infer<typeof ingestMessageSchema>;

export interface IngestBatchResult {
  batchId: string;
  accepted: number;
  deduped: number;
  status: "queued" | "processing" | "completed" | "partial_failed" | "failed";
}

export interface IngestBatchRecord {
  id: string;
  namespace: string;
  sessionId: string;
  status: "queued" | "processing" | "completed" | "partial_failed" | "failed";
  messageCount: number;
  dedupedCount: number;
  extractedCount: number;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface IngestServiceOptions {
  pool: pg.Pool;
  log: Logger;
  maxBatchSize?: number;
  rateLimitWindowMs?: number;
  maxMessagesPerWindow?: number;
  maxBatchesPerWindow?: number;
  maxQueueDepthPerTenant?: number;
  now?: () => number;
}

interface TenantWindowEntry {
  ts: number;
  messages: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultTrustLevel(source: string | undefined, explicit?: "trusted" | "untrusted" | "quarantined"): "trusted" | "untrusted" | "quarantined" {
  if (explicit) return explicit;
  if (source && /^(?:web:|email:)/i.test(source)) return "untrusted";
  return "trusted";
}

export class IngestService {
  private readonly pool: pg.Pool;
  private readonly log: Logger;
  private readonly maxBatchSize: number;
  private readonly batchSchema: ReturnType<typeof createIngestBatchSchema>;
  private readonly rateLimitWindowMs: number;
  private readonly maxMessagesPerWindow: number;
  private readonly maxBatchesPerWindow: number;
  private readonly maxQueueDepthPerTenant: number;
  private readonly nowFn: () => number;
  private readonly tenantBuckets = new Map<string, TenantWindowEntry[]>();

  constructor(opts: IngestServiceOptions) {
    this.pool = opts.pool;
    this.log = opts.log;
    this.maxBatchSize = opts.maxBatchSize ?? 100;
    this.batchSchema = createIngestBatchSchema(this.maxBatchSize);
    this.rateLimitWindowMs = opts.rateLimitWindowMs ?? 60_000;
    this.maxMessagesPerWindow = opts.maxMessagesPerWindow ?? 1_000;
    this.maxBatchesPerWindow = opts.maxBatchesPerWindow ?? 120;
    this.maxQueueDepthPerTenant = opts.maxQueueDepthPerTenant ?? 500;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private checkRateLimit(tenantId: string, incomingMessages: number): void {
    const now = this.nowFn();
    const cutoff = now - this.rateLimitWindowMs;
    const entries = (this.tenantBuckets.get(tenantId) ?? []).filter((e) => e.ts > cutoff);

    const usedBatches = entries.length;
    const usedMessages = entries.reduce((sum, e) => sum + e.messages, 0);

    if (usedBatches + 1 > this.maxBatchesPerWindow || usedMessages + incomingMessages > this.maxMessagesPerWindow) {
      const oldest = entries[0]?.ts ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.rateLimitWindowMs - now) / 1000));
      this.tenantBuckets.set(tenantId, entries);
      throw new RateLimitError("ingest rate limit exceeded for tenant", retryAfterSeconds, {
        maxBatchesPerWindow: this.maxBatchesPerWindow,
        maxMessagesPerWindow: this.maxMessagesPerWindow,
      });
    }

    entries.push({ ts: now, messages: incomingMessages });
    this.tenantBuckets.set(tenantId, entries);
  }

  private async checkQueueBackpressure(tenantId: string): Promise<void> {
    if (this.maxQueueDepthPerTenant <= 0) return;
    const { rows } = await this.pool.query<{ depth: number }>(
      `SELECT count(*)::int AS depth
         FROM jobs
        WHERE queue = $1
          AND status IN ('queued', 'running')
          AND payload->>'tenantId' = $2`,
      [EXTRACT_QUEUE, tenantId],
    );
    const depth = rows[0]?.depth ?? 0;
    if (depth >= this.maxQueueDepthPerTenant) {
      const retryAfterSeconds = Math.max(1, Math.min(60, Math.ceil((depth - this.maxQueueDepthPerTenant + 1) / 5)));
      throw new RateLimitError("ingest extraction queue backpressure limit exceeded for tenant", retryAfterSeconds, {
        queueDepth: depth,
        maxQueueDepthPerTenant: this.maxQueueDepthPerTenant,
      });
    }
  }

  async ingestBatch(p: Principal, raw: unknown): Promise<IngestBatchResult> {
    const input = parseWith(this.batchSchema, raw);

    await this.checkQueueBackpressure(p.tenantId);
    this.checkRateLimit(p.tenantId, input.messages.length);

    // Deduplicate intra-batch messageIds deterministically (keep first occurrence).
    const seenIds = new Set<string>();
    const uniqueMessages: IngestMessageInput[] = [];
    for (const msg of input.messages) {
      if (seenIds.has(msg.messageId)) continue;
      seenIds.add(msg.messageId);
      uniqueMessages.push(msg);
    }

    return withTx(this.pool, async (c) => {
      const batchRow = (
        await c.query<{ id: string; status: IngestBatchResult["status"] }>(
          `INSERT INTO ingest_batches (tenant_id, namespace, session_id, status, message_count)
           VALUES ($1, $2, $3, 'queued', $4)
           RETURNING id, status`,
          [p.tenantId, input.namespace, input.sessionId, input.messages.length],
        )
      ).rows[0]!;

      const batchId = batchRow.id;
      const defaultSource = `session:${input.sessionId}`;

      const msgIds = uniqueMessages.map((m) => m.messageId);
      const roles = uniqueMessages.map((m) => m.role);
      const contents = uniqueMessages.map((m) => m.content);
      const timestamps = uniqueMessages.map((m) =>
        m.timestamp instanceof Date ? m.timestamp.toISOString() : new Date(m.timestamp).toISOString(),
      );
      const sources = uniqueMessages.map((m) => m.source ?? defaultSource);
      const trustLevels = uniqueMessages.map((m) => defaultTrustLevel(m.source ?? defaultSource, m.trustLevel));
      const metadatas = uniqueMessages.map((m) => JSON.stringify(m.metadata ?? {}));
      const initialExtractionStatus = input.extract ? "pending" : "skipped";

      const inserted = await c.query<{ id: string; message_id: string }>(
        `INSERT INTO conversation_messages (
           tenant_id, namespace, session_id, message_id, batch_id,
           role, content, message_ts, source, trust_level, metadata, extraction_status
         )
         SELECT $1, $2, $3, v.message_id, $4,
                v.role, v.content, v.message_ts, v.source, v.trust_level, v.metadata, $12
           FROM unnest(
             $5::text[], $6::text[], $7::text[], $8::timestamptz[],
             $9::text[], $10::text[], $11::jsonb[]
           ) AS v(message_id, role, content, message_ts, source, trust_level, metadata)
         ON CONFLICT (tenant_id, namespace, session_id, message_id) DO NOTHING
         RETURNING id, message_id`,
        [
          p.tenantId,
          input.namespace,
          input.sessionId,
          batchId,
          msgIds,
          roles,
          contents,
          timestamps,
          sources,
          trustLevels,
          metadatas,
          initialExtractionStatus,
        ],
      );

      const accepted = inserted.rows.length;
      const deduped = input.messages.length - accepted;

      let status: IngestBatchResult["status"] = "queued";
      if (accepted === 0 || !input.extract) {
        status = "completed";
        await c.query(
          `UPDATE ingest_batches
              SET status = 'completed',
                  deduped_count = $2,
                  completed_at = now()
            WHERE id = $1`,
          [batchId, deduped],
        );
      } else {
        await c.query(
          `UPDATE ingest_batches
              SET deduped_count = $2
            WHERE id = $1`,
          [batchId, deduped],
        );
        await enqueue(
          c,
          EXTRACT_QUEUE,
          {
            batchId,
            tenantId: p.tenantId,
            namespace: input.namespace,
            sessionId: input.sessionId,
            messageIds: inserted.rows.map((r) => r.id),
          },
          { dedupeKey: batchId },
        );
      }

      this.log.debug({ tenantId: p.tenantId, batchId, accepted, deduped, status }, "ingested conversation batch");
      return { batchId, accepted, deduped, status };
    });
  }

  async getBatch(p: Principal, batchId: string): Promise<IngestBatchRecord> {
    if (!UUID_RE.test(batchId)) {
      throw new ValidationError("batchId: must be a valid UUID");
    }
    const { rows } = await this.pool.query<{
      id: string;
      namespace: string;
      session_id: string;
      status: IngestBatchRecord["status"];
      message_count: number;
      deduped_count: number;
      extracted_count: number;
      error: string | null;
      created_at: Date;
      completed_at: Date | null;
    }>(
      `SELECT b.id, b.namespace, b.session_id, b.status, b.message_count, b.deduped_count,
              GREATEST(b.extracted_count, COALESCE(m.extracted_cnt, 0))::int AS extracted_count,
              b.error, b.created_at, b.completed_at
         FROM ingest_batches b
         LEFT JOIN (
           SELECT batch_id, count(*)::int AS extracted_cnt
             FROM conversation_messages
            WHERE tenant_id = $1 AND batch_id = $2 AND extraction_status = 'extracted'
            GROUP BY batch_id
         ) m ON m.batch_id = b.id
        WHERE b.tenant_id = $1 AND b.id = $2`,
      [p.tenantId, batchId],
    );

    const row = rows[0];
    if (!row) throw new NotFoundError("ingest batch not found");

    return {
      id: row.id,
      namespace: row.namespace,
      sessionId: row.session_id,
      status: row.status,
      messageCount: row.message_count,
      dedupedCount: row.deduped_count,
      extractedCount: row.extracted_count,
      error: row.error,
      createdAt: new Date(row.created_at).toISOString(),
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    };
  }

  /**
   * Purge raw conversation messages past the retention window.
   * Extracted memories retain their text with `source_message_id` set to NULL via ON DELETE SET NULL.
   */
  async purgeExpiredMessages(opts: {
    olderThanHours?: number;
    olderThanDays?: number;
    tenantId?: string;
    namespace?: string;
    includePending?: boolean;
  }): Promise<{ deletedMessages: number; deletedBatches: number }> {
    const hours = opts.olderThanHours ?? (opts.olderThanDays !== undefined ? opts.olderThanDays * 24 : 24 * 30);
    if (!Number.isFinite(hours) || hours < 0) {
      throw new ValidationError("retention window must be non-negative");
    }

    return withTx(this.pool, async (c) => {
      const clauses: string[] = ["created_at < now() - make_interval(secs => $1::double precision)"];
      const params: unknown[] = [hours * 3600];

      if (!opts.includePending) {
        clauses.push("extraction_status IN ('extracted', 'skipped')");
      }
      if (opts.tenantId) {
        params.push(opts.tenantId);
        clauses.push(`tenant_id = $${params.length}`);
      }
      if (opts.namespace) {
        params.push(opts.namespace);
        clauses.push(`namespace = $${params.length}`);
      }

      const msgRes = await c.query(
        `DELETE FROM conversation_messages WHERE ${clauses.join(" AND ")}`,
        params,
      );

      const batchClauses: string[] = [
        "b.created_at < now() - make_interval(secs => $1::double precision)",
        "b.status IN ('completed', 'failed', 'partial_failed')",
        "NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.batch_id = b.id)",
      ];
      const batchParams: unknown[] = [hours * 3600];
      if (opts.tenantId) {
        batchParams.push(opts.tenantId);
        batchClauses.push(`b.tenant_id = $${batchParams.length}`);
      }
      if (opts.namespace) {
        batchParams.push(opts.namespace);
        batchClauses.push(`b.namespace = $${batchParams.length}`);
      }

      const batchRes = await c.query(
        `DELETE FROM ingest_batches b WHERE ${batchClauses.join(" AND ")}`,
        batchParams,
      );

      return {
        deletedMessages: msgRes.rowCount ?? 0,
        deletedBatches: batchRes.rowCount ?? 0,
      };
    });
  }
}
