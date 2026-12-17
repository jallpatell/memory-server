import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatMarkdownReport,
  mcnemarExactTest,
  runEvaluation,
  runM1VsM0Comparison,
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

  process.stderr.write(`Unknown subcommand "${subcommand}". Use "run", "gate", or "compare".\n`);
  process.exitCode = 2;
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
