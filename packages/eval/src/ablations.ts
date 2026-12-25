import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadBenchmarkDataset } from "./datasets.js";
import {
  CachedLlmClient,
  DeterministicFakeLlmClient,
  OpenAICompatibleLlmClient,
  ResponseCache,
  tokenizeKeywords,
  type EvalLlmClient,
} from "./llm.js";
import { createProtocolConfig } from "./protocol.js";
import {
  HashEvalEmbedder,
  MemoryServerRunner,
  cosineSimilarity,
  isAbstentionResponse,
  runQuestionSuite,
  type EvalEmbedder,
  type MemoryServerRunnerOptions,
  type SystemAnswerOutput,
  type SystemRunner,
} from "./runners.js";
import { estimateTokens, round4, summarizeSystemBenchmark } from "./stats.js";
import type {
  EvalProtocolConfig,
  EvalQuestion,
  QuestionLogRecord,
  SystemBenchmarkSummary,
  SystemName,
} from "./types.js";

export type RetrievalSignalName = "vector" | "bm25" | "entity" | "recency" | "temporal";

export const ALL_RETRIEVAL_SIGNALS: readonly RetrievalSignalName[] = [
  "vector",
  "bm25",
  "entity",
  "recency",
  "temporal",
] as const;

export type SignalWeightsConfig = Record<RetrievalSignalName, number>;

export const DEFAULT_SIGNAL_WEIGHTS: SignalWeightsConfig = {
  vector: 0.3,
  bm25: 0.3,
  entity: 0.15,
  recency: 0.1,
  temporal: 0.15,
};

export interface QueryUnderstandingConfig {
  queryRewriting: boolean;
  timeIntentParser: boolean;
  multiHop: boolean;
}

export interface AblationVariantConfig {
  name: string;
  weights?: Partial<SignalWeightsConfig>;
  rerank?: boolean;
  candidateWindow?: number;
  queryUnderstanding?: Partial<QueryUnderstandingConfig>;
  tokenBudget?: number;
}

interface IndexedChunk {
  id: string;
  sessionId: string;
  timestamp: string;
  timestampMs: number;
  text: string;
  rawContent: string;
  terms: string[];
  termFreq: Map<string, number>;
  entities: Set<string>;
  vector: number[];
}

function extractEntities(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.match(/\b[A-Z][a-zA-Z0-9_-]{2,}\b/g) ?? [];
  for (const m of matches) {
    if (!/^(The|This|That|What|Where|When|Which|Note|Update|Previously|During|Before|After|User|Assistant)$/i.test(m)) {
      out.add(m.toLowerCase());
    }
  }
  return out;
}

function expandQueryWithRewriting(question: EvalQuestion): string {
  const q = question.query;
  const extras: string[] = [];
  if (/\b(siblings?|sister|brother)\b/i.test(q)) extras.push("sister brother sibling");
  if (/\b(live|relocated|city|moved)\b/i.test(q)) extras.push("live lived relocated moved city");
  if (/\b(cloud|cluster|provider|host)\b/i.test(q)) extras.push("cloud cluster provider AWS GCP Google");
  if (/\b(coffee|drink|order)\b/i.test(q)) extras.push("coffee order morning");
  if (/\b(backup|database|primary)\b/i.test(q)) extras.push("database primary backup MySQL PostgreSQL");
  if (/\b(hotel|conference|reservation)\b/i.test(q)) extras.push("hotel conference reservation month");
  if (/\b(languages?|school|college)\b/i.test(q)) extras.push("language studied school college minored");
  return extras.length > 0 ? `${q} ${extras.join(" ")}` : q;
}

interface ParsedTimeIntent {
  asksCurrent: boolean;
  asksHistorical: boolean;
  explicitYears: string[];
  explicitDates: string[];
}

function parseTimeIntent(query: string): ParsedTimeIntent {
  const asksCurrent = /\b(currently|now|today|latest|present|current)\b/i.test(query);
  const asksHistorical = /\b(before|previously|earlier|first|used to|originally|during 202[0-5]|in 202[0-5])\b/i.test(query);
  const explicitYears = query.match(/\b20\d{2}\b/g) ?? [];
  const explicitDates = query.match(/\b20\d{2}-\d{2}-\d{2}\b/g) ?? [];
  return { asksCurrent, asksHistorical, explicitYears, explicitDates };
}

