import type pg from "pg";
import type { Principal } from "./auth.js";
import { PostgresBm25Backend, type Bm25Backend } from "./bm25.js";
import type { Queryable } from "./db.js";
import { toVectorLiteral, type Embedder } from "./embedding.js";
import type { RerankResponse } from "./reranker.js";
import {
  DEFAULT_ABSTENTION_THRESHOLD,
  DEFAULT_SIGNAL_WEIGHTS,
  bm25Signal,
  clamp01,
  entitySignal,
  extractQueryHints,
  recencySignal,
  round4,
  scoreAndRankCandidates,
  temporalSignal,
  vectorSignal,
  type MemoryRecord,
  type RankedHit,
  type RetrievalCandidate,
  type RetrievalOutput,
  type SignalContext,
  type SignalName,
  type SignalScores,
  type SignalWeights,
} from "./retrieval.js";
import { withTenantTx } from "./rls.js";
import type { SearchFiltersInput, SignalWeightsInput } from "./schemas.js";
import { ScopeAuthorizer, type ScopeActor } from "./scopes.js";

export type WhyNotReason =
  | "not_found"
  | "scope_denied"
  | "expired"
  | "quarantined"
  | "superseded"
  | "below_min_similarity"
  | "below_abstention"
  | "out_of_top_k"
  | "included";

export type DiagnosticExclusionReason = Exclude<WhyNotReason, "included">;

export interface FormattedHitExplain {
  rank: number;
  key: string;
  namespace: string;
  finalScore: number;
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
  bm25Raw: number | null;
  bm25MatchedTerms: number;
  signals: SignalScores;
  signalContributions: SignalScores;
  weightsUsed: Partial<SignalWeights>;
  rerankScore?: number;
  rerankRank?: number;
  whyIncluded: string;
}

export interface FormattedSearchExplain {
  abstained: boolean;
  abstentionReason?: string;
  confidence: number;
  rewrittenQuery?: string;
  reranked: boolean;
  rerankModel?: string;
  hits: FormattedHitExplain[];
}

export interface WhyNotOptions {
  limit?: number;
  minSimilarity?: number;
  asOf?: string;
  timeRange?: { from?: string; to?: string };
  weights?: SignalWeightsInput;
  abstentionThreshold?: number;
  includeQuarantined?: boolean;
  filters?: SearchFiltersInput;
  actor?: ScopeActor;
  embedder?: Embedder;
  nowMs?: number;
}

export interface WhyNotResult {
  found: boolean;
  included: boolean;
  reason: WhyNotReason;
  reasons: DiagnosticExclusionReason[];
  memoryKey: string;
  namespace: string;
  query: string;
  rank: number | null;
  limit: number;
  score: number | null;
  similarity: number | null;
  bm25Raw: number | null;
  bm25MatchedTerms: number;
  confidence: number | null;
  abstentionThreshold: number;
  signals: SignalScores | null;
  details: string;
  supersededById?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  expiresAt?: string | null;
  trustLevel?: string;
}

export interface ExplainServiceDeps {
  embedder?: Embedder;
  scopeAuthorizer?: ScopeAuthorizer;
  bm25?: Bm25Backend;
  useRls?: boolean;
}

type Row = Record<string, any>;

function toIso(v: unknown): string | null {
  return v ? new Date(v as string | number | Date).toISOString() : null;
}

function rowToMemory(r: Row): MemoryRecord {
  return {
    id: r.id ? String(r.id) : undefined,
    namespace: String(r.namespace),
    key: String(r.key),
    text: String(r.text),
    source: String(r.source),
    metadata: (r.metadata ?? {}) as Record<string, unknown>,
    revision: Number(r.revision),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    expiresAt: toIso(r.expires_at),
    embedded: Boolean(r.embedded),
    validFrom: toIso(r.valid_from),
    validTo: toIso(r.valid_to),
    ingestedAt: r.ingested_at ? new Date(r.ingested_at).toISOString() : undefined,
    supersedesId: r.supersedes_id ? String(r.supersedes_id) : null,
    supersededById: r.superseded_by_id ? String(r.superseded_by_id) : null,
    speaker: r.speaker ?? null,
    category: r.category ?? null,
    confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
    trustLevel: r.trust_level ?? "trusted",
    quarantinedReason: r.quarantined_reason ?? null,
    userId: r.user_id ?? null,
    sessionId: r.session_id ?? null,
    agentId: r.agent_id ?? null,
  };
}

