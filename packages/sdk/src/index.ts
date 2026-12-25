/**
 * @memory/sdk: a small, dependency-free client for the memory server.
 *
 * Design goals
 *  - Safe retries: network errors, 408/429/5xx are retried with exponential backoff and
 *    full jitter. Writes carry an Idempotency-Key that stays the same across retries, so a
 *    retry after a lost response can never create a duplicate or double-bump a revision.
 *  - Typed errors: a stale write throws MemoryConflictError carrying the current revision.
 *  - Connection reuse comes from Node's built-in fetch (undici keep-alive); pass your own
 *    `fetch` to plug in a custom dispatcher, proxies or tracing.
 */

export type TrustLevel = "trusted" | "untrusted" | "quarantined";

export interface Memory {
  namespace: string;
  key: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  /** false while the background job has not embedded this memory yet (keyword search still works). */
  embedded: boolean;
  validFrom?: string | null;
  validTo?: string | null;
  ingestedAt?: string;
  supersedesId?: string | null;
  supersededById?: string | null;
  speaker?: string | null;
  category?: string | null;
  confidence?: number | null;
  trustLevel?: TrustLevel;
  quarantinedReason?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
}

export interface PutInput {
  namespace: string;
  /** Omit to create a new memory with a server-generated id. */
  key?: string;
  text: string;
  /** Provenance: where this fact came from (a URL, "chat:2026-12-11", "policies/cache.md:12" ...). */
  source: string;
  metadata?: Record<string, unknown>;
  /**
   * Omit (or 0) to create; throws MemoryConflictError if the key already exists.
   * Pass the revision you last read to update; throws MemoryConflictError if it has moved on.
   */
  expectedRevision?: number;
  /** Expire after N seconds. `null` on an update clears an existing expiry. */
  ttlSeconds?: number | null;
  /** Reuse the same key to make your own retries safe. Generated automatically when omitted. */
  idempotencyKey?: string;
  validFrom?: string;
  validTo?: string | null;
  supersedesKey?: string;
  speaker?: string;
  category?: string;
  confidence?: number;
  trustLevel?: TrustLevel;
  userId?: string;
  sessionId?: string;
  agentId?: string;
}

export interface PutResult {
  memory: Memory;
  created: boolean;
  /** true when the server recognised the Idempotency-Key and returned the earlier result. */
  replayed: boolean;
}

export interface SignalWeights {
  vector?: number;
  bm25?: number;
  entity?: number;
  recency?: number;
  temporal?: number;
}

export interface SearchFilters {
  category?: string;
  speaker?: string;
  trustLevel?: TrustLevel;
  userId?: string;
  sessionId?: string;
  agentId?: string;
  metadata?: Record<string, unknown>;
}

export interface RecentTurn {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
}

export interface SearchInput {
  namespace: string;
  query: string;
  /** 1..50, default 10 */
  limit?: number;
  /** 0..1. Drop vector matches whose cosine similarity is below this. */
  minSimilarity?: number;
  asOf?: string;
  timeRange?: { from?: string; to?: string };
  weights?: SignalWeights;
  tokenBudget?: number;
  assembleContext?: boolean;
  abstentionThreshold?: number;
  includeQuarantined?: boolean;
  explain?: boolean;
  filters?: SearchFilters;
  /** M2 (B2): apply cross-encoder reranking over top candidates. */
  rerank?: boolean;
  /** M2 (B3): recent conversation turns for pronoun/ellipsis query rewriting. */
  recentTurns?: RecentTurn[];
  /** M2 (B6): scope identifiers to enforce/filter against. */
  scopes?: string[];
  /** M2 (A4): entity UUIDs to boost or filter retrieval. */
  entityIds?: string[];
}

export interface SignalScores {
  vector: number;
  bm25: number;
  entity: number;
  recency: number;
  temporal: number;
}

export interface SearchHit {
  memory: Memory;
  /** 0..1, relative rank strength within this result set (not a probability). */
  score: number;
  /** Cosine similarity to the query, or null if this hit came only from keyword search. */
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
  signals?: SignalScores;
  explain?: Record<string, unknown>;
  rerankScore?: number | null;
}