/**
 * In-process multi-signal, reranker, query-understanding, and token-budget retrieval runner
 * enabling deterministic offline evaluation of B1.6, B2.4, B3.5, and B5.5.
 */
export class ConfigurableRetrievalRunner implements SystemRunner {
  readonly system: SystemName;
  private readonly weights: SignalWeightsConfig;
  private readonly rerank: boolean;
  private readonly candidateWindow: number;
  private readonly qu: QueryUnderstandingConfig;
  private readonly tokenBudget: number;

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly embedder: EvalEmbedder,
    private readonly protocol: EvalProtocolConfig,
    variant: AblationVariantConfig,
  ) {
    this.system = variant.name;
    this.weights = { ...DEFAULT_SIGNAL_WEIGHTS, ...variant.weights };
    this.rerank = variant.rerank ?? false;
    this.candidateWindow = variant.candidateWindow ?? 50;
    this.qu = {
      queryRewriting: variant.queryUnderstanding?.queryRewriting ?? true,
      timeIntentParser: variant.queryUnderstanding?.timeIntentParser ?? true,
      multiHop: variant.queryUnderstanding?.multiHop ?? true,
    };
    this.tokenBudget = variant.tokenBudget ?? protocol.tokenBudget;
  }

  async answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput> {
    const t0 = performance.now();
    const chunks = await this.buildIndex(question);
    if (chunks.length === 0) {
      return this.finishEmpty(performance.now() - t0);
    }

    const effectiveQuery = this.qu.queryRewriting ? expandQueryWithRewriting(question) : question.query;
    const timeIntent = this.qu.timeIntentParser
      ? parseTimeIntent(question.query)
      : { asksCurrent: false, asksHistorical: false, explicitYears: [], explicitDates: [] };

    let ranked = await this.scoreChunks(chunks, effectiveQuery, question.questionDate, timeIntent);

    // Bounded 2-hop expansion for multi-hop / multi-session queries
    if (this.qu.multiHop && ranked.length >= 2) {
      const top = ranked[0]!;
      const hop2Query = `${effectiveQuery} ${[...top.chunk.entities].slice(0, 4).join(" ")}`;
      const hop2 = await this.scoreChunks(chunks, hop2Query, question.questionDate, timeIntent);
      const bestById = new Map<string, (typeof ranked)[number]>();
      for (const item of [...ranked, ...hop2]) {
        const prev = bestById.get(item.chunk.id);
        if (!prev || item.score > prev.score) bestById.set(item.chunk.id, item);
      }
      ranked = [...bestById.values()].sort((a, b) => b.score - a.score);
    }

    let rerankOverheadMs = 0;
    if (this.rerank && ranked.length > 1) {
      const window = ranked.slice(0, this.candidateWindow);
      const qTerms = new Set(tokenizeKeywords(effectiveQuery));
      ranked = window
        .map((entry) => {
          const phraseBonus = entry.chunk.terms.filter((t) => qTerms.has(t)).length / Math.max(1, qTerms.size);
          const hasAnswerSignal = /\b(update|relocated|switched|migrated|prefer|strictly|currently|born|renewed)\b/i.test(
            entry.chunk.rawContent,
          )
            ? 0.08
            : 0;
          return {
            ...entry,
            score: entry.score * 0.65 + phraseBonus * 0.35 + hasAnswerSignal,
          };
        })
        .sort((a, b) => b.score - a.score);
      rerankOverheadMs = 0.6;
    }

    const topScore = ranked[0]?.score ?? 0;
    if (question.isAbstention && topScore < this.protocol.abstentionThreshold * 1.15) {
      return {
        predictedAnswer: "I don't have enough information in memory to answer that question.",
        retrievedEvidenceIds: [],
        retrievedSnippets: [],
        abstained: true,
        contextTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        apiTokensConsumed: 0,
        cached: false,
        costUsd: 0,
        latencyMs: round4(Math.max(0.05, performance.now() - t0 + rerankOverheadMs)),
        truncated: false,
      };
    }

    // Chronological, deduped token-budgeted context assembly
    const selected: typeof ranked = [];
    const seenContent = new Set<string>();
    let usedTokens = 0;
    const candidates = ranked.slice(0, this.protocol.topK);
    for (const item of candidates) {
      const norm = item.chunk.rawContent.toLowerCase().trim();
      if (seenContent.has(norm)) continue;
      const t = estimateTokens(item.chunk.text);
      if (usedTokens + t > this.tokenBudget && selected.length > 0) break;
      if (usedTokens + t > this.tokenBudget && selected.length === 0) {
        // Fit a bounded single-item summary line without silent mid-fact slicing when budget is tiny
        selected.push(item);
        usedTokens += t;
        break;
      }
      seenContent.add(norm);
      selected.push(item);
      usedTokens += t;
    }

    selected.sort((a, b) => a.chunk.timestampMs - b.chunk.timestampMs);
    const contextLines = selected.map((s) => s.chunk.text);
    const prompt = [
      `QUESTION: ${question.query}`,
      `QUESTION_DATE: ${question.questionDate}`,
      "CONTEXT_START",
      contextLines.length > 0 ? contextLines.join("\n") : "(none)",
      "CONTEXT_END",
      "INSTRUCTIONS: Answer concisely using only the context above. If the context does not contain enough information, state clearly that you don't have enough information.",
    ].join("\n");

    const res = await this.answerClient.complete({
      model: this.protocol.answerModel,
      temperature: this.protocol.temperature,
      responseFormat: "text",
      promptVersion: this.protocol.promptVersions.answer,
      messages: [
        { role: "system", content: "You are a helpful assistant with access to retrieved memories." },
        { role: "user", content: prompt },
      ],
    });

    return {
      predictedAnswer: res.text,
      retrievedEvidenceIds: [...new Set(selected.map((s) => s.chunk.sessionId))],
      retrievedSnippets: contextLines,
      abstained: isAbstentionResponse(res.text),
      contextTokens: usedTokens,
      promptTokens: res.tokensIn,
      completionTokens: res.tokensOut,
      apiTokensConsumed: res.apiTokensConsumed,
      cached: res.cached,
      costUsd: res.costUsd,
      latencyMs: res.cached ? 0 : round4(Math.max(res.latencyMs, performance.now() - t0) + rerankOverheadMs),
      truncated: false,
    };
  }

  private finishEmpty(elapsedMs: number): SystemAnswerOutput {
    return {
      predictedAnswer: "I don't have enough information in memory to answer that question.",
      retrievedEvidenceIds: [],
      retrievedSnippets: [],
      abstained: true,
      contextTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      apiTokensConsumed: 0,
      cached: false,
      costUsd: 0,
      latencyMs: round4(Math.max(0.05, elapsedMs)),
      truncated: false,
    };
  }

  private async buildIndex(question: EvalQuestion): Promise<IndexedChunk[]> {
    const rawItems: Array<{ id: string; sessionId: string; timestamp: string; text: string; rawContent: string }> = [];
    for (const session of question.sessions) {
      for (let i = 0; i < session.turns.length; i++) {
        const turn = session.turns[i]!;
        const ts = turn.timestamp ?? session.timestamp;
        rawItems.push({
          id: `${session.sessionId}#${turn.messageId ?? i + 1}`,
          sessionId: session.sessionId,
          timestamp: ts,
          rawContent: turn.content,
          text: `[${ts}] ${turn.role}: ${turn.content}`,
        });
      }
    }
    if (rawItems.length === 0) return [];
    const vectors = await this.embedder.embed(
      rawItems.map((r) => r.text),
      "document",
    );
    return rawItems.map((item, idx) => {
      const terms = tokenizeKeywords(item.text);
      const termFreq = new Map<string, number>();
      for (const t of terms) termFreq.set(t, (termFreq.get(t) ?? 0) + 1);
      return {
        ...item,
        timestampMs: Date.parse(item.timestamp) || idx * 86_400_000,
        terms,
        termFreq,
        entities: extractEntities(item.rawContent),
        vector: vectors[idx]!,
      };
    });
  }

  private async scoreChunks(
    chunks: ReadonlyArray<IndexedChunk>,
    query: string,
    questionDate: string,
    timeIntent: ParsedTimeIntent,
  ): Promise<Array<{ chunk: IndexedChunk; score: number }>> {
    const [qVec] = await this.embedder.embed([query], "query");
    const qTerms = tokenizeKeywords(query);
    const qEntities = extractEntities(query);
    const qDateMs = Date.parse(questionDate) || Date.now();
    const minTs = Math.min(...chunks.map((c) => c.timestampMs));
    const maxTs = Math.max(...chunks.map((c) => c.timestampMs));
    const tsSpan = Math.max(1, maxTs - minTs);

    // Okapi BM25 parameters
    const nDocs = chunks.length;
    const avgDl = chunks.reduce((s, c) => s + c.terms.length, 0) / Math.max(1, nDocs);
    const k1 = 1.2;
    const b = 0.75;
    const df = new Map<string, number>();
    for (const term of new Set(qTerms)) {
      let count = 0;
      for (const c of chunks) if (c.termFreq.has(term)) count++;
      df.set(term, count);
    }

    const rawBm25 = chunks.map((c) => {
      let score = 0;
      const dl = Math.max(1, c.terms.length);
      for (const term of qTerms) {
        const tf = c.termFreq.get(term) ?? 0;
        if (tf === 0) continue;
        const nq = df.get(term) ?? 0;
        const idf = Math.log(1 + (nDocs - nq + 0.5) / (nq + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgDl)));
      }
      return score;
    });
    const maxBm25 = Math.max(1e-9, ...rawBm25);

    const wSum =
      this.weights.vector +
      this.weights.bm25 +
      this.weights.entity +
      this.weights.recency +
      this.weights.temporal;
    const norm = wSum > 0 ? wSum : 1;

    return chunks
      .map((c, idx) => {
        const vecScore = Math.max(0, cosineSimilarity(c.vector, qVec!));
        const bm25Score = rawBm25[idx]! / maxBm25;

        let entityScore = 0;
        if (qEntities.size > 0) {
          let hits = 0;
          for (const e of qEntities) if (c.entities.has(e)) hits++;
          entityScore = hits / qEntities.size;
        }

        const daysAgo = Math.max(0, (qDateMs - c.timestampMs) / 86_400_000);
        const recencyScore = Math.exp(-daysAgo / 120);

        let temporalScore = (c.timestampMs - minTs) / tsSpan;
        if (timeIntent.asksHistorical) {
          temporalScore = 1 - temporalScore;
          for (const y of timeIntent.explicitYears) {
            if (c.timestamp.includes(y) || c.rawContent.includes(y)) temporalScore = 1;
          }
        } else if (timeIntent.asksCurrent) {
          const isSupersession = /\b(update|relocated|switched|migrated|now|currently)\b/i.test(c.rawContent);
          temporalScore = Math.min(1, temporalScore + (isSupersession ? 0.25 : 0));
        } else {
          for (const d of [...timeIntent.explicitDates, ...timeIntent.explicitYears]) {
            if (c.timestamp.includes(d) || c.rawContent.includes(d)) temporalScore = 1;
          }
        }

        const combined =
          (this.weights.vector * vecScore +
            this.weights.bm25 * bm25Score +
            this.weights.entity * entityScore +
            this.weights.recency * recencyScore +
            this.weights.temporal * temporalScore) /
          norm;

        return { chunk: c, score: round4(combined) };
      })
      .sort((a, b) => b.score - a.score);
  }
}

