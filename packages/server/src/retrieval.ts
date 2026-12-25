import type { SearchFiltersInput, SignalWeightsInput } from "./schemas.js";

export type SignalName = "vector" | "bm25" | "entity" | "recency" | "temporal";
export type SignalWeights = Record<SignalName, number>;
export type SignalScores = Record<SignalName, number>;

export interface MemoryRecord {
  id?: string;
  namespace: string;
  key: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  embedded: boolean;
  validFrom?: string | null;
  validTo?: string | null;
  ingestedAt?: string;
  supersedesId?: string | null;
  supersededById?: string | null;
  speaker?: string | null;
  category?: string | null;
  confidence?: number | null;
  trustLevel?: "trusted" | "untrusted" | "quarantined";
  quarantinedReason?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  piiFlags?: string[];
}

export interface RetrievalCandidate {
  id: string;
  memory: MemoryRecord;
  similarity: number | null;
  bm25Raw: number | null;
  bm25MatchedTerms: number;
  entityBoost?: number;
}

export interface QuerySignalHints {
  entities: string[];
  quotedPhrases: string[];
  years: number[];
  prefersHistorical: boolean;
  prefersCurrent: boolean;
}

export interface SignalContext {
  query: string;
  asOf?: string;
  timeRange?: { from?: string; to?: string };
  filters?: SearchFiltersInput;
  vectorAvailable: boolean;
  bm25QueryTermCount: number;
  bm25SumQueryIdf: number;
  maxSimilarity: number;
  maxBm25Raw: number;
  nowMs: number;
  queryHints: QuerySignalHints;
  hasEntityBoost?: boolean;
}

export interface RetrievalSignal {
  readonly name: SignalName;
  score(candidate: RetrievalCandidate, ctx: SignalContext): number;
}

export interface RankedHit {
  memory: MemoryRecord;
  score: number;
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
  signals?: SignalScores;
  rerankScore?: number | null;
  explain?: {
    bm25Raw: number | null;
    bm25MatchedTerms: number;
    signals: SignalScores;
    weightsUsed: Partial<SignalWeights>;
    signalContributions?: SignalScores;
    whyIncluded?: string;
    rerankScore?: number | null;
    rerankRank?: number;
  };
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

export interface RetrievalOutput {
  hits: RankedHit[];
  confidence: number;
  abstained: boolean;
  abstentionReason?: string;
  context?: AssembledContext;
}

export const DEFAULT_SIGNAL_WEIGHTS: SignalWeights = {
  vector: 0.45,
  bm25: 0.35,
  entity: 0.15,
  recency: 0.08,
  temporal: 0.12,
};

export const DEFAULT_ABSTENTION_THRESHOLD = 0.22;
export const DEFAULT_RECENCY_HALF_LIFE_DAYS = 90;

const QUESTION_STOP_WORDS = new Set([
  "What", "Where", "When", "Who", "Whom", "Whose", "Which", "Why", "How",
  "Does", "Did", "Do", "Is", "Are", "Was", "Were", "Can", "Could", "Would",
  "Should", "Will", "The", "A", "An", "Tell", "Show", "List", "Find", "Give",
  "Has", "Have", "Had", "Please", "Explain", "Describe",
]);

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

export function extractQueryHints(query: string): QuerySignalHints {
  const quotedPhrases: string[] = [];
  for (const m of query.matchAll(/"([^"]{2,100})"/g)) {
    if (m[1]) quotedPhrases.push(m[1].trim().toLowerCase());
  }

  const entities = new Set<string>();
  for (const m of query.matchAll(/\b([A-Z][A-Za-z0-9_.-]{1,63})\b/g)) {
    const word = m[1]!;
    if (!QUESTION_STOP_WORDS.has(word)) entities.add(word.toLowerCase());
  }
  for (const m of query.matchAll(/\b([A-Za-z0-9]+[-_:][A-Za-z0-9._:-]+)\b/g)) {
    entities.add(m[1]!.toLowerCase());
  }

  const years: number[] = [];
  for (const m of query.matchAll(/\b((?:19|20)\d{2})\b/g)) {
    years.push(Number(m[1]));
  }

  const prefersHistorical = /\b(previously|used to|formerly|back in|last year|before|earlier|in (?:19|20)\d{2})\b/i.test(query);
  const prefersCurrent = /\b(now|currently|today|present|latest|still)\b/i.test(query);

