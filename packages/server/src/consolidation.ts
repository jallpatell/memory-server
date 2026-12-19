import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { withTx, type Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import { NotFoundError } from "./errors.js";
import { withTenantTx } from "./rls.js";
import { identifier, parseWith } from "./schemas.js";

export const DEFAULT_DEDUPE_THRESHOLD = 0.94;

// ---- Text Normalization, Hashing & Cosine Helpers ---------------------------------------

export function normalizeTextForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?,;:]+$/g, "");
}

export function computeNormalizedContentHash(text: string): string {
  return createHash("sha256").update(normalizeTextForDedupe(text)).digest("hex");
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// ---- DedupeService (A5) -----------------------------------------------------------------

export interface DedupeServiceDeps {
  pool: pg.Pool;
  embedder?: Embedder;
  defaultThreshold?: number;
  useRls?: boolean;
}

export interface DuplicateCheckInput {
  namespace: string;
  text: string;
  embedding?: number[];
  threshold?: number;
  excludeMemoryId?: string;
}

export interface DuplicateCandidate {
  id: string;
  namespace: string;
  key: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  revision: number;
  confidence: number | null;
}

export interface DuplicateCheckResult {
  duplicate: boolean;
  matchReason?: "content_hash" | "embedding";
  similarity: number;
  contentHash: string;
  embedding?: number[];
  existing?: DuplicateCandidate;
}

export interface MergeNearDuplicateInput {
  existingMemoryId: string;
  incoming: {
    text: string;
    source: string;
    metadata?: Record<string, unknown>;
    confidence?: number | null;
    sourceMessageId?: string | null;
  };
  matchReason: "content_hash" | "embedding";
  similarity: number;
}

export interface MergeNearDuplicateResult {
  memoryId: string;
  key: string;
  revision: number;
  merged: true;
  matchReason: "content_hash" | "embedding";
  similarity: number;
  sources: string[];
  metadata: Record<string, unknown>;
}

export interface UpsertWithDedupeInput {
  namespace: string;
  key?: string;
  text: string;
  source: string;
  metadata?: Record<string, unknown>;
  confidence?: number;
  speaker?: string;
  category?: string;
  validFrom?: Date;
  validTo?: Date | null;
  userId?: string;
  sessionId?: string;
  agentId?: string;
  threshold?: number;
  embedding?: number[];
}

export interface UpsertWithDedupeResult {
  memoryId: string;
  key: string;
  revision: number;
  deduped: boolean;
  matchReason?: "content_hash" | "embedding";
  similarity?: number;
  sources: string[];
}

function unionStrings(existing: string[], incoming: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...existing, ...incoming]) {
    const trimmed = s.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function extractSourcesFromRow(source: string, metadata: Record<string, unknown> | undefined): string[] {
  const metaSources = Array.isArray(metadata?.sources)
    ? metadata.sources.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const base = source.trim() ? [source.trim()] : [];
  return unionStrings(metaSources.length > 0 ? metaSources : base, base);
}

function formatSourceColumn(sources: string[]): string {
  const joined = sources.join(", ");
  if (joined.length <= 512) return joined;
  return joined.slice(0, 509) + "...";
}

export class DedupeService {
  private readonly pool: pg.Pool;
  private readonly embedder?: Embedder;
  private readonly defaultThreshold: number;
  private readonly useRls: boolean;

  constructor(deps: DedupeServiceDeps) {
    this.pool = deps.pool;
    this.embedder = deps.embedder;
    this.defaultThreshold = deps.defaultThreshold ?? DEFAULT_DEDUPE_THRESHOLD;
    this.useRls = deps.useRls ?? true;
  }

  private runTx<T>(
    tenantId: string,
    fn: (client: Queryable) => Promise<T>,
    externalClient?: Queryable,
  ): Promise<T> {
    if (externalClient) return fn(externalClient);
    if (this.useRls) return withTenantTx(this.pool, tenantId, fn);
    return withTx(this.pool, fn);
  }

  async findDuplicate(
    principal: Principal,
    input: DuplicateCheckInput,
    opts: { client?: Queryable } = {},
  ): Promise<DuplicateCheckResult> {
    parseWith(identifier, input.namespace);
    const threshold = input.threshold ?? this.defaultThreshold;
    const contentHash = computeNormalizedContentHash(input.text);
    const normalizedInput = normalizeTextForDedupe(input.text);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        // 1. Exact normalized content_hash match among active, non-expired, non-quarantined memories.
        const hashRes = await c.query(
          `SELECT id, namespace, key, text, source, metadata, revision, confidence
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
              AND COALESCE(trust_level, 'trusted') <> 'quarantined'
              AND ($3::uuid IS NULL OR id <> $3::uuid)
              AND (
                content_hash = $4
                OR regexp_replace(lower(regexp_replace(trim(text), '\\s+', ' ', 'g')), '[.!?,;:]+$', '') = $5
              )
            ORDER BY updated_at DESC
            LIMIT 1`,
          [principal.tenantId, input.namespace, input.excludeMemoryId ?? null, contentHash, normalizedInput],
        );

        if (hashRes.rows[0]) {
          const r = hashRes.rows[0];
          return {
            duplicate: true,
            matchReason: "content_hash",
            similarity: 1.0,
            contentHash,
            existing: {
              id: String(r.id),
              namespace: String(r.namespace),
              key: String(r.key),
              text: String(r.text),
              source: String(r.source),
              metadata: (r.metadata as Record<string, unknown>) ?? {},
              revision: Number(r.revision),
              confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
            },
          };
        }

        // 2. Cosine embedding similarity check against existing embeddings (and recent unembedded rows).
        let queryEmbedding = input.embedding;
        if (!queryEmbedding && this.embedder) {
          const [vec] = await this.embedder.embed([input.text], { kind: "document" });
          queryEmbedding = vec;
        }

        if (!queryEmbedding) {
          return { duplicate: false, similarity: 0, contentHash };
        }

        const vecLit = toVectorLiteral(queryEmbedding);
        const embRes = await c.query(
          `SELECT id, namespace, key, text, source, metadata, revision, confidence,
                  (1 - (embedding <=> $3::vector)) AS similarity
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND embedding IS NOT NULL
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
              AND COALESCE(trust_level, 'trusted') <> 'quarantined'
              AND ($4::uuid IS NULL OR id <> $4::uuid)
              AND (1 - (embedding <=> $3::vector)) >= $5
            ORDER BY embedding <=> $3::vector ASC
            LIMIT 1`,
          [principal.tenantId, input.namespace, vecLit, input.excludeMemoryId ?? null, threshold],
        );

        if (embRes.rows[0]) {
          const r = embRes.rows[0];
          return {
            duplicate: true,
            matchReason: "embedding",
            similarity: Number(r.similarity),
            contentHash,
            embedding: queryEmbedding,
            existing: {
              id: String(r.id),
              namespace: String(r.namespace),
              key: String(r.key),
              text: String(r.text),
              source: String(r.source),
              metadata: (r.metadata as Record<string, unknown>) ?? {},
              revision: Number(r.revision),
              confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
            },
          };
        }

        // Fallback for recently written active memories whose background embed job has not completed yet.
        if (this.embedder) {
          const pendingRes = await c.query(
            `SELECT id, namespace, key, text, source, metadata, revision, confidence
               FROM memories
              WHERE tenant_id = $1
                AND namespace = $2
                AND embedding IS NULL
                AND valid_to IS NULL
                AND (expires_at IS NULL OR expires_at > now())
                AND COALESCE(trust_level, 'trusted') <> 'quarantined'
                AND ($3::uuid IS NULL OR id <> $3::uuid)
              ORDER BY updated_at DESC
              LIMIT 25`,
            [principal.tenantId, input.namespace, input.excludeMemoryId ?? null],
          );

          if (pendingRes.rows.length > 0) {
            const candidateVecs = await this.embedder.embed(
              pendingRes.rows.map((r) => String(r.text)),
              { kind: "document" },
            );
            let bestIdx = -1;
            let bestSim = -1;
            for (let i = 0; i < pendingRes.rows.length; i++) {
              const sim = cosineSimilarity(queryEmbedding, candidateVecs[i]!);
              if (sim >= threshold && sim > bestSim) {
                bestSim = sim;
                bestIdx = i;
              }
            }
            if (bestIdx >= 0) {
              const r = pendingRes.rows[bestIdx]!;
              return {
                duplicate: true,
                matchReason: "embedding",
                similarity: bestSim,
                contentHash,
                embedding: queryEmbedding,
                existing: {
                  id: String(r.id),
                  namespace: String(r.namespace),
                  key: String(r.key),
                  text: String(r.text),
                  source: String(r.source),
                  metadata: (r.metadata as Record<string, unknown>) ?? {},
                  revision: Number(r.revision),
                  confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
                },
              };
            }
          }
        }

        return { duplicate: false, similarity: 0, contentHash, embedding: queryEmbedding };
      },
      opts.client,
    );
  }

  async mergeNearDuplicate(
    principal: Principal,
    input: MergeNearDuplicateInput,
    opts: { client?: Queryable } = {},
  ): Promise<MergeNearDuplicateResult> {
    const existingId = parseWith(z.string().uuid(), input.existingMemoryId);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const curRes = await c.query(
          `SELECT id, namespace, key, text, source, metadata, revision, confidence, content_hash
             FROM memories
            WHERE id = $1 AND tenant_id = $2
            FOR UPDATE`,
          [existingId, principal.tenantId],
        );
        if (!curRes.rows[0]) {
          throw new NotFoundError("existing memory not found for duplicate merge");
        }
        const cur = curRes.rows[0];
        const curMeta = (cur.metadata as Record<string, unknown>) ?? {};
        const existingSources = extractSourcesFromRow(String(cur.source), curMeta);
        const incomingMetaSources = Array.isArray(input.incoming.metadata?.sources)
          ? input.incoming.metadata.sources.filter((x): x is string => typeof x === "string")
          : [];
        const unionSources = unionStrings(existingSources, [input.incoming.source, ...incomingMetaSources]);

        const existingMsgIds = Array.isArray(curMeta.sourceMessageIds)
          ? curMeta.sourceMessageIds.filter((x): x is string => typeof x === "string")
          : typeof curMeta.sourceMessageId === "string"
            ? [curMeta.sourceMessageId]
            : [];
        const incomingMsgIds = [
          ...(input.incoming.sourceMessageId ? [input.incoming.sourceMessageId] : []),
          ...(typeof input.incoming.metadata?.sourceMessageId === "string"
            ? [input.incoming.metadata.sourceMessageId]
            : []),
        ];
        const unionMsgIds = unionStrings(existingMsgIds, incomingMsgIds);

        const prevCount = typeof curMeta.dedupeMergedCount === "number" ? curMeta.dedupeMergedCount : 0;
        const mergedMetadata: Record<string, unknown> = {
          ...(input.incoming.metadata ?? {}),
          ...curMeta,
          sources: unionSources,
          ...(unionMsgIds.length > 0 ? { sourceMessageIds: unionMsgIds } : {}),
          dedupeMergedCount: prevCount + 1,
          lastMergedAt: new Date().toISOString(),
          lastMatchReason: input.matchReason,
          lastSimilarity: Math.round(input.similarity * 10_000) / 10_000,
        };

        const nextSource = formatSourceColumn(unionSources);
        const nextConfidence =
          input.incoming.confidence !== undefined && input.incoming.confidence !== null
            ? Math.max(Number(cur.confidence ?? 0), input.incoming.confidence)
            : cur.confidence;
        const nextHash = cur.content_hash ?? computeNormalizedContentHash(String(cur.text));

        const updatedRes = await c.query<{ revision: number }>(
          `UPDATE memories
              SET source = $3,
                  metadata = $4::jsonb,
                  confidence = $5,
                  content_hash = $6,
                  revision = memories.revision + 1,
                  updated_at = now()
            WHERE id = $1 AND tenant_id = $2
            RETURNING revision`,
          [existingId, principal.tenantId, nextSource, JSON.stringify(mergedMetadata), nextConfidence, nextHash],
        );

        const nextRevision = Number(updatedRes.rows[0]!.revision);

        await c.query(
          `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [existingId, nextRevision, String(cur.text), nextSource, JSON.stringify(mergedMetadata), "dedupe"],
        );

        return {
          memoryId: existingId,
          key: String(cur.key),
          revision: nextRevision,
          merged: true,
          matchReason: input.matchReason,
          similarity: input.similarity,
          sources: unionSources,
          metadata: mergedMetadata,
        };
      },
      opts.client,
    );
  }

  /**
   * Check for exact normalized content_hash or near-duplicate cosine similarity; merge into the
   * existing record if found, otherwise insert a new memory with normalized content_hash.
   */
  async upsertWithDedupe(
    principal: Principal,
    input: UpsertWithDedupeInput,
    opts: { client?: Queryable } = {},
  ): Promise<UpsertWithDedupeResult> {
    parseWith(identifier, input.namespace);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const dup = await this.findDuplicate(
          principal,
          {
            namespace: input.namespace,
            text: input.text,
            embedding: input.embedding,
            threshold: input.threshold,
          },
          { client: c },
        );

        if (dup.duplicate && dup.existing && dup.matchReason) {
          const merged = await this.mergeNearDuplicate(
            principal,
            {
              existingMemoryId: dup.existing.id,
              incoming: {
                text: input.text,
                source: input.source,
                metadata: input.metadata,
                confidence: input.confidence,
              },
              matchReason: dup.matchReason,
              similarity: dup.similarity,
            },
            { client: c },
          );
          return {
            memoryId: merged.memoryId,
            key: merged.key,
            revision: merged.revision,
            deduped: true,
            matchReason: merged.matchReason,
            similarity: merged.similarity,
            sources: merged.sources,
          };
        }

        const key =
          input.key ??
          `mem-${createHash("sha256")
            .update(`${input.namespace}:${dup.contentHash}:${Date.now()}:${Math.random()}`)
            .digest("hex")
            .slice(0, 20)}`;
        const sources = unionStrings([input.source], []);
        const meta: Record<string, unknown> = {
          ...(input.metadata ?? {}),
          sources,
        };
        const vecLit = dup.embedding ? toVectorLiteral(dup.embedding) : null;
        const embModel = dup.embedding && this.embedder ? this.embedder.model : null;

        const inserted = await c.query<{ id: string; key: string; revision: number }>(
          `INSERT INTO memories (
             tenant_id, namespace, key, text, source, metadata, revision,
             embedding, embedding_model, valid_from, valid_to,
             speaker, category, confidence, content_hash, user_id, session_id, agent_id
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 1, $7::vector, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
           RETURNING id, key, revision`,
          [
            principal.tenantId,
            input.namespace,
            key,
            input.text,
            input.source,
            JSON.stringify(meta),
            vecLit,
            embModel,
            input.validFrom ?? new Date(),
            input.validTo ?? null,
            input.speaker ?? null,
            input.category ?? null,
            input.confidence ?? null,
            dup.contentHash,
            input.userId ?? null,
            input.sessionId ?? null,
            input.agentId ?? null,
          ],
        );

        const row = inserted.rows[0]!;
        await c.query(
          `INSERT INTO memory_revisions (memory_id, revision, text, source, metadata, actor)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [row.id, row.revision, input.text, input.source, JSON.stringify(meta), "dedupe-upsert"],
        );

        return {
          memoryId: String(row.id),
          key: String(row.key),
          revision: Number(row.revision),
          deduped: false,
          sources,
        };
      },
      opts.client,
    );
  }
}

