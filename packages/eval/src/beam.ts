import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CachedLlmClient,
  DeterministicFakeLlmClient,
  OpenAICompatibleLlmClient,
  ResponseCache,
  type EvalLlmClient,
} from "./llm.js";
import { createProtocolConfig } from "./protocol.js";
import {
  FullContextRunner,
  HashEvalEmbedder,
  MemoryServerRunner,
  NoMemoryRunner,
  PlainRagRunner,
  runQuestionSuite,
  type EvalEmbedder,
  type MemoryServerRunnerOptions,
  type SystemRunner,
} from "./runners.js";
import { estimateTokens, round4, summarizeSystemBenchmark } from "./stats.js";
import type {
  EvalProtocolConfig,
  EvalQuestion,
  EvalSession,
  QuestionLogRecord,
  SystemBenchmarkSummary,
  SystemName,
} from "./types.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BEAM_DATASET_PATH = resolve(THIS_DIR, "../datasets/beam-sharded-sample.json");

export type BeamScaleTier = "sample" | "1M" | "10M";

export const BEAM_SCALE_TARGET_TOKENS: Record<BeamScaleTier, number> = {
  sample: 100_000,
  "1M": 1_000_000,
  "10M": 10_000_000,
};

export interface BeamShard {
  shardId: string;
  scaleTier: BeamScaleTier;
  targetTokens: number;
  shardIndex: number;
  totalShards: number;
  questions: EvalQuestion[];
  estimatedInputTokens: number;
  estimatedCostUsd: number;
}

export interface BeamDataset {
  sourcePath: string;
  sha256: string;
  scaleTier: BeamScaleTier;
  targetTokens: number;
  totalShards: number;
  shards: BeamShard[];
  notes: string[];
}

export interface BeamCostControls {
  maxCostUsd?: number;
  maxApiTokens?: number;
  maxShards?: number;
  shardIndices?: number[];
}

export interface BeamShardResult {
  shardId: string;
  shardIndex: number;
  scaleTier: BeamScaleTier;
  status: "completed" | "skipped_budget" | "skipped_filter";
  skipReason?: string;
  questionCount: number;
  summaries: SystemBenchmarkSummary[];
  totalCostUsd: number;
  apiTokensConsumed: number;
  latencyMs: number;
}

export interface BeamRunResult {
  runId: string;
  scaleTier: BeamScaleTier;
  targetTokens: number;
  totalShards: number;
  shardsExecuted: number;
  shardsSkipped: number;
  stoppedEarlyReason?: string;
  totalCostUsd: number;
  totalApiTokensConsumed: number;
  aggregateSummaries: SystemBenchmarkSummary[];
  shardResults: BeamShardResult[];
  questionLogs: QuestionLogRecord[];
  reportMarkdown: string;
  outDir?: string;
}

export interface RunBeamOptions {
  runId?: string;
  datasetPath?: string;
  dataset?: BeamDataset;
  scaleTier?: BeamScaleTier;
  shardCount?: number;
  systems?: SystemName[];
  protocol?: Partial<EvalProtocolConfig>;
  costControls?: BeamCostControls;
  cachePath?: string;
  outDir?: string;
  answerClient?: EvalLlmClient;
  judgeClient?: EvalLlmClient;
  embedder?: EvalEmbedder;
  memoryServer?: MemoryServerRunnerOptions;
}

function estimateQuestionTokens(q: EvalQuestion): number {
  let total = estimateTokens(q.query);
  for (const s of q.sessions) {
    for (const t of s.turns) {
      total += estimateTokens(t.content);
    }
  }
  return total;
}

function estimateShardCostUsd(
  questions: ReadonlyArray<EvalQuestion>,
  protocol: EvalProtocolConfig,
  systemCount: number,
): { estimatedInputTokens: number; estimatedCostUsd: number } {
  const rawTokens = questions.reduce((s, q) => s + estimateQuestionTokens(q), 0);
  const perQuestionBudget = Math.min(protocol.tokenBudget, Math.max(100, rawTokens));
  const estimatedInputTokens = Math.max(rawTokens, questions.length * perQuestionBudget) * systemCount;
  const estOutputTokens = questions.length * 64 * systemCount;
  const inCost = (estimatedInputTokens / 1_000_000) * protocol.pricing.answer.inputCostPer1MUsd;
  const outCost = (estOutputTokens / 1_000_000) * protocol.pricing.answer.outputCostPer1MUsd;
  return {
    estimatedInputTokens,
    estimatedCostUsd: Math.round((inCost + outCost) * 1_000_000) / 1_000_000,
  };
}

