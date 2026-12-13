import type {
  CategoryMetrics,
  EvalProtocolConfig,
  LatencySummary,
  McNemarResult,
  PairwiseComparison,
  QuestionLogRecord,
  SystemBenchmarkSummary,
  SystemName,
  WilsonInterval,
} from "./types.js";

const Z_95 = 1.959963984540054;

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/** 95% Wilson score confidence interval for a binomial proportion. */
export function wilsonInterval(k: number, n: number, z = Z_95): WilsonInterval {
  if (n <= 0) {
    return { estimate: 0, lower: 0, upper: 0, k: 0, n: 0 };
  }
  const clampedK = Math.max(0, Math.min(n, k));
  const p = clampedK / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return {
    estimate: round4(p),
    lower: round4(Math.max(0, center - half)),
    upper: round4(Math.min(1, center + half)),
    k: clampedK,
    n,
  };
}

/**
 * Paired two-sided McNemar exact test using log-space binomial probabilities
 * so large sample counts (n = 500, 1540, ...) never overflow floating point.
 */
export function mcnemarExactTest(
  pairs: ReadonlyArray<{ aCorrect: boolean; bCorrect: boolean }>,
): McNemarResult {
  let bothCorrect = 0;
  let aOnlyCorrect = 0;
  let bOnlyCorrect = 0;
  let bothWrong = 0;

  for (const pair of pairs) {
    if (pair.aCorrect && pair.bCorrect) bothCorrect++;
    else if (pair.aCorrect && !pair.bCorrect) aOnlyCorrect++;
    else if (!pair.aCorrect && pair.bCorrect) bOnlyCorrect++;
    else bothWrong++;
  }

  const m = aOnlyCorrect + bOnlyCorrect;
  if (m === 0) {
    return {
      n: pairs.length,
      bothCorrect,
      aOnlyCorrect,
      bOnlyCorrect,
      bothWrong,
      pValue: 1,
      oddsRatio: null,
      significantAt05: false,
      significantAt01: false,
    };
  }

  const logFact = new Float64Array(m + 1);
  for (let i = 1; i <= m; i++) {
    logFact[i] = logFact[i - 1]! + Math.log(i);
  }

  const k = Math.min(aOnlyCorrect, bOnlyCorrect);
  const logHalfPowM = -m * Math.LN2;
  let oneSided = 0;
  for (let i = 0; i <= k; i++) {
    const logProb = logFact[m]! - logFact[i]! - logFact[m - i]! + logHalfPowM;
    oneSided += Math.exp(logProb);
  }

  const pValue = Math.min(1, 2 * oneSided);
  const oddsRatio = bOnlyCorrect === 0 ? null : round4(aOnlyCorrect / bOnlyCorrect);

  return {
    n: pairs.length,
    bothCorrect,
    aOnlyCorrect,
    bOnlyCorrect,
    bothWrong,
    pValue: Number(pValue.toPrecision(8)),
    oddsRatio,
    significantAt05: pValue < 0.05,
    significantAt01: pValue < 0.01,
  };
}

export function percentile(sortedAsc: ReadonlyArray<number>, p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(p * sortedAsc.length) - 1),
  );
  return round4(sortedAsc[idx]!);
}

export function summarizeLatency(latenciesMs: ReadonlyArray<number>): LatencySummary {
  if (latenciesMs.length === 0) {
    return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    meanMs: round4(sum / sorted.length),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
  };
}

export function computeLlmCostUsd(
  tokensIn: number,
  tokensOut: number,
  pricing: EvalProtocolConfig["pricing"]["answer"],
): number {
  const inCost = (tokensIn / 1_000_000) * pricing.inputCostPer1MUsd;
  const outCost = (tokensOut / 1_000_000) * pricing.outputCostPer1MUsd;
  return Math.round((inCost + outCost) * 1_000_000_000) / 1_000_000_000;
}