function buildWhyIncludedSummary(signals: SignalScores, matched: readonly ("vector" | "keyword")[], bm25MatchedTerms: number): string {
  const parts: string[] = [];
  if (matched.includes("vector") && signals.vector > 0) {
    parts.push(`vector=${signals.vector.toFixed(2)}`);
  }
  if (matched.includes("keyword") && signals.bm25 > 0) {
    parts.push(`bm25=${signals.bm25.toFixed(2)} (${bm25MatchedTerms} terms)`);
  }
  if (signals.entity > 0) {
    parts.push(`entity=${signals.entity.toFixed(2)}`);
  }
  if (signals.temporal >= 0.8) {
    parts.push(`temporal=${signals.temporal.toFixed(2)}`);
  }
  if (signals.recency >= 0.5) {
    parts.push(`recency=${signals.recency.toFixed(2)}`);
  }
  return parts.length > 0 ? `Matched via ${parts.join(", ")}` : "Included with baseline ranking signals";
}

function computeSignalContributions(signals: SignalScores, weights: Partial<SignalWeights>): SignalScores {
  const names: SignalName[] = ["vector", "bm25", "entity", "recency", "temporal"];
  const totalWeight = names.reduce((sum, n) => sum + (weights[n] ?? 0), 0) || 1;
  return {
    vector: round4(((weights.vector ?? 0) * signals.vector) / totalWeight),
    bm25: round4(((weights.bm25 ?? 0) * signals.bm25) / totalWeight),
    entity: round4(((weights.entity ?? 0) * signals.entity) / totalWeight),
    recency: round4(((weights.recency ?? 0) * signals.recency) / totalWeight),
    temporal: round4(((weights.temporal ?? 0) * signals.temporal) / totalWeight),
  };
}

/**
 * B7 Explainability & Diagnostics service:
 * - Formats structured per-signal rank/score breakdowns for retrieved hits
 * - Diagnoses why a specific memory was or was not retrieved (`whyNot`)
 */
export class ExplainService {
  private readonly embedder?: Embedder;
  private readonly scopeAuthorizer: ScopeAuthorizer;
  private readonly bm25: Bm25Backend;
  private readonly useRls: boolean;

  constructor(deps: ExplainServiceDeps = {}) {
    this.embedder = deps.embedder;
    this.scopeAuthorizer = deps.scopeAuthorizer ?? new ScopeAuthorizer({ useRls: deps.useRls ?? true });
    this.bm25 = deps.bm25 ?? new PostgresBm25Backend();
    this.useRls = deps.useRls ?? true;
  }

  /** Format structured per-signal score/rank breakdown for an array of ranked hits. */
  formatHits(
    hits: readonly RankedHit[],
    opts: { rerankResults?: RerankResponse } = {},
  ): FormattedHitExplain[] {
    const rerankByKey = new Map<string, { score: number; rank: number }>();
    if (opts.rerankResults) {
      opts.rerankResults.results.forEach((r, idx) => {
        rerankByKey.set(r.id, { score: r.score, rank: idx + 1 });
      });
    }

    return hits.map((hit, idx) => {
      const signals: SignalScores = hit.explain?.signals ?? hit.signals ?? {
        vector: hit.similarity !== null ? round4(clamp01(hit.similarity)) : 0,
        bm25: 0,
        entity: 0,
        recency: 0,
        temporal: 1,
      };
      const weightsUsed: Partial<SignalWeights> = hit.explain?.weightsUsed ?? DEFAULT_SIGNAL_WEIGHTS;
      const bm25Raw = hit.explain?.bm25Raw ?? null;
      const bm25MatchedTerms = hit.explain?.bm25MatchedTerms ?? 0;
      const rr = rerankByKey.get(hit.memory.id ?? hit.memory.key);

      return {
        rank: idx + 1,
        key: hit.memory.key,
        namespace: hit.memory.namespace,
        finalScore: hit.score,
        similarity: hit.similarity,
        matched: [...hit.matched],
        bm25Raw,
        bm25MatchedTerms,
        signals,
        signalContributions: computeSignalContributions(signals, weightsUsed),
        weightsUsed,
        ...(rr ? { rerankScore: rr.score, rerankRank: rr.rank } : {}),
        whyIncluded: buildWhyIncludedSummary(signals, hit.matched, bm25MatchedTerms),
      };
    });
  }