function normalizeQuestion(raw: Record<string, unknown>, idx: number): EvalQuestion {
  const sessionsRaw = Array.isArray(raw["sessions"]) ? (raw["sessions"] as EvalSession[]) : [];
  return {
    id: String(raw["id"] ?? raw["question_id"] ?? `beam-q-${idx + 1}`),
    benchmark: "longmemeval-s",
    category: String(raw["category"] ?? raw["question_type"] ?? "beam-single-hop"),
    query: String(raw["query"] ?? raw["question"] ?? ""),
    questionDate: String(raw["questionDate"] ?? raw["question_date"] ?? "2026-08-01T00:00:00Z"),
    goldAnswer: String(raw["goldAnswer"] ?? raw["answer"] ?? ""),
    acceptedAnswers: Array.isArray(raw["acceptedAnswers"])
      ? (raw["acceptedAnswers"] as unknown[]).map(String)
      : undefined,
    isAbstention: Boolean(raw["isAbstention"] ?? raw["is_abstention"] ?? false),
    goldEvidenceSessionIds: Array.isArray(raw["goldEvidenceSessionIds"])
      ? (raw["goldEvidenceSessionIds"] as unknown[]).map(String)
      : [],
    goldEvidenceSnippets: Array.isArray(raw["goldEvidenceSnippets"])
      ? (raw["goldEvidenceSnippets"] as unknown[]).map(String)
      : undefined,
    sessions: sessionsRaw,
    metadata:
      raw["metadata"] && typeof raw["metadata"] === "object"
        ? (raw["metadata"] as Record<string, unknown>)
        : undefined,
  };
}

export function shardQuestions(
  questions: ReadonlyArray<EvalQuestion>,
  opts: {
    scaleTier?: BeamScaleTier;
    shardCount?: number;
    protocol?: EvalProtocolConfig;
  } = {},
): BeamShard[] {
  const scaleTier = opts.scaleTier ?? "1M";
  const targetTokens = BEAM_SCALE_TARGET_TOKENS[scaleTier];
  const protocol = opts.protocol ?? createProtocolConfig();
  const count = Math.max(1, Math.min(opts.shardCount ?? Math.max(1, Math.ceil(questions.length / 2)), Math.max(1, questions.length)));
  const buckets: EvalQuestion[][] = Array.from({ length: count }, () => []);
  questions.forEach((q, idx) => {
    buckets[idx % count]!.push(q);
  });

  return buckets.map((bucket, idx) => {
    const est = estimateShardCostUsd(bucket, protocol, 1);
    return {
      shardId: `beam-${scaleTier.toLowerCase()}-shard-${idx}`,
      scaleTier,
      targetTokens,
      shardIndex: idx,
      totalShards: count,
      questions: bucket,
      estimatedInputTokens: est.estimatedInputTokens,
      estimatedCostUsd: est.estimatedCostUsd,
    };
  });
}

/**
 * Loads a BEAM scale benchmark dataset (supports sharded BEAM JSON or flat question arrays)
 * with optional scale-tier filtering (`sample`, `1M`, `10M`) and re-sharding.
 */