export interface ContextItem {
  key: string;
  namespace: string;
  text: string;
  source: string;
  speaker?: string | null;
  category?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  createdAt: string;
  score: number;
  tokens: number;
  formatted: string;
}

export interface AssembledContext {
  text: string;
  tokensUsed: number;
  tokenBudget: number;
  dedupedCount: number;
  items: ContextItem[];
}

export interface SearchResult {
  hits: SearchHit[];
  /** true if the embedding provider was unavailable and only keyword search ran. */
  degraded: boolean;
  confidence?: number;
  abstained?: boolean;
  abstentionReason?: string;
  context?: AssembledContext;
  rewrittenQuery?: string;
  reranked?: boolean;
}

export interface IngestMessageInput {
  messageId: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp: string;
  source?: string;
  trustLevel?: TrustLevel;
  metadata?: Record<string, unknown>;
}

export interface IngestMessagesInput {
  namespace: string;
  sessionId: string;
  messages: IngestMessageInput[];
  extract?: boolean;
}

export interface IngestMessagesResult {
  batchId: string;
  accepted: number;
  deduped: number;
  status: "queued" | "processing" | "completed" | "partial_failed" | "failed";
}

export interface IngestBatch {
  id: string;
  namespace?: string;
  sessionId?: string;
  status: "queued" | "processing" | "completed" | "partial_failed" | "failed";
  messageCount: number;
  dedupedCount: number;
  extractedCount?: number;
  error?: string | null;
  createdAt: string;
  completedAt?: string | null;
}

export interface ForgetInput {
  namespace?: string;
  query?: string;
  key?: string;
  userId?: string;
  dryRun?: boolean;
}

export interface ForgetResult {
  deletedCount: number;
  keys: string[];
  derivedCleaned?: number;
  dryRun?: boolean;
  breakdown?: {
    memories: number;
    revisions: number;
    derivedArtifacts: number;
    idempotencyKeys: number;
    conversationMessages: number;
    jobs: number;
    cacheEntriesCleared: number;
  };
}

export interface ExportInput {
  namespace?: string;
  userId?: string;
  includeAudit?: boolean;
}