  formatSearchExplain(
    output: RetrievalOutput,
    opts: { rerankResults?: RerankResponse; rewrittenQuery?: string } = {},
  ): FormattedSearchExplain {
    return {
      abstained: output.abstained,
      ...(output.abstentionReason ? { abstentionReason: output.abstentionReason } : {}),
      confidence: output.confidence,
      ...(opts.rewrittenQuery ? { rewrittenQuery: opts.rewrittenQuery } : {}),
      reranked: Boolean(opts.rerankResults),
      ...(opts.rerankResults ? { rerankModel: opts.rerankResults.model } : {}),
      hits: this.formatHits(output.hits, { rerankResults: opts.rerankResults }),
    };
  }

  /**
   * Diagnose exactly why `memoryKey` in `namespace` was or was not retrieved for `query`.
   */
  async whyNot(
    pool: pg.Pool,
    principal: Principal,
    query: string,
    memoryKey: string,
    namespace: string,
    opts: WhyNotOptions = {},
  ): Promise<WhyNotResult> {
    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const abstentionThreshold = opts.abstentionThreshold ?? DEFAULT_ABSTENTION_THRESHOLD;
    const nowMs = opts.nowMs ?? Date.now();
    const embedder = opts.embedder ?? this.embedder;

    let queryVectorLiteral: string | null = null;
    if (embedder) {
      try {
        const [vec] = await embedder.embed([query], { kind: "query" });
        if (vec) queryVectorLiteral = toVectorLiteral(vec);
      } catch {
        queryVectorLiteral = null;
      }
    }

    const run = async <T>(fn: (c: Queryable) => Promise<T>): Promise<T> => {
      if (this.useRls) return withTenantTx(pool, principal.tenantId, fn);
      return fn(pool);
    };

    return run(async (c) => {
      const schemaInfo = await inspectCapabilities(c);

      const selectCols = [
        "m.id",
        "m.namespace",
        "m.key",
        "m.text",
        "m.source",
        "m.metadata",
        "m.revision",
        "m.created_at",
        "m.updated_at",
        "m.expires_at",
        "(m.embedding_model IS NOT NULL) AS embedded",
        ...(schemaInfo.columns.has("valid_from") ? ["m.valid_from"] : []),
        ...(schemaInfo.columns.has("valid_to") ? ["m.valid_to"] : []),
        ...(schemaInfo.columns.has("ingested_at") ? ["m.ingested_at"] : []),
        ...(schemaInfo.columns.has("supersedes_id") ? ["m.supersedes_id"] : []),
        ...(schemaInfo.columns.has("superseded_by_id") ? ["m.superseded_by_id"] : []),
        ...(schemaInfo.columns.has("speaker") ? ["m.speaker"] : []),
        ...(schemaInfo.columns.has("category") ? ["m.category"] : []),
        ...(schemaInfo.columns.has("confidence") ? ["m.confidence"] : []),
        ...(schemaInfo.columns.has("trust_level") ? ["m.trust_level"] : []),
        ...(schemaInfo.columns.has("quarantined_reason") ? ["m.quarantined_reason"] : []),
        ...(schemaInfo.columns.has("user_id") ? ["m.user_id"] : []),
        ...(schemaInfo.columns.has("session_id") ? ["m.session_id"] : []),
        ...(schemaInfo.columns.has("agent_id") ? ["m.agent_id"] : []),
      ];

      const simExpr =
        queryVectorLiteral && embedder
          ? `CASE WHEN m.embedding IS NOT NULL AND m.embedding_model = $4 THEN (1.0 - (m.embedding <=> $5::vector))::double precision ELSE NULL END AS similarity`
          : `NULL::double precision AS similarity`;

      const targetParams: unknown[] =
        queryVectorLiteral && embedder
          ? [principal.tenantId, namespace, memoryKey, embedder.model, queryVectorLiteral]
          : [principal.tenantId, namespace, memoryKey];

      const targetRes = await c.query(
        `SELECT ${selectCols.join(", ")}, ${simExpr}
           FROM memories m
          WHERE m.tenant_id = $1 AND m.namespace = $2 AND m.key = $3`,
        targetParams,
      );

      if (targetRes.rows.length === 0) {
        return {
          found: false,
          included: false,
          reason: "not_found",
          reasons: ["not_found"],
          memoryKey,
          namespace,
          query,
          rank: null,
          limit,
          score: null,
          similarity: null,
          bm25Raw: null,
          bm25MatchedTerms: 0,
          confidence: null,
          abstentionThreshold,
          signals: null,
          details: `No memory found for ${namespace}/${memoryKey}.`,
        };
      }

      const targetRow = targetRes.rows[0] as Row;
      const targetMemory = rowToMemory(targetRow);
      const targetId = String(targetRow.id);
      const targetSimilarity =
        targetRow.similarity === null || targetRow.similarity === undefined
          ? null
          : Number(targetRow.similarity);

      // Evaluate scope ACLs first.
      let scopeDenied = false;
      let scopeDeniedMsg = "";
      if (schemaInfo.hasScopeGrants) {
        const actor: ScopeActor = opts.actor ?? {
          tenantId: principal.tenantId,
          keyId: principal.keyId,
          keyName: principal.keyName,
          scopes: principal.scopes,
          userId: principal.userId ?? opts.filters?.userId,
          sessionId: opts.filters?.sessionId,
          agentId: opts.filters?.agentId,
          orgId: principal.orgId,
        };
        const access = await this.scopeAuthorizer.checkMemoryAccess(actor, targetMemory, "read", c);
        if (!access.allowed) {
          scopeDenied = true;
          scopeDeniedMsg = access.deniedTarget
            ? `Caller lacks read grant for ${access.deniedTarget.scopeType}:${access.deniedTarget.scopeId}`
            : "Caller lacks required scope grant";
        }
      }

      // Compute BM25 for target memory and namespace candidates.
      const bm25Target = await computeSingleMemoryBm25(c, {
        tenantId: principal.tenantId,
        namespace,
        memoryId: targetId,
        query,
        hasBm25Tables: schemaInfo.hasBm25,
      });

      const candidateWindow = Math.min(200, Math.max(30, limit * 5));
      let nsBm25: { hits: Array<{ memoryId: string; score: number; matchedTerms: number }>; queryTermCount: number; sumQueryIdf: number };
      if (schemaInfo.hasBm25) {
        nsBm25 = await this.bm25.search(c, {
          tenantId: principal.tenantId,
          namespace,
          query,
          limit: candidateWindow,
        });
      } else {
        nsBm25 = await fallbackKeywordSearch(c, principal.tenantId, namespace, query, candidateWindow);
      }

      const nsVecHits: Array<{ id: string; sim: number }> = [];
      if (queryVectorLiteral && embedder) {
        const vr = await c.query(
          `SELECT m.id, (1.0 - (m.embedding <=> $3::vector))::double precision AS sim
             FROM memories m
            WHERE m.tenant_id = $1 AND m.namespace = $2
              AND m.embedding IS NOT NULL AND m.embedding_model = $4
              AND (m.expires_at IS NULL OR m.expires_at > now())
              ${schemaInfo.columns.has("trust_level") && !opts.includeQuarantined ? "AND m.trust_level <> 'quarantined'" : ""}
            ORDER BY m.embedding <=> $3::vector
            LIMIT $5`,
          [principal.tenantId, namespace, queryVectorLiteral, embedder.model, candidateWindow],
        );
        for (const r of vr.rows as Row[]) {
          nsVecHits.push({ id: String(r.id), sim: Number(r.sim) });
        }
      }

      const candidateIds = [
        ...new Set([
          targetId,
          ...nsVecHits.map((v) => v.id),
          ...nsBm25.hits.map((b) => b.memoryId),
        ]),
      ];

      const candRowsRes = await c.query(
        `SELECT ${selectCols.join(", ")}
           FROM memories m
          WHERE m.tenant_id = $1 AND m.id = ANY($2::uuid[])`,
        [principal.tenantId, candidateIds],
      );

      const vecById = new Map(nsVecHits.map((v) => [v.id, v.sim]));
      if (targetSimilarity !== null) vecById.set(targetId, targetSimilarity);

      const bm25ById = new Map(nsBm25.hits.map((b) => [b.memoryId, b]));
      if (bm25Target.score !== null) {
        bm25ById.set(targetId, {
          memoryId: targetId,
          score: bm25Target.score,
          matchedTerms: bm25Target.matchedTerms,
        });
      }

      const allCandidates: RetrievalCandidate[] = (candRowsRes.rows as Row[]).map((r) => {
        const id = String(r.id);
        const sim = vecById.get(id);
        const b = bm25ById.get(id);
        return {
          id,
          memory: rowToMemory(r),
          similarity: sim === undefined ? null : sim,
          bm25Raw: b ? b.score : null,
          bm25MatchedTerms: b ? b.matchedTerms : 0,
        };
      });

      const targetCandidate = allCandidates.find((cand) => cand.id === targetId) ?? {
        id: targetId,
        memory: targetMemory,
        similarity: targetSimilarity,
        bm25Raw: bm25Target.score,
        bm25MatchedTerms: bm25Target.matchedTerms,
      };

      const maxSimilarity = allCandidates.reduce((mx, cand) => Math.max(mx, cand.similarity ?? 0), 0);
      const maxBm25Raw = allCandidates.reduce((mx, cand) => Math.max(mx, cand.bm25Raw ?? 0), 0);

      const signalCtx: SignalContext = {
        query,
        asOf: opts.asOf,
        timeRange: opts.timeRange,
        filters: opts.filters,
        vectorAvailable: Boolean(queryVectorLiteral),
        bm25QueryTermCount: Math.max(nsBm25.queryTermCount, bm25Target.queryTermCount),
        bm25SumQueryIdf: Math.max(nsBm25.sumQueryIdf, bm25Target.sumQueryIdf),
        maxSimilarity,
        maxBm25Raw,
        nowMs,
        queryHints: extractQueryHints(query),
      };

      const targetSignals: SignalScores = {
        vector: round4(vectorSignal.score(targetCandidate, signalCtx)),
        bm25: round4(bm25Signal.score(targetCandidate, signalCtx)),
        entity: round4(entitySignal.score(targetCandidate, signalCtx)),
        recency: round4(recencySignal.score(targetCandidate, signalCtx)),
        temporal: round4(temporalSignal.score(targetCandidate, signalCtx)),
      };

      // Evaluate hard/structural exclusion conditions.
      const reasons: DiagnosticExclusionReason[] = [];
      const refTimeMs = opts.asOf ? Date.parse(opts.asOf) : nowMs;
      const isExpired =
        targetMemory.expiresAt !== null && Date.parse(targetMemory.expiresAt) <= nowMs;
      const isQuarantined =
        targetMemory.trustLevel === "quarantined" && !opts.includeQuarantined;

      const validFromMs = targetMemory.validFrom ? Date.parse(targetMemory.validFrom) : null;
      const validToMs = targetMemory.validTo ? Date.parse(targetMemory.validTo) : null;
      const isSuperseded = Boolean(
        (opts.asOf
          ? (validToMs !== null && Number.isFinite(refTimeMs) && validToMs <= refTimeMs) ||
            (validFromMs !== null && Number.isFinite(refTimeMs) && validFromMs > refTimeMs)
          : targetMemory.supersededById || (validToMs !== null && validToMs <= nowMs)),
      );

      const belowMinSim =
        opts.minSimilarity !== undefined &&
        (targetSimilarity === null || targetSimilarity < opts.minSimilarity);

      if (scopeDenied) reasons.push("scope_denied");
      if (isExpired) reasons.push("expired");
      if (isQuarantined) reasons.push("quarantined");
      if (isSuperseded) reasons.push("superseded");
      if (belowMinSim) reasons.push("below_min_similarity");

      // Rank eligible non-excluded candidates to evaluate abstention and top-k cutoff.
      const eligibleCandidates = allCandidates.filter((cand) => {
        const m = cand.memory;
        if (m.expiresAt !== null && Date.parse(m.expiresAt) <= nowMs) return false;
        if (m.trustLevel === "quarantined" && !opts.includeQuarantined) return false;
        if (opts.minSimilarity !== undefined && (cand.similarity === null || cand.similarity < opts.minSimilarity)) {
          return false;
        }
        return true;
      });

      const rankedWithTarget = scoreAndRankCandidates(
        eligibleCandidates.some((e) => e.id === targetId) ? eligibleCandidates : [...eligibleCandidates, targetCandidate],
        signalCtx,
        {
          limit: candidateWindow,
          weights: opts.weights,
          abstentionThreshold: 0, // inspect raw ranked order first
          explain: true,
        },
      );

      const targetRankIdx = rankedWithTarget.hits.findIndex((h) => h.memory.key === memoryKey);
      const targetHit = targetRankIdx >= 0 ? rankedWithTarget.hits[targetRankIdx] : undefined;
      const targetRank = targetRankIdx >= 0 ? targetRankIdx + 1 : null;
      const targetScore = targetHit?.score ?? null;

      // Also run with actual eligible candidates & abstention threshold to simulate real search.
      const realSearchOut = scoreAndRankCandidates(eligibleCandidates, signalCtx, {
        limit,
        weights: opts.weights,
        abstentionThreshold,
        explain: true,
      });

      const targetConfidence = computeTargetConfidence(targetCandidate, targetSignals);
      const belowAbstention =
        realSearchOut.abstained ||
        targetConfidence < abstentionThreshold ||
        (targetScore === null || targetScore <= 0);

      if (belowAbstention) {
        reasons.push("below_abstention");
      } else if (
        reasons.length === 0 &&
        (targetRank === null || targetRank > limit || !realSearchOut.hits.some((h) => h.memory.key === memoryKey))
      ) {
        reasons.push("out_of_top_k");
      }

      const primaryReason: WhyNotReason = reasons.length > 0 ? reasons[0]! : "included";
      const included = reasons.length === 0;

      const detailParts: string[] = [];
      if (scopeDenied) detailParts.push(scopeDeniedMsg);
      if (isExpired) detailParts.push(`Memory expired at ${targetMemory.expiresAt}`);
      if (isQuarantined) detailParts.push(`Memory is quarantined (${targetMemory.quarantinedReason ?? "untrusted source"})`);
      if (isSuperseded) {
        detailParts.push(
          targetMemory.supersededById
            ? `Memory was superseded by ${targetMemory.supersededById} (validTo=${targetMemory.validTo ?? "closed"})`
            : `Memory validity window [${targetMemory.validFrom ?? ".."}, ${targetMemory.validTo ?? ".."}] does not cover query time`,
        );
      }
      if (belowMinSim) {
        detailParts.push(
          `Vector similarity ${targetSimilarity === null ? "null" : targetSimilarity.toFixed(4)} is below minSimilarity ${opts.minSimilarity}`,
        );
      }
      if (belowAbstention && reasons.includes("below_abstention")) {
        detailParts.push(
          `Calibrated confidence ${(realSearchOut.abstained ? realSearchOut.confidence : targetConfidence).toFixed(4)} is below abstentionThreshold ${abstentionThreshold.toFixed(4)}`,
        );
      }
      if (primaryReason === "out_of_top_k") {
        detailParts.push(`Memory ranked #${targetRank ?? "unranked"} with score ${targetScore ?? 0}, outside top-${limit}`);
      }
      if (included) {
        detailParts.push(`Memory ranked #${targetRank} within top-${limit} with score ${targetScore}`);
      }

      return {
        found: true,
        included,
        reason: primaryReason,
        reasons,
        memoryKey,
        namespace,
        query,
        rank: targetRank,
        limit,
        score: targetScore,
        similarity: targetSimilarity === null ? null : round4(targetSimilarity),
        bm25Raw: bm25Target.score === null ? null : round4(bm25Target.score),
        bm25MatchedTerms: bm25Target.matchedTerms,
        confidence: round4(targetConfidence),
        abstentionThreshold,
        signals: targetSignals,
        details: detailParts.join("; "),
        supersededById: targetMemory.supersededById ?? null,
        validFrom: targetMemory.validFrom ?? null,
        validTo: targetMemory.validTo ?? null,
        expiresAt: targetMemory.expiresAt,
        trustLevel: targetMemory.trustLevel ?? "trusted",
      };
    });
  }
}

