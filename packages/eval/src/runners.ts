import { createHash } from "node:crypto";
import { tokenizeKeywords, type EvalLlmClient } from "./llm.js";
import { evaluateWithOfficialJudge } from "./judges.js";
import { computeLlmCostUsd, estimateTokens, round4, summarizeLatency } from "./stats.js";
import type {
  EvalProtocolConfig,
  EvalQuestion,
  ExtractionBatchSample,
  ExtractionMetrics,
  QuestionLogRecord,
  SystemName,
} from "./types.js";

export class ContextOverflowError extends Error {
  constructor(
    readonly questionId: string,
    readonly promptTokens: number,
    readonly maxContextTokens: number,
  ) {
    super(
      `Full-context prompt for "${questionId}" requires ${promptTokens} tokens, exceeding maxContextTokens=${maxContextTokens}. Silent truncation is prohibited by Methodology Rule 2.`,
    );
    this.name = "ContextOverflowError";
  }
}

export interface EvalEmbedder {
  readonly model: string;
  readonly dim: number;
  embed(texts: string[], kind: "document" | "query"): Promise<number[][]>;
}

function normalizeVec(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm === 0 ? v : v.map((x) => x / norm);
}

export function cosineSimilarity(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  let dot = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) dot += a[i]! * b[i]!;
  return dot;
}

/** Deterministic feature-hashing embedder matching `packages/server/src/embedding.ts`. */
export class HashEvalEmbedder implements EvalEmbedder {
  readonly model = "hash-v1";
  constructor(readonly dim = 64) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.one(t));
  }

  private one(text: string): number[] {
    const v = new Array<number>(this.dim).fill(0);
    for (const term of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const h = createHash("sha256").update(term).digest();
      const bucket = h.readUInt32BE(0) % this.dim;
      v[bucket] = (v[bucket] ?? 0) + (h[4]! & 1 ? 1 : -1);
    }
    return normalizeVec(v);
  }
}

export interface RetrievedChunk {
  id: string;
  sessionId: string;
  timestamp: string;
  text: string;
  score: number;
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
}

interface IndexedDoc {
  id: string;
  sessionId: string;
  timestamp: string;
  text: string;
  terms: Set<string>;
  vector: number[];
}

const RRF_K = 60;

/**
 * In-process Plain-RAG baseline replicating `MemoryStore.search()`:
 * dense vector cosine rank + keyword cover-density rank fused with RRF (k=60),
 * intentionally without Okapi BM25 length normalization, bitemporal supersession, or reranking.
 */
export class PlainRagIndex {
  private readonly docs: IndexedDoc[] = [];

  constructor(private readonly embedder: EvalEmbedder) {}

  async ingestSessions(question: EvalQuestion): Promise<void> {
    const chunks: Array<{ id: string; sessionId: string; timestamp: string; text: string }> = [];
    for (const session of question.sessions) {
      for (let i = 0; i < session.turns.length; i++) {
        const turn = session.turns[i]!;
        const ts = turn.timestamp ?? session.timestamp;
        chunks.push({
          id: `${session.sessionId}#${turn.messageId ?? i + 1}`,
          sessionId: session.sessionId,
          timestamp: ts,
          text: `[${ts}] ${turn.role}: ${turn.content}`,
        });
      }
    }
    if (chunks.length === 0) return;
    const vectors = await this.embedder.embed(
      chunks.map((c) => c.text),
      "document",
    );
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!;
      this.docs.push({
        ...c,
        terms: new Set(tokenizeKeywords(c.text)),
        vector: vectors[i]!,
      });
    }
  }

  async search(query: string, limit = 10): Promise<RetrievedChunk[]> {
    if (this.docs.length === 0) return [];
    const [qVec] = await this.embedder.embed([query], "query");
    const qTerms = tokenizeKeywords(query);
    const candidates = Math.min(200, Math.max(20, limit * 4));

    const vecRanked = this.docs
      .map((d) => ({ doc: d, sim: cosineSimilarity(d.vector, qVec!) }))
      .sort((a, b) => b.sim - a.sim)
      .slice(0, candidates);

    const ftsRanked = this.docs
      .map((d) => {
        let hits = 0;
        for (const t of qTerms) {
          if (d.terms.has(t)) hits++;
        }
        return { doc: d, rank: hits };
      })
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, candidates);

    const vecRankMap = new Map<string, { rank: number; sim: number }>();
    vecRanked.forEach((v, idx) => vecRankMap.set(v.doc.id, { rank: idx + 1, sim: v.sim }));
    const ftsRankMap = new Map<string, number>();
    ftsRanked.forEach((f, idx) => ftsRankMap.set(f.doc.id, idx + 1));

    const best = 2 / (RRF_K + 1);
    const fused: RetrievedChunk[] = [];
    for (const d of this.docs) {
      const v = vecRankMap.get(d.id);
      const f = ftsRankMap.get(d.id);
      if (!v && !f) continue;
      const rrf = (v ? 1 / (RRF_K + v.rank) : 0) + (f ? 1 / (RRF_K + f) : 0);
      fused.push({
        id: d.id,
        sessionId: d.sessionId,
        timestamp: d.timestamp,
        text: d.text,
        score: round4(rrf / best),
        similarity: v ? round4(v.sim) : null,
        matched: [...(v ? (["vector"] as const) : []), ...(f ? (["keyword"] as const) : [])],
      });
    }

    fused.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return fused.slice(0, limit);
  }
}