export interface AuditEvent {
  id: string;
  tenantId: string;
  keyId?: string | null;
  actor: string;
  action: string;
  resourceType: string;
  resourceRef: string;
  outcome: string;
  requestId?: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ExportResult {
  exportedAt: string;
  tenantId?: string;
  scope?: { namespace: string | null; userId: string | null };
  memories: Array<Record<string, unknown>>;
  revisions?: Array<Record<string, unknown>>;
  conversationMessages?: Array<Record<string, unknown>>;
  derivedArtifacts?: Array<Record<string, unknown>>;
  auditSummary?: {
    totalEvents: number;
    byAction: Record<string, number>;
    recentEvents: AuditEvent[];
  };
}

export interface AuditQueryInput {
  action?: string;
  from?: string;
  to?: string;
  limit?: number;
  after?: string | number;
}

export interface AuditPage {
  items: AuditEvent[];
  nextCursor: string | null;
}

export interface RotateKeyInput {
  keyId?: string;
  name?: string;
  expiresPreviousInSeconds?: number;
  newKeyExpiresInSeconds?: number;
}

export interface RotateKeyResult {
  key: string;
  keyId: string;
  keyPrefix?: string;
  keyVersion: number;
  rotatedFromId?: string | null;
  previousKeyExpiresAt?: string | null;
  scopes?: Array<"read" | "write">;
  createdAt?: string;
}

// ---- M2 Types (A4, B6, B7, D4, D7) -----------------------------------------------------

export interface Entity {
  id: string;
  tenantId?: string;
  namespace: string;
  type: string;
  canonicalName: string;
  aliases: string[];
  profile?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListEntitiesInput {
  namespace?: string;
  type?: string;
  q?: string;
  query?: string;
  limit?: number;
  after?: string;
}

export interface EntityListPage {
  items: Entity[];
  nextCursor: string | null;
}

export interface EntityDetail {
  entity: Entity;
  memories: Memory[];
  profile?: string | null;
  rollingProfile?: string | null;
}

export interface MergeEntitiesInput {
  sourceEntityId?: string;
  sourceEntityIds?: string[];
  reason?: string;
}

export interface MergeEntitiesResult {
  entity: Entity;
  mergedIds: string[];
  memoriesReassigned: number;
  mergeIds?: string[];
}

export interface SplitEntityInput {
  mergeId?: string;
  sourceEntityId?: string;
  newCanonicalName?: string;
  type?: string;
  newType?: string;
  aliases?: string[];
  memoryIds?: string[];
  profile?: string | null;
}

export interface SplitEntityResult {
  sourceEntity: Entity;
  newEntity: Entity;
  memoriesMoved: number;
  revertedMergeId?: string;
}

export interface WhyNotInput {
  namespace: string;
  query: string;
  memoryKey: string;
  limit?: number;
  asOf?: string;
  timeRange?: { from?: string; to?: string };
  weights?: SignalWeights;
  minSimilarity?: number;
  abstentionThreshold?: number;
  includeQuarantined?: boolean;
  filters?: SearchFilters;
}

export type WhyNotReason =
  | "retrieved"
  | "included"
  | "not_found"
  | "expired"
  | "quarantined"
  | "superseded"
  | "scope_denied"
  | "below_min_similarity"
  | "below_abstention"
  | "out_of_top_k";

export interface WhyNotResult {
  found: boolean;
  retrieved: boolean;
  included?: boolean;
  reason: WhyNotReason | (string & {});
  reasons?: string[];
  rank?: number | null;
  score?: number | null;
  similarity?: number | null;
  signals?: Partial<SignalScores> | null;
  details?: string | Record<string, unknown>;
}

export type ScopeType = "user" | "session" | "agent" | "org" | "shared";
export type ScopePermission = "read" | "write" | "admin";

export interface ScopeGrant {
  id: string;
  tenantId?: string;
  subjectType: string;
  subjectId: string;
  scopeType: ScopeType;
  scopeId: string;
  permission: ScopePermission;
  grantedBy?: string;
  createdAt: string;
}

export interface GrantScopeInput {
  subjectType: string;
  subjectId: string;
  scopeType: ScopeType;
  scopeId: string;
  permission: ScopePermission;
  grantedBy?: string;
}

export interface ListScopeGrantsInput {
  subjectType?: string;
  subjectId?: string;
  scopeType?: ScopeType;
  scopeId?: string;
  permission?: ScopePermission;
}

export type PiiPolicy = "allow" | "redact" | "tokenize";

export interface TenantQuota {
  tenantId?: string;
  planName: string;
  maxMemories: number;
  maxMonthlyTokens: number;
  maxQps: number;
  llmSpendCapMicros: number;
  piiPolicy: PiiPolicy;
  updatedAt?: string;
}

export interface UpdateQuotaInput {
  planName?: string;
  maxMemories?: number;
  maxMonthlyTokens?: number;
  maxQps?: number;
  llmSpendCapMicros?: number;
  piiPolicy?: PiiPolicy;
}

export interface Webhook {
  id: string;
  tenantId?: string;
  url: string;
  events: string[];
  enabled: boolean;
  secret?: string;
  secretPrefix?: string;
  createdAt: string;
}

export interface CreateWebhookInput {
  url: string;
  events: string[];
  secret?: string;
  enabled?: boolean;
}

export type ImportFormat = "auto" | "jsonl" | "mem0" | "zep" | "json";

export interface ImportMemoriesInput {
  namespace?: string;
  format?: ImportFormat;
  jsonl?: string;
  records?: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  results?: Array<Record<string, unknown>>;
  facts?: Array<Record<string, unknown>>;
  episodes?: Array<Record<string, unknown>>;
  messages?: Array<Record<string, unknown>>;
  /** Convenience input: string maps to `jsonl`, array maps to `records`/`memories`/`facts`. */
  data?: string | Array<Record<string, unknown>>;
  dryRun?: boolean;
  continueOnError?: boolean;
}

export interface ImportMemoriesResult {
  format?: string;
  total?: number;
  imported: number;
  created?: number;
  updated?: number;
  deduped: number;
  skipped?: number;
  failed?: number;
  errors?: Array<{ index: number; message: string }>;
  keys?: string[];
}

export interface Revision {
  revision: number;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export interface ListPage {
  items: Memory[];
  nextCursor: string | null;
}

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Per-attempt timeout. Default 10s. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 3. */
  maxRetries?: number;
  /** Base for exponential backoff. Default 200ms; capped at 5s. */
  retryBaseMs?: number;
  fetch?: typeof fetch;
}

export class MemoryApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "MemoryApiError";
  }
}