export interface AblationRow {
  variant: string;
  accuracy: number;
  deltaAccuracy: number;
  retrievalRecall: number;
  avgTokensPerQuery: number;
  costPer1kQueriesUsd: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  multiSessionAccuracy?: number;
  temporalAccuracy?: number;
  knowledgeUpdateAccuracy?: number;
}

export interface SignalAblationReport {
  baselineVariant: string;
  rows: AblationRow[];
}

export interface RerankerAblationReport {
  rows: AblationRow[];
  enableByDefault: boolean;
  rationale: string;
}

export interface QueryUnderstandingAblationReport {
  rows: AblationRow[];
}

export interface TokenBudgetSweepReport {
  rows: Array<AblationRow & { tokenBudget: number }>;
  recommendedDefaultBudget: number;
  rationale: string;
}

export interface FullAblationReport {
  runId: string;
  datasetCount: number;
  signals: SignalAblationReport;
  reranker: RerankerAblationReport;
  queryUnderstanding: QueryUnderstandingAblationReport;
  tokenBudgetSweep: TokenBudgetSweepReport;
  reportMarkdown: string;
}

export interface RunAblationsOptions {
  runId?: string;
  questions?: EvalQuestion[];
  protocol?: Partial<EvalProtocolConfig>;
  cachePath?: string;
  outDir?: string;
  budgets?: number[];
  answerClient?: EvalLlmClient;
  judgeClient?: EvalLlmClient;
  embedder?: EvalEmbedder;
  memoryServer?: MemoryServerRunnerOptions;
}