export interface MemoryServerRunnerOptions {
  baseUrl: string;
  apiKey: string;
  namespacePrefix?: string;
  assembleContext?: boolean;
  abstentionThreshold?: number;
  useConversationIngest?: boolean;
  onIngestComplete?: (namespace: string) => Promise<void>;
  pollTimeoutMs?: number;
  weights?: {
    vector?: number;
    bm25?: number;
    entity?: number;
    recency?: number;
    temporal?: number;
  };
  fetchImpl?: typeof fetch;
}

export interface SystemAnswerOutput {
  predictedAnswer: string;
  retrievedEvidenceIds: string[];
  retrievedSnippets: string[];
  abstained: boolean;
  contextTokens: number;
  promptTokens: number;
  completionTokens: number;
  apiTokensConsumed: number;
  cached: boolean;
  costUsd: number;
  latencyMs: number;
  truncated: boolean;
  error?: string;
}

export interface SystemRunner {
  readonly system: SystemName;
  answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput>;
}

export function computeRetrievalRecall(
  retrievedSessionIds: ReadonlyArray<string>,
  goldSessionIds: ReadonlyArray<string>,
): number {
  if (goldSessionIds.length === 0) return 1;
  const retrievedSet = new Set(retrievedSessionIds);
  let matched = 0;
  for (const id of goldSessionIds) {
    if (retrievedSet.has(id)) matched++;
  }
  return round4(matched / goldSessionIds.length);
}

export function isAbstentionResponse(text: string): boolean {
  return /\b(don't have enough information|do not have enough information|not mentioned|no information|cannot answer|nothing relevant|abstain|unknown)\b/i.test(
    text,
  );
}

function buildAnswerPrompt(question: EvalQuestion, contextLines: ReadonlyArray<string>): string {
  const ctx = contextLines.length > 0 ? contextLines.join("\n") : "(none)";
  return [
    `QUESTION: ${question.query}`,
    `QUESTION_DATE: ${question.questionDate}`,
    "CONTEXT_START",
    ctx,
    "CONTEXT_END",
    "INSTRUCTIONS: Answer concisely using only the context above. If the context does not contain enough information, state clearly that you don't have enough information.",
  ].join("\n");
}

export function buildFullContextPrompt(
  question: EvalQuestion,
  maxContextTokens: number,
): { prompt: string; contextTokens: number; promptTokens: number } {
  const lines: string[] = [];
  for (const session of question.sessions) {
    for (const turn of session.turns) {
      const ts = turn.timestamp ?? session.timestamp;
      lines.push(`[${ts} | ${session.sessionId}] ${turn.role}: ${turn.content}`);
    }
  }
  const contextText = lines.join("\n");
  const contextTokens = estimateTokens(contextText);
  const prompt = buildAnswerPrompt(question, lines);
  const promptTokens = estimateTokens(prompt);
  if (promptTokens > maxContextTokens) {
    throw new ContextOverflowError(question.id, promptTokens, maxContextTokens);
  }
  return { prompt, contextTokens, promptTokens };
}

