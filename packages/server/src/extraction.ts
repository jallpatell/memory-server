import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { extractTemporalWindow, supersedeMemory } from "./bitemporal.js";
import { withTx } from "./db.js";
import { EXTRACT_QUEUE } from "./ingest.js";
import { EMBED_QUEUE } from "./jobs.js";
import {
  EXTRACTION_PROMPT_VERSION,
  isPermanentLlmError,
  LlmSchemaError,
  type LlmProvider,
  type LlmUsage,
} from "./llm.js";
import type { Logger } from "./log.js";
import { enqueue, type Job, type QueueHandler } from "./queue.js";
import { LIMITS } from "./schemas.js";

export interface ExtractJobPayload {
  batchId: string;
  tenantId: string;
  namespace: string;
  sessionId: string;
  messageIds?: string[];
}

export interface RelatedMemory {
  id: string;
  key: string;
  text: string;
  validFrom?: string | null;
  validTo?: string | null;
  category?: string | null;
  speaker?: string | null;
}

export type SearchMemoriesFn = (
  principal: Principal,
  input: { namespace: string; query: string; limit?: number },
) => Promise<{ hits: Array<{ memory: { id?: string; key: string; text: string; validFrom?: string | null; validTo?: string | null; category?: string | null; speaker?: string | null } }> }>;

export interface ExtractedMemoryWrite {
  namespace: string;
  key?: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  validFrom: Date;
  validTo: Date | null;
  supersedesMemoryId: string | null;
  speaker: string;
  category: string;
  confidence: number;
  sourceMessageUuid: string;
  sourceMessageId: string;
  contentHash: string;
}

export type UpsertMemoryFn = (
  principal: Principal,
  input: ExtractedMemoryWrite,
) => Promise<{ memoryId: string; key: string; deduped?: boolean }>;

export interface ExtractionDeps {
  pool: pg.Pool;
  llm: LlmProvider;
  log: Logger;
  batchSize?: number;
  topKRelated?: number;
  minConfidence?: number;
  maxJsonRepairRetries?: number;
  searchMemories?: SearchMemoriesFn;
  upsertMemory?: UpsertMemoryFn;
  onUsage?: (tenantId: string, usage: LlmUsage) => void | Promise<void>;
}

const extractedFactSchema = z.object({
  fact: z.string().trim().min(1).max(LIMITS.text),
  speaker: z.enum(["user", "assistant", "system", "tool"]),
  category: z.string().trim().min(1).max(64),
  confidence: z.number().min(0).max(1),
  sourceMessageId: z.string().trim().min(1).max(256),
  evidenceSpan: z.string().trim().min(1).max(2_000),
  validFromExpression: z.string().trim().max(128).nullable().optional(),
  validToExpression: z.string().trim().max(128).nullable().optional(),
  supersedesMemoryId: z.string().trim().max(256).nullable().optional(),
});

export const extractionOutputSchema = z.object({
  facts: z.array(extractedFactSchema),
});

export type ExtractedFactItem = z.infer<typeof extractedFactSchema>;

const SYSTEM_PROMPT = [
  "You are a precision memory extraction engine.",
  "Extract self-contained, durable atomic facts from the conversation messages, including BOTH user-stated and assistant-stated facts.",
  "Skip greetings, questions, chitchat, and unsupported speculation.",
  "Every extracted fact MUST cite an exact verbatim substring `evidenceSpan` from the referenced `sourceMessageId`.",
  "If a fact updates or contradicts an item in EXISTING_MEMORIES, set `supersedesMemoryId` to that existing memory's id.",
  "If a message states a relative or explicit time expression (e.g. 'last Friday', 'in 2025', 'next month'), copy it to `validFromExpression` (or `validToExpression` if bounded).",
  'Return strictly valid JSON: {"facts":[{"fact":"...","speaker":"user|assistant|system|tool","category":"...","confidence":0.0-1.0,"sourceMessageId":"...","evidenceSpan":"verbatim quote","validFromExpression":null,"validToExpression":null,"supersedesMemoryId":null}]}.',
].join("\n");

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "did", "do", "does",
  "for", "from", "had", "has", "have", "he", "her", "hers", "him", "his", "i", "im", "in",
  "into", "is", "it", "its", "me", "my", "of", "on", "or", "our", "ours", "she", "that",
  "the", "their", "them", "they", "this", "to", "us", "was", "we", "were", "with", "you",
  "your", "user", "assistant", "system", "tool", "now", "currently",
]);