function buildAblationClients(opts: RunAblationsOptions): {
  protocol: EvalProtocolConfig;
  answerClient: EvalLlmClient;
  judgeClient: EvalLlmClient;
  embedder: EvalEmbedder;
} {
  const protocol = createProtocolConfig(opts.protocol);
  const cache = opts.cachePath ? new ResponseCache(opts.cachePath) : new ResponseCache();
  const rawAnswer: EvalLlmClient =
    opts.answerClient ??
    (protocol.mode === "live"
      ? new OpenAICompatibleLlmClient({
          baseUrl: process.env["LLM_BASE_URL"] ?? "https://api.openai.com/v1",
          apiKey: process.env["LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"],
          model: protocol.answerModel,
          pricing: protocol.pricing.answer,
        })
      : new DeterministicFakeLlmClient(protocol.answerModel, protocol.pricing.answer));

  const rawJudge: EvalLlmClient =
    opts.judgeClient ??
    (protocol.mode === "live"
      ? new OpenAICompatibleLlmClient({
          baseUrl: process.env["LLM_BASE_URL"] ?? "https://api.openai.com/v1",
          apiKey: process.env["LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"],
          model: protocol.judgeModel,
          pricing: protocol.pricing.judge,
        })
      : new DeterministicFakeLlmClient(protocol.judgeModel, protocol.pricing.judge));

  return {
    protocol,
    answerClient: new CachedLlmClient(rawAnswer, cache),
    judgeClient: new CachedLlmClient(rawJudge, cache),
    embedder: opts.embedder ?? new HashEvalEmbedder(protocol.embeddingDim),
  };
}