  return {
    entities: [...entities],
    quotedPhrases,
    years,
    prefersHistorical,
    prefersCurrent,
  };
}

export const vectorSignal: RetrievalSignal = {
  name: "vector",
  score(candidate) {
    if (candidate.similarity === null) return 0;
    return clamp01(candidate.similarity);
  },
};

export const bm25Signal: RetrievalSignal = {
  name: "bm25",
  score(candidate, ctx) {
    if (candidate.bm25Raw === null || candidate.bm25Raw <= 0) return 0;
    const denom = Math.max(0.1, ctx.bm25SumQueryIdf * 1.05);
    return clamp01(candidate.bm25Raw / denom);
  },
};

export const entitySignal: RetrievalSignal = {
  name: "entity",
  score(candidate, ctx) {
    const m = candidate.memory;
    const checks: boolean[] = [];
    const haystack = [
      m.text,
      m.key,
      m.source,
      m.speaker ?? "",
      m.category ?? "",
      m.userId ?? "",
      m.sessionId ?? "",
      m.agentId ?? "",
      JSON.stringify(m.metadata ?? {}),
    ]
      .join(" ")
      .toLowerCase();

    for (const ent of ctx.queryHints.entities) {
      checks.push(haystack.includes(ent));
    }
    for (const phrase of ctx.queryHints.quotedPhrases) {
      checks.push(haystack.includes(phrase));
    }

    const f = ctx.filters;
    if (f?.category) checks.push((m.category ?? String(m.metadata?.category ?? "")) === f.category);
    if (f?.speaker) checks.push((m.speaker ?? String(m.metadata?.speaker ?? "")) === f.speaker);
    if (f?.userId) checks.push((m.userId ?? String(m.metadata?.userId ?? "")) === f.userId);
    if (f?.sessionId) checks.push((m.sessionId ?? String(m.metadata?.sessionId ?? "")) === f.sessionId);
    if (f?.agentId) checks.push((m.agentId ?? String(m.metadata?.agentId ?? "")) === f.agentId);
    if (f?.metadata) {
      for (const [k, v] of Object.entries(f.metadata)) {
        checks.push(JSON.stringify(m.metadata?.[k]) === JSON.stringify(v));
      }
    }

    const boost = candidate.entityBoost ?? 0;
    if (checks.length === 0) return clamp01(boost);
    const hits = checks.filter(Boolean).length;
    return clamp01(Math.max(hits / checks.length, boost));
  },
};

export const recencySignal: RetrievalSignal = {
  name: "recency",
  score(candidate, ctx) {
    const m = candidate.memory;
    const anchorStr = m.validFrom ?? m.updatedAt ?? m.createdAt;
    const anchorMs = Date.parse(anchorStr);
    if (!Number.isFinite(anchorMs)) return 0.5;
    const refMs = ctx.asOf ? Date.parse(ctx.asOf) : ctx.nowMs;
    if (!Number.isFinite(refMs)) return 0.5;
    if (anchorMs > refMs) return 0.4;
    const ageDays = Math.max(0, (refMs - anchorMs) / 86_400_000);
    return clamp01(Math.exp(-(Math.LN2 / DEFAULT_RECENCY_HALF_LIFE_DAYS) * ageDays));
  },
};

