import { z } from "zod";
import { ValidationError } from "./errors.js";

export const LIMITS = {
  text: 8_000,
  source: 512,
  metadataBytes: 8_192,
  query: 1_000,
  maxTtlSeconds: 10 * 365 * 24 * 3600,
} as const;

/** Namespaces and keys: bounded, URL-safe, no slashes, so they work in paths and logs. */
export const identifier = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/, "1-128 chars: letters, digits and . _ : @ - (must start with a letter or digit)");

const metadata = z
  .record(z.string(), z.unknown())
  .refine((m) => Buffer.byteLength(JSON.stringify(m)) <= LIMITS.metadataBytes, `metadata must be at most ${LIMITS.metadataBytes} bytes`);

export const isoTimestamp = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

export const trustLevelSchema = z.enum(["trusted", "untrusted", "quarantined"]);
export type TrustLevel = z.infer<typeof trustLevelSchema>;

export const signalWeightsSchema = z
  .object({
    vector: z.number().min(0).max(10).optional(),
    bm25: z.number().min(0).max(10).optional(),
    entity: z.number().min(0).max(10).optional(),
    recency: z.number().min(0).max(10).optional(),
    temporal: z.number().min(0).max(10).optional(),
  })
  .strict();
export type SignalWeightsInput = z.infer<typeof signalWeightsSchema>;

export const timeRangeSchema = z
  .object({
    from: isoTimestamp.optional(),
    to: isoTimestamp.optional(),
  })
  .strict();

export const searchFiltersSchema = z
  .object({
    category: z.string().trim().min(1).max(128).optional(),
    speaker: z.string().trim().min(1).max(128).optional(),
    trustLevel: trustLevelSchema.optional(),
    userId: identifier.optional(),
    sessionId: identifier.optional(),
    agentId: identifier.optional(),
    metadata: metadata.optional(),
  })
  .strict();
export type SearchFiltersInput = z.infer<typeof searchFiltersSchema>;

// Shapes are plain objects so the MCP server can reuse them as tool input schemas.
export const putShape = {
  namespace: identifier.describe("Who/what this memory belongs to, e.g. a user id or project. Searches are scoped to one namespace."),
  key: identifier.optional().describe("Stable id for this memory. Omit to create a new one with a generated id."),
  text: z.string().trim().min(1).max(LIMITS.text).describe("The fact to remember, written as a self-contained statement."),
  source: z.string().trim().min(1).max(LIMITS.source).describe("Provenance: where this came from (URL, conversation id, file:line ...)."),
  metadata: metadata.optional().describe("Optional structured tags."),
  expectedRevision: z.number().int().min(0).optional().describe("Omit/0 to create. To update, pass the revision you last read; a mismatch is rejected."),
  ttlSeconds: z.number().int().min(1).max(LIMITS.maxTtlSeconds).nullable().optional().describe("Auto-delete after this many seconds. null clears an existing expiry on update."),
  validFrom: isoTimestamp.optional().describe("When this fact became true (ISO-8601 timestamp)."),
  validTo: isoTimestamp.nullable().optional().describe("When this fact stopped being true (ISO-8601 timestamp, or null while active)."),
  supersedesKey: identifier.optional().describe("Key of an existing memory in this namespace that this fact supersedes."),
  speaker: z.string().trim().min(1).max(128).optional().describe("Who stated this fact (e.g. user, assistant)."),
  category: z.string().trim().min(1).max(128).optional().describe("Fact category (e.g. preference, profile, decision)."),
  confidence: z.number().min(0).max(1).optional().describe("Extraction confidence in 0..1."),
  trustLevel: trustLevelSchema.optional().describe("Provenance trust classification: trusted, untrusted, or quarantined."),
  userId: identifier.optional().describe("Optional user scope identifier."),
  sessionId: identifier.optional().describe("Optional session scope identifier."),
  agentId: identifier.optional().describe("Optional agent scope identifier."),
};
export const putSchema = z.object(putShape).strict();
export type PutInput = z.infer<typeof putSchema>;