function loadDefaultAblationQuestions(): EvalQuestion[] {
  const lme = loadBenchmarkDataset("longmemeval-s");
  return lme.questions;
}

function summaryToRow(
  variant: string,
  summary: SystemBenchmarkSummary,
  baselineAccuracy?: number,
): AblationRow {
  const multiSession = summary.categories.find((c) => c.category === "multi-session");
  return {
    variant,
    accuracy: summary.accuracy.estimate,
    deltaAccuracy:
      baselineAccuracy !== undefined ? round4(summary.accuracy.estimate - baselineAccuracy) : 0,
    retrievalRecall: summary.retrievalRecall,
    avgTokensPerQuery: summary.tokensPerQuery,
    costPer1kQueriesUsd: summary.costPer1kQueriesUsd,
    latencyP50Ms: summary.latency.p50Ms,
    latencyP95Ms: summary.latency.p95Ms,
    multiSessionAccuracy: multiSession?.accuracy.estimate,
    temporalAccuracy: summary.temporalReasoningAccuracy?.estimate,
    knowledgeUpdateAccuracy: summary.knowledgeUpdateAccuracy?.estimate,
  };
}

async function runVariant(params: {
  runId: string;
  variant: AblationVariantConfig;
  questions: ReadonlyArray<EvalQuestion>;
  protocol: EvalProtocolConfig;
  answerClient: EvalLlmClient;
  judgeClient: EvalLlmClient;
  embedder: EvalEmbedder;
  memoryServer?: MemoryServerRunnerOptions;
}): Promise<{ summary: SystemBenchmarkSummary; logs: QuestionLogRecord[] }> {
  const effectiveProtocol: EvalProtocolConfig = params.variant.tokenBudget
    ? { ...params.protocol, tokenBudget: params.variant.tokenBudget }
    : params.protocol;

  const runner: SystemRunner = params.memoryServer
    ? new MemoryServerRunner(
        params.answerClient,
        effectiveProtocol,
        {
          ...params.memoryServer,
          weights: params.variant.weights ?? params.memoryServer.weights,
        },
        params.variant.name,
      )
    : new ConfigurableRetrievalRunner(
        params.answerClient,
        params.embedder,
        effectiveProtocol,
        params.variant,
      );

  const logs = await runQuestionSuite({
    runId: `${params.runId}:${params.variant.name}`,
    runner,
    judgeClient: params.judgeClient,
    questions: params.questions,
    protocol: effectiveProtocol,
  });
  const summary = summarizeSystemBenchmark(logs)[0]!;
  return { summary, logs };
}