export function loadBeamDataset(
  filePath = DEFAULT_BEAM_DATASET_PATH,
  opts: { scaleTier?: BeamScaleTier; shardCount?: number; filterByScaleTier?: boolean } = {},
): BeamDataset {
  const rawText = readFileSync(filePath, "utf8");
  const sha256 = createHash("sha256").update(rawText).digest("hex");
  const parsed = JSON.parse(rawText) as Record<string, unknown> | Array<Record<string, unknown>>;
  const protocol = createProtocolConfig();

  const declaredTier =
    !Array.isArray(parsed) && typeof parsed["scaleTier"] === "string"
      ? (parsed["scaleTier"] as BeamScaleTier)
      : undefined;
  const scaleTier: BeamScaleTier = opts.scaleTier ?? declaredTier ?? "1M";
  const targetTokens =
    !Array.isArray(parsed) && typeof parsed["targetTokens"] === "number" && !opts.scaleTier
      ? parsed["targetTokens"]
      : BEAM_SCALE_TARGET_TOKENS[scaleTier];

  let shards: BeamShard[] = [];

  if (!Array.isArray(parsed) && Array.isArray(parsed["shards"])) {
    const rawShards = parsed["shards"] as Array<Record<string, unknown>>;
    shards = rawShards.map((s, idx) => {
      const tier = (s["scaleTier"] as BeamScaleTier | undefined) ?? scaleTier;
      const questions = ((s["questions"] as Array<Record<string, unknown>> | undefined) ?? []).map(
        (q, qIdx) => normalizeQuestion(q, qIdx),
      );
      const est = estimateShardCostUsd(questions, protocol, 1);
      return {
        shardId: String(s["shardId"] ?? `beam-shard-${idx}`),
        scaleTier: tier,
        targetTokens:
          typeof s["targetTokens"] === "number" ? s["targetTokens"] : BEAM_SCALE_TARGET_TOKENS[tier],
        shardIndex: typeof s["shardIndex"] === "number" ? s["shardIndex"] : idx,
        totalShards: rawShards.length,
        questions,
        estimatedInputTokens: est.estimatedInputTokens,
        estimatedCostUsd: est.estimatedCostUsd,
      };
    });

    if (opts.filterByScaleTier && opts.scaleTier) {
      const filtered = shards.filter((s) => s.scaleTier === opts.scaleTier);
      if (filtered.length > 0) {
        shards = filtered.map((s, idx) => ({ ...s, shardIndex: idx, totalShards: filtered.length }));
      }
    }

    if (opts.shardCount !== undefined && opts.shardCount > 0) {
      const flat = shards.flatMap((s) => s.questions);
      shards = shardQuestions(flat, { scaleTier, shardCount: opts.shardCount, protocol });
    }
  } else {
    const rawQuestions = Array.isArray(parsed)
      ? parsed
      : ((parsed["questions"] as Array<Record<string, unknown>> | undefined) ?? []);
    const questions = rawQuestions.map((q, idx) => normalizeQuestion(q, idx));
    shards = shardQuestions(questions, {
      scaleTier,
      shardCount: opts.shardCount,
      protocol,
    });
  }

  return {
    sourcePath: filePath,
    sha256,
    scaleTier,
    targetTokens,
    totalShards: shards.length,
    shards,
    notes: [
      `BEAM scale benchmark (${scaleTier}, target=${targetTokens.toLocaleString()} tokens) across ${shards.length} shards.`,
      "Sharded execution supports maxCostUsd, maxApiTokens, maxShards, and shardIndices cost controls.",
    ],
  };
}

/**
 * Builds synthetic sharded BEAM episodes at 1M or 10M target token scale by adding deterministic
 * distractor sessions up to a bounded per-episode token footprint for stress testing.
 */
