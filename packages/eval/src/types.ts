export type LongMemEvalCategory =
  | "single-session-user"
  | "single-session-assistant"
  | "single-session-preference"
  | "knowledge-update"
  | "temporal-reasoning"
  | "multi-session";

export const LONGMEMEVAL_CATEGORIES: readonly LongMemEvalCategory[] = [
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
  "knowledge-update",
  "temporal-reasoning",
  "multi-session",
] as const;

export type BenchmarkName =
  | "longmemeval-s"
  | "locomo"
  | "meme-dependency"
  | "abstention"
  | "extraction";

export type BuiltinSystemName = "no-memory" | "plain-rag" | "full-context" | "memory-server";
export type SystemName = BuiltinSystemName | (string & {});

export interface EvalTurn {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp?: string;
  messageId?: string;
  hasAnswer?: boolean;
}

export interface EvalSession {
  sessionId: string;
  timestamp: string;
  turns: EvalTurn[];
}

export interface EvalQuestion {
  id: string;
  benchmark: Exclude<BenchmarkName, "extraction">;
  category: string;
  query: string;
  questionDate: string;
  goldAnswer: string;
  acceptedAnswers?: string[];
  isAbstention: boolean;
  goldEvidenceSessionIds: string[];
  goldEvidenceSnippets?: string[];
  sessions: EvalSession[];
  metadata?: Record<string, unknown>;
}

export interface ExtractionGoldFact {
  text: string;
  speaker: string;
  category: string;
  validFrom?: string;
  supersedesKey?: string;
}

export interface ExtractionBatchSample {
  id: string;
  sessionId: string;
  messages: Array<{
    messageId: string;
    role: "user" | "assistant";
    content: string;
    timestamp: string;
  }>;
  existingMemories?: Array<{
    key: string;
    text: string;
    validFrom?: string;
  }>;
  goldFacts: ExtractionGoldFact[];
}

export interface LoadedBenchmarkDataset {
  benchmark: BenchmarkName;
  sourcePath: string;
  sha256: string;
  questions: EvalQuestion[];
  extractionSamples?: ExtractionBatchSample[];
  filteredOutCount: number;
  notes: string[];
}

export interface ModelPricing {
  inputCostPer1MUsd: number;
  outputCostPer1MUsd: number;
  embedCostPer1MUsd: number;
}

export interface EvalProtocolConfig {
  protocolVersion: string;
  seed: number;
  mode: "offline" | "live";
  answerModel: string;
  judgeModel: string;
  embedderModel: string;
  embeddingDim: number;
  temperature: number;
  maxContextTokens: number;
  tokenBudget: number;
  topK: number;
  abstentionThreshold: number;
  promptVersions: {
    answer: string;
    judge: string;
    extraction: string;
  };
  pricing: {
    answer: ModelPricing;
    judge: ModelPricing;
  };
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmRequest {
  model: string;
  messages: LlmMessage[];
  temperature: number;
  maxTokens?: number;
  responseFormat?: "text" | "json";
  promptVersion: string;
  metadata?: Record<string, unknown>;
}

export interface LlmResponse {
  text: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  /** Non-zero only when a live/provider call actually occurred (0 on cache hit). */
  apiTokensConsumed: number;
  cached: boolean;
  latencyMs: number;
  costUsd: number;
}

export interface JudgeResult {
  correct: boolean;
  score: number;
  reason: string;
  promptVersion: string;
  tokensIn: number;
  tokensOut: number;
  apiTokensConsumed: number;
  cached: boolean;
  costUsd: number;
  latencyMs: number;
}

export interface QuestionLogRecord {
  runId: string;
  timestamp: string;
  system: SystemName;
  benchmark: Exclude<BenchmarkName, "extraction">;
  questionId: string;
  category: string;
  query: string;
  goldAnswer: string;
  predictedAnswer: string;
  correct: boolean;
  judgeScore: number;
  judgeReason: string;
  judgePromptVersion: string;
  retrievedEvidenceIds: string[];
  retrievedSnippets: string[];
  goldEvidenceIds: string[];
  retrievalRecall: number;
  abstained: boolean;
  expectedAbstain: boolean;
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

export interface WilsonInterval {
  estimate: number;
  lower: number;
  upper: number;
  k: number;
  n: number;
}

export interface McNemarResult {
  n: number;
  bothCorrect: number;
  aOnlyCorrect: number;
  bOnlyCorrect: number;
  bothWrong: number;
  pValue: number;
  oddsRatio: number | null;
  significantAt05: boolean;
  significantAt01: boolean;
}

export interface LatencySummary {
  count: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface CategoryMetrics {
  category: string;
  count: number;
  accuracy: WilsonInterval;
  retrievalRecall: number;
  avgContextTokens: number;
}

export interface SystemBenchmarkSummary {
  system: SystemName;
  benchmark: Exclude<BenchmarkName, "extraction">;
  count: number;
  accuracy: WilsonInterval;
  retrievalRecall: number;
  abstentionAccuracy: WilsonInterval | null;
  knowledgeUpdateAccuracy: WilsonInterval | null;
  temporalReasoningAccuracy: WilsonInterval | null;
  tokensPerQuery: number;
  apiTokensConsumed: number;
  cacheHitRate: number;
  totalCostUsd: number;
  costPer1kQueriesUsd: number;
  latency: LatencySummary;
  truncationCount: number;
  errorCount: number;
  categories: CategoryMetrics[];
}

export interface ExtractionMetrics {
  system: SystemName;
  sampleCount: number;
  totalMessages: number;
  goldFactCount: number;
  predictedFactCount: number;
  truePositives: number;
  precision: number;
  recall: number;
  duplicateRate: number;
  supersessionTotal: number;
  supersessionFlagged: number;
  supersessionRate: number;
  tokensUsed: number;
  apiTokensConsumed: number;
  extractionCostPer1kMessagesUsd: number;
  latency: LatencySummary;
}

export interface PairwiseComparison {
  benchmark: Exclude<BenchmarkName, "extraction">;
  systemA: SystemName;
  systemB: SystemName;
  deltaAccuracy: number;
  mcnemar: McNemarResult;
}

export interface MethodologyAudit {
  passed: boolean;
  rules: Array<{
    rule: number;
    name: string;
    passed: boolean;
    detail: string;
  }>;
}

export interface GateCheckResult {
  passed: boolean;
  failures: string[];
  warnings: string[];
  methodology: MethodologyAudit;
}

export interface RunManifest {
  runId: string;
  createdAt: string;
  configHash: string;
  resultSchemaVersion: string;
  protocol: EvalProtocolConfig;
  systems: SystemName[];
  benchmarks: BenchmarkName[];
  datasets: Array<{
    benchmark: BenchmarkName;
    sourcePath: string;
    sha256: string;
    count: number;
    filteredOutCount: number;
  }>;
  gitCommit?: string;
}

export interface EvalRunSummary {
  manifest: RunManifest;
  systemSummaries: SystemBenchmarkSummary[];
  extractionSummaries: ExtractionMetrics[];
  comparisons: PairwiseComparison[];
  gate: GateCheckResult;
}