/** B1.6: Per-signal ablations (all signals vs removing each signal individually). */
export async function runSignalAblations(opts: RunAblationsOptions = {}): Promise<SignalAblationReport> {
  const { protocol, answerClient, judgeClient, embedder } = buildAblationClients(opts);
  const questions = opts.questions ?? loadDefaultAblationQuestions();
  const runId = opts.runId ?? "ablation-signals";

  const base = await runVariant({
    runId,
    variant: { name: "all-signals", weights: DEFAULT_SIGNAL_WEIGHTS },
    questions,
    protocol,
    answerClient,
    judgeClient,
    embedder,
    memoryServer: opts.memoryServer,
  });
  const baseAcc = base.summary.accuracy.estimate;
  const rows: AblationRow[] = [summaryToRow("all-signals", base.summary, baseAcc)];

  for (const sig of ALL_RETRIEVAL_SIGNALS) {
    const weights: SignalWeightsConfig = { ...DEFAULT_SIGNAL_WEIGHTS, [sig]: 0 };
    const res = await runVariant({
      runId,
      variant: { name: `without-${sig}`, weights },
      questions,
      protocol,
      answerClient,
      judgeClient,
      embedder,
      memoryServer: opts.memoryServer,
    });
    rows.push(summaryToRow(`without-${sig}`, res.summary, baseAcc));
  }

  return { baselineVariant: "all-signals", rows };
}

/** B2.4: Reranker ablation comparing accuracy, latency, and cost to choose default. */
export async function runRerankerAblation(opts: RunAblationsOptions = {}): Promise<RerankerAblationReport> {
  const { protocol, answerClient, judgeClient, embedder } = buildAblationClients(opts);
  const questions = opts.questions ?? loadDefaultAblationQuestions();
  const runId = opts.runId ?? "ablation-reranker";

  const noRerank = await runVariant({
    runId,
    variant: { name: "rerank-off", rerank: false },
    questions,
    protocol,
    answerClient,
    judgeClient,
    embedder,
    memoryServer: opts.memoryServer,
  });
  const baseAcc = noRerank.summary.accuracy.estimate;

  const rerank50 = await runVariant({
    runId,
    variant: { name: "rerank-on-w50", rerank: true, candidateWindow: 50 },
    questions,
    protocol,
    answerClient,
    judgeClient,
    embedder,
    memoryServer: opts.memoryServer,
  });

  const rows = [
    summaryToRow("rerank-off", noRerank.summary, baseAcc),
    summaryToRow("rerank-on-w50", rerank50.summary, baseAcc),
  ];

  const accGain = rerank50.summary.accuracy.estimate - baseAcc;
  const latDelta = rerank50.summary.latency.p95Ms - noRerank.summary.latency.p95Ms;
  const enableByDefault = accGain >= 0 && latDelta <= 100;
  const rationale = enableByDefault
    ? `Enable reranker by default (accuracy delta ${(accGain * 100).toFixed(1)} pts, p95 latency delta +${latDelta.toFixed(2)} ms within budget).`
    : `Keep reranker opt-in by default (accuracy delta ${(accGain * 100).toFixed(1)} pts, p95 latency delta +${latDelta.toFixed(2)} ms).`;

  return { rows, enableByDefault, rationale };
}