function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeContentWords(s: string): string[] {
  return (normalizeForMatch(s).match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export function normalizeFactHash(factText: string): string {
  const canonical = normalizeForMatch(factText).replace(/[.!?,;:]+$/g, "");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Anti-hallucination guard: verifies that `evidenceSpan` is a verbatim substring of the source
 * message and that the extracted fact's content tokens are grounded in that evidence span.
 */
export function verifyEvidenceSpan(
  factText: string,
  evidenceSpan: string,
  sourceMessageContent: string,
): { ok: boolean; reason?: string } {
  const normSpan = normalizeForMatch(evidenceSpan);
  const normContent = normalizeForMatch(sourceMessageContent);
  if (normSpan.length < 3) {
    return { ok: false, reason: "evidenceSpan too short" };
  }
  if (!normContent.includes(normSpan)) {
    return { ok: false, reason: "evidenceSpan not found verbatim in source message" };
  }

  const factTokens = [...new Set(tokenizeContentWords(factText))];
  const spanTokens = new Set(tokenizeContentWords(evidenceSpan));
  if (factTokens.length > 0) {
    const overlap = factTokens.filter((t) => spanTokens.has(t)).length;
    const ratio = overlap / factTokens.length;
    if (overlap === 0 || (factTokens.length >= 3 && ratio < 0.35)) {
      return { ok: false, reason: `fact not grounded in evidenceSpan (overlap=${overlap}/${factTokens.length})` };
    }
  }
  return { ok: true };
}

export function buildExtractionPrompt(
  messages: Array<{ messageId: string; role: string; messageTs: Date; content: string }>,
  existingMemories: RelatedMemory[],
): string {
  const memLines =
    existingMemories.length === 0
      ? "- (none)"
      : existingMemories.map((m) => `- [id=${m.id}] [key=${m.key}] ${m.text}`).join("\n");

  const msgLines = messages
    .map((m) => `- [messageId=${m.messageId}] [role=${m.role}] [timestamp=${m.messageTs.toISOString()}] ${m.content}`)
    .join("\n");

  return `EXISTING_MEMORIES:\n${memLines}\n\nMESSAGES:\n${msgLines}`;
}

export function defaultSearchMemories(pool: pg.Pool): SearchMemoriesFn {
  return async (principal, input) => {
    const limit = Math.max(1, Math.min(20, input.limit ?? 8));
    const terms = [...new Set((input.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 24))];
    const tsquery = terms.join(" | ");

    const { rows } = await pool.query<{
      id: string;
      key: string;
      text: string;
      valid_from: Date | null;
      valid_to: Date | null;
      category: string | null;
      speaker: string | null;
    }>(
      tsquery
        ? `SELECT id, key, text, valid_from, valid_to, category, speaker
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
            ORDER BY
              CASE WHEN tsv @@ to_tsquery('english', $3) THEN ts_rank_cd(tsv, to_tsquery('english', $3)) ELSE 0 END DESC,
              updated_at DESC
            LIMIT $4`
        : `SELECT id, key, text, valid_from, valid_to, category, speaker
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
            ORDER BY updated_at DESC
            LIMIT $3`,
      tsquery ? [principal.tenantId, input.namespace, tsquery, limit] : [principal.tenantId, input.namespace, limit],
    );

    return {
      hits: rows.map((r) => ({
        memory: {
          id: r.id,
          key: r.key,
          text: r.text,
          validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
          validTo: r.valid_to ? new Date(r.valid_to).toISOString() : null,
          category: r.category,
          speaker: r.speaker,
        },
      })),
    };
  };
}

export function defaultUpsertMemory(pool: pg.Pool): UpsertMemoryFn {
  return async (principal, input) => {
    const key =
      input.key ??
      `fact-${createHash("sha256")
        .update(`${input.namespace}:${input.sourceMessageUuid}:${input.contentHash}`)
        .digest("hex")
        .slice(0, 20)}`;

    return withTx(pool, async (c) => {
      // Exact content-hash dedupe among currently active memories in the same namespace.
      const existingDup = await c.query<{ id: string; key: string }>(
        `SELECT id, key
           FROM memories
          WHERE tenant_id = $1
            AND namespace = $2
            AND content_hash = $3
            AND valid_to IS NULL
            AND (expires_at IS NULL OR expires_at > now())
          LIMIT 1`,
        [principal.tenantId, input.namespace, input.contentHash],
      );
      if (existingDup.rows[0]) {
        return { memoryId: existingDup.rows[0].id, key: existingDup.rows[0].key, deduped: true };
      }

      const inserted = await c.query<{ id: string; key: string }>(
        `INSERT INTO memories (
           tenant_id, namespace, key, text, source, metadata, revision,
           valid_from, valid_to, ingested_at, supersedes_id,
           speaker, category, confidence, source_message_id, content_hash
         )
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, now(), $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant_id, namespace, key) DO UPDATE
           SET text = EXCLUDED.text,
               source = EXCLUDED.source,
               metadata = EXCLUDED.metadata,
               revision = memories.revision + 1,
               updated_at = now(),
               embedding = NULL,
               embedding_model = NULL,
               valid_from = EXCLUDED.valid_from,
               valid_to = EXCLUDED.valid_to,
               supersedes_id = COALESCE(EXCLUDED.supersedes_id, memories.supersedes_id),
               speaker = EXCLUDED.speaker,
               category = EXCLUDED.category,
               confidence = EXCLUDED.confidence,
               source_message_id = EXCLUDED.source_message_id,
               content_hash = EXCLUDED.content_hash
         RETURNING id, key, revision`,
        [
          principal.tenantId,
          input.namespace,
          key,
          input.text,
          input.source,
          JSON.stringify(input.metadata),
          input.validFrom,
          input.validTo,
          input.supersedesMemoryId,
          input.speaker,
          input.category,
          input.confidence,
          input.sourceMessageUuid,
          input.contentHash,
        ],
      );

      const row = inserted.rows[0] as { id: string; key: string; revision: number };

      await c.query(
        `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [row.id, row.revision, input.text, input.source, JSON.stringify(input.metadata), "extractor"],
      );

      if (input.supersedesMemoryId && input.supersedesMemoryId !== row.id) {
        await supersedeMemory(c, {
          tenantId: principal.tenantId,
          oldMemoryId: input.supersedesMemoryId,
          newMemoryId: row.id,
          supersededAt: input.validFrom,
        });
      }

      await enqueue(c, EMBED_QUEUE, { memoryId: row.id }, { dedupeKey: row.id });
      return { memoryId: row.id, key: row.key, deduped: false };
    });
  };
}

interface PendingMessageRow {
  id: string;
  message_id: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  message_ts: Date;
  source: string;
  trust_level: "trusted" | "untrusted" | "quarantined";
  metadata: Record<string, unknown>;
}

async function callLlmWithJsonRepair(
  llm: LlmProvider,
  prompt: string,
  maxRepairRetries: number,
  onUsage?: (usage: LlmUsage) => void | Promise<void>,
): Promise<{ facts: ExtractedFactItem[]; totalUsage: LlmUsage }> {
  let currentPrompt = prompt;
  let lastUsage: LlmUsage | null = null;
  let totalIn = 0;
  let totalOut = 0;
  let totalCost = 0;
  let totalLatency = 0;

  for (let attempt = 0; attempt <= maxRepairRetries; attempt++) {
    try {
      const res = await llm.completeJson({
        system: SYSTEM_PROMPT,
        prompt: currentPrompt,
        schema: extractionOutputSchema,
        temperature: 0,
        promptVersion: EXTRACTION_PROMPT_VERSION,
      });
      totalIn += res.usage.tokensIn;
      totalOut += res.usage.tokensOut;
      totalCost += res.usage.costUsdMicros;
      totalLatency += res.usage.latencyMs;
      lastUsage = {
        ...res.usage,
        tokensIn: totalIn,
        tokensOut: totalOut,
        totalTokens: totalIn + totalOut,
        costUsdMicros: totalCost,
        latencyMs: totalLatency,
      };
      if (onUsage) await onUsage(res.usage);
      return { facts: res.data.facts, totalUsage: lastUsage };
    } catch (err) {
      if (!(err instanceof LlmSchemaError) || attempt === maxRepairRetries) {
        throw err;
      }
      currentPrompt = [
        "Your previous output failed JSON/schema validation. Repair it to match the exact required JSON schema.",
        `Validation error: ${err.message}`,
        `Previous output:\n${err.rawText ?? ""}`,
        `Original input:\n${prompt}`,
      ].join("\n\n");
    }
  }

  throw new Error("unreachable");
}

export function extractHandler(deps: ExtractionDeps): QueueHandler {
  const { pool, llm, log } = deps;
  const topK = deps.topKRelated ?? 8;
  const minConfidence = deps.minConfidence ?? 0.5;
  const maxJsonRepairRetries = deps.maxJsonRepairRetries ?? 2;
  const searchMemories = deps.searchMemories ?? defaultSearchMemories(pool);
  const upsertMemory = deps.upsertMemory ?? defaultUpsertMemory(pool);

  async function processOneBatch(payload: ExtractJobPayload): Promise<{ extractedCount: number; rejectedCount: number }> {
    const principal: Principal = {
      tenantId: payload.tenantId,
      keyId: "worker-extract",
      keyName: "extractor",
      scopes: ["read", "write"],
    };

    await pool.query(
      `UPDATE ingest_batches SET status = 'processing' WHERE id = $1 AND tenant_id = $2 AND status = 'queued'`,
      [payload.batchId, payload.tenantId],
    );

    const { rows: msgRows } = await pool.query<PendingMessageRow>(
      `SELECT id, message_id, role, content, message_ts, source, trust_level, metadata
         FROM conversation_messages
        WHERE tenant_id = $1
          AND batch_id = $2
          AND extraction_status = 'pending'
        ORDER BY message_ts ASC, created_at ASC`,
      [payload.tenantId, payload.batchId],
    );

    if (msgRows.length === 0) {
      await pool.query(
        `UPDATE ingest_batches
            SET status = 'completed', completed_at = COALESCE(completed_at, now())
          WHERE id = $1 AND tenant_id = $2`,
        [payload.batchId, payload.tenantId],
      );
      return { extractedCount: 0, rejectedCount: 0 };
    }

    const queryText = msgRows
      .map((m) => m.content)
      .join(" ")
      .slice(0, LIMITS.query)
      .trim();

    const relatedRes = queryText
      ? await searchMemories(principal, { namespace: payload.namespace, query: queryText, limit: topK })
      : { hits: [] };

    const existingMemories: RelatedMemory[] = [];
    const relatedByIdOrKey = new Map<string, string>();
    for (const hit of relatedRes.hits) {
      const m = hit.memory;
      const resolvedId = m.id ?? (await resolveMemoryIdByKey(pool, payload.tenantId, payload.namespace, m.key));
      if (!resolvedId) continue;
      existingMemories.push({
        id: resolvedId,
        key: m.key,
        text: m.text,
        validFrom: m.validFrom,
        validTo: m.validTo,
        category: m.category,
        speaker: m.speaker,
      });
      relatedByIdOrKey.set(resolvedId, resolvedId);
      relatedByIdOrKey.set(m.key, resolvedId);
    }

    const prompt = buildExtractionPrompt(
      msgRows.map((m) => ({
        messageId: m.message_id,
        role: m.role,
        messageTs: new Date(m.message_ts),
        content: m.content,
      })),
      existingMemories,
    );

    const { facts } = await callLlmWithJsonRepair(llm, prompt, maxJsonRepairRetries, (usage) =>
      deps.onUsage?.(payload.tenantId, usage),
    );

    const msgByExternalId = new Map<string, PendingMessageRow>();
    for (const m of msgRows) msgByExternalId.set(m.message_id, m);

    const extractedMessageUuids = new Set<string>();
    const seenHashesInBatch = new Set<string>();
    let extractedCount = 0;
    let rejectedCount = 0;

    for (const f of facts) {
      const sourceMsg = msgByExternalId.get(f.sourceMessageId);
      if (!sourceMsg) {
        rejectedCount++;
        log.warn({ batchId: payload.batchId, sourceMessageId: f.sourceMessageId }, "rejected fact referencing unknown messageId");
        continue;
      }
      if (f.confidence < minConfidence) {
        rejectedCount++;
        continue;
      }
      const guard = verifyEvidenceSpan(f.fact, f.evidenceSpan, sourceMsg.content);
      if (!guard.ok) {
        rejectedCount++;
        log.warn({ batchId: payload.batchId, sourceMessageId: f.sourceMessageId, reason: guard.reason }, "rejected ungrounded extracted fact");
        continue;
      }

      const contentHash = normalizeFactHash(f.fact);
      if (seenHashesInBatch.has(contentHash)) continue;
      seenHashesInBatch.add(contentHash);

      const window = extractTemporalWindow(f.fact, sourceMsg.message_ts, {
        explicitValidFromExpr: f.validFromExpression ?? null,
        explicitValidToExpr: f.validToExpression ?? null,
      });

      const resolvedSupersedesId = f.supersedesMemoryId
        ? relatedByIdOrKey.get(f.supersedesMemoryId) ?? null
        : null;

      const writeRes = await upsertMemory(principal, {
        namespace: payload.namespace,
        text: f.fact,
        source: `${sourceMsg.source}#${sourceMsg.message_id}`,
        metadata: {
          ...sourceMsg.metadata,
          sessionId: payload.sessionId,
          sourceMessageId: sourceMsg.message_id,
          evidenceSpan: f.evidenceSpan,
          promptVersion: EXTRACTION_PROMPT_VERSION,
          trustLevel: sourceMsg.trust_level,
          ...(window.resolvedExpression ? { resolvedTemporalExpression: window.resolvedExpression } : {}),
        },
        validFrom: window.validFrom,
        validTo: window.validTo,
        supersedesMemoryId: resolvedSupersedesId,
        speaker: f.speaker,
        category: f.category,
        confidence: f.confidence,
        sourceMessageUuid: sourceMsg.id,
        sourceMessageId: sourceMsg.message_id,
        contentHash,
      });

      // Allow later facts in the same batch to supersede or reference this newly written memory if needed.
      relatedByIdOrKey.set(writeRes.memoryId, writeRes.memoryId);
      relatedByIdOrKey.set(writeRes.key, writeRes.memoryId);

      extractedMessageUuids.add(sourceMsg.id);
      if (!writeRes.deduped) extractedCount++;
    }

    const extractedIds = [...extractedMessageUuids];
    const skippedIds = msgRows.filter((m) => !extractedMessageUuids.has(m.id)).map((m) => m.id);

    await withTx(pool, async (c) => {
      if (extractedIds.length > 0) {
        await c.query(
          `UPDATE conversation_messages
              SET extraction_status = 'extracted'
            WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [payload.tenantId, extractedIds],
        );
      }
      if (skippedIds.length > 0) {
        await c.query(
          `UPDATE conversation_messages
              SET extraction_status = 'skipped'
            WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [payload.tenantId, skippedIds],
        );
      }
      await c.query(
        `UPDATE ingest_batches
            SET status = 'completed',
                extracted_count = extracted_count + $3,
                error = NULL,
                completed_at = now()
          WHERE id = $1 AND tenant_id = $2`,
        [payload.batchId, payload.tenantId, extractedCount],
      );
    });

    return { extractedCount, rejectedCount };
  }

  return {
    queue: EXTRACT_QUEUE,
    batchSize: deps.batchSize ?? 10,
    async handle(jobs: Job[]) {
      const failures = new Map<string, unknown>();

      for (const job of jobs) {
        const payload = job.payload as ExtractJobPayload;
        try {
          await processOneBatch(payload);
        } catch (err) {
          failures.set(job.id, err);
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
          const permanent = isPermanentLlmError(err) || job.attempts >= job.maxAttempts;
          if (permanent) {
            await pool
              .query(
                `UPDATE ingest_batches
                    SET status = 'failed', error = $3, completed_at = now()
                  WHERE id = $1 AND tenant_id = $2`,
                [payload.batchId, payload.tenantId, msg],
              )
              .catch(() => undefined);
            await pool
              .query(
                `UPDATE conversation_messages
                    SET extraction_status = 'failed'
                  WHERE batch_id = $1 AND tenant_id = $2 AND extraction_status = 'pending'`,
                [payload.batchId, payload.tenantId],
              )
              .catch(() => undefined);
          } else {
            await pool
              .query(
                `UPDATE ingest_batches
                    SET error = $3
                  WHERE id = $1 AND tenant_id = $2`,
                [payload.batchId, payload.tenantId, msg],
              )
              .catch(() => undefined);
          }
        }
      }

      return failures;
    },
  };
}

async function resolveMemoryIdByKey(
  pool: pg.Pool,
  tenantId: string,
  namespace: string,
  key: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM memories WHERE tenant_id = $1 AND namespace = $2 AND key = $3 LIMIT 1`,
    [tenantId, namespace, key],
  );
  return rows[0]?.id ?? null;
}