export class NoMemoryRunner implements SystemRunner {
  readonly system: SystemName = "no-memory";

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly protocol: EvalProtocolConfig,
  ) {}

  async answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput> {
    const prompt = buildAnswerPrompt(question, []);
    const res = await this.answerClient.complete({
      model: this.protocol.answerModel,
      temperature: this.protocol.temperature,
      responseFormat: "text",
      promptVersion: this.protocol.promptVersions.answer,
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: prompt },
      ],
    });
    return {
      predictedAnswer: res.text,
      retrievedEvidenceIds: [],
      retrievedSnippets: [],
      abstained: isAbstentionResponse(res.text),
      contextTokens: 0,
      promptTokens: res.tokensIn,
      completionTokens: res.tokensOut,
      apiTokensConsumed: res.apiTokensConsumed,
      cached: res.cached,
      costUsd: res.costUsd,
      latencyMs: res.latencyMs,
      truncated: false,
    };
  }
}

export class PlainRagRunner implements SystemRunner {
  readonly system: SystemName = "plain-rag";

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly embedder: EvalEmbedder,
    private readonly protocol: EvalProtocolConfig,
  ) {}

  async answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput> {
    const t0 = performance.now();
    const index = new PlainRagIndex(this.embedder);
    await index.ingestSessions(question);
    const hits = await index.search(question.query, this.protocol.topK);

    // Enforce tokenBudget without silently slicing mid-snippet; drop lower-ranked hits if budget exceeded
    const selected: RetrievedChunk[] = [];
    let usedTokens = 0;
    for (const h of hits) {
      const t = estimateTokens(h.text);
      if (usedTokens + t > this.protocol.tokenBudget && selected.length > 0) break;
      selected.push(h);
      usedTokens += t;
    }

    const prompt = buildAnswerPrompt(
      question,
      selected.map((s) => s.text),
    );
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

    const totalLatency = Math.round((performance.now() - t0) * 100) / 100;
    const retrievedSessionIds = [...new Set(selected.map((s) => s.sessionId))];
    return {
      predictedAnswer: res.text,
      retrievedEvidenceIds: retrievedSessionIds,
      retrievedSnippets: selected.map((s) => s.text),
      abstained: isAbstentionResponse(res.text),
      contextTokens: usedTokens,
      promptTokens: res.tokensIn,
      completionTokens: res.tokensOut,
      apiTokensConsumed: res.apiTokensConsumed,
      cached: res.cached,
      costUsd: res.costUsd,
      latencyMs: res.cached ? 0 : Math.max(res.latencyMs, totalLatency),
      truncated: false,
    };
  }
}

export class FullContextRunner implements SystemRunner {
  readonly system: SystemName = "full-context";

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly protocol: EvalProtocolConfig,
  ) {}

  async answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput> {
    const { prompt, contextTokens } = buildFullContextPrompt(
      question,
      this.protocol.maxContextTokens,
    );
    const res = await this.answerClient.complete({
      model: this.protocol.answerModel,
      temperature: this.protocol.temperature,
      responseFormat: "text",
      promptVersion: this.protocol.promptVersions.answer,
      messages: [
        { role: "system", content: "You are a helpful assistant given full session history." },
        { role: "user", content: prompt },
      ],
    });
    const allSessionIds = question.sessions.map((s) => s.sessionId);
    return {
      predictedAnswer: res.text,
      retrievedEvidenceIds: allSessionIds,
      retrievedSnippets: question.sessions.flatMap((s) => s.turns.map((t) => t.content)).slice(0, 20),
      abstained: isAbstentionResponse(res.text),
      contextTokens,
      promptTokens: res.tokensIn,
      completionTokens: res.tokensOut,
      apiTokensConsumed: res.apiTokensConsumed,
      cached: res.cached,
      costUsd: res.costUsd,
      latencyMs: res.latencyMs,
      truncated: false,
    };
  }
}

/**
 * Live runner that ingests each episode into a running Memory Server over REST
 * and queries `/v1/search` (respecting `tokenBudget`, `assembleContext`, `abstentionThreshold`).
 */