export const temporalSignal: RetrievalSignal = {
  name: "temporal",
  score(candidate, ctx) {
    const m = candidate.memory;
    const isSuperseded = Boolean(m.validTo) || Boolean(m.supersededById);

    if (ctx.asOf) {
      const asOfMs = Date.parse(ctx.asOf);
      const fromMs = m.validFrom ? Date.parse(m.validFrom) : Date.parse(m.createdAt);
      const toMs = m.validTo ? Date.parse(m.validTo) : Infinity;
      if (Number.isFinite(asOfMs) && fromMs <= asOfMs && asOfMs < toMs) {
        return m.validFrom ? 1.0 : 0.9;
      }
      return 0.1;
    }

    if (ctx.timeRange && (ctx.timeRange.from || ctx.timeRange.to)) {
      const rangeFrom = ctx.timeRange.from ? Date.parse(ctx.timeRange.from) : -Infinity;
      const rangeTo = ctx.timeRange.to ? Date.parse(ctx.timeRange.to) : Infinity;
      const fromMs = m.validFrom ? Date.parse(m.validFrom) : Date.parse(m.createdAt);
      const toMs = m.validTo ? Date.parse(m.validTo) : Infinity;
      if (fromMs <= rangeTo && toMs >= rangeFrom) return 1.0;
      return 0.1;
    }

    if (ctx.queryHints.years.length > 0 && !ctx.queryHints.prefersCurrent) {
      const year = ctx.queryHints.years[0]!;
      const yearStart = Date.UTC(year, 0, 1, 0, 0, 0, 0);
      const yearEnd = Date.UTC(year, 11, 31, 23, 59, 59, 999);
      if (m.validFrom || m.validTo) {
        const fromMs = m.validFrom ? Date.parse(m.validFrom) : Date.parse(m.createdAt);
        const toMs = m.validTo ? Date.parse(m.validTo) : Infinity;
        if (fromMs <= yearEnd && toMs >= yearStart) return 1.0;
        return 0.1;
      }
      if (m.text.includes(String(year))) return 0.95;
      return 0.5;
    }

    if (ctx.queryHints.prefersHistorical && isSuperseded) {
      return 0.85;
    }

    return isSuperseded ? 0.15 : 1.0;
  },
};

export const DEFAULT_SIGNALS: readonly RetrievalSignal[] = [
  vectorSignal,
  bm25Signal,
  entitySignal,
  recencySignal,
  temporalSignal,
];

function computeCalibratedConfidence(
  top: { candidate: RetrievalCandidate; signals: SignalScores },
  ctx: SignalContext,
): number {
  const { candidate, signals } = top;
  const vecEv =
    candidate.similarity === null
      ? null
      : candidate.similarity <= 0.18
        ? 0
        : clamp01((candidate.similarity - 0.18) / 0.62);
  const bm25Ev = candidate.bm25MatchedTerms > 0 ? clamp01(0.3 + 0.7 * signals.bm25) : 0;
  const lexicalOrEntity = Math.max(bm25Ev, signals.entity);

  let base: number;
  if (vecEv !== null) {
    base = 0.55 * Math.max(vecEv, lexicalOrEntity) + 0.35 * ((vecEv + lexicalOrEntity) / 2) + 0.1 * signals.temporal;
  } else {
    base = 0.85 * lexicalOrEntity + 0.15 * signals.temporal;
  }

  return clamp01(base * (0.75 + 0.25 * signals.temporal));
}

export interface RankAndAssembleOptions {
  limit: number;
  weights?: SignalWeightsInput;
  abstentionThreshold?: number;
  explain?: boolean;
  assembleContext?: boolean;
  tokenBudget?: number;
  signals?: readonly RetrievalSignal[];
}

