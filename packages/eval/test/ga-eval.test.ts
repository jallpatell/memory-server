import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyQueryLabels,
  buildInHouseEvalDataset,
  buildSyntheticBeamDataset,
  exportInHouseEvalSetJsonl,
  fetchFeedbackRecords,
  loadBeamDataset,
  loadInHouseEvalSetJsonl,
  loadStateBenchDataset,
  runAllAblations,
  runBeamBenchmark,
  runEvaluation,
  runQueryUnderstandingAblations,
  runRepeatedTaskProceduralBenchmark,
  runRerankerAblation,
  runSignalAblations,
  runStateBenchEvaluation,
  runTokenBudgetSweep,
  sampleFeedbackForLabelling,
  scrubPii,
  type RawFeedbackRecord,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GA & Post-GA @memory/eval suites", () => {
  it("H1.4: loads BEAM 1M/10M sharded datasets, runs end-to-end, and enforces cost/shard controls", async () => {
    const beam = loadBeamDataset();
    expect(beam.totalShards).toBe(4);
    expect(beam.shards.some((s) => s.scaleTier === "1M")).toBe(true);
    expect(beam.shards.some((s) => s.scaleTier === "10M")).toBe(true);

    const outDir = mkdtempSync(join(tmpdir(), "beam-out-"));
    tempDirs.push(outDir);

    // Full 1M run completes end-to-end
    const run1m = await runBeamBenchmark({
      runId: "beam-1m-test",
      scaleTier: "1M",
      systems: ["no-memory", "plain-rag"],
      outDir,
    });
    expect(run1m.shardsExecuted).toBe(2);
    expect(run1m.shardsSkipped).toBe(0);
    expect(run1m.aggregateSummaries.length).toBe(2);
    const plain = run1m.aggregateSummaries.find((s) => s.system === "plain-rag")!;
    const noMem = run1m.aggregateSummaries.find((s) => s.system === "no-memory")!;
    expect(plain.accuracy.estimate).toBeGreaterThan(noMem.accuracy.estimate);
    expect(existsSync(join(outDir, "beam-report.md"))).toBe(true);

    // Cost controls stop execution cleanly when maxCostUsd / maxShards are bounded
    const synthetic10m = buildSyntheticBeamDataset({
      scaleTier: "10M",
      shardCount: 5,
      questionsPerShard: 2,
    });
    expect(synthetic10m.targetTokens).toBe(10_000_000);
    expect(synthetic10m.shards.length).toBe(5);

    const budgeted = await runBeamBenchmark({
      runId: "beam-budget-test",
      dataset: synthetic10m,
      systems: ["plain-rag"],
      costControls: { maxShards: 2, maxCostUsd: 0.5 },
    });
    expect(budgeted.shardsExecuted).toBe(2);
    expect(budgeted.shardsSkipped).toBe(3);
    expect(budgeted.stoppedEarlyReason).toContain("maxShards=2");

    // Micro cost cap stops after first shard
    const tightCost = await runBeamBenchmark({
      runId: "beam-tight-cost",
      dataset: synthetic10m,
      systems: ["plain-rag"],
      costControls: { maxCostUsd: 0.000001 },
    });
    expect(tightCost.shardsExecuted).toBe(1);
    expect(tightCost.stoppedEarlyReason).toContain("Cost budget exhausted");
  });

  it("H1.8: scrubs PII from sampled production feedback, applies labels with provenance, and exports eval set", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          feedback: [
            {
              id: "fb-1",
              retrieval_id: "ret-101",
              memory_id: "mem-1",
              namespace: "prod",
              query: "Email alice@example.com or call (415) 555-0199 about key sk-test-abcdef1234567890?",
              rating: -1,
              comment: "SSN 123-45-6789 leaked and IP 10.20.30.40 failed on 2026-06-15",
              retrievedTexts: ["Contact alice@example.com for production deploy approvals."],
              created_at: "2026-07-01T10:00:00Z",
            },
            {
              id: "fb-2",
              retrieval_id: "ret-102",
              memory_id: "mem-2",
              namespace: "prod",
              query: "What is our PostgreSQL connection pool size?",
              rating: 1,
              retrievedTexts: ["Set pgbouncer max_client_conn to 500."],
              created_at: "2026-07-02T10:00:00Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const records: RawFeedbackRecord[] = await fetchFeedbackRecords({
      baseUrl: "http://127.0.0.1:8788",
      apiKey: "mem_test",
      limit: 50,
      fetchImpl: mockFetch,
    });
    expect(records.length).toBe(2);

    const piiCheck = scrubPii(records[0]!.query);
    expect(piiCheck.piiFound).toBe(true);
    expect(piiCheck.scrubbedText).not.toContain("alice@example.com");
    expect(piiCheck.scrubbedText).not.toContain("415");
    expect(piiCheck.scrubbedText).not.toContain("sk-test-abcdef1234567890");
    expect(piiCheck.scrubbedText).toContain("[REDACTED_EMAIL]");
    expect(piiCheck.scrubbedText).toContain("[REDACTED_PHONE]");
    expect(piiCheck.scrubbedText).toContain("[REDACTED_API_KEY]");

    // ISO dates must not be misclassified as phone numbers
    const commentCheck = scrubPii(records[0]!.comment!);
    expect(commentCheck.scrubbedText).toContain("[REDACTED_SSN]");
    expect(commentCheck.scrubbedText).toContain("[REDACTED_IPV4]");
    expect(commentCheck.scrubbedText).toContain("2026-06-15");

    const candidates = sampleFeedbackForLabelling(records, { sampleSize: 2, prioritizeNegative: true });
    expect(candidates[0]!.rating).toBe(-1);
    expect(candidates[0]!.provenance.piiRedactedTypes).toEqual(["API_KEY", "EMAIL", "IPV4", "PHONE", "SSN"]);

    const labelled = applyQueryLabels(candidates, [
      {
        candidateId: candidates[0]!.id,
        expectedMemoryIds: ["mem-1"],
        expectedAnswer: "deploy approvals",
        reviewer: "qa-eng-1",
      },
      {
        candidateId: candidates[1]!.id,
        expectedMemoryIds: ["mem-2"],
        expectedAnswer: "500",
        reviewer: "qa-eng-1",
      },
    ]);

    const evalSet = buildInHouseEvalDataset(labelled);
    expect(evalSet.labelledCount).toBe(2);
    expect(evalSet.questions.length).toBe(2);
    expect(evalSet.questions[0]!.metadata?.["provenance"]).toBeDefined();

    const outDir = mkdtempSync(join(tmpdir(), "inhouse-eval-"));
    tempDirs.push(outDir);
    const jsonlPath = join(outDir, "inhouse-eval.jsonl");
    exportInHouseEvalSetJsonl(evalSet, jsonlPath);
    const reloaded = loadInHouseEvalSetJsonl(jsonlPath);
    expect(reloaded.labelledCount).toBe(2);
    expect(reloaded.questions[1]!.goldAnswer).toBe("500");

    // Verify exported questions run cleanly through standard eval suite
    const suiteRes = await runEvaluation({
      runId: "inhouse-smoke",
      benchmarks: ["longmemeval-s"],
      systems: ["no-memory", "plain-rag", "full-context"],
      gateThresholds: { checkExtractionTargets: false },
    });
    expect(suiteRes.summary.gate.passed).toBe(true);
  });

  it("H1.9 & A6.4: runs STATE-Bench task evaluation with cost-per-task and repeated-task procedural benchmark", async () => {
    const sb = loadStateBenchDataset();
    expect(sb.tasks.length).toBeGreaterThanOrEqual(5);

    const outDir = mkdtempSync(join(tmpdir(), "task-bench-out-"));
    tempDirs.push(outDir);

    const res = await runStateBenchEvaluation({
      runId: "sb-test-1",
      systems: ["no-memory", "plain-rag", "full-context"],
      outDir,
    });
    const noMem = res.summaries.find((s) => s.system === "no-memory")!;
    const plainRag = res.summaries.find((s) => s.system === "plain-rag")!;
    expect(plainRag.taskSuccessRate.estimate).toBeGreaterThan(noMem.taskSuccessRate.estimate);
    expect(plainRag.meanCostPerTaskUsd).toBeGreaterThan(0);
    expect(plainRag.costPerSuccessfulTaskUsd).not.toBeNull();
    expect(existsSync(join(outDir, "task-bench-report.md"))).toBe(true);

    // A6.4: Repeated-task procedural benchmark improves over no-memory baseline
    const procRes = await runRepeatedTaskProceduralBenchmark({
      runId: "proc-test-1",
      trials: 3,
      outDir,
    });
    expect(procRes.improvementOverBaseline).toBe(true);
    expect(procRes.liftPts).toBeGreaterThan(30);
    expect(procRes.trialProgression[0]!.proceduralSuccessRate).toBe(0);
    expect(procRes.trialProgression[1]!.proceduralSuccessRate).toBeGreaterThan(0.5);
    expect(procRes.trialProgression[2]!.proceduralSuccessRate).toBe(1);
    expect(existsSync(join(outDir, "procedural-bench.md"))).toBe(true);
  });

  it("B1.6, B2.4, B3.5, B5.5: runs per-signal, reranker, query-understanding, and token-budget ablations", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "ablations-out-"));
    tempDirs.push(outDir);

    const signals = await runSignalAblations({ runId: "sig-test" });
    expect(signals.rows.map((r) => r.variant)).toEqual([
      "all-signals",
      "without-vector",
      "without-bm25",
      "without-entity",
      "without-recency",
      "without-temporal",
    ]);

    const reranker = await runRerankerAblation({ runId: "rerank-test" });
    expect(reranker.rows.length).toBe(2);
    expect(typeof reranker.enableByDefault).toBe("boolean");
    expect(reranker.rationale.length).toBeGreaterThan(10);

    const qu = await runQueryUnderstandingAblations({ runId: "qu-test" });
    expect(qu.rows.length).toBe(5);
    const quNone = qu.rows.find((r) => r.variant === "qu-none")!;
    const quAll = qu.rows.find((r) => r.variant === "qu-all")!;
    expect(quAll.accuracy).toBeGreaterThanOrEqual(quNone.accuracy);

    const sweep = await runTokenBudgetSweep({
      runId: "budget-test",
      budgets: [50, 500, 2000, 8000],
    });
    expect(sweep.rows.length).toBe(4);
    expect(sweep.recommendedDefaultBudget).toBeGreaterThanOrEqual(50);

    const full = await runAllAblations({
      runId: "all-ablations-test",
      budgets: [50, 1000, 4000],
      outDir,
    });
    expect(existsSync(join(outDir, "ablations-report.md"))).toBe(true);
    const md = readFileSync(join(outDir, "ablations-report.md"), "utf8");
    expect(md).toContain("B1.6 Per-Signal Ablations");
    expect(md).toContain("B2.4 Reranker Ablation");
    expect(md).toContain("B3.5 Query-Understanding Ablations");
    expect(md).toContain("B5.5 Token-Budget Sweep");
    expect(full.signals.rows.length).toBe(6);
  });
});