export function summarizeSystemBenchmark(
  records: ReadonlyArray<QuestionLogRecord>,
): SystemBenchmarkSummary[] {
  const grouped = new Map<string, QuestionLogRecord[]>();
  for (const r of records) {
    const key = `${r.system}::${r.benchmark}`;
    const list = grouped.get(key) ?? [];
    list.push(r);
    grouped.set(key, list);
  }

  const summaries: SystemBenchmarkSummary[] = [];
  for (const group of grouped.values()) {
    const first = group[0]!;
    const n = group.length;
    const correctCount = group.filter((r) => r.correct).length;
    const recallSum = group.reduce((s, r) => s + r.retrievalRecall, 0);
    const totalTokensPerQuery = group.reduce(
      (s, r) => s + r.promptTokens + r.completionTokens,
      0,
    );
    const apiTokensConsumed = group.reduce((s, r) => s + r.apiTokensConsumed, 0);
    const cachedCount = group.filter((r) => r.cached).length;
    const totalCostUsd = group.reduce((s, r) => s + r.costUsd, 0);
    const truncationCount = group.filter((r) => r.truncated).length;
    const errorCount = group.filter((r) => Boolean(r.error)).length;

    const abstentionRows = group.filter((r) => r.expectedAbstain);
    const knowledgeUpdateRows = group.filter((r) => r.category === "knowledge-update");
    const temporalRows = group.filter((r) => r.category === "temporal-reasoning");

    const byCat = new Map<string, QuestionLogRecord[]>();
    for (const r of group) {
      const catList = byCat.get(r.category) ?? [];
      catList.push(r);
      byCat.set(r.category, catList);
    }

    const categories: CategoryMetrics[] = [...byCat.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([category, rows]) => ({
        category,
        count: rows.length,
        accuracy: wilsonInterval(rows.filter((x) => x.correct).length, rows.length),
        retrievalRecall: round4(rows.reduce((s, x) => s + x.retrievalRecall, 0) / rows.length),
        avgContextTokens: round4(rows.reduce((s, x) => s + x.contextTokens, 0) / rows.length),
      }));

    summaries.push({
      system: first.system,
      benchmark: first.benchmark,
      count: n,
      accuracy: wilsonInterval(correctCount, n),
      retrievalRecall: round4(recallSum / n),
      abstentionAccuracy: abstentionRows.length
        ? wilsonInterval(abstentionRows.filter((r) => r.correct).length, abstentionRows.length)
        : null,
      knowledgeUpdateAccuracy: knowledgeUpdateRows.length
        ? wilsonInterval(
            knowledgeUpdateRows.filter((r) => r.correct).length,
            knowledgeUpdateRows.length,
          )
        : null,
      temporalReasoningAccuracy: temporalRows.length
        ? wilsonInterval(temporalRows.filter((r) => r.correct).length, temporalRows.length)
        : null,
      tokensPerQuery: round4(totalTokensPerQuery / n),
      apiTokensConsumed,
      cacheHitRate: round4(cachedCount / n),
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      costPer1kQueriesUsd: Math.round(((totalCostUsd / n) * 1000) * 1_000_000) / 1_000_000,
      latency: summarizeLatency(group.map((r) => r.latencyMs)),
      truncationCount,
      errorCount,
      categories,
    });
  }

  return summaries;
}

export function compareSystemPairs(
  records: ReadonlyArray<QuestionLogRecord>,
  systems: ReadonlyArray<SystemName>,
): PairwiseComparison[] {
  const byBenchmark = new Map<QuestionLogRecord["benchmark"], QuestionLogRecord[]>();
  for (const r of records) {
    const arr = byBenchmark.get(r.benchmark) ?? [];
    arr.push(r);
    byBenchmark.set(r.benchmark, arr);
  }

  const comparisons: PairwiseComparison[] = [];
  for (const [benchmark, rows] of byBenchmark.entries()) {
    const bySystem = new Map<SystemName, Map<string, QuestionLogRecord>>();
    for (const r of rows) {
      const m = bySystem.get(r.system) ?? new Map<string, QuestionLogRecord>();
      m.set(r.questionId, r);
      bySystem.set(r.system, m);
    }

    for (let i = 0; i < systems.length; i++) {
      for (let j = i + 1; j < systems.length; j++) {
        const sysA = systems[i]!;
        const sysB = systems[j]!;
        const mapA = bySystem.get(sysA);
        const mapB = bySystem.get(sysB);
        if (!mapA || !mapB) continue;

        const pairs: Array<{ aCorrect: boolean; bCorrect: boolean }> = [];
        let sumA = 0;
        let sumB = 0;
        for (const [qid, recA] of mapA.entries()) {
          const recB = mapB.get(qid);
          if (!recB) continue;
          pairs.push({ aCorrect: recA.correct, bCorrect: recB.correct });
          if (recA.correct) sumA++;
          if (recB.correct) sumB++;
        }

        if (pairs.length === 0) continue;
        const mcnemar = mcnemarExactTest(pairs);
        comparisons.push({
          benchmark,
          systemA: sysA,
          systemB: sysB,
          deltaAccuracy: round4((sumA - sumB) / pairs.length),
          mcnemar,
        });
      }
    }
  }

  return comparisons;
}
