import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalRunSummary, QuestionLogRecord } from "./types.js";

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatMarkdownReport(summary: EvalRunSummary): string {
  const { manifest, systemSummaries, extractionSummaries, comparisons, gate } = summary;
  const lines: string[] = [];

  lines.push(`# Memory Server Evaluation Report (${manifest.runId})`);
  lines.push("");
  lines.push(`- **Created:** ${manifest.createdAt}`);
  lines.push(`- **Result Schema:** \`v${manifest.resultSchemaVersion}\``);
  lines.push(`- **Mode:** \`${manifest.protocol.mode}\` | **Protocol:** \`v${manifest.protocol.protocolVersion}\` | **Config Hash:** \`${manifest.configHash}\``);
  lines.push(`- **Answer Model:** \`${manifest.protocol.answerModel}\` | **Judge Model:** \`${manifest.protocol.judgeModel}\` | **Embedder:** \`${manifest.protocol.embedderModel}\` (dim=${manifest.protocol.embeddingDim})`);
  lines.push(`- **Token Budget:** ${manifest.protocol.tokenBudget} | **Max Full-Context Tokens:** ${manifest.protocol.maxContextTokens}`);
  if (manifest.gitCommit) lines.push(`- **Git Commit:** \`${manifest.gitCommit}\``);
  lines.push("");

  lines.push("## Benchmark Accuracy, Recall, Cost & Latency");
  lines.push("");
  lines.push(
    "| Benchmark | System | N | Accuracy (95% Wilson CI) | Retrieval Recall | Tokens/Query | Cost / 1k Queries | Latency p50 / p95 (ms) |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|");

  for (const s of systemSummaries) {
    const acc = `${pct(s.accuracy.estimate)} [${pct(s.accuracy.lower)}, ${pct(s.accuracy.upper)}]`;
    const cost1k = `$${s.costPer1kQueriesUsd.toFixed(4)}`;
    const lat = `${s.latency.p50Ms.toFixed(2)} / ${s.latency.p95Ms.toFixed(2)}`;
    lines.push(
      `| ${s.benchmark} | ${s.system} | ${s.count} | ${acc} | ${pct(s.retrievalRecall)} | ${s.tokensPerQuery.toFixed(1)} | ${cost1k} | ${lat} |`,
    );
  }
  lines.push("");

  // Category breakdown
  const withCategories = systemSummaries.filter((s) => s.categories.length > 0);
  if (withCategories.length > 0) {
    lines.push("## Per-Category Breakdown");
    lines.push("");
    lines.push("| Benchmark | System | Category | N | Accuracy | Retrieval Recall | Avg Context Tokens |");
    lines.push("|---|---|---|---:|---:|---:|---:|");
    for (const s of withCategories) {
      for (const c of s.categories) {
        lines.push(
          `| ${s.benchmark} | ${s.system} | ${c.category} | ${c.count} | ${pct(c.accuracy.estimate)} | ${pct(c.retrievalRecall)} | ${c.avgContextTokens.toFixed(1)} |`,
        );
      }
    }
    lines.push("");
  }

  // Pairwise McNemar tests
  if (comparisons.length > 0) {
    lines.push("## Paired Significance Tests (McNemar Exact)");
    lines.push("");
    lines.push("| Benchmark | System A | System B | Delta (A - B) | A+/B- | A-/B+ | Exact p-value | Sig (p<0.05) |");
    lines.push("|---|---|---|---:|---:|---:|---:|---|");
    for (const c of comparisons) {
      const sign = c.deltaAccuracy >= 0 ? "+" : "";
      lines.push(
        `| ${c.benchmark} | ${c.systemA} | ${c.systemB} | ${sign}${(c.deltaAccuracy * 100).toFixed(1)} pts | ${c.mcnemar.aOnlyCorrect} | ${c.mcnemar.bOnlyCorrect} | ${c.mcnemar.pValue.toFixed(6)} | ${c.mcnemar.significantAt05 ? "YES" : "no"} |`,
      );
    }
    lines.push("");
  }

  // Extraction summary
  if (extractionSummaries.length > 0) {
    lines.push("## Fact Extraction Quality");
    lines.push("");
    lines.push("| System | Batches | Messages | Precision | Recall | Duplicate Rate | Supersession Rate | Cost / 1k Msgs | Latency p95 (ms) |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const ex of extractionSummaries) {
      lines.push(
        `| ${ex.system} | ${ex.sampleCount} | ${ex.totalMessages} | ${pct(ex.precision)} | ${pct(ex.recall)} | ${pct(ex.duplicateRate)} | ${pct(ex.supersessionRate)} | $${ex.extractionCostPer1kMessagesUsd.toFixed(4)} | ${ex.latency.p95Ms.toFixed(2)} |`,
      );
    }
    lines.push("");
  }

  // Methodology & Gate summary
  lines.push("## Methodology & Gate Audit");
  lines.push("");
  lines.push(`- **Gate Verdict:** ${gate.passed ? "PASS" : "FAIL"}`);
  for (const r of gate.methodology.rules) {
    lines.push(`- [${r.passed ? "x" : " "}] **Rule ${r.rule} (${r.name}):** ${r.detail}`);
  }
  if (gate.failures.length > 0) {
    lines.push("");
    lines.push("### Gate Failures");
    for (const f of gate.failures) lines.push(`- ${f}`);
  }
  if (gate.warnings.length > 0) {
    lines.push("");
    lines.push("### Notes & Caveats");
    for (const w of gate.warnings) lines.push(`- ${w}`);
  }
  lines.push("");

  return lines.join("\n");
}

export interface WrittenArtifacts {
  outDir: string;
  manifestPath: string;
  questionsJsonlPath: string;
  summaryJsonPath: string;
  reportMdPath: string;
}

export function writeEvalArtifacts(params: {
  outDir: string;
  summary: EvalRunSummary;
  questionLogs: ReadonlyArray<QuestionLogRecord>;
}): WrittenArtifacts {
  mkdirSync(params.outDir, { recursive: true });
  const manifestPath = join(params.outDir, "manifest.json");
  const questionsJsonlPath = join(params.outDir, "questions.jsonl");
  const summaryJsonPath = join(params.outDir, "summary.json");
  const reportMdPath = join(params.outDir, "report.md");

  writeFileSync(manifestPath, JSON.stringify(params.summary.manifest, null, 2) + "\n", "utf8");
  const jsonl = params.questionLogs.map((r) => JSON.stringify(r)).join("\n");
  writeFileSync(questionsJsonlPath, jsonl ? `${jsonl}\n` : "", "utf8");
  writeFileSync(summaryJsonPath, JSON.stringify(params.summary, null, 2) + "\n", "utf8");
  writeFileSync(reportMdPath, formatMarkdownReport(params.summary), "utf8");

  return {
    outDir: params.outDir,
    manifestPath,
    questionsJsonlPath,
    summaryJsonPath,
    reportMdPath,
  };
}