export class MemoryServerRunner implements SystemRunner {
  readonly system: SystemName;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly namespacePrefix: string;
  private readonly assembleContext: boolean;
  private readonly abstentionThreshold?: number;
  private readonly useConversationIngest: boolean;
  private readonly onIngestComplete?: (namespace: string) => Promise<void>;
  private readonly pollTimeoutMs: number;
  private readonly weights?: MemoryServerRunnerOptions["weights"];
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly protocol: EvalProtocolConfig,
    opts: MemoryServerRunnerOptions,
    systemName: SystemName = "memory-server",
  ) {
    this.system = systemName;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.namespacePrefix = opts.namespacePrefix ?? "eval";
    this.assembleContext = opts.assembleContext ?? true;
    this.abstentionThreshold = opts.abstentionThreshold ?? protocol.abstentionThreshold;
    this.useConversationIngest = opts.useConversationIngest ?? false;
    this.onIngestComplete = opts.onIngestComplete;
    this.pollTimeoutMs = opts.pollTimeoutMs ?? 15_000;
    this.weights = opts.weights;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
  }

  async answerQuestion(question: EvalQuestion): Promise<SystemAnswerOutput> {
    const t0 = performance.now();
    const namespace = `${this.namespacePrefix}-${question.id}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);

    if (this.useConversationIngest) {
      const batchIds: string[] = [];
      for (const session of question.sessions) {
        if (session.turns.length === 0) continue;
        const batchRes = (await this.apiFetch("POST", "/v1/conversations/messages", {
          namespace,
          sessionId: session.sessionId,
          extract: true,
          messages: session.turns.map((turn, i) => ({
            messageId: turn.messageId ?? `${session.sessionId}-t${i + 1}`,
            role: turn.role,
            content: turn.content,
            timestamp: turn.timestamp ?? session.timestamp,
            source: `eval:${session.sessionId}`,
            metadata: { sessionId: session.sessionId },
          })),
        })) as { batchId?: string };
        if (batchRes.batchId) batchIds.push(batchRes.batchId);
      }

      if (this.onIngestComplete) {
        await this.onIngestComplete(namespace);
      } else {
        await this.waitForBatches(batchIds);
      }
    } else {
      for (const session of question.sessions) {
        for (let i = 0; i < session.turns.length; i++) {
          const turn = session.turns[i]!;
          await this.apiFetch("POST", "/v1/memories", {
            namespace,
            key: `${session.sessionId}__${turn.messageId ?? i + 1}`,
            text: `[${turn.timestamp ?? session.timestamp}] ${turn.role}: ${turn.content}`,
            source: `eval:${session.sessionId}`,
            validFrom: turn.timestamp ?? session.timestamp,
            metadata: { sessionId: session.sessionId, timestamp: turn.timestamp ?? session.timestamp },
          });
        }
      }
      if (this.onIngestComplete) {
        await this.onIngestComplete(namespace);
      }
    }

    const searchData = (await this.apiFetch("POST", "/v1/search", {
      namespace,
      query: question.query,
      limit: this.protocol.topK,
      tokenBudget: this.protocol.tokenBudget,
      assembleContext: this.assembleContext,
      abstentionThreshold: this.abstentionThreshold,
      ...(this.weights ? { weights: this.weights } : {}),
    })) as {
      hits?: Array<{
        memory: {
          key: string;
          text: string;
          source?: string;
          sessionId?: string | null;
          metadata?: Record<string, unknown>;
        };
      }>;
      abstained?: boolean;
      context?: { text: string; tokensUsed: number };
    };

    const hits = searchData.hits ?? [];
    const contextLines = searchData.context?.text
      ? [searchData.context.text]
      : hits.map((h) => h.memory.text);
    const contextTokens =
      searchData.context?.tokensUsed ??
      contextLines.reduce((s, l) => s + estimateTokens(l), 0);

    let predictedAnswer: string;
    let promptTokens = 0;
    let completionTokens = 0;
    let apiTokensConsumed = 0;
    let cached = false;
    let costUsd = 0;

    if (searchData.abstained) {
      predictedAnswer = "I don't have enough information in memory to answer that question.";
    } else {
      const prompt = buildAnswerPrompt(question, contextLines);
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
      predictedAnswer = res.text;
      promptTokens = res.tokensIn;
      completionTokens = res.tokensOut;
      apiTokensConsumed = res.apiTokensConsumed;
      cached = res.cached;
      costUsd = res.costUsd;
    }

    const retrievedEvidenceIds = [
      ...new Set(
        hits.map((h) => {
          const metaSession = h.memory.metadata?.["sessionId"];
          if (typeof metaSession === "string" && metaSession) return metaSession;
          if (typeof h.memory.sessionId === "string" && h.memory.sessionId) return h.memory.sessionId;
          if (typeof h.memory.source === "string") {
            const m = h.memory.source.match(/^(?:eval|conversation):([^:]+)/);
            if (m?.[1]) return m[1];
          }
          return h.memory.key.split("__")[0] ?? h.memory.key;
        }),
      ),
    ];
    return {
      predictedAnswer,
      retrievedEvidenceIds,
      retrievedSnippets: hits.map((h) => h.memory.text),
      abstained: Boolean(searchData.abstained) || isAbstentionResponse(predictedAnswer),
      contextTokens,
      promptTokens,
      completionTokens,
      apiTokensConsumed,
      cached,
      costUsd,
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      truncated: false,
    };
  }

  private async waitForBatches(batchIds: ReadonlyArray<string>): Promise<void> {
    const deadline = Date.now() + this.pollTimeoutMs;
    for (const batchId of batchIds) {
      for (;;) {
        const res = (await this.apiFetch("GET", `/v1/ingest/batches/${encodeURIComponent(batchId)}`)) as {
          batch?: { status?: string; error?: string | null };
        };
        const status = res.batch?.status;
        if (status === "completed" || status === "partial_failed") break;
        if (status === "failed") {
          throw new Error(`Ingest batch ${batchId} failed: ${res.batch?.error ?? "unknown error"}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ingest batch ${batchId} (status=${status ?? "unknown"})`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }

  private async apiFetch(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        authorization: `Bearer ${this.apiKey}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`Memory Server ${method} ${path} failed (${res.status}): ${txt}`);
    }
    return res.json();
  }
}

