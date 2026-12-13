import type {
  EvalProtocolConfig,
  EvalRunSummary,
  ExtractionMetrics,
  GateCheckResult,
  MethodologyAudit,
  PairwiseComparison,
  QuestionLogRecord,
  RunManifest,
  SystemBenchmarkSummary,
} from "./types.js";

export interface GateThresholds {
  requireBaselines?: boolean;
  minPlainRagAccuracy?: number;
  minPlainRagLiftOverNoMemory?: number;
  minAbstentionAccuracy?: number;
  checkExtractionTargets?: boolean;
  minExtractionPrecision?: number;
  minExtractionRecall?: number;
  maxExtractionDuplicateRate?: number;
  minSupersessionRate?: number;
  checkM1Targets?: boolean;
  m1TargetSystem?: string;
  baselineSummary?: EvalRunSummary;
  maxRegressionDrop?: number;
}

export const DEFAULT_OFFLINE_GATE_THRESHOLDS: GateThresholds = {
  requireBaselines: true,
  minPlainRagAccuracy: 0.5,
  minPlainRagLiftOverNoMemory: 0.15,
  minAbstentionAccuracy: 0.75,
  checkExtractionTargets: true,
  minExtractionPrecision: 0.95,
  minExtractionRecall: 0.85,
  maxExtractionDuplicateRate: 0.05,
  minSupersessionRate: 0.95,
  checkM1Targets: false,
  maxRegressionDrop: 0.02,
};

export function auditMethodologyRules(params: {
  manifest: RunManifest;
  questionLogs: ReadonlyArray<QuestionLogRecord>;
  summaries: ReadonlyArray<SystemBenchmarkSummary>;
  comparisons: ReadonlyArray<PairwiseComparison>;
  systemAnswerModels?: Record<string, string>;
  systemJudgeModels?: Record<string, string>;
  requireBaselines?: boolean;
}): MethodologyAudit {
  const rules: MethodologyAudit["rules"] = [];
  const systems = params.manifest.systems;
  const requireBaselines = params.requireBaselines ?? systems.length >= 2;

  // Rule 1: Same answer model and judge across systems + baselines included
  const distinctAnswerModels = new Set([
    params.manifest.protocol.answerModel,
    ...Object.values(params.systemAnswerModels ?? {}),
  ]);
  const distinctJudgeModels = new Set([
    params.manifest.protocol.judgeModel,
    ...Object.values(params.systemJudgeModels ?? {}),
  ]);
  const hasFullContext = systems.includes("full-context");
  const hasPlainRag = systems.includes("plain-rag");
  const rule1ModelsUniform = distinctAnswerModels.size === 1 && distinctJudgeModels.size === 1;
  const rule1Baselines = !requireBaselines || (hasFullContext && hasPlainRag);
  rules.push({
    rule: 1,
    name: "Uniform answer model, judge, and baselines",
    passed: rule1ModelsUniform && rule1Baselines,
    detail: !rule1ModelsUniform
      ? `Model mismatch detected (answerModels=${[...distinctAnswerModels].join(",")}, judgeModels=${[...distinctJudgeModels].join(",")})`
      : !rule1Baselines
        ? `Missing required baselines (plain-rag=${hasPlainRag}, full-context=${hasFullContext})`
        : `answerModel=${params.manifest.protocol.answerModel}, judgeModel=${params.manifest.protocol.judgeModel}`,
  });

  // Rule 2: Official category-specific judges & zero silent truncation
  const truncationCount = params.questionLogs.filter((r) => r.truncated).length;
  const judgeVersions = new Set(params.questionLogs.map((r) => r.judgePromptVersion));
  const usesOfficialJudge =
    params.manifest.protocol.promptVersions.judge.length > 0 &&
    ![...judgeVersions].some((v) => /ad-hoc/i.test(v));
  rules.push({
    rule: 2,
    name: "Official category-specific judges & zero silent truncation",
    passed: truncationCount === 0 && usesOfficialJudge,
    detail:
      truncationCount > 0
        ? `Detected ${truncationCount} silently truncated runs`
        : `judgePromptVersion=${params.manifest.protocol.promptVersions.judge}, truncated=0`,
  });

  // Rule 3: Frozen config + raw JSONL logs + Wilson CI + paired McNemar tests
  const hasManifest = Boolean(params.manifest.configHash && params.manifest.runId);
  const hasLogs = params.questionLogs.length > 0;
  const hasMcNemar = systems.length < 2 || params.comparisons.length > 0;
  rules.push({
    rule: 3,
    name: "Frozen manifest, raw JSONL logs, Wilson CIs, and McNemar exact tests",
    passed: hasManifest && hasLogs && hasMcNemar,
    detail: `configHash=${params.manifest.configHash}, logs=${params.questionLogs.length}, pairwiseMcNemar=${params.comparisons.length}`,
  });

  // Rule 4: Retrieval recall reported separately from accuracy alongside cost and latency
  const hasDecomposed = params.summaries.every(
    (s) =>
      typeof s.retrievalRecall === "number" &&
      typeof s.accuracy.estimate === "number" &&
      typeof s.tokensPerQuery === "number" &&
      typeof s.latency.p95Ms === "number",
  );
  rules.push({
    rule: 4,
    name: "Separate retrieval recall vs accuracy with cost and latency",
    passed: hasDecomposed,
    detail: `summarizedSystems=${params.summaries.length}`,
  });

  // Rule 5: Deterministic CI gate configuration present
  rules.push({
    rule: 5,
    name: "CI regression gate active",
    passed: Boolean(params.manifest.protocol.protocolVersion),
    detail: `protocolVersion=${params.manifest.protocol.protocolVersion}, mode=${params.manifest.protocol.mode}`,
  });

  return {
    passed: rules.every((r) => r.passed),
    rules,
  };
}

