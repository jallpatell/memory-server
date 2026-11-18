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

// Shapes are plain objects so the MCP server can reuse them as tool input schemas.
export const putShape = {
  namespace: identifier.describe("Who/what this memory belongs to, e.g. a user id or project. Searches are scoped to one namespace."),
  key: identifier.optional().describe("Stable id for this memory. Omit to create a new one with a generated id."),
  text: z.string().trim().min(1).max(LIMITS.text).describe("The fact to remember, written as a self-contained statement."),
  source: z.string().trim().min(1).max(LIMITS.source).describe("Provenance: where this came from (URL, conversation id, file:line ...)."),
  metadata: metadata.optional().describe("Optional structured tags."),
  expectedRevision: z.number().int().min(0).optional().describe("Omit/0 to create. To update, pass the revision you last read; a mismatch is rejected."),
  ttlSeconds: z.number().int().min(1).max(LIMITS.maxTtlSeconds).nullable().optional().describe("Auto-delete after this many seconds. null clears an existing expiry on update."),
};
export const putSchema = z.object(putShape).strict();
export type PutInput = z.infer<typeof putSchema>;

export const searchShape = {
  namespace: identifier.describe("Namespace to search in."),
  query: z.string().trim().min(1).max(LIMITS.query).describe("What you are trying to recall, in natural language."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max results (default 10)."),
  minSimilarity: z.number().min(0).max(1).optional().describe("Drop semantic matches below this cosine similarity (0..1)."),
};
export const searchSchema = z.object(searchShape).strict();
export type SearchInput = z.infer<typeof searchSchema>;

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
