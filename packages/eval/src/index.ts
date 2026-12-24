import { loadBenchmarkDataset } from "./datasets.js";
import { evaluateGates, type GateThresholds } from "./gates.js";
import {
  CachedLlmClient,
  DeterministicFakeLlmClient,
  OpenAICompatibleLlmClient,
  ResponseCache,
  type EvalLlmClient,
} from "./llm.js";
import { buildRunManifest, createProtocolConfig } from "./protocol.js";
import { writeEvalArtifacts, type WrittenArtifacts } from "./reporter.js";
import {
  FullContextRunner,
  HashEvalEmbedder,
  MemoryServerRunner,
  NoMemoryRunner,
  PlainRagRunner,
  runExtractionEvaluation,
  runQuestionSuite,
  type EvalEmbedder,
  type MemoryServerRunnerOptions,
  type SystemRunner,
} from "./runners.js";
import { compareSystemPairs, summarizeSystemBenchmark } from "./stats.js";
import type {
  BenchmarkName,
  EvalProtocolConfig,
  EvalRunSummary,
  ExtractionMetrics,
  LoadedBenchmarkDataset,
  QuestionLogRecord,
  SystemName,
} from "./types.js";

export * from "./types.js";
export * from "./protocol.js";
export * from "./stats.js";
export * from "./llm.js";
export * from "./judges.js";
export * from "./datasets.js";
export * from "./runners.js";
export * from "./gates.js";
export * from "./reporter.js";
export * from "./m1-bench.js";
export * from "./beam.js";
export * from "./task-bench.js";
export * from "./ablations.js";
export * from "./feedback-export.js";

export interface RunEvaluationOptions {
  runId?: string;
  protocol?: Partial<EvalProtocolConfig>;
  benchmarks?: BenchmarkName[];
  systems?: SystemName[];
  datasetPaths?: Partial<Record<BenchmarkName, string>>;
  datasetsDir?: string;
  cachePath?: string;
  outDir?: string;
  answerClient?: EvalLlmClient;
  judgeClient?: EvalLlmClient;
  embedder?: EvalEmbedder;
  memoryServer?: MemoryServerRunnerOptions;
  gateThresholds?: GateThresholds;
}

export interface RunEvaluationResult {
  summary: EvalRunSummary;
  questionLogs: QuestionLogRecord[];
  artifacts?: WrittenArtifacts;
  cacheStats?: { size: number; answerHits: number; judgeHits: number };
}

export async function runEvaluation(opts: RunEvaluationOptions = {}): Promise<RunEvaluationResult> {
  const protocol = createProtocolConfig(opts.protocol);
  const benchmarks: BenchmarkName[] = opts.benchmarks ?? [
    "longmemeval-s",
    "locomo",
    "meme-dependency",
    "abstention",
    "extraction",
  ];
  const systems: SystemName[] = opts.systems ?? ["no-memory", "plain-rag", "full-context"];
  const runId = opts.runId ?? `eval-${new Date().toISOString().replace(/[:.]/g, "-")}`;

  const datasets: LoadedBenchmarkDataset[] = benchmarks.map((b) =>
    loadBenchmarkDataset(b, opts.datasetPaths?.[b], opts.datasetsDir),
  );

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

  const runners: SystemRunner[] = systems.map((sys) => {
    switch (sys) {
      case "no-memory":
        return new NoMemoryRunner(answerClient, protocol);
      case "plain-rag":
        return new PlainRagRunner(answerClient, embedder, protocol);
      case "full-context":
        return new FullContextRunner(answerClient, protocol);
      case "memory-server": {
        if (!opts.memoryServer) {
          throw new Error("memoryServer options (baseUrl, apiKey) are required for memory-server runner.");
        }
        return new MemoryServerRunner(answerClient, protocol, opts.memoryServer);
      }
      default:
        throw new Error(`Unsupported system runner "${sys}".`);
    }
  });

  const questionLogs: QuestionLogRecord[] = [];
  const extractionSummaries: ExtractionMetrics[] = [];

  for (const ds of datasets) {
    if (ds.benchmark === "extraction") {
      const samples = ds.extractionSamples ?? [];
      if (samples.length > 0) {
        const metrics = await runExtractionEvaluation({
          llmClient: answerClient,
          samples,
          protocol,
          system: systems.includes("memory-server") ? "memory-server" : "plain-rag",
        });
        extractionSummaries.push(metrics);
      }
      continue;
    }

    for (const runner of runners) {
      const logs = await runQuestionSuite({
        runId,
        runner,
        judgeClient,
        questions: ds.questions,
        protocol,
      });
      questionLogs.push(...logs);
    }
  }

  const manifest = buildRunManifest({
    runId,
    protocol,
    systems,
    benchmarks,
    datasets,
  });
  const systemSummaries = summarizeSystemBenchmark(questionLogs);
  const comparisons = compareSystemPairs(questionLogs, systems);
  const gate = evaluateGates({
    manifest,
    questionLogs,
    summaries: systemSummaries,
    extractionSummaries,
    comparisons,
    thresholds: opts.gateThresholds,
  });

  const summary: EvalRunSummary = {
    manifest,
    systemSummaries,
    extractionSummaries,
    comparisons,
    gate,
  };

  let artifacts: WrittenArtifacts | undefined;
  if (opts.outDir) {
    artifacts = writeEvalArtifacts({ outDir: opts.outDir, summary, questionLogs });
  }

  return {
    summary,
    questionLogs,
    artifacts,
    cacheStats: {
      size: cache.size,
      answerHits: answerClient.cacheHits,
      judgeHits: judgeClient.cacheHits,
    },
  };
}