export function buildSyntheticBeamDataset(params: {
  scaleTier: "1M" | "10M";
  shardCount?: number;
  questionsPerShard?: number;
  distractorTurnsPerQuestion?: number;
}): BeamDataset {
  const shardCount = Math.max(1, params.shardCount ?? (params.scaleTier === "10M" ? 10 : 4));
  const questionsPerShard = Math.max(1, params.questionsPerShard ?? 2);
  const distractorTurns = Math.max(0, params.distractorTurnsPerQuestion ?? 4);
  const targetTokens = BEAM_SCALE_TARGET_TOKENS[params.scaleTier];
  const protocol = createProtocolConfig();

  const shards: BeamShard[] = [];
  for (let sIdx = 0; sIdx < shardCount; sIdx++) {
    const questions: EvalQuestion[] = [];
    for (let qIdx = 0; qIdx < questionsPerShard; qIdx++) {
      const code = `BEAM-${params.scaleTier}-S${sIdx}-Q${qIdx}`;
      const sessions: EvalSession[] = [
        {
          sessionId: `${code}-ev`,
          timestamp: "2026-06-01T10:00:00Z",
          turns: [
            {
              role: "user",
              content: `The deployment token alias for service ${code} is nebula-${sIdx}-${qIdx}.`,
              hasAnswer: true,
            },
          ],
        },
      ];
      for (let d = 0; d < distractorTurns; d++) {
        sessions.push({
          sessionId: `${code}-dist-${d}`,
          timestamp: `2026-05-${String((d % 28) + 1).padStart(2, "0")}T09:00:00Z`,
          turns: [
            {
              role: "user",
              content: `Routine telemetry check #${d + 1} completed with nominal status for shard ${sIdx}.`,
            },
          ],
        });
      }
      questions.push({
        id: code,
        benchmark: "longmemeval-s",
        category: `beam-${params.scaleTier.toLowerCase()}-needle`,
        query: `What is the deployment token alias for service ${code}?`,
        questionDate: "2026-08-01T10:00:00Z",
        goldAnswer: `nebula-${sIdx}-${qIdx}`,
        isAbstention: false,
        goldEvidenceSessionIds: [`${code}-ev`],
        sessions,
        metadata: { scaleTier: params.scaleTier, targetTokens, shardIndex: sIdx },
      });
    }
    const est = estimateShardCostUsd(questions, protocol, 1);
    shards.push({
      shardId: `beam-${params.scaleTier.toLowerCase()}-shard-${sIdx}`,
      scaleTier: params.scaleTier,
      targetTokens,
      shardIndex: sIdx,
      totalShards: shardCount,
      questions,
      estimatedInputTokens: est.estimatedInputTokens,
      estimatedCostUsd: est.estimatedCostUsd,
    });
  }

  return {
    sourcePath: `synthetic://beam/${params.scaleTier}`,
    sha256: createHash("sha256").update(`${params.scaleTier}:${shardCount}:${questionsPerShard}`).digest("hex"),
    scaleTier: params.scaleTier,
    targetTokens,
    totalShards: shards.length,
    shards,
    notes: [`Synthetic ${params.scaleTier} BEAM dataset (${shardCount} shards).`],
  };
}

function buildBeamRunners(params: {
  systems: ReadonlyArray<SystemName>;
  answerClient: EvalLlmClient;
  embedder: EvalEmbedder;
  protocol: EvalProtocolConfig;
  memoryServer?: MemoryServerRunnerOptions;
}): SystemRunner[] {
  return params.systems.map((sys) => {
    switch (sys) {
      case "no-memory":
        return new NoMemoryRunner(params.answerClient, params.protocol);
      case "plain-rag":
        return new PlainRagRunner(params.answerClient, params.embedder, params.protocol);
      case "full-context":
        return new FullContextRunner(params.answerClient, params.protocol);
      case "memory-server": {
        if (!params.memoryServer) {
          throw new Error("memoryServer options are required for memory-server runner in BEAM.");
        }
        return new MemoryServerRunner(params.answerClient, params.protocol, params.memoryServer);
      }
      default:
        throw new Error(`Unsupported system "${sys}" in BEAM runner.`);
    }
  });
}