// ---- ConsolidationService (A5) ----------------------------------------------------------

export type SummaryKind = "session" | "profile" | "entity";

export interface SummaryRecord {
  id: string;
  tenantId: string;
  namespace: string;
  scope: string;
  kind: SummaryKind;
  targetId: string;
  text: string;
  sourceMemoryIds: string[];
  version: number;
  stale: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryFactInput {
  id: string;
  text: string;
  category: string | null;
  speaker: string | null;
  validFrom: string | null;
  createdAt: string;
}

export type SummarizerFn = (ctx: {
  kind: SummaryKind;
  namespace: string;
  targetId: string;
  facts: SummaryFactInput[];
  entityName?: string;
  entityType?: string;
  entityAliases?: string[];
}) => Promise<string> | string;

export interface ConsolidationServiceDeps {
  pool: pg.Pool;
  useRls?: boolean;
  summarizer?: SummarizerFn;
}

export interface BuildSessionSummaryInput {
  namespace: string;
  sessionId: string;
  scope?: string;
}

export interface BuildUserProfileInput {
  namespace: string;
  userId?: string;
  scope?: string;
}

export interface BuildEntityProfileInput {
  entityId: string;
  namespace?: string;
  scope?: string;
}

export interface InvalidateSummariesResult {
  invalidatedCount: number;
  summaryIds: string[];
  rebuiltSummaries?: SummaryRecord[];
}

export const listSummariesSchema = z
  .object({
    namespace: identifier.optional(),
    kind: z.enum(["session", "profile", "entity"]).optional(),
    targetId: z.string().trim().min(1).max(256).optional(),
    scope: z.string().trim().min(1).max(256).optional(),
    includeStale: z
      .preprocess((v) => (typeof v === "string" ? v === "true" || v === "1" : v), z.boolean())
      .default(true),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: z.string().uuid().optional(),
  })
  .strict();

type Row = Record<string, any>;

function toSummaryRecord(r: Row): SummaryRecord {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    namespace: String(r.namespace),
    scope: String(r.scope),
    kind: r.kind as SummaryKind,
    targetId: String(r.target_id),
    text: String(r.text),
    sourceMemoryIds: Array.isArray(r.source_memory_ids) ? r.source_memory_ids.map(String) : [],
    version: Number(r.version),
    stale: Boolean(r.stale),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function dedupeFactTexts(facts: SummaryFactInput[]): SummaryFactInput[] {
  const seen = new Set<string>();
  const out: SummaryFactInput[] = [];
  for (const f of facts) {
    const norm = normalizeTextForDedupe(f.text);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(f);
  }
  return out;
}

function defaultSynthesizeSummary(ctx: {
  kind: SummaryKind;
  namespace: string;
  targetId: string;
  facts: SummaryFactInput[];
  entityName?: string;
  entityType?: string;
  entityAliases?: string[];
}): string {
  const uniqueFacts = dedupeFactTexts(ctx.facts);
  if (ctx.kind === "session") {
    if (uniqueFacts.length === 0) {
      return `Session ${ctx.targetId}: no active facts recorded.`;
    }
    const lines = uniqueFacts.map((f) => `- ${f.text}`);
    return `Session ${ctx.targetId} summary (${uniqueFacts.length} facts):\n${lines.join("\n")}`;
  }

  if (ctx.kind === "profile") {
    if (uniqueFacts.length === 0) {
      return `User profile (${ctx.targetId}): no active facts recorded.`;
    }
    const byCategory = new Map<string, SummaryFactInput[]>();
    for (const f of uniqueFacts) {
      const cat = (f.category ?? "general").toLowerCase();
      byCategory.set(cat, [...(byCategory.get(cat) ?? []), f]);
    }
    const sections: string[] = [`User profile (${ctx.targetId}):`];
    for (const [cat, items] of byCategory) {
      sections.push(`[${cat}] ${items.map((i) => i.text).join("; ")}`);
    }
    return sections.join("\n");
  }

  // entity
  const headerName = ctx.entityName ?? ctx.targetId;
  const typeTag = ctx.entityType ? ` [${ctx.entityType}]` : "";
  const aliasTag = ctx.entityAliases && ctx.entityAliases.length > 0 ? ` (aliases: ${ctx.entityAliases.join(", ")})` : "";
  if (uniqueFacts.length === 0) {
    return `${headerName}${typeTag}${aliasTag}: no active facts recorded.`;
  }
  return `${headerName}${typeTag}${aliasTag}:\n${uniqueFacts.map((f) => `- ${f.text}`).join("\n")}`;
}

export class ConsolidationService {
  private readonly pool: pg.Pool;
  private readonly useRls: boolean;
  private readonly summarizer?: SummarizerFn;

  constructor(deps: ConsolidationServiceDeps) {
    this.pool = deps.pool;
    this.useRls = deps.useRls ?? true;
    this.summarizer = deps.summarizer;
  }

  private runTx<T>(
    tenantId: string,
    fn: (client: Queryable) => Promise<T>,
    externalClient?: Queryable,
  ): Promise<T> {
    if (externalClient) return fn(externalClient);
    if (this.useRls) return withTenantTx(this.pool, tenantId, fn);
    return withTx(this.pool, fn);
  }

  private async upsertSummary(
    c: Queryable,
    params: {
      tenantId: string;
      namespace: string;
      scope: string;
      kind: SummaryKind;
      targetId: string;
      text: string;
      sourceMemoryIds: string[];
    },
  ): Promise<SummaryRecord> {
    const { rows } = await c.query(
      `INSERT INTO summaries (tenant_id, namespace, scope, kind, target_id, text, source_memory_ids, version, stale)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[], 1, false)
       ON CONFLICT (tenant_id, namespace, kind, scope, target_id) DO UPDATE
         SET text = EXCLUDED.text,
             source_memory_ids = EXCLUDED.source_memory_ids,
             version = summaries.version + 1,
             stale = false,
             updated_at = now()
       RETURNING id, tenant_id, namespace, scope, kind, target_id, text, source_memory_ids, version, stale, created_at, updated_at`,
      [
        params.tenantId,
        params.namespace,
        params.scope,
        params.kind,
        params.targetId,
        params.text,
        params.sourceMemoryIds,
      ],
    );
    return toSummaryRecord(rows[0]!);
  }

  async buildSessionSummary(
    principal: Principal,
    input: BuildSessionSummaryInput,
    opts: { client?: Queryable } = {},
  ): Promise<SummaryRecord> {
    parseWith(identifier, input.namespace);
    const sessionId = parseWith(z.string().trim().min(1).max(256), input.sessionId);
    const scope = input.scope ?? `session:${sessionId}`;

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, text, category, speaker, valid_from, created_at
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
              AND COALESCE(trust_level, 'trusted') <> 'quarantined'
              AND (session_id = $3 OR metadata->>'sessionId' = $3)
            ORDER BY COALESCE(valid_from, created_at) ASC, created_at ASC`,
          [principal.tenantId, input.namespace, sessionId],
        );

        const facts: SummaryFactInput[] = rows.map((r) => ({
          id: String(r.id),
          text: String(r.text),
          category: (r.category as string | null) ?? null,
          speaker: (r.speaker as string | null) ?? null,
          validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
          createdAt: new Date(r.created_at).toISOString(),
        }));

        const ctx = {
          kind: "session" as const,
          namespace: input.namespace,
          targetId: sessionId,
          facts,
        };
        const text = this.summarizer ? await this.summarizer(ctx) : defaultSynthesizeSummary(ctx);
        const sourceMemoryIds = facts.map((f) => f.id);

        return this.upsertSummary(c, {
          tenantId: principal.tenantId,
          namespace: input.namespace,
          scope,
          kind: "session",
          targetId: sessionId,
          text,
          sourceMemoryIds,
        });
      },
      opts.client,
    );
  }

  async buildUserProfile(
    principal: Principal,
    input: BuildUserProfileInput,
    opts: { client?: Queryable } = {},
  ): Promise<SummaryRecord> {
    parseWith(identifier, input.namespace);
    const targetId = input.userId?.trim() || input.namespace;
    const scope = input.scope ?? (input.userId ? `user:${input.userId}` : "namespace");

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, text, category, speaker, valid_from, created_at
             FROM memories
            WHERE tenant_id = $1
              AND namespace = $2
              AND valid_to IS NULL
              AND (expires_at IS NULL OR expires_at > now())
              AND COALESCE(trust_level, 'trusted') <> 'quarantined'
              AND ($3::text IS NULL OR user_id = $3 OR metadata->>'userId' = $3 OR metadata->>'user_id' = $3)
            ORDER BY COALESCE(valid_from, created_at) ASC, created_at ASC`,
          [principal.tenantId, input.namespace, input.userId ?? null],
        );

        const facts: SummaryFactInput[] = rows.map((r) => ({
          id: String(r.id),
          text: String(r.text),
          category: (r.category as string | null) ?? null,
          speaker: (r.speaker as string | null) ?? null,
          validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
          createdAt: new Date(r.created_at).toISOString(),
        }));

        const ctx = {
          kind: "profile" as const,
          namespace: input.namespace,
          targetId,
          facts,
        };
        const text = this.summarizer ? await this.summarizer(ctx) : defaultSynthesizeSummary(ctx);
        const sourceMemoryIds = facts.map((f) => f.id);

        return this.upsertSummary(c, {
          tenantId: principal.tenantId,
          namespace: input.namespace,
          scope,
          kind: "profile",
          targetId,
          text,
          sourceMemoryIds,
        });
      },
      opts.client,
    );
  }

  async buildEntityProfile(
    principal: Principal,
    input: BuildEntityProfileInput,
    opts: { client?: Queryable } = {},
  ): Promise<SummaryRecord> {
    const entityId = parseWith(z.string().uuid(), input.entityId);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const entRes = await c.query(
          `SELECT id, namespace, type, canonical_name, aliases
             FROM entities
            WHERE id = $1 AND tenant_id = $2
              AND ($3::text IS NULL OR namespace = $3)`,
          [entityId, principal.tenantId, input.namespace ?? null],
        );
        if (!entRes.rows[0]) {
          throw new NotFoundError("entity not found");
        }
        const ent = entRes.rows[0];
        const namespace = String(ent.namespace);
        const scope = input.scope ?? `entity:${entityId}`;

        const memRes = await c.query(
          `SELECT m.id, m.text, m.category, m.speaker, m.valid_from, m.created_at
             FROM memory_entities me
             JOIN memories m ON m.id = me.memory_id
            WHERE me.entity_id = $1
              AND me.tenant_id = $2
              AND m.tenant_id = $2
              AND m.valid_to IS NULL
              AND (m.expires_at IS NULL OR m.expires_at > now())
              AND COALESCE(m.trust_level, 'trusted') <> 'quarantined'
            ORDER BY COALESCE(m.valid_from, m.created_at) ASC, m.created_at ASC`,
          [entityId, principal.tenantId],
        );

        const facts: SummaryFactInput[] = memRes.rows.map((r) => ({
          id: String(r.id),
          text: String(r.text),
          category: (r.category as string | null) ?? null,
          speaker: (r.speaker as string | null) ?? null,
          validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
          createdAt: new Date(r.created_at).toISOString(),
        }));

        const ctx = {
          kind: "entity" as const,
          namespace,
          targetId: entityId,
          facts,
          entityName: String(ent.canonical_name),
          entityType: String(ent.type),
          entityAliases: Array.isArray(ent.aliases) ? ent.aliases.map(String) : [],
        };
        const text = this.summarizer ? await this.summarizer(ctx) : defaultSynthesizeSummary(ctx);
        const sourceMemoryIds = facts.map((f) => f.id);

        await c.query(
          `UPDATE entities
              SET profile = $3, updated_at = now()
            WHERE id = $1 AND tenant_id = $2`,
          [entityId, principal.tenantId, text],
        );

        return this.upsertSummary(c, {
          tenantId: principal.tenantId,
          namespace,
          scope,
          kind: "entity",
          targetId: entityId,
          text,
          sourceMemoryIds,
        });
      },
      opts.client,
    );
  }

  /**
   * Mark citing summaries as stale and prune the deleted/edited memory IDs from `source_memory_ids`
   * so deleted or superseded facts never survive in consolidated summaries.
   * When `opts.rebuild` is true, immediately regenerates the affected summaries from live active memories.
   */
  async invalidateSummariesForMemories(
    principal: Principal,
    memoryIds: string[],
    opts: { rebuild?: boolean; client?: Queryable } = {},
  ): Promise<InvalidateSummariesResult> {
    if (memoryIds.length === 0) {
      return { invalidatedCount: 0, summaryIds: [] };
    }
    const validIds = parseWith(z.array(z.string().uuid()), memoryIds);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `UPDATE summaries
              SET stale = true,
                  source_memory_ids = ARRAY(
                    SELECT mid
                      FROM unnest(source_memory_ids) AS mid
                     WHERE NOT (mid = ANY($2::uuid[]))
                  ),
                  updated_at = now()
            WHERE tenant_id = $1
              AND source_memory_ids && $2::uuid[]
            RETURNING id, tenant_id, namespace, scope, kind, target_id, text, source_memory_ids, version, stale, created_at, updated_at`,
          [principal.tenantId, validIds],
        );

        const summaryIds = rows.map((r) => String(r.id));
        if (!opts.rebuild || rows.length === 0) {
          return { invalidatedCount: summaryIds.length, summaryIds };
        }

        const rebuiltSummaries: SummaryRecord[] = [];
        for (const r of rows) {
          const rebuilt = await this.rebuildOneSummaryRow(principal, toSummaryRecord(r), c);
          if (rebuilt) rebuiltSummaries.push(rebuilt);
        }

        return {
          invalidatedCount: summaryIds.length,
          summaryIds,
          rebuiltSummaries,
        };
      },
      opts.client,
    );
  }

  async rebuildStaleSummaries(
    principal: Principal,
    namespace?: string,
    opts: { client?: Queryable } = {},
  ): Promise<SummaryRecord[]> {
    if (namespace) parseWith(identifier, namespace);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, tenant_id, namespace, scope, kind, target_id, text, source_memory_ids, version, stale, created_at, updated_at
             FROM summaries
            WHERE tenant_id = $1
              AND stale = true
              AND ($2::text IS NULL OR namespace = $2)
            ORDER BY updated_at ASC`,
          [principal.tenantId, namespace ?? null],
        );

        const rebuilt: SummaryRecord[] = [];
        for (const r of rows) {
          const s = await this.rebuildOneSummaryRow(principal, toSummaryRecord(r), c);
          if (s) rebuilt.push(s);
        }
        return rebuilt;
      },
      opts.client,
    );
  }

  private async rebuildOneSummaryRow(
    principal: Principal,
    summary: SummaryRecord,
    c: Queryable,
  ): Promise<SummaryRecord | null> {
    if (summary.kind === "session") {
      return this.buildSessionSummary(
        principal,
        { namespace: summary.namespace, sessionId: summary.targetId, scope: summary.scope },
        { client: c },
      );
    }
    if (summary.kind === "profile") {
      const userId = summary.scope.startsWith("user:") ? summary.targetId : undefined;
      return this.buildUserProfile(
        principal,
        { namespace: summary.namespace, userId, scope: summary.scope },
        { client: c },
      );
    }
    // kind === 'entity'
    const exists = await c.query(`SELECT 1 FROM entities WHERE id = $1 AND tenant_id = $2`, [
      summary.targetId,
      principal.tenantId,
    ]);
    if (exists.rows.length === 0) {
      await c.query(`DELETE FROM summaries WHERE id = $1 AND tenant_id = $2`, [summary.id, principal.tenantId]);
      return null;
    }
    return this.buildEntityProfile(
      principal,
      { entityId: summary.targetId, namespace: summary.namespace, scope: summary.scope },
      { client: c },
    );
  }

  async listSummaries(
    principal: Principal,
    rawOpts: unknown = {},
    opts: { client?: Queryable } = {},
  ): Promise<{ items: SummaryRecord[]; nextCursor: string | null }> {
    const query = parseWith(listSummariesSchema, rawOpts);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const params: unknown[] = [principal.tenantId];
        const where: string[] = ["tenant_id = $1"];

        if (query.namespace) {
          params.push(query.namespace);
          where.push(`namespace = $${params.length}`);
        }
        if (query.kind) {
          params.push(query.kind);
          where.push(`kind = $${params.length}`);
        }
        if (query.targetId) {
          params.push(query.targetId);
          where.push(`target_id = $${params.length}`);
        }
        if (query.scope) {
          params.push(query.scope);
          where.push(`scope = $${params.length}`);
        }
        if (!query.includeStale) {
          where.push("stale = false");
        }
        if (query.after) {
          params.push(query.after);
          where.push(`id > $${params.length}::uuid`);
        }

        params.push(query.limit + 1);
        const { rows } = await c.query(
          `SELECT id, tenant_id, namespace, scope, kind, target_id, text, source_memory_ids, version, stale, created_at, updated_at
             FROM summaries
            WHERE ${where.join(" AND ")}
            ORDER BY id ASC
            LIMIT $${params.length}`,
          params,
        );

        const hasMore = rows.length > query.limit;
        const slice = hasMore ? rows.slice(0, query.limit) : rows;
        const items = slice.map(toSummaryRecord);
        const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
        return { items, nextCursor };
      },
      opts.client,
    );
  }
}
