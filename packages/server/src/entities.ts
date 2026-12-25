import type pg from "pg";
import { z } from "zod";
import type { Principal } from "./auth.js";
import { withTx, type Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import { NotFoundError, ValidationError } from "./errors.js";
import { withTenantTx } from "./rls.js";
import { identifier, parseWith } from "./schemas.js";

export type EntityType = "person" | "organization" | "place" | "project" | "other";

export interface ExistingEntityHint {
  id?: string;
  type: EntityType | string;
  canonicalName: string;
  aliases?: string[];
}

export interface ExtractedEntity {
  canonicalName: string;
  type: EntityType;
  aliases: string[];
  role: string;
  confidence: number;
  resolvedEntityId?: string;
  matchedAlias?: string;
}

export interface EntityRecord {
  id: string;
  tenantId: string;
  namespace: string;
  type: EntityType | string;
  canonicalName: string;
  aliases: string[];
  profile: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface EntityLinkedMemory {
  id: string;
  namespace: string;
  key: string;
  text: string;
  source: string;
  role: string;
  confidence: number;
  validFrom: string | null;
  validTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EntityDetail {
  entity: EntityRecord;
  memories: EntityLinkedMemory[];
  rollingProfile: string | null;
}

export interface UpsertEntityItem {
  canonicalName: string;
  type?: EntityType | string;
  aliases?: string[];
  role?: string;
  confidence?: number;
  profile?: string | null;
}

export interface UpsertAndLinkInput {
  namespace: string;
  memoryId: string;
  text?: string;
  entities?: UpsertEntityItem[];
}

export interface UpsertAndLinkResult {
  entities: EntityRecord[];
  linkedCount: number;
}

export interface ListEntitiesResult {
  items: EntityRecord[];
  nextCursor: string | null;
}

export interface MergeEntitiesResult {
  target: EntityRecord;
  mergedSourceIds: string[];
  mergeIds: string[];
  movedLinksCount: number;
}

export interface SplitEntityResult {
  target: EntityRecord;
  splitEntity: EntityRecord;
  revertedMergeId?: string;
  movedLinksCount: number;
}

export interface ResolvedQueryEntities {
  entityIds: string[];
  entities: Array<{
    id: string;
    canonicalName: string;
    type: string;
    aliases: string[];
    matchedBy: string;
  }>;
  memoryIds: string[];
}

export interface EntityServiceDeps {
  pool: pg.Pool;
  embedder?: Embedder;
  useRls?: boolean;
}

// ---- Validation Schemas -----------------------------------------------------------------

export const listEntitiesSchema = z
  .object({
    namespace: identifier.optional(),
    type: z.string().trim().min(1).max(64).optional(),
    q: z.string().trim().min(1).max(256).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: z.string().uuid().optional(),
  })
  .strict();

export const getEntityQuerySchema = z
  .object({
    includeQuarantined: z
      .preprocess((v) => (typeof v === "string" ? v === "true" || v === "1" : v), z.boolean())
      .default(false),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();

export const mergeEntitiesSchema = z
  .object({
    sourceEntityId: z.string().uuid().optional(),
    sourceEntityIds: z.array(z.string().uuid()).min(1).max(50).optional(),
    reason: z.string().trim().min(1).max(512).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.sourceEntityId || (v.sourceEntityIds && v.sourceEntityIds.length > 0)), {
    message: "sourceEntityId or sourceEntityIds is required",
  });

export const splitEntitySchema = z
  .object({
    mergeId: z.string().uuid().optional(),
    sourceEntityId: z.string().uuid().optional(),
    newCanonicalName: z.string().trim().min(1).max(256).optional(),
    type: z.string().trim().min(1).max(64).optional(),
    aliases: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
    memoryIds: z.array(z.string().uuid()).max(500).optional(),
    profile: z.string().trim().max(8000).nullable().optional(),
  })
  .strict()
  .refine(
    (v) => Boolean(v.mergeId || v.sourceEntityId || v.newCanonicalName),
    { message: "provide mergeId/sourceEntityId (undo merge) or newCanonicalName (ad-hoc split)" },
  );

// ---- Deterministic Entity & Coreference Extraction --------------------------------------

const NON_ENTITY_CAPITALIZED = new Set([
  "i", "i'm", "im", "i've", "i'll", "i'd", "my", "our", "we", "you", "your", "he", "she",
  "they", "their", "his", "her", "its", "the", "a", "an", "this", "that", "these", "those",
  "yes", "no", "hi", "hello", "hey", "ok", "okay", "sure", "thanks", "thank", "please",
  "actually", "however", "meanwhile", "currently", "now", "today", "yesterday", "tomorrow",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september",
  "october", "november", "december", "user", "assistant", "system", "tool", "what", "where",
  "when", "who", "whom", "whose", "which", "why", "how", "does", "did", "do", "is", "are",
  "was", "were", "can", "could", "would", "should", "will", "not", "also", "just", "very",
  "still", "last", "next", "new", "old", "big", "small",
]);

const PLACE_SUFFIX_OR_COUNTRY = new Set([
  "usa", "uk", "canada", "india", "germany", "france", "japan", "australia", "brazil",
  "china", "spain", "italy", "mexico", "singapore", "california", "texas", "florida",
  "washington", "oregon", "colorado", "massachusetts", "illinois", "georgia",
]);

const RELATIONAL_TERMS = [
  "wife", "husband", "spouse", "partner", "fiance", "fiancée", "girlfriend", "boyfriend",
  "daughter", "son", "child", "mother", "mom", "father", "dad", "brother", "sister",
  "friend", "colleague", "coworker", "manager", "boss", "cto", "ceo", "cfo", "founder",
  "cofounder", "mentor", "doctor", "therapist", "lawyer", "assistant", "advisor",
].join("|");

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanName(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`.,!?;:]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isValidEntityName(name: string): boolean {
  if (name.length < 2 || name.length > 128) return false;
  const lower = name.toLowerCase();
  if (NON_ENTITY_CAPITALIZED.has(lower)) return false;
  const words = name.split(/\s+/);
  if (words.every((w) => NON_ENTITY_CAPITALIZED.has(w.toLowerCase()))) return false;
  return true;
}

function dedupeAliases(aliases: string[], canonicalName: string): string[] {
  const seen = new Set<string>([canonicalName.trim().toLowerCase()]);
  const out: string[] = [];
  for (const a of aliases) {
    const cleaned = a.trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function normalizeEntityType(raw?: string): EntityType {
  const t = (raw ?? "other").trim().toLowerCase();
  if (t === "person" || t === "organization" || t === "place" || t === "project") return t;
  return "other";
}

function findExistingMatch(
  candidateName: string,
  candidateType: EntityType | undefined,
  existingEntities: ExistingEntityHint[],
): ExistingEntityHint | undefined {
  const needle = candidateName.trim().toLowerCase();
  if (!needle) return undefined;

  for (const ent of existingEntities) {
    if (candidateType && normalizeEntityType(ent.type) !== candidateType && ent.type !== "other") {
      continue;
    }
    if (ent.canonicalName.trim().toLowerCase() === needle) return ent;
    if (ent.aliases?.some((a) => a.trim().toLowerCase() === needle)) return ent;
  }

  // Fallback match across types if exact canonical or alias matches
  for (const ent of existingEntities) {
    if (ent.canonicalName.trim().toLowerCase() === needle) return ent;
    if (ent.aliases?.some((a) => a.trim().toLowerCase() === needle)) return ent;
  }
  return undefined;
}

/**
 * Extract named entities (persons, organizations, places, projects) and resolve relational
 * aliases (e.g. "my wife" -> "Priya") deterministically from natural-language text.
 */
export function extractEntitiesFromText(
  text: string,
  existingEntities: ExistingEntityHint[] = [],
): ExtractedEntity[] {
  const byKey = new Map<string, ExtractedEntity>();

  const addCandidate = (raw: {
    canonicalName: string;
    type: EntityType;
    aliases?: string[];
    role: string;
    confidence: number;
    matchedAlias?: string;
    resolvedEntityId?: string;
  }) => {
    let canonical = cleanName(raw.canonicalName);
    if (!isValidEntityName(canonical)) return;

    let type = raw.type;
    let resolvedId = raw.resolvedEntityId;
    let aliases = [...(raw.aliases ?? [])];
    let matchedAlias = raw.matchedAlias;

    const existing = findExistingMatch(canonical, type, existingEntities);
    if (existing) {
      if (canonical.toLowerCase() !== existing.canonicalName.trim().toLowerCase()) {
        aliases.push(canonical);
      }
      canonical = existing.canonicalName;
      type = normalizeEntityType(existing.type);
      resolvedId = existing.id ?? resolvedId;
      if (existing.aliases) aliases.push(...existing.aliases);
    }

    const key = `${type}:${canonical.toLowerCase()}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.aliases = dedupeAliases([...prev.aliases, ...aliases], canonical);
      prev.confidence = Math.max(prev.confidence, raw.confidence);
      if (!prev.resolvedEntityId && resolvedId) prev.resolvedEntityId = resolvedId;
      if (!prev.matchedAlias && matchedAlias) prev.matchedAlias = matchedAlias;
      return;
    }

    byKey.set(key, {
      canonicalName: canonical,
      type,
      aliases: dedupeAliases(aliases, canonical),
      role: raw.role,
      confidence: raw.confidence,
      ...(resolvedId ? { resolvedEntityId: resolvedId } : {}),
      ...(matchedAlias ? { matchedAlias } : {}),
    });
  };

  // 1. Resolve existing entities & their aliases (including relational aliases like "my wife").
  for (const ent of existingEntities) {
    const terms = [ent.canonicalName, ...(ent.aliases ?? [])];
    for (const term of terms) {
      const cleaned = term.trim();
      if (cleaned.length < 2) continue;
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(cleaned)}(?![\\p{L}\\p{N}])`, "iu");
      if (re.test(text)) {
        const isAlias = cleaned.toLowerCase() !== ent.canonicalName.trim().toLowerCase();
        addCandidate({
          canonicalName: ent.canonicalName,
          type: normalizeEntityType(ent.type),
          aliases: ent.aliases ?? [],
          role: isAlias ? "relation" : "mentioned",
          confidence: 0.96,
          resolvedEntityId: ent.id,
          ...(isAlias ? { matchedAlias: cleaned } : {}),
        });
        break;
      }
    }
  }

  // 2. Relational intros introducing a person & relational alias:
  //    "My wife Priya", "My wife's name is Priya", "our CTO, David Kim", "my friend Alex"
  //    Match the relational prefix case-insensitively, then match the proper name case-sensitively
  //    so trailing lowercase verbs (e.g. "Priya works at...") are never swallowed.
  const relPrefixRe = new RegExp(
    `\\b((?:my|our|his|her|their)\\s+(?:${RELATIONAL_TERMS}))(?:'s\\s+name\\s+is|\\s+is|\\s+named|\\s+called|,)?\\s+`,
    "giu",
  );
  for (const m of text.matchAll(relPrefixRe)) {
    const relAlias = cleanName(m[1]!).toLowerCase();
    const afterIdx = (m.index ?? 0) + m[0].length;
    const nameMatch = /^([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/.exec(text.slice(afterIdx));
    if (!nameMatch) continue;
    const personName = cleanName(nameMatch[1]!);
    if (!isValidEntityName(personName)) continue;
    addCandidate({
      canonicalName: personName,
      type: "person",
      aliases: [relAlias],
      role: "relation",
      confidence: 0.95,
      matchedAlias: relAlias,
    });
  }

  // 3. Honorific person names: "Dr. Elena Rostova", "Prof. Alan Turing"
  const honorificRe = /\b((?:Dr|Mr|Mrs|Ms|Mx|Prof)\.\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}))\b/g;
  for (const m of text.matchAll(honorificRe)) {
    const fullTitle = cleanName(m[1]!);
    const bareName = cleanName(m[2]!);
    addCandidate({
      canonicalName: bareName,
      type: "person",
      aliases: [fullTitle],
      role: "mentioned",
      confidence: 0.93,
    });
  }

  // 4. Projects: "Project Atlas", "building MemGate", "working on project Phoenix"
  const projectPrefixRe =
    /\b(project\s+(?:named\s+|called\s+)?|(?:building|launching|developing|working\s+on|repo|repository|codename)\s+(?:project\s+)?)/gi;
  for (const m of text.matchAll(projectPrefixRe)) {
    const prefix = m[1]!;
    const isPrefixedProject = /\bproject\s+(?:named\s+|called\s+)?$/i.test(prefix);
    const afterIdx = (m.index ?? 0) + m[0].length;
    const nameMatch = /^["']?([A-Z][A-Za-z0-9_-]+(?:\s+[A-Z][A-Za-z0-9_-]+){0,2}|[a-z][a-z0-9]+-[a-z0-9-]+)["']?/.exec(
      text.slice(afterIdx),
    );
    if (!nameMatch) continue;
    const rawName = cleanName(nameMatch[1]!);
    if (!rawName) continue;
    const name = isPrefixedProject && !/^project\b/i.test(rawName) ? `Project ${rawName}` : rawName;
    if (!isValidEntityName(name)) continue;
    addCandidate({
      canonicalName: name,
      type: "project",
      aliases: isPrefixedProject ? [rawName] : [],
      role: "project",
      confidence: 0.88,
    });
  }

  // 5. Organizations with legal/domain suffixes: "Acme Corp", "Stripe Labs", "Stanford University"
  const orgSuffixRe =
    /\b([A-Z][A-Za-z0-9&.-]*(?:\s+[A-Z][A-Za-z0-9&.-]*){0,3}\s+(?:Inc\.?|Corp\.?|Corporation|LLC|Ltd\.?|Limited|Co\.?|Labs|AI|Technologies|Systems|Software|Group|Ventures|Partners|Foundation|University|College|Institute|Bank|Health))\b/g;
  for (const m of text.matchAll(orgSuffixRe)) {
    const org = cleanName(m[1]!);
    if (!isValidEntityName(org)) continue;
    addCandidate({
      canonicalName: org,
      type: "organization",
      role: "organization",
      confidence: 0.92,
    });
  }

  // 6. Organizations by employment/action context: "works at Stripe", "joined OpenAI"
  const orgContextRe =
    /\b(?:work(?:s|ed|ing)?\s+(?:at|for)|employed\s+(?:at|by)|joined|left|founded|co-founded|acquired\s+by|company\s+(?:named\s+|called\s+)?)\s+(?:the\s+)?([A-Z][A-Za-z0-9&.-]+(?:\s+[A-Z][A-Za-z0-9&.-]+){0,2})\b/g;
  for (const m of text.matchAll(orgContextRe)) {
    const org = cleanName(m[1]!);
    if (!isValidEntityName(org)) continue;
    addCandidate({
      canonicalName: org,
      type: "organization",
      role: "organization",
      confidence: 0.89,
    });
  }

  // 7. Places / Locations by spatial preposition: "lives in San Francisco", "moved to Austin, TX"
  const placeContextRe =
    /\b(?:live(?:s|d|ing)?\s+in|moved\s+to|relocated\s+to|based\s+in|born\s+in|located\s+in|visiting|traveled\s+to|flew\s+to|moved\s+from|from)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2}(?:,\s*[A-Z]{2,})?)\b/g;
  for (const m of text.matchAll(placeContextRe)) {
    const place = cleanName(m[1]!);
    if (!isValidEntityName(place)) continue;
    addCandidate({
      canonicalName: place,
      type: "place",
      role: "location",
      confidence: 0.9,
    });
  }

  // Destination place in "moved/relocated/traveled/flew from <Origin> to <Destination>"
  const placeFromToRe =
    /\b(?:moved|relocated|traveled|travelling|flew)\s+from\s+[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2}(?:,\s*[A-Z]{2,})?\s+to\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2}(?:,\s*[A-Z]{2,})?)\b/g;
  for (const m of text.matchAll(placeFromToRe)) {
    const place = cleanName(m[1]!);
    if (!isValidEntityName(place)) continue;
    addCandidate({
      canonicalName: place,
      type: "place",
      role: "location",
      confidence: 0.9,
    });
  }

  // Multi-word capitalized place after "in " (e.g. "works at Stripe in San Francisco")
  const multiWordInPlaceRe = /\bin\s+([A-Z][a-z]+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
  for (const m of text.matchAll(multiWordInPlaceRe)) {
    const place = cleanName(m[1]!);
    if (!isValidEntityName(place)) continue;
    const alreadyClassified = [...byKey.values()].some(
      (e) => e.canonicalName.toLowerCase() === place.toLowerCase(),
    );
    if (!alreadyClassified) {
      addCandidate({
        canonicalName: place,
        type: "place",
        role: "location",
        confidence: 0.84,
      });
    }
  }

  // City, State/Country: "Austin, TX", "London, UK"
  const cityStateRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?),\s*([A-Z]{2}|[A-Z][a-z]+)\b/g;
  for (const m of text.matchAll(cityStateRe)) {
    const region = m[2]!;
    if (m[2]!.length === 2 || PLACE_SUFFIX_OR_COUNTRY.has(region.toLowerCase())) {
      const place = `${cleanName(m[1]!)}, ${region}`;
      addCandidate({
        canonicalName: place,
        type: "place",
        aliases: [cleanName(m[1]!)],
        role: "location",
        confidence: 0.9,
      });
    }
  }

  // 8. Person introductions & multi-word proper names not already captured as org/place/project
  const personIntroRe =
    /\b(?:my\s+name\s+is|call\s+me|met\s+(?:with\s+)?|spoke\s+(?:with|to)|talked\s+(?:with|to)|married\s+to|with)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/g;
  for (const m of text.matchAll(personIntroRe)) {
    const person = cleanName(m[1]!);
    if (!isValidEntityName(person)) continue;
    const alreadyNonPerson = [...byKey.values()].some(
      (e) => e.type !== "person" && e.canonicalName.toLowerCase() === person.toLowerCase(),
    );
    if (!alreadyNonPerson) {
      addCandidate({
        canonicalName: person,
        type: "person",
        role: "mentioned",
        confidence: 0.85,
      });
    }
  }

  // Multi-word capitalized proper names (e.g. "Alice Chen") not already classified
  const properMultiRe = /\b([A-Z][a-z]{1,30}\s+[A-Z][a-z]{1,30})\b/g;
  for (const m of text.matchAll(properMultiRe)) {
    const candidate = cleanName(m[1]!);
    if (!isValidEntityName(candidate)) continue;
    const lower = candidate.toLowerCase();
    const alreadyCaptured = [...byKey.values()].some(
      (e) =>
        e.canonicalName.toLowerCase() === lower ||
        e.canonicalName.toLowerCase().includes(lower) ||
        e.aliases.some((a) => a.toLowerCase() === lower),
    );
    if (!alreadyCaptured) {
      addCandidate({
        canonicalName: candidate,
        type: "person",
        role: "mentioned",
        confidence: 0.78,
      });
    }
  }

  return [...byKey.values()];
}