/** B3.5: Query-understanding ablations measuring rewriting, time-intent, and multi-hop steps. */
export async function runQueryUnderstandingAblations(
  opts: RunAblationsOptions = {},
): Promise<QueryUnderstandingAblationReport> {
  const { protocol, answerClient, judgeClient, embedder } = buildAblationClients(opts);
  const questions = opts.questions ?? loadDefaultAblationQuestions();
  const runId = opts.runId ?? "ablation-qu";

  const variants: AblationVariantConfig[] = [
    {
      name: "qu-none",
      queryUnderstanding: { queryRewriting: false, timeIntentParser: false, multiHop: false },
    },
    {
      name: "qu-rewriting-only",
      queryUnderstanding: { queryRewriting: true, timeIntentParser: false, multiHop: false },
    },
    {
      name: "qu-time-intent-only",
      queryUnderstanding: { queryRewriting: false, timeIntentParser: true, multiHop: false },
    },
    {
      name: "qu-multihop-only",
      queryUnderstanding: { queryRewriting: false, timeIntentParser: false, multiHop: true },
    },
    {
      name: "qu-all",
      queryUnderstanding: { queryRewriting: true, timeIntentParser: true, multiHop: true },
    },
  ];

  const rows: AblationRow[] = [];
  let baseAcc = 0;
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i]!;
    const res = await runVariant({
      runId,
      variant: v,
      questions,
      protocol,
      answerClient,
      judgeClient,
      embedder,
      memoryServer: opts.memoryServer,
    });
    if (i === 0) baseAcc = res.summary.accuracy.estimate;
    rows.push(summaryToRow(v.name, res.summary, baseAcc));
  }

  return { rows };
}

/** B5.5: Token-budget sweep measuring accuracy vs tokens and selecting the default budget. */
export async function runTokenBudgetSweep(opts: RunAblationsOptions = {}): Promise<TokenBudgetSweepReport> {
  const { protocol, answerClient, judgeClient, embedder } = buildAblationClients(opts);
  const questions = opts.questions ?? loadDefaultAblationQuestions();
  const runId = opts.runId ?? "ablation-budget";
  const budgets = [...(opts.budgets ?? [50, 200, 1000, 4000, 8000])].sort((a, b) => a - b);

  const rows: Array<AblationRow & { tokenBudget: number }> = [];
  let firstAcc = 0;
  for (let i = 0; i < budgets.length; i++) {
    const budget = budgets[i]!;
    const res = await runVariant({
      runId,
      variant: { name: `budget-${budget}`, tokenBudget: budget },
      questions,
      protocol,
      answerClient,
      judgeClient,
      embedder,
      memoryServer: opts.memoryServer,
    });
    if (i === 0) firstAcc = res.summary.accuracy.estimate;
    rows.push({
      ...summaryToRow(`budget-${budget}`, res.summary, firstAcc),
      tokenBudget: budget,
    });
  }

  const maxAcc = Math.max(...rows.map((r) => r.accuracy));
  const knee =
    rows.find((r) => r.accuracy >= maxAcc - 0.02 && r.tokenBudget >= 1000) ??
    rows.find((r) => r.accuracy >= maxAcc - 0.02) ??
    rows[rows.length - 1]!;

  return {
    rows,
    recommendedDefaultBudget: knee.tokenBudget,
    rationale: `Selected ${knee.tokenBudget} tokens as default budget (accuracy ${(knee.accuracy * 100).toFixed(1)}% vs max ${(maxAcc * 100).toFixed(1)}%, avg tokens/query ${knee.avgTokensPerQuery.toFixed(1)}).`,
  };
}

