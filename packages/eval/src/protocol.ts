import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { BenchmarkName, EvalProtocolConfig, LoadedBenchmarkDataset, RunManifest, SystemName } from "./types.js";

export const EVAL_PROTOCOL_VERSION = "1.1.0";
export const EVAL_RESULT_SCHEMA_VERSION = "1.0.0";

export const DEFAULT_OFFLINE_PROTOCOL: EvalProtocolConfig = {
  protocolVersion: EVAL_PROTOCOL_VERSION,
  seed: 42,
  mode: "offline",
  answerModel: "fake-deterministic-answerer-v1",
  judgeModel: "fake-official-judge-v1",
  embedderModel: "hash-v1",
  embeddingDim: 64,
  temperature: 0,
  maxContextTokens: 32_000,
  tokenBudget: 10_000,
  topK: 10,
  abstentionThreshold: 0.22,
  promptVersions: {
    answer: "ans-v1",
    judge: "longmemeval-official-v1",
    extraction: "extract-v1",
  },
  pricing: {
    answer: {
      inputCostPer1MUsd: 2.5,
      outputCostPer1MUsd: 10.0,
      embedCostPer1MUsd: 0.02,
    },
    judge: {
      inputCostPer1MUsd: 2.5,
      outputCostPer1MUsd: 10.0,
      embedCostPer1MUsd: 0,
    },
  },
};

export const DEFAULT_LIVE_PROTOCOL: EvalProtocolConfig = {
  ...DEFAULT_OFFLINE_PROTOCOL,
  mode: "live",
  answerModel: process.env["EVAL_ANSWER_MODEL"] ?? "gpt-4o-mini",
  judgeModel: process.env["EVAL_JUDGE_MODEL"] ?? "gpt-4o",
  embedderModel: process.env["EMBEDDING_MODEL"] ?? "text-embedding-3-small",
  embeddingDim: Number(process.env["EMBEDDING_DIM"] ?? 1536),
};

export function createProtocolConfig(overrides: Partial<EvalProtocolConfig> = {}): EvalProtocolConfig {
  const base = overrides.mode === "live" ? DEFAULT_LIVE_PROTOCOL : DEFAULT_OFFLINE_PROTOCOL;
  const config = {
    ...base,
    ...overrides,
    promptVersions: {
      ...base.promptVersions,
      ...overrides.promptVersions,
    },
    pricing: {
      answer: { ...base.pricing.answer, ...overrides.pricing?.answer },
      judge: { ...base.pricing.judge, ...overrides.pricing?.judge },
    },
  };
  if (!Number.isSafeInteger(config.seed) || config.seed < 0) {
    throw new RangeError("evaluation seed must be a non-negative safe integer");
  }
  return config;
}

export function hashProtocolConfig(config: EvalProtocolConfig): string {
  return createHash("sha256").update(stableStringify(config)).digest("hex").slice(0, 16);
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function tryReadGitCommit(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim();
  } catch {
    return undefined;
  }
}

export function buildRunManifest(params: {
  runId: string;
  protocol: EvalProtocolConfig;
  systems: SystemName[];
  benchmarks: BenchmarkName[];
  datasets: LoadedBenchmarkDataset[];
  cwd?: string;
}): RunManifest {
  const datasets = params.datasets.map((d) => ({
    benchmark: d.benchmark,
    sourcePath: d.sourcePath,
    sha256: d.sha256,
    count: d.benchmark === "extraction" ? (d.extractionSamples?.length ?? 0) : d.questions.length,
    filteredOutCount: d.filteredOutCount,
  }));
  const resultSchemaVersion = EVAL_RESULT_SCHEMA_VERSION;
  const configHash = createHash("sha256")
    .update(
      stableStringify({
        protocol: params.protocol,
        systems: params.systems,
        benchmarks: params.benchmarks,
        datasets: datasets.map(({ benchmark, sha256 }) => ({ benchmark, sha256 })),
        resultSchemaVersion,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  return {
    runId: params.runId,
    createdAt: new Date().toISOString(),
    configHash,
    resultSchemaVersion,
    protocol: params.protocol,
    systems: params.systems,
    benchmarks: params.benchmarks,
    datasets,
    gitCommit: tryReadGitCommit(params.cwd ?? process.cwd()),
  };
}