export function formatBeamReport(result: Omit<BeamRunResult, "reportMarkdown">): string {
  const lines: string[] = [];
  lines.push(`# BEAM Scale Benchmark Report (${result.runId})`);
  lines.push("");
  lines.push(`- **Scale Tier:** \`${result.scaleTier}\` (target ${result.targetTokens.toLocaleString()} tokens)`);
  lines.push(`- **Shards Executed:** ${result.shardsExecuted} / ${result.totalShards} (skipped: ${result.shardsSkipped})`);
  lines.push(`- **Total Cost (USD):** $${result.totalCostUsd.toFixed(6)} | **Total API Tokens:** ${result.totalApiTokensConsumed}`);
  if (result.stoppedEarlyReason) {
    lines.push(`- **Stopped Early:** ${result.stoppedEarlyReason}`);
  }
  lines.push("");
  lines.push("## Aggregate System Results");
  lines.push("");
  lines.push("| System | N | Accuracy (95% Wilson CI) | Retrieval Recall | Tokens/Query | Cost / 1k Queries | Latency p95 (ms) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const s of result.aggregateSummaries) {
    const acc = `${(s.accuracy.estimate * 100).toFixed(1)}% [${(s.accuracy.lower * 100).toFixed(1)}%, ${(s.accuracy.upper * 100).toFixed(1)}%]`;
    lines.push(
      `| ${s.system} | ${s.count} | ${acc} | ${(s.retrievalRecall * 100).toFixed(1)}% | ${s.tokensPerQuery.toFixed(1)} | $${s.costPer1kQueriesUsd.toFixed(4)} | ${s.latency.p95Ms.toFixed(2)} |`,
    );
  }
  lines.push("");
  lines.push("## Shard Breakdown");
  lines.push("");
  lines.push("| Shard | Scale | Status | Questions | Cost (USD) | API Tokens | Latency (ms) |");
  lines.push("|---|---|---|---:|---:|---:|---:|");
  for (const sh of result.shardResults) {
    lines.push(
      `| ${sh.shardId} | ${sh.scaleTier} | ${sh.status}${sh.skipReason ? ` (${sh.skipReason})` : ""} | ${sh.questionCount} | $${sh.totalCostUsd.toFixed(6)} | ${sh.apiTokensConsumed} | ${sh.latencyMs.toFixed(2)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Runs a sharded BEAM benchmark with cost and token budget guardrails.
 */
export async function runBeamBenchmark(opts: RunBeamOptions = {}): Promise<BeamRunResult> {
  const protocol = createProtocolConfig(opts.protocol);
  const systems: SystemName[] = opts.systems ?? ["no-memory", "plain-rag"];
  const runId = opts.runId ?? `beam-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const dataset =
    opts.dataset ??
    loadBeamDataset(opts.datasetPath ?? DEFAULT_BEAM_DATASET_PATH, {
      scaleTier: opts.scaleTier,
      shardCount: opts.shardCount,
      filterByScaleTier: Boolean(opts.scaleTier),
    });

  const cache = opts.cachePath ? new ResponseCache(opts.cachePath) : new ResponseCache();
  const rawAnswerClient: EvalLlmClient =
    opts.answerClient ??
    (protocol.mode === "live"
      ? new OpenAICompatibleLlmClient({
          baseUrl: process.env["LLM_BASE_URL"] ?? "https://api.openai.com/v1",
          apiKey: process.env["LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"],
          model: protocol.answerModel,
          pricing: protocol.pricing.answer,
        })
      : new DeterministicFakeLlmClient(protocol.answerModel, protocol.pricing.answer));

  const rawJudgeClient: EvalLlmClient =
    opts.judgeClient ??
    (protocol.mode === "live"
      ? new OpenAICompatibleLlmClient({
          baseUrl: process.env["LLM_BASE_URL"] ?? "https://api.openai.com/v1",
          apiKey: process.env["LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"],
          model: protocol.judgeModel,
          pricing: protocol.pricing.judge,
        })
      : new DeterministicFakeLlmClient(protocol.judgeModel, protocol.pricing.judge));

  const answerClient = new CachedLlmClient(rawAnswerClient, cache);
  const judgeClient = new CachedLlmClient(rawJudgeClient, cache);
  const embedder = opts.embedder ?? new HashEvalEmbedder(protocol.embeddingDim);
  const runners = buildBeamRunners({
    systems,
    answerClient,
    embedder,
    protocol,
    memoryServer: opts.memoryServer,
  });

  const controls = opts.costControls ?? {};
  const allowedIndices = controls.shardIndices ? new Set(controls.shardIndices) : null;
  const questionLogs: QuestionLogRecord[] = [];
  const shardResults: BeamShardResult[] = [];

  let totalCostUsd = 0;
  let totalApiTokensConsumed = 0;
  let shardsExecuted = 0;
  let shardsSkipped = 0;
  let stoppedEarlyReason: string | undefined;

  for (const shard of dataset.shards) {
    if (allowedIndices && !allowedIndices.has(shard.shardIndex)) {
      shardsSkipped++;
      shardResults.push({
        shardId: shard.shardId,
        shardIndex: shard.shardIndex,
        scaleTier: shard.scaleTier,
        status: "skipped_filter",
        skipReason: "excluded by shardIndices",
        questionCount: shard.questions.length,
        summaries: [],
        totalCostUsd: 0,
        apiTokensConsumed: 0,
        latencyMs: 0,
      });
      continue;
    }

    if (controls.maxShards !== undefined && shardsExecuted >= controls.maxShards) {
      shardsSkipped++;
      stoppedEarlyReason = stoppedEarlyReason ?? `Reached maxShards=${controls.maxShards}`;
      shardResults.push({
        shardId: shard.shardId,
        shardIndex: shard.shardIndex,
        scaleTier: shard.scaleTier,
        status: "skipped_budget",
        skipReason: `maxShards=${controls.maxShards}`,
        questionCount: shard.questions.length,
        summaries: [],
        totalCostUsd: 0,
        apiTokensConsumed: 0,
        latencyMs: 0,
      });
      continue;
    }

    if (controls.maxCostUsd !== undefined && totalCostUsd >= controls.maxCostUsd) {
      shardsSkipped++;
      stoppedEarlyReason =
        stoppedEarlyReason ??
        `Cost budget exhausted ($${totalCostUsd.toFixed(6)} >= $${controls.maxCostUsd.toFixed(6)})`;
      shardResults.push({
        shardId: shard.shardId,
        shardIndex: shard.shardIndex,
        scaleTier: shard.scaleTier,
        status: "skipped_budget",
        skipReason: "maxCostUsd exceeded",
        questionCount: shard.questions.length,
        summaries: [],
        totalCostUsd: 0,
        apiTokensConsumed: 0,
        latencyMs: 0,
      });
      continue;
    }

    if (controls.maxApiTokens !== undefined && totalApiTokensConsumed >= controls.maxApiTokens) {
      shardsSkipped++;
      stoppedEarlyReason =
        stoppedEarlyReason ??
        `API token budget exhausted (${totalApiTokensConsumed} >= ${controls.maxApiTokens})`;
      shardResults.push({
        shardId: shard.shardId,
        shardIndex: shard.shardIndex,
        scaleTier: shard.scaleTier,
        status: "skipped_budget",
        skipReason: "maxApiTokens exceeded",
        questionCount: shard.questions.length,
        summaries: [],
        totalCostUsd: 0,
        apiTokensConsumed: 0,
        latencyMs: 0,
      });
      continue;
    }

    const t0 = performance.now();
    const shardLogs: QuestionLogRecord[] = [];
    for (const runner of runners) {
      const logs = await runQuestionSuite({
        runId: `${runId}:${shard.shardId}`,
        runner,
        judgeClient,
        questions: shard.questions,
        protocol,
      });
      shardLogs.push(...logs);
    }
    const latencyMs = round4(performance.now() - t0);
    const shardCost = shardLogs.reduce((s, r) => s + r.costUsd, 0);
    const shardTokens = shardLogs.reduce((s, r) => s + r.apiTokensConsumed, 0);

    totalCostUsd += shardCost;
    totalApiTokensConsumed += shardTokens;
    shardsExecuted++;
    questionLogs.push(...shardLogs);

    shardResults.push({
      shardId: shard.shardId,
      shardIndex: shard.shardIndex,
      scaleTier: shard.scaleTier,
      status: "completed",
      questionCount: shard.questions.length,
      summaries: summarizeSystemBenchmark(shardLogs),
      totalCostUsd: Math.round(shardCost * 1_000_000) / 1_000_000,
      apiTokensConsumed: shardTokens,
      latencyMs,
    });
  }

  const aggregateSummaries = summarizeSystemBenchmark(questionLogs);
  const partialResult: Omit<BeamRunResult, "reportMarkdown"> = {
    runId,
    scaleTier: dataset.scaleTier,
    targetTokens: dataset.targetTokens,
    totalShards: dataset.shards.length,
    shardsExecuted,
    shardsSkipped,
    stoppedEarlyReason,
    totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
    totalApiTokensConsumed,
    aggregateSummaries,
    shardResults,
    questionLogs,
    outDir: opts.outDir,
  };

  const reportMarkdown = formatBeamReport(partialResult);
  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(
      join(opts.outDir, "beam-summary.json"),
      JSON.stringify({ ...partialResult, reportMarkdown }, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(
      join(opts.outDir, "beam-questions.jsonl"),
      questionLogs.map((r) => JSON.stringify(r)).join("\n") + (questionLogs.length ? "\n" : ""),
      "utf8",
    );
    writeFileSync(join(opts.outDir, "beam-report.md"), reportMarkdown, "utf8");
  }

  return {
    ...partialResult,
    reportMarkdown,
  };
}