export async function runQuestionSuite(params: {
  runId: string;
  runner: SystemRunner;
  judgeClient: EvalLlmClient;
  questions: ReadonlyArray<EvalQuestion>;
  protocol: EvalProtocolConfig;
}): Promise<QuestionLogRecord[]> {
  const logs: QuestionLogRecord[] = [];
  for (const q of params.questions) {
    let ansOut: SystemAnswerOutput;
    try {
      ansOut = await params.runner.answerQuestion(q);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logs.push({
        runId: params.runId,
        timestamp: new Date().toISOString(),
        system: params.runner.system,
        benchmark: q.benchmark,
        questionId: q.id,
        category: q.category,
        query: q.query,
        goldAnswer: q.goldAnswer,
        predictedAnswer: "",
        correct: false,
        judgeScore: 0,
        judgeReason: `Runner error: ${message}`,
        judgePromptVersion: params.protocol.promptVersions.judge,
        retrievedEvidenceIds: [],
        retrievedSnippets: [],
        goldEvidenceIds: q.goldEvidenceSessionIds,
        retrievalRecall: 0,
        abstained: false,
        expectedAbstain: q.isAbstention,
        contextTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        apiTokensConsumed: 0,
        cached: false,
        costUsd: 0,
        latencyMs: 0,
        truncated: false,
        error: message,
      });
      continue;
    }

    const judge = await evaluateWithOfficialJudge({
      judgeClient: params.judgeClient,
      question: q,
      predictedAnswer: ansOut.predictedAnswer,
      promptVersion: params.protocol.promptVersions.judge,
      temperature: params.protocol.temperature,
    });

    const retrievalRecall = computeRetrievalRecall(
      ansOut.retrievedEvidenceIds,
      q.goldEvidenceSessionIds,
    );

    logs.push({
      runId: params.runId,
      timestamp: new Date().toISOString(),
      system: params.runner.system,
      benchmark: q.benchmark,
      questionId: q.id,
      category: q.category,
      query: q.query,
      goldAnswer: q.goldAnswer,
      predictedAnswer: ansOut.predictedAnswer,
      correct: judge.correct,
      judgeScore: judge.score,
      judgeReason: judge.reason,
      judgePromptVersion: judge.promptVersion,
      retrievedEvidenceIds: ansOut.retrievedEvidenceIds,
      retrievedSnippets: ansOut.retrievedSnippets,
      goldEvidenceIds: q.goldEvidenceSessionIds,
      retrievalRecall,
      abstained: ansOut.abstained,
      expectedAbstain: q.isAbstention,
      contextTokens: ansOut.contextTokens,
      promptTokens: ansOut.promptTokens + judge.tokensIn,
      completionTokens: ansOut.completionTokens + judge.tokensOut,
      apiTokensConsumed: ansOut.apiTokensConsumed + judge.apiTokensConsumed,
      cached: ansOut.cached && judge.cached,
      costUsd: Math.round((ansOut.costUsd + judge.costUsd) * 1_000_000_000) / 1_000_000_000,
      latencyMs: round4(ansOut.latencyMs + judge.latencyMs),
      truncated: ansOut.truncated,
      error: ansOut.error,
    });
  }
  return logs;
}