// ---- Row Mappers & Helpers --------------------------------------------------------------

type Row = Record<string, any>;

function toEntityRecord(r: Row): EntityRecord {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    namespace: String(r.namespace),
    type: String(r.type),
    canonicalName: String(r.canonical_name),
    aliases: Array.isArray(r.aliases) ? r.aliases.map(String) : [],
    profile: (r.profile as string | null) ?? null,
    metadata: (r.metadata as Record<string, unknown>) ?? {},
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function toLinkedMemory(r: Row): EntityLinkedMemory {
  return {
    id: String(r.id),
    namespace: String(r.namespace),
    key: String(r.key),
    text: String(r.text),
    source: String(r.source),
    role: String(r.role ?? "mentioned"),
    confidence: Number(r.link_confidence ?? 1.0),
    validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
    validTo: r.valid_to ? new Date(r.valid_to).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function synthesizeRollingProfile(entity: EntityRecord, memories: EntityLinkedMemory[]): string | null {
  if (entity.profile && entity.profile.trim().length > 0) return entity.profile;
  const active = memories.filter((m) => m.validTo === null);
  const chosen = active.length > 0 ? active : memories;
  if (chosen.length === 0) return null;
  const aliasNote = entity.aliases.length > 0 ? ` (aliases: ${entity.aliases.join(", ")})` : "";
  const lines = chosen.slice(0, 12).map((m) => `- ${m.text}`);
  return `${entity.canonicalName} [${entity.type}]${aliasNote}\n${lines.join("\n")}`;
}

// ---- EntityService ----------------------------------------------------------------------

export class EntityService {
  private readonly pool: pg.Pool;
  private readonly embedder?: Embedder;
  private readonly useRls: boolean;

  constructor(deps: EntityServiceDeps) {
    this.pool = deps.pool;
    this.embedder = deps.embedder;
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

  async upsertAndLinkEntities(
    principal: Principal,
    input: UpsertAndLinkInput,
    opts: { client?: Queryable } = {},
  ): Promise<UpsertAndLinkResult> {
    parseWith(identifier, input.namespace);
    const memoryId = parseWith(z.string().uuid(), input.memoryId);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const existingRes = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE tenant_id = $1 AND namespace = $2`,
          [principal.tenantId, input.namespace],
        );
        const existingRows = existingRes.rows.map(toEntityRecord);
        const existingHints: ExistingEntityHint[] = existingRows.map((e) => ({
          id: e.id,
          type: e.type,
          canonicalName: e.canonicalName,
          aliases: e.aliases,
        }));

        const items: Array<{
          canonicalName: string;
          type: EntityType | string;
          aliases: string[];
          role: string;
          confidence: number;
          profile?: string | null;
          resolvedEntityId?: string;
        }> = [];

        if (input.entities && input.entities.length > 0) {
          for (const item of input.entities) {
            const type = normalizeEntityType(item.type);
            const matched = findExistingMatch(item.canonicalName, type, existingHints);
            items.push({
              canonicalName: matched ? matched.canonicalName : cleanName(item.canonicalName),
              type: matched ? matched.type : type,
              aliases: dedupeAliases(
                [
                  ...(item.aliases ?? []),
                  ...(matched && matched.canonicalName.toLowerCase() !== item.canonicalName.trim().toLowerCase()
                    ? [item.canonicalName.trim()]
                    : []),
                ],
                matched ? matched.canonicalName : cleanName(item.canonicalName),
              ),
              role: item.role ?? "mentioned",
              confidence: item.confidence ?? 1.0,
              profile: item.profile,
              resolvedEntityId: matched?.id,
            });
          }
        } else if (input.text) {
          const extracted = extractEntitiesFromText(input.text, existingHints);
          for (const e of extracted) {
            items.push({
              canonicalName: e.canonicalName,
              type: e.type,
              aliases: e.aliases,
              role: e.role,
              confidence: e.confidence,
              resolvedEntityId: e.resolvedEntityId,
            });
          }
        }

        if (items.length === 0) {
          return { entities: [], linkedCount: 0 };
        }

        const resultEntities: EntityRecord[] = [];
        let linkedCount = 0;

        for (const item of items) {
          if (!item.canonicalName) continue;

          let entityRow: EntityRecord | null = null;
          if (item.resolvedEntityId) {
            const target = existingRows.find((e) => e.id === item.resolvedEntityId);
            if (target) {
              const mergedAliases = dedupeAliases([...target.aliases, ...item.aliases], target.canonicalName);
              const { rows } = await c.query(
                `UPDATE entities
                    SET aliases = $3::text[],
                        profile = COALESCE($4, profile),
                        updated_at = now()
                  WHERE id = $1 AND tenant_id = $2
                  RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
                [target.id, principal.tenantId, mergedAliases, item.profile ?? null],
              );
              entityRow = rows[0] ? toEntityRecord(rows[0]) : target;
            }
          }

          if (!entityRow) {
            let vectorLit: string | null = null;
            if (this.embedder) {
              const [vec] = await this.embedder.embed([`${item.type}: ${item.canonicalName}`], { kind: "document" });
              if (vec) vectorLit = toVectorLiteral(vec);
            }

            const { rows } = await c.query(
              `INSERT INTO entities (tenant_id, namespace, type, canonical_name, aliases, profile, embedding)
               VALUES ($1, $2, $3, $4, $5::text[], $6, $7::vector)
               ON CONFLICT (tenant_id, namespace, type, lower(canonical_name)) DO UPDATE
                 SET aliases = (
                       SELECT COALESCE(array_agg(DISTINCT a), '{}'::text[])
                         FROM unnest(entities.aliases || EXCLUDED.aliases) AS a
                        WHERE lower(a) <> lower(entities.canonical_name)
                     ),
                     profile = COALESCE(EXCLUDED.profile, entities.profile),
                     embedding = COALESCE(entities.embedding, EXCLUDED.embedding),
                     updated_at = now()
               RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
              [
                principal.tenantId,
                input.namespace,
                item.type,
                item.canonicalName,
                item.aliases,
                item.profile ?? null,
                vectorLit,
              ],
            );
            entityRow = toEntityRecord(rows[0]!);
            existingRows.push(entityRow);
            existingHints.push({
              id: entityRow.id,
              type: entityRow.type,
              canonicalName: entityRow.canonicalName,
              aliases: entityRow.aliases,
            });
          }

          await c.query(
            `INSERT INTO memory_entities (memory_id, entity_id, tenant_id, role, confidence)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (memory_id, entity_id) DO UPDATE
               SET role = EXCLUDED.role,
                   confidence = GREATEST(memory_entities.confidence, EXCLUDED.confidence)`,
            [memoryId, entityRow.id, principal.tenantId, item.role, item.confidence],
          );

          resultEntities.push(entityRow);
          linkedCount++;
        }

        return { entities: resultEntities, linkedCount };
      },
      opts.client,
    );
  }

  async listEntities(
    principal: Principal,
    rawOpts: unknown = {},
    opts: { client?: Queryable } = {},
  ): Promise<ListEntitiesResult> {
    const query = parseWith(listEntitiesSchema, rawOpts);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const params: unknown[] = [principal.tenantId];
        const where: string[] = ["tenant_id = $1"];

        if (query.namespace) {
          params.push(query.namespace);
          where.push(`namespace = $${params.length}`);
        }
        if (query.type) {
          params.push(query.type.toLowerCase());
          where.push(`lower(type) = $${params.length}`);
        }
        if (query.q) {
          params.push(`%${query.q.toLowerCase()}%`);
          const pIdx = params.length;
          where.push(
            `(lower(canonical_name) LIKE $${pIdx} OR EXISTS (SELECT 1 FROM unnest(aliases) AS a WHERE lower(a) LIKE $${pIdx}))`,
          );
        }
        if (query.after) {
          params.push(query.after);
          where.push(`id > $${params.length}::uuid`);
        }

        params.push(query.limit + 1);
        const { rows } = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE ${where.join(" AND ")}
            ORDER BY id ASC
            LIMIT $${params.length}`,
          params,
        );

        const hasMore = rows.length > query.limit;
        const slice = hasMore ? rows.slice(0, query.limit) : rows;
        const items = slice.map(toEntityRecord);
        const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
        return { items, nextCursor };
      },
      opts.client,
    );
  }

  async getEntity(
    principal: Principal,
    entityId: string,
    rawOpts: unknown = {},
    opts: { client?: Queryable } = {},
  ): Promise<EntityDetail> {
    const id = parseWith(z.string().uuid(), entityId);
    const q = parseWith(getEntityQuerySchema, rawOpts);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const entRes = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE id = $1 AND tenant_id = $2`,
          [id, principal.tenantId],
        );
        if (!entRes.rows[0]) {
          throw new NotFoundError("entity not found");
        }
        const entity = toEntityRecord(entRes.rows[0]);

        const memRes = await c.query(
          `SELECT m.id, m.namespace, m.key, m.text, m.source, m.valid_from, m.valid_to, m.created_at, m.updated_at,
                  me.role, me.confidence AS link_confidence
             FROM memory_entities me
             JOIN memories m ON m.id = me.memory_id
            WHERE me.entity_id = $1
              AND me.tenant_id = $2
              AND m.tenant_id = $2
              AND (m.expires_at IS NULL OR m.expires_at > now())
              AND ($3::boolean OR COALESCE(m.trust_level, 'trusted') <> 'quarantined')
            ORDER BY COALESCE(m.valid_from, m.created_at) DESC, m.updated_at DESC
            LIMIT $4`,
          [id, principal.tenantId, q.includeQuarantined, q.limit],
        );

        const memories = memRes.rows.map(toLinkedMemory);
        const rollingProfile = synthesizeRollingProfile(entity, memories);
        return { entity, memories, rollingProfile };
      },
      opts.client,
    );
  }

  async mergeEntities(
    principal: Principal,
    targetId: string,
    rawInput: unknown,
    opts: { client?: Queryable } = {},
  ): Promise<MergeEntitiesResult> {
    const targetUuid = parseWith(z.string().uuid(), targetId);
    const input = parseWith(mergeEntitiesSchema, rawInput);
    const sourceIds = [...new Set([...(input.sourceEntityId ? [input.sourceEntityId] : []), ...(input.sourceEntityIds ?? [])])];

    if (sourceIds.includes(targetUuid)) {
      throw new ValidationError("target entity cannot merge into itself");
    }

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const targetRes = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE id = $1 AND tenant_id = $2
            FOR UPDATE`,
          [targetUuid, principal.tenantId],
        );
        if (!targetRes.rows[0]) {
          throw new NotFoundError("target entity not found");
        }
        const target = toEntityRecord(targetRes.rows[0]);

        const sourceRes = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE id = ANY($1::uuid[]) AND tenant_id = $2
            FOR UPDATE`,
          [sourceIds, principal.tenantId],
        );
        if (sourceRes.rows.length !== sourceIds.length) {
          throw new NotFoundError("one or more source entities not found");
        }

        const sources = sourceRes.rows.map(toEntityRecord);
        for (const src of sources) {
          if (src.namespace !== target.namespace) {
            throw new ValidationError("cannot merge entities across namespaces");
          }
        }

        // Snapshot target's current links before merging so undo can preserve target's original links.
        const targetLinksRes = await c.query<{ memory_id: string }>(
          `SELECT memory_id FROM memory_entities WHERE tenant_id = $1 AND entity_id = $2`,
          [principal.tenantId, target.id],
        );
        const existingTargetMemoryIds = new Set(targetLinksRes.rows.map((r) => String(r.memory_id)));

        let combinedAliases = [...target.aliases];
        let combinedProfile = target.profile;
        const mergeIds: string[] = [];
        let movedLinksCount = 0;
        const historyEntries: Array<Record<string, unknown>> = Array.isArray(target.metadata.mergeHistory)
          ? [...(target.metadata.mergeHistory as Array<Record<string, unknown>>)]
          : [];

        for (const src of sources) {
          const srcLinksRes = await c.query<{ memory_id: string; role: string; confidence: number }>(
            `SELECT memory_id, role, confidence
               FROM memory_entities
              WHERE tenant_id = $1 AND entity_id = $2`,
            [principal.tenantId, src.id],
          );

          const movedMemoryLinks = srcLinksRes.rows.map((l) => ({
            memoryId: String(l.memory_id),
            role: String(l.role),
            confidence: Number(l.confidence),
            existedOnTarget: existingTargetMemoryIds.has(String(l.memory_id)),
          }));

          for (const link of movedMemoryLinks) {
            await c.query(
              `INSERT INTO memory_entities (memory_id, entity_id, tenant_id, role, confidence)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (memory_id, entity_id) DO UPDATE
                 SET confidence = GREATEST(memory_entities.confidence, EXCLUDED.confidence)`,
              [link.memoryId, target.id, principal.tenantId, link.role, link.confidence],
            );
            existingTargetMemoryIds.add(link.memoryId);
            movedLinksCount++;
          }

          await c.query(`DELETE FROM memory_entities WHERE tenant_id = $1 AND entity_id = $2`, [
            principal.tenantId,
            src.id,
          ]);

          const srcAliasesAdded = dedupeAliases([src.canonicalName, ...src.aliases], target.canonicalName).filter(
            (a) => !combinedAliases.some((existing) => existing.toLowerCase() === a.toLowerCase()),
          );
          combinedAliases = dedupeAliases([...combinedAliases, src.canonicalName, ...src.aliases], target.canonicalName);

          if (!combinedProfile && src.profile) {
            combinedProfile = src.profile;
          } else if (combinedProfile && src.profile && !combinedProfile.includes(src.profile)) {
            combinedProfile = `${combinedProfile}\n${src.profile}`;
          }

          const sourceSnapshot = {
            id: src.id,
            type: src.type,
            canonicalName: src.canonicalName,
            aliases: src.aliases,
            profile: src.profile,
            metadata: src.metadata,
            addedAliasesToTarget: srcAliasesAdded,
          };

          const mergeInsert = await c.query<{ id: string; created_at: Date }>(
            `INSERT INTO entity_merges
               (tenant_id, namespace, target_entity_id, source_entity_id, source_snapshot, moved_memory_links, reason)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
             RETURNING id, created_at`,
            [
              principal.tenantId,
              target.namespace,
              target.id,
              src.id,
              JSON.stringify(sourceSnapshot),
              JSON.stringify(movedMemoryLinks),
              input.reason ?? null,
            ],
          );

          const mergeId = String(mergeInsert.rows[0]!.id);
          mergeIds.push(mergeId);
          historyEntries.push({
            mergeId,
            sourceEntityId: src.id,
            sourceCanonicalName: src.canonicalName,
            sourceType: src.type,
            addedAliases: srcAliasesAdded,
            movedMemoryIds: movedMemoryLinks.map((m) => m.memoryId),
            reason: input.reason ?? null,
            mergedAt: new Date(mergeInsert.rows[0]!.created_at).toISOString(),
            revertedAt: null,
          });

          // Mark entity summaries for source and target stale so deleted/merged profile doesn't persist.
          await c.query(
            `UPDATE summaries
                SET stale = true, updated_at = now()
              WHERE tenant_id = $1 AND namespace = $2 AND kind = 'entity' AND target_id = ANY($3::text[])`,
            [principal.tenantId, target.namespace, [src.id, target.id]],
          );

          await c.query(`DELETE FROM entities WHERE id = $1 AND tenant_id = $2`, [src.id, principal.tenantId]);
        }

        const updatedMetadata = {
          ...target.metadata,
          mergeHistory: historyEntries,
        };

        const updatedRes = await c.query(
          `UPDATE entities
              SET aliases = $3::text[],
                  profile = $4,
                  metadata = $5::jsonb,
                  updated_at = now()
            WHERE id = $1 AND tenant_id = $2
            RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
          [target.id, principal.tenantId, combinedAliases, combinedProfile, JSON.stringify(updatedMetadata)],
        );

        return {
          target: toEntityRecord(updatedRes.rows[0]!),
          mergedSourceIds: sourceIds,
          mergeIds,
          movedLinksCount,
        };
      },
      opts.client,
    );
  }

  async splitEntity(
    principal: Principal,
    entityId: string,
    rawInput: unknown,
    opts: { client?: Queryable } = {},
  ): Promise<SplitEntityResult> {
    const targetUuid = parseWith(z.string().uuid(), entityId);
    const input = parseWith(splitEntitySchema, rawInput);

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const targetRes = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE id = $1 AND tenant_id = $2
            FOR UPDATE`,
          [targetUuid, principal.tenantId],
        );
        if (!targetRes.rows[0]) {
          throw new NotFoundError("entity not found");
        }
        const target = toEntityRecord(targetRes.rows[0]);

        // Mode A: Undo an earlier merge via mergeId or sourceEntityId.
        if (input.mergeId || input.sourceEntityId) {
          const mergeRes = await c.query(
            `SELECT id, source_entity_id, source_snapshot, moved_memory_links
               FROM entity_merges
              WHERE tenant_id = $1
                AND target_entity_id = $2
                AND reverted_at IS NULL
                AND ($3::uuid IS NULL OR id = $3::uuid)
                AND ($4::uuid IS NULL OR source_entity_id = $4::uuid)
              ORDER BY created_at DESC
              LIMIT 1
              FOR UPDATE`,
            [principal.tenantId, target.id, input.mergeId ?? null, input.sourceEntityId ?? null],
          );

          if (!mergeRes.rows[0]) {
            throw new NotFoundError("merge record not found or already reverted");
          }

          const mergeRow = mergeRes.rows[0];
          const mergeId = String(mergeRow.id);
          const snap = mergeRow.source_snapshot as {
            id: string;
            type: string;
            canonicalName: string;
            aliases: string[];
            profile: string | null;
            metadata: Record<string, unknown>;
            addedAliasesToTarget?: string[];
          };
          const movedLinks = (mergeRow.moved_memory_links ?? []) as Array<{
            memoryId: string;
            role: string;
            confidence: number;
            existedOnTarget: boolean;
          }>;

          const restoredRes = await c.query(
            `INSERT INTO entities (id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata)
             VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8::jsonb)
             RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
            [
              snap.id,
              principal.tenantId,
              target.namespace,
              snap.type,
              snap.canonicalName,
              snap.aliases ?? [],
              snap.profile ?? null,
              JSON.stringify(snap.metadata ?? {}),
            ],
          );
          const restoredEntity = toEntityRecord(restoredRes.rows[0]!);

          let movedLinksCount = 0;
          for (const link of movedLinks) {
            await c.query(
              `INSERT INTO memory_entities (memory_id, entity_id, tenant_id, role, confidence)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (memory_id, entity_id) DO NOTHING`,
              [link.memoryId, restoredEntity.id, principal.tenantId, link.role, link.confidence],
            );
            if (!link.existedOnTarget) {
              await c.query(
                `DELETE FROM memory_entities
                  WHERE tenant_id = $1 AND entity_id = $2 AND memory_id = $3`,
                [principal.tenantId, target.id, link.memoryId],
              );
            }
            movedLinksCount++;
          }

          const removeAliasSet = new Set(
            (snap.addedAliasesToTarget ?? [snap.canonicalName, ...(snap.aliases ?? [])]).map((a) => a.toLowerCase()),
          );
          const remainingAliases = target.aliases.filter((a) => !removeAliasSet.has(a.toLowerCase()));

          const nowIso = new Date().toISOString();
          const prevHistory = Array.isArray(target.metadata.mergeHistory)
            ? (target.metadata.mergeHistory as Array<Record<string, unknown>>)
            : [];
          const nextHistory = prevHistory.map((h) =>
            h.mergeId === mergeId ? { ...h, revertedAt: nowIso } : h,
          );

          await c.query(
            `UPDATE entity_merges SET reverted_at = now() WHERE id = $1 AND tenant_id = $2`,
            [mergeId, principal.tenantId],
          );

          const updatedTargetRes = await c.query(
            `UPDATE entities
                SET aliases = $3::text[],
                    metadata = $4::jsonb,
                    updated_at = now()
              WHERE id = $1 AND tenant_id = $2
              RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
            [
              target.id,
              principal.tenantId,
              remainingAliases,
              JSON.stringify({ ...target.metadata, mergeHistory: nextHistory }),
            ],
          );

          return {
            target: toEntityRecord(updatedTargetRes.rows[0]!),
            splitEntity: restoredEntity,
            revertedMergeId: mergeId,
            movedLinksCount,
          };
        }

        // Mode B: Ad-hoc split of selected aliases / memory links into a new entity.
        const newName = cleanName(input.newCanonicalName!);
        const newType = normalizeEntityType(input.type ?? target.type);
        const newAliases = dedupeAliases(input.aliases ?? [], newName);

        const createdRes = await c.query(
          `INSERT INTO entities (tenant_id, namespace, type, canonical_name, aliases, profile, metadata)
           VALUES ($1, $2, $3, $4, $5::text[], $6, $7::jsonb)
           RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
          [
            principal.tenantId,
            target.namespace,
            newType,
            newName,
            newAliases,
            input.profile ?? null,
            JSON.stringify({ splitFromEntityId: target.id, splitAt: new Date().toISOString() }),
          ],
        );
        const newEntity = toEntityRecord(createdRes.rows[0]!);

        let movedLinksCount = 0;
        if (input.memoryIds && input.memoryIds.length > 0) {
          const linksRes = await c.query<{ memory_id: string; role: string; confidence: number }>(
            `SELECT memory_id, role, confidence
               FROM memory_entities
              WHERE tenant_id = $1 AND entity_id = $2 AND memory_id = ANY($3::uuid[])`,
            [principal.tenantId, target.id, input.memoryIds],
          );

          for (const link of linksRes.rows) {
            await c.query(
              `INSERT INTO memory_entities (memory_id, entity_id, tenant_id, role, confidence)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (memory_id, entity_id) DO NOTHING`,
              [link.memory_id, newEntity.id, principal.tenantId, link.role, link.confidence],
            );
            await c.query(
              `DELETE FROM memory_entities
                WHERE tenant_id = $1 AND entity_id = $2 AND memory_id = $3`,
              [principal.tenantId, target.id, link.memory_id],
            );
            movedLinksCount++;
          }
        }

        const removeAliases = new Set([newName.toLowerCase(), ...newAliases.map((a) => a.toLowerCase())]);
        const remainingAliases = target.aliases.filter((a) => !removeAliases.has(a.toLowerCase()));

        const updatedTargetRes = await c.query(
          `UPDATE entities
              SET aliases = $3::text[],
                  updated_at = now()
            WHERE id = $1 AND tenant_id = $2
            RETURNING id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at`,
          [target.id, principal.tenantId, remainingAliases],
        );

        return {
          target: toEntityRecord(updatedTargetRes.rows[0]!),
          splitEntity: newEntity,
          movedLinksCount,
        };
      },
      opts.client,
    );
  }

  /**
   * Resolve entity IDs and linked memory IDs mentioned in a search query (via canonical name,
   * aliases, or relational coreference like "my wife") for retrieval boosting.
   */
  async resolveQueryEntityIds(
    principal: Principal,
    namespace: string,
    query: string,
    opts: { client?: Queryable } = {},
  ): Promise<ResolvedQueryEntities> {
    parseWith(identifier, namespace);
    const trimmed = query.trim();
    if (!trimmed) {
      return { entityIds: [], entities: [], memoryIds: [] };
    }

    return this.runTx(
      principal.tenantId,
      async (c) => {
        const { rows } = await c.query(
          `SELECT id, tenant_id, namespace, type, canonical_name, aliases, profile, metadata, created_at, updated_at
             FROM entities
            WHERE tenant_id = $1 AND namespace = $2`,
          [principal.tenantId, namespace],
        );
        const allEntities = rows.map(toEntityRecord);
        if (allEntities.length === 0) {
          return { entityIds: [], entities: [], memoryIds: [] };
        }

        const matchedMap = new Map<
          string,
          { id: string; canonicalName: string; type: string; aliases: string[]; matchedBy: string }
        >();

        // 1. Direct canonical name / alias substring matching with word boundaries
        for (const ent of allEntities) {
          const candidates = [ent.canonicalName, ...ent.aliases];
          for (const cand of candidates) {
            const cleaned = cand.trim();
            if (cleaned.length < 2) continue;
            const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(cleaned)}(?![\\p{L}\\p{N}])`, "iu");
            if (re.test(trimmed)) {
              matchedMap.set(ent.id, {
                id: ent.id,
                canonicalName: ent.canonicalName,
                type: ent.type,
                aliases: ent.aliases,
                matchedBy: cleaned,
              });
              break;
            }
          }
        }

        // 2. Also run extractEntitiesFromText with existing entity hints to catch relational phrases
        const hints: ExistingEntityHint[] = allEntities.map((e) => ({
          id: e.id,
          type: e.type,
          canonicalName: e.canonicalName,
          aliases: e.aliases,
        }));
        const extracted = extractEntitiesFromText(trimmed, hints);
        for (const ext of extracted) {
          if (ext.resolvedEntityId && !matchedMap.has(ext.resolvedEntityId)) {
            const ent = allEntities.find((e) => e.id === ext.resolvedEntityId);
            if (ent) {
              matchedMap.set(ent.id, {
                id: ent.id,
                canonicalName: ent.canonicalName,
                type: ent.type,
                aliases: ent.aliases,
                matchedBy: ext.matchedAlias ?? ext.canonicalName,
              });
            }
          }
        }

        const entities = [...matchedMap.values()];
        const entityIds = entities.map((e) => e.id);
        if (entityIds.length === 0) {
          return { entityIds: [], entities: [], memoryIds: [] };
        }

        const linkRes = await c.query<{ memory_id: string }>(
          `SELECT DISTINCT me.memory_id
             FROM memory_entities me
             JOIN memories m ON m.id = me.memory_id
            WHERE me.tenant_id = $1
              AND me.entity_id = ANY($2::uuid[])
              AND m.tenant_id = $1
              AND m.namespace = $3
              AND (m.expires_at IS NULL OR m.expires_at > now())
              AND COALESCE(m.trust_level, 'trusted') <> 'quarantined'`,
          [principal.tenantId, entityIds, namespace],
        );

        return {
          entityIds,
          entities,
          memoryIds: linkRes.rows.map((r) => String(r.memory_id)),
        };
      },
      opts.client,
    );
  }
}