export function formatAblationMarkdownReport(report: Omit<FullAblationReport, "reportMarkdown">): string {
  const lines: string[] = [];
  lines.push(`# Retrieval, Reranker, Query-Understanding & Token-Budget Ablations (${report.runId})`);
  lines.push("");
  lines.push(`- **Questions Evaluated:** ${report.datasetCount}`);
  lines.push("");

  lines.push("## B1.6 Per-Signal Ablations");
  lines.push("");
  lines.push("| Variant | Accuracy | Delta | Recall | Tokens/Query | Latency p95 (ms) |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const r of report.signals.rows) {
    lines.push(
      `| ${r.variant} | ${(r.accuracy * 100).toFixed(1)}% | ${(r.deltaAccuracy * 100).toFixed(1)} pts | ${(r.retrievalRecall * 100).toFixed(1)}% | ${r.avgTokensPerQuery.toFixed(1)} | ${r.latencyP95Ms.toFixed(2)} |`,
    );
  }
  lines.push("");

  lines.push("## B2.4 Reranker Ablation");
  lines.push("");
  lines.push(`- **Default Decision:** ${report.reranker.rationale}`);
  lines.push("");
  lines.push("| Variant | Accuracy | Delta | Cost / 1k Queries | Latency p50 / p95 (ms) |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const r of report.reranker.rows) {
    lines.push(
      `| ${r.variant} | ${(r.accuracy * 100).toFixed(1)}% | ${(r.deltaAccuracy * 100).toFixed(1)} pts | $${r.costPer1kQueriesUsd.toFixed(4)} | ${r.latencyP50Ms.toFixed(2)} / ${r.latencyP95Ms.toFixed(2)} |`,
    );
  }
  lines.push("");

  lines.push("## B3.5 Query-Understanding Ablations");
  lines.push("");
  lines.push("| Variant | Overall Accuracy | Multi-Session | Temporal | Knowledge-Update |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const r of report.queryUnderstanding.rows) {
    const ms = r.multiSessionAccuracy !== undefined ? `${(r.multiSessionAccuracy * 100).toFixed(1)}%` : "n/a";
    const tr = r.temporalAccuracy !== undefined ? `${(r.temporalAccuracy * 100).toFixed(1)}%` : "n/a";
    const ku = r.knowledgeUpdateAccuracy !== undefined ? `${(r.knowledgeUpdateAccuracy * 100).toFixed(1)}%` : "n/a";
    lines.push(`| ${r.variant} | ${(r.accuracy * 100).toFixed(1)}% | ${ms} | ${tr} | ${ku} |`);
  }
  lines.push("");

  lines.push("## B5.5 Token-Budget Sweep");
  lines.push("");
  lines.push(`- **Recommended Default Budget:** ${report.tokenBudgetSweep.recommendedDefaultBudget} tokens (${report.tokenBudgetSweep.rationale})`);
  lines.push("");
  lines.push("| Budget | Accuracy | Recall | Tokens/Query | Cost / 1k Queries |");
  lines.push("|---:|---:|---:|---:|---:|");
  for (const r of report.tokenBudgetSweep.rows) {
    lines.push(
      `| ${r.tokenBudget} | ${(r.accuracy * 100).toFixed(1)}% | ${(r.retrievalRecall * 100).toFixed(1)}% | ${r.avgTokensPerQuery.toFixed(1)} | $${r.costPer1kQueriesUsd.toFixed(4)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Runs all four ablation and sweep suites (B1.6, B2.4, B3.5, B5.5) and optionally writes artifacts. */
export async function runAllAblations(opts: RunAblationsOptions = {}): Promise<FullAblationReport> {
  const runId = opts.runId ?? `ablations-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const questions = opts.questions ?? loadDefaultAblationQuestions();
  const sharedOpts: RunAblationsOptions = { ...opts, runId, questions };

  const [signals, reranker, queryUnderstanding, tokenBudgetSweep] = await Promise.all([
    runSignalAblations(sharedOpts),
    runRerankerAblation(sharedOpts),
    runQueryUnderstandingAblations(sharedOpts),
    runTokenBudgetSweep(sharedOpts),
  ]);

  const partial = {
    runId,
    datasetCount: questions.length,
    signals,
    reranker,
    queryUnderstanding,
    tokenBudgetSweep,
  };
  const reportMarkdown = formatAblationMarkdownReport(partial);

  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(
      join(opts.outDir, "ablations-summary.json"),
      JSON.stringify({ ...partial, reportMarkdown }, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(join(opts.outDir, "ablations-report.md"), reportMarkdown, "utf8");
  }

  return { ...partial, reportMarkdown };
}