export function evaluateGates(params: {
  manifest: RunManifest;
  questionLogs: ReadonlyArray<QuestionLogRecord>;
  summaries: ReadonlyArray<SystemBenchmarkSummary>;
  extractionSummaries: ReadonlyArray<ExtractionMetrics>;
  comparisons: ReadonlyArray<PairwiseComparison>;
  thresholds?: GateThresholds;
  systemAnswerModels?: Record<string, string>;
  systemJudgeModels?: Record<string, string>;
}): GateCheckResult {
  const t: GateThresholds = {
    ...DEFAULT_OFFLINE_GATE_THRESHOLDS,
    ...params.thresholds,
  };

  const methodology = auditMethodologyRules({
    manifest: params.manifest,
    questionLogs: params.questionLogs,
    summaries: params.summaries,
    comparisons: params.comparisons,
    systemAnswerModels: params.systemAnswerModels,
    systemJudgeModels: params.systemJudgeModels,
    requireBaselines: t.requireBaselines,
  });

  const failures: string[] = [];
  const warnings: string[] = [];

  if (!methodology.passed) {
    for (const r of methodology.rules) {
      if (!r.passed) failures.push(`Methodology Rule ${r.rule} failed: ${r.detail}`);
    }
  }

  // Plain-RAG & baseline sanity checks
  const plainRagLongMem =
    params.summaries.find((s) => s.system === "plain-rag" && s.benchmark === "longmemeval-s") ??
    params.summaries.find((s) => s.system === "plain-rag");
  const noMemLongMem = plainRagLongMem
    ? params.summaries.find(
        (s) => s.system === "no-memory" && s.benchmark === plainRagLongMem.benchmark,
      )
    : undefined;

  if (plainRagLongMem && t.minPlainRagAccuracy !== undefined) {
    if (plainRagLongMem.accuracy.estimate < t.minPlainRagAccuracy) {
      failures.push(
        `plain-rag accuracy ${plainRagLongMem.accuracy.estimate} < minPlainRagAccuracy ${t.minPlainRagAccuracy}`,
      );
    }
  }
  if (plainRagLongMem && noMemLongMem && t.minPlainRagLiftOverNoMemory !== undefined) {
    const lift = plainRagLongMem.accuracy.estimate - noMemLongMem.accuracy.estimate;
    if (lift < t.minPlainRagLiftOverNoMemory) {
      failures.push(
        `plain-rag lift over no-memory (${lift.toFixed(4)}) < ${t.minPlainRagLiftOverNoMemory}`,
      );
    }
  }

  // Abstention check
  const abstentionSummary =
    params.summaries.find((s) => s.system === "plain-rag" && s.benchmark === "abstention") ??
    params.summaries.find((s) => s.benchmark === "abstention");
  if (abstentionSummary && t.minAbstentionAccuracy !== undefined) {
    if (abstentionSummary.accuracy.estimate < t.minAbstentionAccuracy) {
      failures.push(
        `abstention accuracy ${abstentionSummary.accuracy.estimate} < ${t.minAbstentionAccuracy}`,
      );
    }
  }

  // Extraction quality gates (precision >= 95%, recall >= 85%, duplicate < 5%, supersession >= 95%)
  if (t.checkExtractionTargets && params.extractionSummaries.length > 0) {
    for (const ex of params.extractionSummaries) {
      if (t.minExtractionPrecision !== undefined && ex.precision < t.minExtractionPrecision) {
        failures.push(
          `[${ex.system}] extraction precision ${ex.precision} < ${t.minExtractionPrecision}`,
        );
      }
      if (t.minExtractionRecall !== undefined && ex.recall < t.minExtractionRecall) {
        failures.push(`[${ex.system}] extraction recall ${ex.recall} < ${t.minExtractionRecall}`);
      }
      if (
        t.maxExtractionDuplicateRate !== undefined &&
        ex.duplicateRate >= t.maxExtractionDuplicateRate
      ) {
        failures.push(
          `[${ex.system}] extraction duplicateRate ${ex.duplicateRate} >= ${t.maxExtractionDuplicateRate}`,
        );
      }
      if (t.minSupersessionRate !== undefined && ex.supersessionRate < t.minSupersessionRate) {
        failures.push(
          `[${ex.system}] extraction supersessionRate ${ex.supersessionRate} < ${t.minSupersessionRate}`,
        );
      }
    }
  }

  // M1 accuracy target check (+10 pts over own full-context at <= 10k tokens/query, KU >= 85%, temporal >= 75%)
  if (t.checkM1Targets) {
    const targetSys = t.m1TargetSystem ?? "memory-server";
    const m1Lme = params.summaries.find(
      (s) => s.system === targetSys && s.benchmark === "longmemeval-s",
    );
    const fcLme = params.summaries.find(
      (s) => s.system === "full-context" && s.benchmark === "longmemeval-s",
    );
    if (!m1Lme || !fcLme) {
      failures.push(`M1 target gate requires both "${targetSys}" and "full-context" on longmemeval-s.`);
    } else {
      const liftPts = (m1Lme.accuracy.estimate - fcLme.accuracy.estimate) * 100;
      if (liftPts < 10) {
        failures.push(`M1 lift over full-context is ${liftPts.toFixed(1)} pts (required >= +10 pts).`);
      }
      if (m1Lme.tokensPerQuery > 10_000) {
        failures.push(`M1 tokens/query ${m1Lme.tokensPerQuery} exceeds 10,000 token budget.`);
      }
      if (
        m1Lme.knowledgeUpdateAccuracy &&
        m1Lme.knowledgeUpdateAccuracy.estimate < 0.85
      ) {
        failures.push(
          `M1 knowledge-update accuracy ${m1Lme.knowledgeUpdateAccuracy.estimate} < 0.85.`,
        );
      }
      if (
        m1Lme.temporalReasoningAccuracy &&
        m1Lme.temporalReasoningAccuracy.estimate < 0.75
      ) {
        failures.push(
          `M1 temporal-reasoning accuracy ${m1Lme.temporalReasoningAccuracy.estimate} < 0.75.`,
        );
      }
    }
  }

  // Regression vs pinned baseline summary
  if (t.baselineSummary) {
    const maxDrop = t.maxRegressionDrop ?? 0.02;
    for (const curr of params.summaries) {
      const prev = t.baselineSummary.systemSummaries.find(
        (b) => b.system === curr.system && b.benchmark === curr.benchmark,
      );
      if (prev && curr.accuracy.estimate + maxDrop < prev.accuracy.estimate) {
        failures.push(
          `Regression on ${curr.system}/${curr.benchmark}: ${curr.accuracy.estimate} vs baseline ${prev.accuracy.estimate} (drop > ${maxDrop})`,
        );
      }
    }
  }

  // LoCoMo caveat reminder
  if (params.summaries.some((s) => s.benchmark === "locomo")) {
    warnings.push(
      "LoCoMo includes ~6.4% (99/1,540) known answer-key noise per Penfield Labs audit; treat deltas < 2-3% as noise.",
    );
  }

  return {
    passed: failures.length === 0,
    failures,
    warnings,
    methodology,
  };
}

export function validateUniformProtocol(
  protocol: EvalProtocolConfig,
  overrides: Array<{ system: string; answerModel?: string; judgeModel?: string }>,
): void {
  for (const ov of overrides) {
    if (ov.answerModel && ov.answerModel !== protocol.answerModel) {
      throw new Error(
        `Methodology Rule 1 violation: system "${ov.system}" uses answerModel="${ov.answerModel}" != "${protocol.answerModel}".`,
      );
    }
    if (ov.judgeModel && ov.judgeModel !== protocol.judgeModel) {
      throw new Error(
        `Methodology Rule 1 violation: system "${ov.system}" uses judgeModel="${ov.judgeModel}" != "${protocol.judgeModel}".`,
      );
    }
  }
}
