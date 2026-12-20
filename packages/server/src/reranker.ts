import { createHash } from "node:crypto";
import { clamp01, round4 } from "./retrieval.js";

export const MIN_CANDIDATE_WINDOW = 50;
export const MAX_CANDIDATE_WINDOW = 200;
export const DEFAULT_CANDIDATE_WINDOW = 100;
export const DEFAULT_RERANK_TIMEOUT_MS = 600;
export const DEFAULT_RERANK_BATCH_SIZE = 50;

export interface RerankCandidate {
  id: string;
  text: string;
  revision?: number;
  baseScore?: number;
  validFrom?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface RerankOptions {
  topK?: number;
  candidateWindow?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  referenceNow?: Date | string;
}

export interface RerankResultItem {
  /** Original 0-based index in the input `candidates` array. */
  index: number;
  id: string;
  score: number;
  rawScore?: number;
}

export interface RerankResponse {
  results: RerankResultItem[];
  indices: number[];
  latencyMs: number;
  model: string;
  cached: boolean;
  degraded: boolean;
  fallbackReason?: string;
}

export interface Reranker {
  readonly model: string;
  rerank(query: string, candidates: readonly RerankCandidate[], opts?: RerankOptions): Promise<RerankResponse>;
}

/** Clamp candidate window cap to the M2 B2 operational band [50, 200]. */
export function clampCandidateWindow(windowSize?: number): number {
  if (windowSize === undefined || !Number.isFinite(windowSize)) {
    return DEFAULT_CANDIDATE_WINDOW;
  }
  return Math.max(MIN_CANDIDATE_WINDOW, Math.min(MAX_CANDIDATE_WINDOW, Math.floor(windowSize)));
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Build a deterministic cache key from model, normalized query, and candidate ids/revisions/texts. */
export function buildRerankCacheKey(
  model: string,
  query: string,
  candidates: readonly RerankCandidate[],
): string {
  const normQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
  const sig = candidates
    .map((c) => `${c.id}:${c.revision ?? 0}:${sha256Hex(c.text).slice(0, 16)}`)
    .join("|");
  return sha256Hex(`${model}\0${normQuery}\0${sig}`);
}

export interface RerankCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
}

interface CacheEntry {
  value: RerankResponse;
  expiresAt: number;
  candidateIds: string[];
}

/**
 * Bounded LRU cache for cross-encoder rerank responses keyed by query + candidate revisions/texts.
 */
export class RerankCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly store = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;