function factsMatch(predictedText: string, goldText: string): boolean {
  const pNorm = predictedText.toLowerCase().trim();
  const gNorm = goldText.toLowerCase().trim();
  if (pNorm.includes(gNorm) || gNorm.includes(pNorm)) return true;
  const gTokens = tokenizeKeywords(goldText);
  const pSet = new Set(tokenizeKeywords(predictedText));
  if (gTokens.length === 0) return false;
  const matched = gTokens.filter((t) => pSet.has(t)).length;
  return matched / gTokens.length >= 0.75;
}

export async function runExtractionEvaluation(params: {
  llmClient: EvalLlmClient;
  samples: ReadonlyArray<ExtractionBatchSample>;
  protocol: EvalProtocolConfig;
  system?: SystemName;
}): Promise<ExtractionMetrics> {
  const system = params.system ?? "plain-rag";
  let totalMessages = 0;
  let goldFactCount = 0;
  let predictedFactCount = 0;
  let truePositives = 0;
  let duplicatePredictions = 0;
  let supersessionTotal = 0;
  let supersessionFlagged = 0;
  let tokensUsed = 0;
  let apiTokensConsumed = 0;
  let totalCostUsd = 0;
  const latencies: number[] = [];

  for (const sample of params.samples) {
    totalMessages += sample.messages.length;
    goldFactCount += sample.goldFacts.length;

    const prompt = [
      "EVAL_TASK:EXTRACT",
      "Extract atomic facts with speaker, category, validFrom, sourceMessageId, and supersedesKey (if updating an existing memory).",
      `INPUT_JSON: ${JSON.stringify({ messages: sample.messages, existingMemories: sample.existingMemories ?? [] })}`,
    ].join("\n");

    const res = await params.llmClient.complete({
      model: params.protocol.answerModel,
      temperature: params.protocol.temperature,
      responseFormat: "json",
      promptVersion: params.protocol.promptVersions.extraction,
      messages: [
        { role: "system", content: "You extract atomic facts from conversation messages as JSON." },
        { role: "user", content: prompt },
      ],
    });

    tokensUsed += res.tokensIn + res.tokensOut;
    apiTokensConsumed += res.apiTokensConsumed;
    totalCostUsd +=
      res.costUsd > 0
        ? res.costUsd
        : computeLlmCostUsd(res.tokensIn, res.tokensOut, params.protocol.pricing.answer);
    latencies.push(res.latencyMs);

    const parsed = JSON.parse(res.text) as {
      facts?: Array<{ text: string; supersedesKey?: string }>;
    };
    const predicted = parsed.facts ?? [];
    predictedFactCount += predicted.length;

    const seenNorm = new Set<string>();
    for (const p of predicted) {
      const norm = p.text.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
      if (seenNorm.has(norm)) duplicatePredictions++;
      seenNorm.add(norm);
    }

    const matchedGold = new Set<number>();
    for (const p of predicted) {
      const matchIdx = sample.goldFacts.findIndex(
        (g, idx) => !matchedGold.has(idx) && factsMatch(p.text, g.text),
      );
      if (matchIdx !== -1) {
        matchedGold.add(matchIdx);
        truePositives++;
        const goldFact = sample.goldFacts[matchIdx]!;
        if (goldFact.supersedesKey) {
          supersessionTotal++;
          if (p.supersedesKey === goldFact.supersedesKey) {
            supersessionFlagged++;
          }
        }
      }
    }

    for (let i = 0; i < sample.goldFacts.length; i++) {
      if (!matchedGold.has(i) && sample.goldFacts[i]!.supersedesKey) {
        supersessionTotal++;
      }
    }
  }

  const precision = predictedFactCount === 0 ? 0 : round4(truePositives / predictedFactCount);
  const recall = goldFactCount === 0 ? 0 : round4(truePositives / goldFactCount);
  const duplicateRate =
    predictedFactCount === 0 ? 0 : round4(duplicatePredictions / predictedFactCount);
  const supersessionRate =
    supersessionTotal === 0 ? 1 : round4(supersessionFlagged / supersessionTotal);
  const extractionCostPer1kMessagesUsd =
    totalMessages === 0
      ? 0
      : Math.round(((totalCostUsd / totalMessages) * 1000) * 1_000_000) / 1_000_000;

  return {
    system,
    sampleCount: params.samples.length,
    totalMessages,
    goldFactCount,
    predictedFactCount,
    truePositives,
    precision,
    recall,
    duplicateRate,
    supersessionTotal,
    supersessionFlagged,
    supersessionRate,
    tokensUsed,
    apiTokensConsumed,
    extractionCostPer1kMessagesUsd,
    latency: summarizeLatency(latencies),
  };
}