export const searchShape = {
  namespace: identifier.describe("Namespace to search in."),
  query: z.string().trim().min(1).max(LIMITS.query).describe("What you are trying to recall, in natural language."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max results (default 10)."),
  minSimilarity: z.number().min(0).max(1).optional().describe("Drop semantic matches below this cosine similarity (0..1)."),
  asOf: isoTimestamp.optional().describe("Point-in-time bitemporal query timestamp (ISO-8601)."),
  timeRange: timeRangeSchema.optional().describe("Filter memories overlapping this event-time range."),
  weights: signalWeightsSchema.optional().describe("Optional per-signal fusion weights (vector, bm25, entity, recency, temporal)."),
  tokenBudget: z.number().int().min(1).max(128_000).optional().describe("Maximum token budget for assembled context."),
  assembleContext: z.boolean().optional().describe("When true, assemble chronological token-budgeted context with provenance and validity dates."),
  abstentionThreshold: z.number().min(0).max(1).optional().describe("Calibrated confidence threshold (0..1) below which retrieval abstains."),
  includeQuarantined: z.boolean().optional().describe("Include quarantined untrusted memories (default false)."),
  explain: z.boolean().optional().describe("Return per-signal score breakdowns and calibration diagnostics."),
  filters: searchFiltersSchema.optional().describe("Structured filters on category, speaker, trustLevel, scopes, or metadata."),
  rerank: z.boolean().optional().describe("Apply cross-encoder reranking over top candidates."),
  recentTurns: z
    .array(
      z
        .object({
          role: z.enum(["user", "assistant", "system", "tool"]),
          content: z.string().trim().min(1).max(LIMITS.text),
          timestamp: isoTimestamp.optional(),
        })
        .strict(),
    )
    .max(20)
    .optional()
    .describe("Recent conversation turns for pronoun/ellipsis query rewriting."),
  scopes: z.array(z.string().trim().min(1).max(256)).max(32).optional().describe("Optional scope identifiers to filter against."),
  entityIds: z.array(z.string().uuid()).max(32).optional().describe("Optional entity UUIDs to boost or filter retrieval."),
  enableMultiHop: z.boolean().optional().describe("Enable bounded multi-hop query decomposition and execution."),
};
export const searchSchema = z.object(searchShape).strict();
export type SearchInput = z.infer<typeof searchSchema>;

export const contextShape = {
  ...searchShape,
  tokenBudget: z.number().int().min(1).max(128_000).default(4_000).describe("Maximum token budget for assembled context (default 4000)."),
  assembleContext: z.boolean().default(true).describe("Assemble chronological context (default true)."),
};
export const contextSchema = z.object(contextShape).strict();
export type ContextInput = z.infer<typeof contextSchema>;

export const ingestMessageSchema = z
  .object({
    messageId: identifier,
    role: z.enum(["user", "assistant", "system", "tool"]),
    content: z.string().trim().min(1).max(LIMITS.text),
    timestamp: isoTimestamp,
    source: z.string().trim().min(1).max(LIMITS.source).optional(),
    trustLevel: trustLevelSchema.optional(),
    metadata: metadata.optional(),
  })
  .strict();

export const ingestShape = {
  namespace: identifier.describe("Target namespace for extracted memories."),
  sessionId: identifier.describe("Conversation session identifier."),
  messages: z.array(ingestMessageSchema).min(1).max(100).describe("Ordered batch of conversation messages."),
  extract: z.boolean().optional().describe("Run async LLM fact extraction on this batch (default true)."),
};
export const ingestSchema = z.object(ingestShape).strict();
export type IngestInput = z.infer<typeof ingestSchema>;

export const forgetShape = {
  namespace: identifier.describe("Namespace to forget from."),
  query: z.string().trim().min(1).max(LIMITS.query).optional().describe("Natural-language description of facts to forget."),
  key: identifier.optional().describe("Specific memory key to forget."),
  userId: identifier.optional().describe("Optional user scope to forget."),
  dryRun: z.boolean().optional().describe("Preview matching keys without deleting."),
};
export const forgetSchema = z.object(forgetShape).strict();
export type ForgetInput = z.infer<typeof forgetSchema>;

export const exportShape = {
  namespace: identifier.optional().describe("Limit export to a single namespace."),
  userId: identifier.optional().describe("Limit export to a specific userId."),
  includeAudit: z.coerce.boolean().optional().describe("Include non-PII audit summary in export."),
};
export const exportSchema = z.object(exportShape).strict();
export type ExportInput = z.infer<typeof exportSchema>;

export const auditShape = {
  action: z.string().trim().min(1).max(128).optional(),
  from: isoTimestamp.optional(),
  to: isoTimestamp.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.coerce.number().int().min(0).optional(),
};
export const auditSchema = z.object(auditShape).strict();
export type AuditQueryInput = z.infer<typeof auditSchema>;

export const rotateKeyShape = {
  keyId: z.string().uuid().optional(),
  expiresPreviousInSeconds: z.number().int().min(0).max(30 * 24 * 3600).optional(),
};
export const rotateKeySchema = z.object(rotateKeyShape).strict();
export type RotateKeyInput = z.infer<typeof rotateKeySchema>;

export const refShape = {
  namespace: identifier,
  key: identifier,
};
export const refSchema = z.object(refShape);

export const listShape = {
  namespace: identifier,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: identifier.optional().describe("Cursor: the nextCursor from the previous page."),
};
export const listSchema = z.object(listShape);

export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/, "Idempotency-Key must be 8-128 chars of [A-Za-z0-9._:-]");

/** Parse untrusted input at a boundary; throws ValidationError (HTTP 400 / MCP isError). */
export function parseWith<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
  const first = issues[0];
  throw new ValidationError(first ? `${first.path || "body"}: ${first.message}` : "invalid request", { issues });
}