  constructor(opts: RerankCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? 1_000);
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? 5 * 60_000);
  }

  get(key: string): RerankResponse | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      this.misses++;
      return undefined;
    }
    // Refresh recency in insertion-ordered Map.
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return {
      ...entry.value,
      results: entry.value.results.map((r) => ({ ...r })),
      indices: [...entry.value.indices],
      cached: true,
    };
  }

  set(key: string, value: RerankResponse, candidateIds: readonly string[] = []): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
    this.store.set(key, {
      value: {
        ...value,
        results: value.results.map((r) => ({ ...r })),
        indices: [...value.indices],
      },
      expiresAt: Date.now() + this.ttlMs,
      candidateIds: [...candidateIds],
    });
  }

  invalidateByCandidateIds(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const target = new Set(ids);
    let removed = 0;
    for (const [k, entry] of this.store.entries()) {
      if (entry.candidateIds.some((id) => target.has(id))) {
        this.store.delete(k);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }

  stats(): { size: number; maxEntries: number; hits: number; misses: number } {
    return { size: this.store.size, maxEntries: this.maxEntries, hits: this.hits, misses: this.misses };
  }
}

export interface HttpCrossEncoderRerankerOptions {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  /** Endpoint path appended to baseUrl (default "/rerank"). */
  path?: string;
  /** Request wire format: "cohere" (OpenAI/Cohere/Jina/vLLM) or "tei" (HuggingFace TEI). */
  protocol?: "cohere" | "tei";
  /** Maximum candidates forwarded to the reranker, clamped to 50..200 (default 100). */
  candidateWindow?: number;
  /** Max documents per HTTP request batch (default 50). */
  batchSize?: number;
  /** Per-call timeout budget in milliseconds (default 600ms). */
  timeoutMs?: number;
  cache?: RerankCache;
  fetchImpl?: typeof fetch;
  /** Optional local reranker invoked if the HTTP endpoint times out or errors. */
  fallbackReranker?: Reranker;
}

/**
 * OpenAI/Cohere/TEI-compatible `/rerank` HTTP cross-encoder client with candidate window cap
 * (50-200), batching, LRU caching, and timeout-budget fallback.
 */
export class HttpCrossEncoderReranker implements Reranker {
  readonly model: string;
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly protocol: "cohere" | "tei";
  private readonly candidateWindow: number;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly cache?: RerankCache;
  private readonly fetchImpl: typeof fetch;
  private readonly fallbackReranker?: Reranker;

  constructor(opts: HttpCrossEncoderRerankerOptions) {
    this.model = opts.model ?? "bge-reranker-v2-m3";
    const base = opts.baseUrl.replace(/\/+$/, "");
    const path = (opts.path ?? "/rerank").startsWith("/") ? (opts.path ?? "/rerank") : `/${opts.path}`;
    this.endpointUrl = `${base}${path}`;
    this.apiKey = opts.apiKey;
    this.protocol = opts.protocol ?? "cohere";
    this.candidateWindow = clampCandidateWindow(opts.candidateWindow);
    this.batchSize = Math.max(1, Math.min(MAX_CANDIDATE_WINDOW, opts.batchSize ?? DEFAULT_RERANK_BATCH_SIZE));
    this.timeoutMs = Math.max(20, opts.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS);
    this.cache = opts.cache;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
    this.fallbackReranker = opts.fallbackReranker;
  }

  async rerank(
    query: string,
    candidates: readonly RerankCandidate[],
    opts: RerankOptions = {},
  ): Promise<RerankResponse> {
    const t0 = performance.now();
    if (candidates.length === 0) {
      return {
        results: [],
        indices: [],
        latencyMs: 0,
        model: this.model,
        cached: false,
        degraded: false,
      };
    }

    const windowCap = opts.candidateWindow !== undefined
      ? clampCandidateWindow(opts.candidateWindow)
      : this.candidateWindow;
    const windowed = candidates.slice(0, windowCap);
    const topK = opts.topK !== undefined ? Math.max(1, Math.min(opts.topK, windowed.length)) : windowed.length;

    const cacheKey = this.cache ? buildRerankCacheKey(this.model, query, windowed) : null;
    if (this.cache && cacheKey) {
      const hit = this.cache.get(cacheKey);
      if (hit) {
        const sliced = hit.results.slice(0, topK);
        return {
          ...hit,
          results: sliced,
          indices: sliced.map((r) => r.index),
          latencyMs: round4(performance.now() - t0),
          cached: true,
        };
      }
    }

    const budgetMs = Math.max(10, opts.timeoutMs ?? this.timeoutMs);
    const deadlineMs = performance.now() + budgetMs;

    try {
      const allScored: RerankResultItem[] = [];
      for (let offset = 0; offset < windowed.length; offset += this.batchSize) {
        const remainingMs = deadlineMs - performance.now();
        if (remainingMs <= 5) {
          throw new Error(`rerank timeout budget (${budgetMs}ms) exhausted before batch at offset ${offset}`);
        }
        const batch = windowed.slice(offset, offset + this.batchSize);
        const batchItems = await this.rerankBatch(query, batch, offset, remainingMs, opts.signal);
        allScored.push(...batchItems);
      }

      allScored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.index - b.index;
      });

      const fullResponse: RerankResponse = {
        results: allScored,
        indices: allScored.map((r) => r.index),
        latencyMs: round4(performance.now() - t0),
        model: this.model,
        cached: false,
        degraded: false,
      };

      if (this.cache && cacheKey) {
        this.cache.set(
          cacheKey,
          fullResponse,
          windowed.map((c) => c.id),
        );
      }

      const sliced = allScored.slice(0, topK);
      return {
        ...fullResponse,
        results: sliced,
        indices: sliced.map((r) => r.index),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (this.fallbackReranker) {
        const fb = await this.fallbackReranker.rerank(query, windowed, {
          ...opts,
          topK,
          candidateWindow: windowCap,
        });
        return {
          ...fb,
          latencyMs: round4(performance.now() - t0),
          degraded: true,
          fallbackReason: reason,
        };
      }
      return fallbackByBaseScore(windowed, topK, this.model, performance.now() - t0, reason);
    }
  }

  private async rerankBatch(
    query: string,
    batch: readonly RerankCandidate[],
    offset: number,
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): Promise<RerankResultItem[]> {
    const timeoutSignal = AbortSignal.timeout(Math.max(5, Math.floor(timeoutMs)));
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const body =
      this.protocol === "tei"
        ? { query, texts: batch.map((c) => c.text), truncate: true }
        : { model: this.model, query, documents: batch.map((c) => c.text), top_n: batch.length };

    const res = await this.fetchImpl(this.endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`reranker HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const payload = (await res.json()) as unknown;
    const rawItems = parseRerankHttpPayload(payload, batch.length);
    const byLocalIndex = new Map<number, number>();
    for (const item of rawItems) {
      if (!byLocalIndex.has(item.index)) {
        byLocalIndex.set(item.index, item.score);
      }
    }

    return batch.map((candidate, localIdx) => {
      const rawScore = byLocalIndex.get(localIdx) ?? candidate.baseScore ?? 0;
      const normalized = normalizeCrossEncoderScore(rawScore);
      return {
        index: offset + localIdx,
        id: candidate.id,
        score: round4(normalized),
        rawScore: round4(rawScore),
      };
    });
  }
}

function normalizeCrossEncoderScore(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  if (raw >= 0 && raw <= 1) return raw;
  // Logit-like unbounded scores from TEI/cross-encoders map smoothly via sigmoid.
  return 1 / (1 + Math.exp(-raw));
}

function parseRerankHttpPayload(payload: unknown, batchLen: number): Array<{ index: number; score: number }> {
  let rows: unknown[];
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.results)) {
      rows = obj.results;
    } else if (Array.isArray(obj.data)) {
      rows = obj.data;
    } else {
      throw new Error("reranker response missing results array");
    }
  } else {
    throw new Error("reranker response is not JSON object or array");
  }

  const parsed: Array<{ index: number; score: number }> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const idx = typeof r.index === "number" ? r.index : -1;
    const score =
      typeof r.relevance_score === "number"
        ? r.relevance_score
        : typeof r.score === "number"
          ? r.score
          : NaN;
    if (idx >= 0 && idx < batchLen && Number.isFinite(score)) {
      parsed.push({ index: idx, score });
    }
  }
  if (parsed.length === 0 && batchLen > 0) {
    throw new Error("reranker response contained no valid scored items");
  }
  return parsed;
}

function fallbackByBaseScore(
  windowed: readonly RerankCandidate[],
  topK: number,
  model: string,
  elapsedMs: number,
  reason: string,
): RerankResponse {
  const n = windowed.length;
  const items: RerankResultItem[] = windowed.map((c, idx) => ({
    index: idx,
    id: c.id,
    score: round4(c.baseScore !== undefined ? clamp01(c.baseScore) : clamp01(1 - idx / Math.max(1, n))),
  }));
  items.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });
  const sliced = items.slice(0, topK);
  return {
    results: sliced,
    indices: sliced.map((r) => r.index),
    latencyMs: round4(elapsedMs),
    model,
    cached: false,
    degraded: true,
    fallbackReason: reason,
  };
}

// ---- Deterministic Offline Cross-Encoder Reranker (CI / Dev) -----------------------------

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "do", "does", "did", "to", "of", "in", "on", "at", "by", "for", "with",
  "and", "or", "but", "as", "if", "that", "this", "what", "where", "when",
  "who", "whom", "which", "why", "how", "about", "from", "into",
]);

const NEGATION_CUES = new Set([
  "not", "no", "never", "none", "neither", "nobody", "nothing", "nowhere",
  "without", "hardly", "barely", "stopped", "quit", "left", "former", "formerly",
  "used", "dont", "doesn", "didn", "isn", "aren", "wasn", "weren", "won", "can", "cannot",
]);

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return raw.map((t) => {
    if (t.length > 4 && t.endsWith("ing")) return t.slice(0, -3);
    if (t.length > 3 && t.endsWith("ed")) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
    return t;
  });
}

function contentTokens(tokens: readonly string[]): string[] {
  const filtered = tokens.filter((t) => !STOP_WORDS.has(t));
  return filtered.length > 0 ? filtered : [...tokens];
}

function bigrams(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    out.add(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out;
}

function computeProximityScore(queryTerms: readonly string[], docTokens: readonly string[]): number {
  if (queryTerms.length <= 1 || docTokens.length === 0) {
    return queryTerms.length === 1 && docTokens.includes(queryTerms[0]!) ? 1 : 0;
  }
  const positions = new Map<string, number[]>();
  for (let i = 0; i < docTokens.length; i++) {
    const tok = docTokens[i]!;
    if (!positions.has(tok)) positions.set(tok, []);
    positions.get(tok)!.push(i);
  }
  const matchedPosLists: number[][] = [];
  for (const qt of queryTerms) {
    const p = positions.get(qt);
    if (p && p.length > 0) matchedPosLists.push(p);
  }
  if (matchedPosLists.length < 2) {
    return matchedPosLists.length === 1 ? 0.25 : 0;
  }
  // Find minimum span covering one occurrence of each matched query term.
  let minSpan = Infinity;
  const indices = new Array<number>(matchedPosLists.length).fill(0);
  for (;;) {
    let minVal = Infinity;
    let maxVal = -Infinity;
    let minList = 0;
    for (let i = 0; i < matchedPosLists.length; i++) {
      const val = matchedPosLists[i]![indices[i]!]!;
      if (val < minVal) {
        minVal = val;
        minList = i;
      }
      if (val > maxVal) maxVal = val;
    }
    minSpan = Math.min(minSpan, maxVal - minVal + 1);
    indices[minList]!++;
    if (indices[minList]! >= matchedPosLists[minList]!.length) break;
  }
  const idealSpan = matchedPosLists.length;
  const tightness = idealSpan / Math.max(idealSpan, minSpan);
  const coverage = matchedPosLists.length / queryTerms.length;
  return clamp01(tightness * coverage);
}

function hasLocalNegationMismatch(
  queryContent: readonly string[],
  queryHasNegation: boolean,
  docTokens: readonly string[],
): boolean {
  if (queryHasNegation) return false;
  const querySet = new Set(queryContent);
  for (let i = 0; i < docTokens.length; i++) {
    const tok = docTokens[i]!;
    if (!NEGATION_CUES.has(tok)) continue;
    // Check next 3 tokens for a negated query content term or "used to <term>".
    const windowEnd = Math.min(docTokens.length, i + 4);
    for (let j = i + 1; j < windowEnd; j++) {
      if (querySet.has(docTokens[j]!)) return true;
    }
  }
  return false;
}

export interface DeterministicRerankerOptions {
  model?: string;
  candidateWindow?: number;
  cache?: RerankCache;
  recencyHalfLifeDays?: number;
}

/**
 * Deterministic cross-encoder approximation for offline CI & dev.
 * Combines token overlap, contiguous phrase/bigram match, term proximity,
 * negation sensitivity, recency, and optional baseScore.
 */
export class DeterministicCrossEncoderReranker implements Reranker {
  readonly model: string;
  private readonly candidateWindow: number;
  private readonly cache?: RerankCache;
  private readonly halfLifeDays: number;

  constructor(opts: DeterministicRerankerOptions = {}) {
    this.model = opts.model ?? "deterministic-cross-encoder-v1";
    this.candidateWindow = clampCandidateWindow(opts.candidateWindow);
    this.cache = opts.cache;
    this.halfLifeDays = Math.max(1, opts.recencyHalfLifeDays ?? 90);
  }

  async rerank(
    query: string,
    candidates: readonly RerankCandidate[],
    opts: RerankOptions = {},
  ): Promise<RerankResponse> {
    const t0 = performance.now();
    if (candidates.length === 0) {
      return {
        results: [],
        indices: [],
        latencyMs: 0,
        model: this.model,
        cached: false,
        degraded: false,
      };
    }

    const windowCap = opts.candidateWindow !== undefined
      ? clampCandidateWindow(opts.candidateWindow)
      : this.candidateWindow;
    const windowed = candidates.slice(0, windowCap);
    const topK = opts.topK !== undefined ? Math.max(1, Math.min(opts.topK, windowed.length)) : windowed.length;

    const cacheKey = this.cache ? buildRerankCacheKey(this.model, query, windowed) : null;
    if (this.cache && cacheKey) {
      const hit = this.cache.get(cacheKey);
      if (hit) {
        const sliced = hit.results.slice(0, topK);
        return {
          ...hit,
          results: sliced,
          indices: sliced.map((r) => r.index),
          latencyMs: round4(performance.now() - t0),
          cached: true,
        };
      }
    }

    const qAllTokens = tokenize(query);
    const qTerms = [...new Set(contentTokens(qAllTokens))];
    const qBigrams = bigrams(qAllTokens);
    const normQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
    const queryHasNegation = qAllTokens.some((t) => NEGATION_CUES.has(t));
    const refMs = opts.referenceNow ? new Date(opts.referenceNow).getTime() : Date.now();

    const scored: RerankResultItem[] = windowed.map((c, idx) => {
      const dAllTokens = tokenize(c.text);
      const dSet = new Set(dAllTokens);
      const dBigrams = bigrams(dAllTokens);

      // 1. Token overlap
      const matchedCount = qTerms.filter((qt) => dSet.has(qt)).length;
      const overlap = qTerms.length > 0 ? matchedCount / qTerms.length : 0;

      // 2. Contiguous phrase & bigram overlap
      const normDoc = c.text.trim().toLowerCase().replace(/\s+/g, " ");
      const exactPhrase = normQuery.length >= 4 && normDoc.includes(normQuery) ? 1 : 0;
      let bigramOverlap = 0;
      if (qBigrams.size > 0) {
        let bgHits = 0;
        for (const bg of qBigrams) if (dBigrams.has(bg)) bgHits++;
        bigramOverlap = bgHits / qBigrams.size;
      }
      const phraseScore = Math.max(exactPhrase, bigramOverlap);

      // 3. Term proximity
      const proximity = computeProximityScore(qTerms, dAllTokens);

      // 4. Recency tie-breaker
      let recency = 0.5;
      const anchorStr = c.validFrom ?? c.updatedAt ?? c.createdAt;
      if (anchorStr) {
        const anchorMs = Date.parse(anchorStr);
        if (Number.isFinite(anchorMs) && Number.isFinite(refMs)) {
          const ageDays = Math.max(0, (refMs - anchorMs) / 86_400_000);
          recency = Math.exp(-(Math.LN2 / this.halfLifeDays) * ageDays);
        }
      }

      // 5. Negation mismatch penalty
      const negated = hasLocalNegationMismatch(qTerms, queryHasNegation, dAllTokens);
      const negationFactor = negated ? 0.55 : 1.0;

      const basePart = c.baseScore !== undefined ? clamp01(c.baseScore) : overlap;
      const rawCombined =
        (0.38 * overlap + 0.24 * phraseScore + 0.22 * proximity + 0.06 * recency + 0.1 * basePart) *
        negationFactor;

      return {
        index: idx,
        id: c.id,
        score: round4(clamp01(rawCombined)),
      };
    });

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });

    const fullResponse: RerankResponse = {
      results: scored,
      indices: scored.map((r) => r.index),
      latencyMs: round4(performance.now() - t0),
      model: this.model,
      cached: false,
      degraded: false,
    };

    if (this.cache && cacheKey) {
      this.cache.set(
        cacheKey,
        fullResponse,
        windowed.map((c) => c.id),
      );
    }

    const sliced = scored.slice(0, topK);
    return {
      ...fullResponse,
      results: sliced,
      indices: sliced.map((r) => r.index),
    };
  }
}