export class MemoryConflictError extends MemoryApiError {
  readonly currentRevision: number | null;
  constructor(message: string, details: Record<string, unknown> | undefined, requestId?: string) {
    super(409, "revision_conflict", message, details, requestId);
    this.name = "MemoryConflictError";
    const r = details?.["currentRevision"];
    this.currentRevision = typeof r === "number" ? r : null;
  }
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

interface RawResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export class MemoryClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ClientOptions) {
    if (!opts.apiKey) throw new Error("apiKey is required");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 200;
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args));
  }

  /** The URL to give MCP clients (Claude Code, Cursor, MCP Inspector ...). */
  get mcpUrl(): string {
    return `${this.baseUrl}/mcp`;
  }

  async put(input: PutInput, opts: { signal?: AbortSignal } = {}): Promise<PutResult> {
    const { idempotencyKey, ...body } = input;
    const res = await this.request<{ memory: Memory }>("POST", "/v1/memories", {
      body,
      headers: { "idempotency-key": idempotencyKey ?? crypto.randomUUID() },
      signal: opts.signal,
    });
    return {
      memory: res.data.memory,
      created: res.status === 201,
      replayed: res.headers.get("idempotent-replay") === "true",
    };
  }

  async get(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<Memory | null> {
    try {
      const res = await this.request<{ memory: Memory }>("GET", `/v1/memories/${enc(namespace)}/${enc(key)}`, opts);
      return res.data.memory;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return null;
      throw err;
    }
  }

  async list(namespace: string, opts: { limit?: number; after?: string; signal?: AbortSignal } = {}): Promise<ListPage> {
    const res = await this.request<ListPage>("GET", "/v1/memories", {
      query: { namespace, limit: opts.limit, after: opts.after },
      signal: opts.signal,
    });
    return res.data;
  }

  /** Iterate every memory in a namespace, page by page. */
  async *iterate(namespace: string, opts: { pageSize?: number; signal?: AbortSignal } = {}): AsyncGenerator<Memory> {
    let after: string | undefined;
    for (;;) {
      const page = await this.list(namespace, { limit: opts.pageSize, after, signal: opts.signal });
      yield* page.items;
      if (!page.nextCursor) return;
      after = page.nextCursor;
    }
  }

  async history(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<Revision[]> {
    const res = await this.request<{ revisions: Revision[] }>(
      "GET",
      `/v1/memories/${enc(namespace)}/${enc(key)}/history`,
      opts,
    );
    return res.data.revisions;
  }

  /** Returns true if something was deleted. Deletion is permanent and includes revision history. */
  async delete(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    try {
      await this.request("DELETE", `/v1/memories/${enc(namespace)}/${enc(key)}`, opts);
      return true;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return false;
      throw err;
    }
  }

  /** "Forget everything about this user": removes every memory (and history) in the namespace. */
  async deleteNamespace(namespace: string, opts: { signal?: AbortSignal } = {}): Promise<number> {
    const res = await this.request<{ deleted: number }>("DELETE", `/v1/namespaces/${enc(namespace)}`, opts);
    return res.data.deleted;
  }

  async search(input: SearchInput, opts: { signal?: AbortSignal } = {}): Promise<SearchResult> {
    const res = await this.request<SearchResult>("POST", "/v1/search", { body: input, signal: opts.signal });
    return res.data;
  }

  async assembleContext(input: SearchInput, opts: { signal?: AbortSignal } = {}): Promise<SearchResult> {
    const res = await this.request<SearchResult>("POST", "/v1/context", { body: input, signal: opts.signal });
    return res.data;
  }

  async ingestMessages(input: IngestMessagesInput, opts: { signal?: AbortSignal } = {}): Promise<IngestMessagesResult> {
    const res = await this.request<IngestMessagesResult>("POST", "/v1/conversations/messages", {
      body: input,
      signal: opts.signal,
    });
    return res.data;
  }

  async getIngestBatch(batchId: string, opts: { signal?: AbortSignal } = {}): Promise<IngestBatch> {
    const res = await this.request<{ batch: IngestBatch }>("GET", `/v1/ingest/batches/${enc(batchId)}`, opts);
    return res.data.batch;
  }

  async forget(input: ForgetInput, opts: { signal?: AbortSignal } = {}): Promise<ForgetResult> {
    const res = await this.request<ForgetResult>("POST", "/v1/forget", { body: input, signal: opts.signal });
    return res.data;
  }

  async exportData(input: ExportInput = {}, opts: { signal?: AbortSignal } = {}): Promise<ExportResult> {
    const res = await this.request<ExportResult>("GET", "/v1/export", {
      query: { namespace: input.namespace, userId: input.userId, includeAudit: input.includeAudit },
      signal: opts.signal,
    });
    return res.data;
  }

  async queryAudit(input: AuditQueryInput = {}, opts: { signal?: AbortSignal } = {}): Promise<AuditPage> {
    const res = await this.request<AuditPage>("GET", "/v1/audit", {
      query: {
        action: input.action,
        from: input.from,
        to: input.to,
        limit: input.limit,
        after: input.after,
      },
      signal: opts.signal,
    });
    return res.data;
  }

  async rotateKey(input: RotateKeyInput = {}, opts: { signal?: AbortSignal } = {}): Promise<RotateKeyResult> {
    const res = await this.request<RotateKeyResult>("POST", "/v1/keys/rotate", {
      body: input,
      signal: opts.signal,
    });
    return res.data;
  }

  // ---- M2 Entities (A4) ----------------------------------------------------------------

  async listEntities(input: ListEntitiesInput = {}, opts: { signal?: AbortSignal } = {}): Promise<EntityListPage> {
    const res = await this.request<{ items?: Entity[]; entities?: Entity[]; nextCursor?: string | null }>(
      "GET",
      "/v1/entities",
      {
        query: {
          namespace: input.namespace,
          type: input.type,
          q: input.q ?? input.query,
          limit: input.limit,
          after: input.after,
        },
        signal: opts.signal,
      },
    );
    return {
      items: res.data.items ?? res.data.entities ?? [],
      nextCursor: res.data.nextCursor ?? null,
    };
  }

  async getEntity(
    entityId: string,
    opts: { includeQuarantined?: boolean; limit?: number; signal?: AbortSignal } = {},
  ): Promise<EntityDetail | null> {
    try {
      const res = await this.request<Partial<EntityDetail> & { entity?: Entity }>(
        "GET",
        `/v1/entities/${enc(entityId)}`,
        {
          query: { includeQuarantined: opts.includeQuarantined, limit: opts.limit },
          signal: opts.signal,
        },
      );
      const entity = res.data.entity ?? (res.data as unknown as Entity);
      const profile = res.data.profile ?? res.data.rollingProfile ?? entity?.profile ?? null;
      return {
        entity,
        memories: res.data.memories ?? [],
        profile,
        rollingProfile: res.data.rollingProfile ?? profile,
      };
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return null;
      throw err;
    }
  }

  async mergeEntities(
    targetEntityId: string,
    input: MergeEntitiesInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<MergeEntitiesResult> {
    const body: Record<string, unknown> = {};
    if (input.sourceEntityId !== undefined) body["sourceEntityId"] = input.sourceEntityId;
    if (input.sourceEntityIds !== undefined) body["sourceEntityIds"] = input.sourceEntityIds;
    if (input.reason !== undefined) body["reason"] = input.reason;

    const res = await this.request<{
      entity?: Entity;
      target?: Entity;
      mergedIds?: string[];
      mergedSourceIds?: string[];
      memoriesReassigned?: number;
      movedLinksCount?: number;
      mergeIds?: string[];
    }>("POST", `/v1/entities/${enc(targetEntityId)}/merge`, {
      body,
      signal: opts.signal,
    });
    return {
      entity: (res.data.entity ?? res.data.target)!,
      mergedIds: res.data.mergedIds ?? res.data.mergedSourceIds ?? [],
      memoriesReassigned: res.data.memoriesReassigned ?? res.data.movedLinksCount ?? 0,
      mergeIds: res.data.mergeIds,
    };
  }

  async splitEntity(
    entityId: string,
    input: SplitEntityInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<SplitEntityResult> {
    const body: Record<string, unknown> = {};
    if (input.mergeId !== undefined) body["mergeId"] = input.mergeId;
    if (input.sourceEntityId !== undefined) body["sourceEntityId"] = input.sourceEntityId;
    if (input.newCanonicalName !== undefined) body["newCanonicalName"] = input.newCanonicalName;
    const entityType = input.type ?? input.newType;
    if (entityType !== undefined) body["type"] = entityType;
    if (input.aliases !== undefined) body["aliases"] = input.aliases;
    if (input.memoryIds !== undefined) body["memoryIds"] = input.memoryIds;
    if (input.profile !== undefined) body["profile"] = input.profile;

    const res = await this.request<{
      sourceEntity?: Entity;
      target?: Entity;
      newEntity?: Entity;
      splitEntity?: Entity;
      memoriesMoved?: number;
      movedLinksCount?: number;
      revertedMergeId?: string;
    }>("POST", `/v1/entities/${enc(entityId)}/split`, {
      body,
      signal: opts.signal,
    });
    return {
      sourceEntity: (res.data.sourceEntity ?? res.data.target)!,
      newEntity: (res.data.newEntity ?? res.data.splitEntity)!,
      memoriesMoved: res.data.memoriesMoved ?? res.data.movedLinksCount ?? 0,
      revertedMergeId: res.data.revertedMergeId,
    };
  }

  // ---- M2 Explain & Scopes (B6, B7) ----------------------------------------------------

  async whyNot(input: WhyNotInput, opts: { signal?: AbortSignal } = {}): Promise<WhyNotResult> {
    const res = await this.request<WhyNotResult>("POST", "/v1/search/why-not", {
      body: input,
      signal: opts.signal,
    });
    return {
      ...res.data,
      retrieved: res.data.retrieved ?? res.data.included ?? false,
    };
  }

  async grantScope(input: GrantScopeInput, opts: { signal?: AbortSignal } = {}): Promise<ScopeGrant> {
    const res = await this.request<{ grant?: ScopeGrant } | ScopeGrant>("POST", "/v1/scopes/grants", {
      body: input,
      signal: opts.signal,
    });
    return "grant" in res.data && res.data.grant ? res.data.grant : (res.data as ScopeGrant);
  }

  async listScopeGrants(input: ListScopeGrantsInput = {}, opts: { signal?: AbortSignal } = {}): Promise<ScopeGrant[]> {
    const res = await this.request<{ items?: ScopeGrant[]; grants?: ScopeGrant[] } | ScopeGrant[]>(
      "GET",
      "/v1/scopes/grants",
      {
        query: {
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          permission: input.permission,
        },
        signal: opts.signal,
      },
    );
    if (Array.isArray(res.data)) return res.data;
    return res.data.items ?? res.data.grants ?? [];
  }

  async revokeScopeGrant(grantId: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    try {
      await this.request("DELETE", `/v1/scopes/grants/${enc(grantId)}`, { signal: opts.signal });
      return true;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return false;
      throw err;
    }
  }

  // ---- M2 Quotas, Webhooks & Import (D4, D7) -------------------------------------------

  async getQuota(opts: { signal?: AbortSignal } = {}): Promise<TenantQuota> {
    const res = await this.request<{ quota?: TenantQuota } | TenantQuota>("GET", "/v1/quotas", {
      signal: opts.signal,
    });
    return "quota" in res.data && res.data.quota ? res.data.quota : (res.data as TenantQuota);
  }

  async updateQuota(input: UpdateQuotaInput, opts: { signal?: AbortSignal } = {}): Promise<TenantQuota> {
    const res = await this.request<{ quota?: TenantQuota } | TenantQuota>("PUT", "/v1/quotas", {
      body: input,
      signal: opts.signal,
    });
    return "quota" in res.data && res.data.quota ? res.data.quota : (res.data as TenantQuota);
  }

  async createWebhook(input: CreateWebhookInput, opts: { signal?: AbortSignal } = {}): Promise<Webhook> {
    const res = await this.request<({ webhook?: Webhook; secret?: string } & Partial<Webhook>)>(
      "POST",
      "/v1/webhooks",
      {
        body: input,
        signal: opts.signal,
      },
    );
    const webhook = res.data.webhook ? res.data.webhook : (res.data as Webhook);
    return res.data.secret ? { ...webhook, secret: res.data.secret } : webhook;
  }

  async listWebhooks(opts: { signal?: AbortSignal } = {}): Promise<Webhook[]> {
    const res = await this.request<{ items?: Webhook[]; webhooks?: Webhook[] } | Webhook[]>(
      "GET",
      "/v1/webhooks",
      { signal: opts.signal },
    );
    if (Array.isArray(res.data)) return res.data;
    return res.data.items ?? res.data.webhooks ?? [];
  }

  async deleteWebhook(webhookId: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    try {
      await this.request("DELETE", `/v1/webhooks/${enc(webhookId)}`, { signal: opts.signal });
      return true;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return false;
      throw err;
    }
  }

  async importMemories(input: ImportMemoriesInput, opts: { signal?: AbortSignal } = {}): Promise<ImportMemoriesResult> {
    const format = input.format === "json" ? "auto" : (input.format ?? "auto");
    const body: Record<string, unknown> = { format };
    if (input.namespace !== undefined) body["namespace"] = input.namespace;
    if (input.dryRun !== undefined) body["dryRun"] = input.dryRun;
    if (input.continueOnError !== undefined) body["continueOnError"] = input.continueOnError;
    if (input.jsonl !== undefined) body["jsonl"] = input.jsonl;
    if (input.records !== undefined) body["records"] = input.records;
    if (input.memories !== undefined) body["memories"] = input.memories;
    if (input.results !== undefined) body["results"] = input.results;
    if (input.facts !== undefined) body["facts"] = input.facts;
    if (input.episodes !== undefined) body["episodes"] = input.episodes;
    if (input.messages !== undefined) body["messages"] = input.messages;
    if (input.data !== undefined) {
      if (typeof input.data === "string") {
        body["jsonl"] = input.data;
      } else if (format === "mem0") {
        body["memories"] = input.data;
      } else if (format === "zep") {
        body["facts"] = input.data;
      } else {
        body["records"] = input.data;
      }
    }

    const res = await this.request<ImportMemoriesResult>("POST", "/v1/import", {
      body,
      signal: opts.signal,
    });
    return {
      ...res.data,
      deduped: res.data.deduped ?? res.data.updated ?? 0,
    };
  }

  // ---- transport -----------------------------------------------------------------------

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<RawResponse<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "application/json",
      "user-agent": "memory-sdk-ts/0.1",
      ...opts.headers,
    };
    let payload: string | undefined;
    if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let retryAfterMs: number | undefined;
      try {
        const res = await this.fetchImpl(url, { method, headers, body: payload, signal });
        const text = await res.text();
        const parsed = text ? safeJson(text) : undefined;
        if (res.ok) return { status: res.status, headers: res.headers, data: parsed as T };

        const err = toApiError(res, parsed);
        if (!RETRYABLE_STATUS.has(res.status)) throw err;
        lastError = err;
        retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      } catch (err) {
        if (err instanceof MemoryApiError) {
          if (!RETRYABLE_STATUS.has(err.status)) throw err;
          lastError = err;
        } else if (opts.signal?.aborted) {
          throw err; // the caller cancelled: never retry
        } else {
          lastError = err; // network error or per-attempt timeout
        }
      }
      if (attempt === this.maxRetries) break;
      await sleep(retryAfterMs ?? backoff(attempt, this.retryBaseMs), opts.signal);
    }
    throw lastError;
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toApiError(res: Response, body: unknown): MemoryApiError {
  const e = (body as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | undefined)?.error;
  const requestId = res.headers.get("x-request-id") ?? undefined;
  const message = e?.message ?? `HTTP ${res.status}`;
  if (res.status === 409 && e?.code === "revision_conflict") {
    return new MemoryConflictError(message, e.details, requestId);
  }
  return new MemoryApiError(res.status, e?.code ?? "http_error", message, e?.details, requestId);
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
  return undefined;
}

/** Exponential backoff with full jitter: random(0, min(cap, base * 2^attempt)). */
function backoff(attempt: number, base: number): number {
  return Math.random() * Math.min(5_000, base * 2 ** attempt);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