export function scoreAndRankCandidates(
  candidates: RetrievalCandidate[],
  ctx: SignalContext,
  opts: RankAndAssembleOptions,
): RetrievalOutput {
  const threshold = opts.abstentionThreshold ?? DEFAULT_ABSTENTION_THRESHOLD;
  if (candidates.length === 0) {
    return {
      hits: [],
      confidence: 0,
      abstained: true,
      abstentionReason: "No matching memories found in namespace",
      ...(opts.assembleContext
        ? {
            context: {
              text: "",
              tokensUsed: 0,
              tokenBudget: opts.tokenBudget ?? 4_000,
              dedupedCount: 0,
              items: [],
            },
          }
        : {}),
    };
  }

  const weights: SignalWeights = {
    vector: opts.weights?.vector ?? DEFAULT_SIGNAL_WEIGHTS.vector,
    bm25: opts.weights?.bm25 ?? DEFAULT_SIGNAL_WEIGHTS.bm25,
    entity: opts.weights?.entity ?? DEFAULT_SIGNAL_WEIGHTS.entity,
    recency: opts.weights?.recency ?? DEFAULT_SIGNAL_WEIGHTS.recency,
    temporal: opts.weights?.temporal ?? DEFAULT_SIGNAL_WEIGHTS.temporal,
  };

  const entityActive =
    weights.entity > 0 &&
    (ctx.queryHints.entities.length > 0 ||
      ctx.queryHints.quotedPhrases.length > 0 ||
      Boolean(ctx.filters) ||
      Boolean(ctx.hasEntityBoost));

  const activeWeights: Partial<SignalWeights> = {
    ...(ctx.vectorAvailable && weights.vector > 0 ? { vector: weights.vector } : {}),
    ...(ctx.bm25QueryTermCount > 0 && weights.bm25 > 0 ? { bm25: weights.bm25 } : {}),
    ...(entityActive ? { entity: weights.entity } : {}),
    ...(weights.recency > 0 ? { recency: weights.recency } : {}),
    ...(weights.temporal > 0 ? { temporal: weights.temporal } : {}),
  };

  const totalActiveWeight = Object.values(activeWeights).reduce((a, b) => a + (b ?? 0), 0) || 1;
  const signalImpls = opts.signals ?? DEFAULT_SIGNALS;
  const signalMap = new Map(signalImpls.map((s) => [s.name, s]));

  const scored = candidates.map((candidate) => {
    const rawSignals: SignalScores = {
      vector: signalMap.get("vector")?.score(candidate, ctx) ?? 0,
      bm25: signalMap.get("bm25")?.score(candidate, ctx) ?? 0,
      entity: signalMap.get("entity")?.score(candidate, ctx) ?? 0,
      recency: signalMap.get("recency")?.score(candidate, ctx) ?? 0,
      temporal: signalMap.get("temporal")?.score(candidate, ctx) ?? 0,
    };

    const vecRankPart =
      candidate.similarity === null
        ? 0
        : 0.5 * rawSignals.vector + 0.5 * (ctx.maxSimilarity > 0 ? rawSignals.vector / ctx.maxSimilarity : 0);
    const bm25RankPart =
      candidate.bm25Raw === null || candidate.bm25Raw <= 0
        ? 0
        : 0.5 * rawSignals.bm25 + 0.5 * (ctx.maxBm25Raw > 0 ? candidate.bm25Raw / ctx.maxBm25Raw : 0);

    let weightedSum = 0;
    if (activeWeights.vector) weightedSum += activeWeights.vector * vecRankPart;
    if (activeWeights.bm25) weightedSum += activeWeights.bm25 * bm25RankPart;
    if (activeWeights.entity) weightedSum += activeWeights.entity * rawSignals.entity;
    if (activeWeights.recency) weightedSum += activeWeights.recency * rawSignals.recency;
    if (activeWeights.temporal) weightedSum += activeWeights.temporal * rawSignals.temporal;

    const score = clamp01(weightedSum / totalActiveWeight);
    const matched: Array<"vector" | "keyword"> = [
      ...(candidate.similarity !== null ? (["vector"] as const) : []),
      ...(candidate.bm25Raw !== null && candidate.bm25Raw > 0 ? (["keyword"] as const) : []),
    ];

    const roundedSignals: SignalScores = {
      vector: round4(rawSignals.vector),
      bm25: round4(rawSignals.bm25),
      entity: round4(rawSignals.entity),
      recency: round4(rawSignals.recency),
      temporal: round4(rawSignals.temporal),
    };

    return {
      candidate,
      rawSignals,
      hit: {
        memory: candidate.memory,
        score: round4(score),
        similarity: candidate.similarity === null ? null : round4(candidate.similarity),
        matched,
        ...(opts.explain
          ? {
              signals: roundedSignals,
              explain: {
                bm25Raw: candidate.bm25Raw === null ? null : round4(candidate.bm25Raw),
                bm25MatchedTerms: candidate.bm25MatchedTerms,
                signals: roundedSignals,
                weightsUsed: activeWeights,
              },
            }
          : {}),
      } satisfies RankedHit,
    };
  });

  const nonZero = scored.filter((s) => s.hit.score > 0);
  if (nonZero.length === 0) {
    return {
      hits: [],
      confidence: 0,
      abstained: true,
      abstentionReason: "No candidate memories scored above zero for active retrieval signals",
      ...(opts.assembleContext
        ? {
            context: {
              text: "",
              tokensUsed: 0,
              tokenBudget: opts.tokenBudget ?? 4_000,
              dedupedCount: 0,
              items: [],
            },
          }
        : {}),
    };
  }

  nonZero.sort((a, b) => {
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
    return a.candidate.memory.key.localeCompare(b.candidate.memory.key);
  });

  const top = nonZero[0]!;
  const confidence = round4(computeCalibratedConfidence({ candidate: top.candidate, signals: top.rawSignals }, ctx));
  const abstained = confidence < threshold;

  if (abstained) {
    return {
      hits: [],
      confidence,
      abstained: true,
      abstentionReason: `Top retrieval confidence ${confidence.toFixed(3)} is below threshold ${threshold.toFixed(3)}`,
      ...(opts.assembleContext
        ? {
            context: {
              text: "",
              tokensUsed: 0,
              tokenBudget: opts.tokenBudget ?? 4_000,
              dedupedCount: 0,
              items: [],
            },
          }
        : {}),
    };
  }

  const hits = nonZero.slice(0, opts.limit).map((s) => s.hit);
  const context = opts.assembleContext
    ? assembleContext(hits, { tokenBudget: opts.tokenBudget ?? 4_000 })
    : undefined;

  return {
    hits,
    confidence,
    abstained: false,
    ...(context ? { context } : {}),
  };
}