function computeTargetConfidence(candidate: RetrievalCandidate, signals: SignalScores): number {
  const vecEv =
    candidate.similarity === null
      ? null
      : candidate.similarity <= 0.18
        ? 0
        : clamp01((candidate.similarity - 0.18) / 0.62);
  const bm25Ev = candidate.bm25MatchedTerms > 0 ? clamp01(0.3 + 0.7 * signals.bm25) : 0;
  const lexicalOrEntity = Math.max(bm25Ev, signals.entity);
  const base =
    vecEv !== null
      ? 0.55 * Math.max(vecEv, lexicalOrEntity) + 0.35 * ((vecEv + lexicalOrEntity) / 2) + 0.1 * signals.temporal
      : 0.85 * lexicalOrEntity + 0.15 * signals.temporal;
  return clamp01(base * (0.75 + 0.25 * signals.temporal));
}

async function inspectCapabilities(c: Queryable): Promise<{
  columns: Set<string>;
  hasBm25: boolean;
  hasScopeGrants: boolean;
}> {
  const colRes = await c.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'memories'`,
  );
  const tblRes = await c.query<{ has_bm25: boolean; has_scopes: boolean }>(
    `SELECT (to_regclass('public.bm25_namespace_stats') IS NOT NULL
             AND to_regclass('public.memory_terms') IS NOT NULL) AS has_bm25,
            (to_regclass('public.scope_grants') IS NOT NULL) AS has_scopes`,
  );
  return {
    columns: new Set(colRes.rows.map((r) => String(r.column_name))),
    hasBm25: Boolean(tblRes.rows[0]?.has_bm25),
    hasScopeGrants: Boolean(tblRes.rows[0]?.has_scopes),
  };
}

async function computeSingleMemoryBm25(
  c: Queryable,
  args: {
    tenantId: string;
    namespace: string;
    memoryId: string;
    query: string;
    hasBm25Tables: boolean;
  },
): Promise<{ score: number | null; matchedTerms: number; queryTermCount: number; sumQueryIdf: number }> {
  if (!args.hasBm25Tables) {
    const terms = [...new Set((args.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32))];
    const tsquery = terms.join(" | ");
    if (!tsquery) return { score: null, matchedTerms: 0, queryTermCount: 0, sumQueryIdf: 0 };
    const r = await c.query<{ rank: number }>(
      `SELECT ts_rank_cd(m.tsv, to_tsquery('english', $3)) AS rank
         FROM memories m
        WHERE m.tenant_id = $1 AND m.id = $2 AND m.tsv @@ to_tsquery('english', $3)`,
      [args.tenantId, args.memoryId, tsquery],
    );
    const rank = r.rows[0] ? Number(r.rows[0].rank) : null;
    return {
      score: rank,
      matchedTerms: rank && rank > 0 ? 1 : 0,
      queryTermCount: terms.length,
      sumQueryIdf: terms.length,
    };
  }

  const sql = `
    WITH q_terms AS (
      SELECT DISTINCT lexeme AS term FROM unnest(to_tsvector('english', $4))
    ),
    ns_stats AS (
      SELECT GREATEST(doc_count, 1)::double precision AS n,
             GREATEST(total_doc_len::double precision / GREATEST(doc_count, 1), 1.0) AS avgdl
        FROM bm25_namespace_stats
       WHERE tenant_id = $1 AND namespace = $2
    ),
    df_counts AS (
      SELECT qt.term, COUNT(mt.memory_id)::double precision AS df
        FROM q_terms qt
        LEFT JOIN memory_terms mt
          ON mt.tenant_id = $1 AND mt.namespace = $2 AND mt.term = qt.term
       GROUP BY qt.term
    ),
    term_weights AS (
      SELECT dfc.term,
             ln(1.0 + GREATEST(0.0, (GREATEST(ns.n, dfc.df) - dfc.df + 0.5) / (dfc.df + 0.5))) AS idf
        FROM df_counts dfc
        CROSS JOIN ns_stats ns
    ),
    q_meta AS (
      SELECT COUNT(*)::int AS query_term_count,
             COALESCE(SUM(idf), 0.0)::double precision AS sum_query_idf
        FROM term_weights
    ),
    mem_score AS (
      SELECT COALESCE(
               SUM(
                 CASE WHEN tw.term IS NOT NULL THEN
                   tw.idf * (
                     (mt.tf::double precision * 2.2)
                     / (mt.tf::double precision + 1.2 * (0.25 + 0.75 * (GREATEST(m.doc_len, 1)::double precision / ns.avgdl)))
                   )
                 ELSE 0.0 END
               ),
               0.0
             ) AS bm25_score,
             COUNT(tw.term)::int AS matched_terms
        FROM memories m
        CROSS JOIN ns_stats ns
        LEFT JOIN memory_terms mt ON mt.memory_id = m.id
        LEFT JOIN term_weights tw ON tw.term = mt.term
       WHERE m.tenant_id = $1 AND m.id = $3
    )
    SELECT qm.query_term_count, qm.sum_query_idf, ms.bm25_score, ms.matched_terms
      FROM q_meta qm, mem_score ms
  `;

  const { rows } = await c.query<{
    query_term_count: number;
    sum_query_idf: number;
    bm25_score: number;
    matched_terms: number;
  }>(sql, [args.tenantId, args.namespace, args.memoryId, args.query]);
  const r = rows[0];
  if (!r) return { score: null, matchedTerms: 0, queryTermCount: 0, sumQueryIdf: 0 };
  return {
    score: Number(r.matched_terms) > 0 ? Number(r.bm25_score) : null,
    matchedTerms: Number(r.matched_terms),
    queryTermCount: Number(r.query_term_count),
    sumQueryIdf: Number(r.sum_query_idf),
  };
}

async function fallbackKeywordSearch(
  c: Queryable,
  tenantId: string,
  namespace: string,
  query: string,
  limit: number,
): Promise<{ hits: Array<{ memoryId: string; score: number; matchedTerms: number }>; queryTermCount: number; sumQueryIdf: number }> {
  const terms = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32))];
  const tsquery = terms.join(" | ");
  if (!tsquery) return { hits: [], queryTermCount: 0, sumQueryIdf: 0 };
  const r = await c.query<{ id: string; rank: number }>(
    `SELECT m.id, ts_rank_cd(m.tsv, query) AS rank
       FROM memories m, to_tsquery('english', $3) query
      WHERE m.tenant_id = $1 AND m.namespace = $2 AND m.tsv @@ query
        AND (m.expires_at IS NULL OR m.expires_at > now())
      ORDER BY rank DESC
      LIMIT $4`,
    [tenantId, namespace, tsquery, limit],
  );
  return {
    hits: r.rows.map((x) => ({ memoryId: String(x.id), score: Number(x.rank), matchedTerms: 1 })),
    queryTermCount: terms.length,
    sumQueryIdf: terms.length,
  };
}
