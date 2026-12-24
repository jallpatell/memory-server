import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatMarkdownReport,
  mcnemarExactTest,
  runAllAblations,
  runBeamBenchmark,
  runEvaluation,
  runM1VsM0Comparison,
  runRepeatedTaskProceduralBenchmark,
  runStateBenchEvaluation,
  type BeamScaleTier,
  type BenchmarkName,
  type EvalRunSummary,
  type QuestionLogRecord,
  type SystemName,
} from "./index.js";

function parseList<T extends string>(raw: string | undefined): T[] | undefined {
  if (!raw) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as T[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function readJsonl(path: string): QuestionLogRecord[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as QuestionLogRecord);
}

async function main(): Promise<void> {
  const [subcommand = "run", ...rest] = process.argv.slice(2);

  if (subcommand === "run" || subcommand === "gate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        mode: { type: "string", default: "offline" },
        benchmarks: { type: "string" },
        systems: { type: "string" },
        out: { type: "string", default: resolve(process.cwd(), "packages/eval/.eval-results/latest") },
        cache: { type: "string" },
        baseline: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        "use-ingest": { type: "boolean", default: false },
        "m1-gate": { type: "boolean", default: false },
        gate: { type: "boolean", default: subcommand === "gate" },
      },
    });

    const mode = values.mode === "live" ? "live" : "offline";
    const benchmarks = parseList<BenchmarkName>(values.benchmarks);
    const systems = parseList<SystemName>(values.systems);
    const baselineSummary = values.baseline ? readJson<EvalRunSummary>(values.baseline) : undefined;

    const result = await runEvaluation({
      protocol: { mode },
      benchmarks,
      systems,
      outDir: values.out,
      cachePath: values.cache,
      memoryServer:
        values["base-url"] && values["api-key"]
          ? {
              baseUrl: values["base-url"],
              apiKey: values["api-key"],
              useConversationIngest: values["use-ingest"],
            }
          : undefined,
      gateThresholds: {
        baselineSummary,
        checkM1Targets: values["m1-gate"],
      },
    });

    process.stdout.write(formatMarkdownReport(result.summary));
    if (result.artifacts) {
      process.stdout.write(`\nArtifacts written to: ${result.artifacts.outDir}\n`);
    }

    if ((subcommand === "gate" || values.gate) && !result.summary.gate.passed) {
      process.stderr.write(
        `\nEval gate FAILED:\n${result.summary.gate.failures.map((f) => `  - ${f}`).join("\n")}\n`,
      );
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === "m1-compare") {
    const { values } = parseArgs({
      args: rest,
      options: {
        benchmarks: { type: "string" },
        out: { type: "string", default: resolve(process.cwd(), "packages/eval/.eval-results/m1-vs-m0") },
        "use-ingest": { type: "string", default: "true" },
      },
    });
    const benchmarks = parseList<BenchmarkName>(values.benchmarks);
    const result = await runM1VsM0Comparison({
      benchmarks,
      outDir: values.out,
      useConversationIngest: values["use-ingest"] !== "false",
    });
    process.stdout.write(formatMarkdownReport(result.summary));
    if (result.artifacts) {
      process.stdout.write(`\nArtifacts written to: ${result.artifacts.outDir}\n`);
    }
    return;
  }

  if (subcommand === "compare") {
    const [logsAPath, logsBPath, sysA = "plain-rag", sysB = "full-context"] = rest;
    if (!logsAPath || !logsBPath) {
      process.stderr.write("Usage: eval compare <runA/questions.jsonl> <runB/questions.jsonl> [sysA] [sysB]\n");
      process.exitCode = 2;
      return;
    }
    const logsA = readJsonl(logsAPath).filter((r) => r.system === sysA);
    const logsB = readJsonl(logsBPath).filter((r) => r.system === sysB);
    const mapB = new Map(logsB.map((r) => [`${r.benchmark}::${r.questionId}`, r]));
    const pairs: Array<{ aCorrect: boolean; bCorrect: boolean }> = [];
    for (const a of logsA) {
      const b = mapB.get(`${a.benchmark}::${a.questionId}`);
      if (b) pairs.push({ aCorrect: a.correct, bCorrect: b.correct });
    }
    const res = mcnemarExactTest(pairs);
    process.stdout.write(JSON.stringify({ systemA: sysA, systemB: sysB, ...res }, null, 2) + "\n");
    return;
  }

  if (subcommand === "beam") {
    const { values } = parseArgs({
      args: rest,
      options: {
        mode: { type: "string", default: "offline" },
        scale: { type: "string" },
        shards: { type: "string" },
        "max-shards": { type: "string" },
        "max-cost": { type: "string" },
        "max-tokens": { type: "string" },
        systems: { type: "string" },
        dataset: { type: "string" },
        cache: { type: "string" },
        out: { type: "string", default: resolve(process.cwd(), "packages/eval/.eval-results/beam") },
      },
    });
    const mode = values.mode === "live" ? "live" : "offline";
    const scaleTier =
      values.scale === "1M" || values.scale === "10M" || values.scale === "sample"
        ? (values.scale as BeamScaleTier)
        : undefined;
    const result = await runBeamBenchmark({
      protocol: { mode },
      datasetPath: values.dataset,
      scaleTier,
      shardCount: values.shards ? Number(values.shards) : undefined,
      systems: parseList<SystemName>(values.systems),
      cachePath: values.cache,
      outDir: values.out,
      costControls: {
        maxShards: values["max-shards"] ? Number(values["max-shards"]) : undefined,
        maxCostUsd: values["max-cost"] ? Number(values["max-cost"]) : undefined,
        maxApiTokens: values["max-tokens"] ? Number(values["max-tokens"]) : undefined,
      },
    });
    process.stdout.write(result.reportMarkdown);
    return;
  }

  if (subcommand === "task-bench") {
    const { values } = parseArgs({
      args: rest,
      options: {
        mode: { type: "string", default: "offline" },
        dataset: { type: "string" },
        systems: { type: "string" },
        procedural: { type: "boolean", default: false },
        trials: { type: "string" },
        cache: { type: "string" },
        out: { type: "string", default: resolve(process.cwd(), "packages/eval/.eval-results/task-bench") },
      },
    });
    const mode = values.mode === "live" ? "live" : "offline";
    if (values.procedural) {
      const procRes = await runRepeatedTaskProceduralBenchmark({
        protocol: { mode },
        datasetPath: values.dataset,
        trials: values.trials ? Number(values.trials) : 3,
        cachePath: values.cache,
        outDir: values.out,
      });
      process.stdout.write(procRes.reportMarkdown);
      return;
    }
    const result = await runStateBenchEvaluation({
      protocol: { mode },
      datasetPath: values.dataset,
      systems: parseList<SystemName>(values.systems),
      cachePath: values.cache,
      outDir: values.out,
    });
    process.stdout.write(result.reportMarkdown);
    return;
  }

  if (subcommand === "ablations") {
    const { values } = parseArgs({
      args: rest,
      options: {
        mode: { type: "string", default: "offline" },
        budgets: { type: "string" },
        cache: { type: "string" },
        out: { type: "string", default: resolve(process.cwd(), "packages/eval/.eval-results/ablations") },
      },
    });
    const mode = values.mode === "live" ? "live" : "offline";
    const budgets = values.budgets
      ? values.budgets
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0)
      : undefined;
    const result = await runAllAblations({
      protocol: { mode },
      budgets,
      cachePath: values.cache,
      outDir: values.out,
    });
    process.stdout.write(result.reportMarkdown);
    return;
  }

  process.stderr.write(
    `Unknown subcommand "${subcommand}". Use "run", "gate", "m1-compare", "compare", "beam", "task-bench", or "ablations".\n`,
  );
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