/** Deterministic token estimator (~4 chars per token). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function normalizeForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function formatValidityTag(m: MemoryRecord): string {
  if (m.validFrom || m.validTo) {
    const from = m.validFrom ? m.validFrom.slice(0, 10) : "..";
    const to = m.validTo ? m.validTo.slice(0, 10) : "present";
    return `[valid: ${from}..${to}]`;
  }
  return `[recorded: ${m.createdAt.slice(0, 10)}]`;
}

export function formatContextLine(m: MemoryRecord): string {
  const validity = formatValidityTag(m);
  const metaParts = [`source: ${m.source}`];
  if (m.speaker) metaParts.push(`speaker: ${m.speaker}`);
  metaParts.push(`key: ${m.key}`);
  return `- ${validity} (${metaParts.join(", ")}) ${m.text}`;
}

export function assembleContext(hits: RankedHit[], opts: { tokenBudget?: number } = {}): AssembledContext {
  const tokenBudget = opts.tokenBudget ?? 4_000;
  const selected: Array<{ item: ContextItem; memory: MemoryRecord }> = [];
  const seenNormalized: Array<{ norm: string; tokens: Set<string>; memory: MemoryRecord }> = [];
  let dedupedCount = 0;
  let totalChars = 0;

  for (const hit of hits) {
    const m = hit.memory;
    const norm = normalizeForDedupe(m.text);
    const tSet = tokenSet(norm);

    const isDupe = seenNormalized.some((prev) => {
      if (prev.norm === norm) return true;
      if (jaccard(prev.tokens, tSet) >= 0.85) return true;
      if (m.id && prev.memory.supersedesId === m.id) return true;
      if (prev.memory.id && m.supersededById === prev.memory.id) return true;
      return false;
    });

    if (isDupe) {
      dedupedCount++;
      continue;
    }

    const formatted = formatContextLine(m);
    const lineTokens = estimateTokens(formatted);
    const nextChars = totalChars + (selected.length > 0 ? 1 : 0) + formatted.length;
    if (Math.ceil(nextChars / 4) > tokenBudget) {
      continue;
    }

    seenNormalized.push({ norm, tokens: tSet, memory: m });
    totalChars = nextChars;
    selected.push({
      memory: m,
      item: {
        key: m.key,
        namespace: m.namespace,
        text: m.text,
        source: m.source,
        ...(m.speaker !== undefined ? { speaker: m.speaker } : {}),
        ...(m.category !== undefined ? { category: m.category } : {}),
        ...(m.validFrom !== undefined ? { validFrom: m.validFrom } : {}),
        ...(m.validTo !== undefined ? { validTo: m.validTo } : {}),
        createdAt: m.createdAt,
        score: hit.score,
        tokens: lineTokens,
        formatted,
      },
    });
  }

  // Order selected facts chronologically by event time (validFrom ?? createdAt).
  selected.sort((a, b) => {
    const ta = Date.parse(a.memory.validFrom ?? a.memory.createdAt);
    const tb = Date.parse(b.memory.validFrom ?? b.memory.createdAt);
    if (ta !== tb) return ta - tb;
    const ca = Date.parse(a.memory.createdAt);
    const cb = Date.parse(b.memory.createdAt);
    if (ca !== cb) return ca - cb;
    return a.item.key.localeCompare(b.item.key);
  });

  const items = selected.map((s) => s.item);
  const text = items.map((i) => i.formatted).join("\n");
  const tokensUsed = text ? estimateTokens(text) : 0;

  return {
    text,
    tokensUsed,
    tokenBudget,
    dedupedCount,
    items,
  };
}
