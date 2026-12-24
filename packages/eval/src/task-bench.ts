import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CachedLlmClient,
  DeterministicFakeLlmClient,
  OpenAICompatibleLlmClient,
  ResponseCache,
  tokenizeKeywords,
  type EvalLlmClient,
} from "./llm.js";
import { createProtocolConfig } from "./protocol.js";
import {
  FullContextRunner,
  HashEvalEmbedder,
  MemoryServerRunner,
  NoMemoryRunner,
  PlainRagRunner,
  cosineSimilarity,
  isAbstentionResponse,
  type EvalEmbedder,
  type MemoryServerRunnerOptions,
  type SystemRunner,
} from "./runners.js";
import { round4, summarizeLatency, wilsonInterval } from "./stats.js";
import type {
  EvalProtocolConfig,
  EvalQuestion,
  EvalSession,
  LatencySummary,
  SystemName,
  WilsonInterval,
} from "./types.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_BENCH_PATH = resolve(THIS_DIR, "../datasets/state-bench-sample.json");

export interface StateBenchStep {
  stepId: string;
  prompt: string;
  expectedStateCheck: string;
  requiredKeywords?: string[];
  forbiddenKeywords?: string[];
  expectedAction?: string;
  isAbstention?: boolean;
}

export interface ProcedureLessonSpec {
  task: string;
  action: string;
  outcome: "success" | "failure" | "partial";
  lesson: string;
}

export interface StateBenchTask {
  id: string;
  domain: string;
  taskType: "state-tracking" | "constraint-update" | "multi-step-plan" | "procedural-repeat";
  title: string;
  questionDate: string;
  sessions: EvalSession[];
  steps: StateBenchStep[];
  goldFinalState: string;
  successCriteria: {
    minStepPassRate: number;
    requireAllCritical?: boolean;
  };
  procedureLesson?: ProcedureLessonSpec;
}

export interface LoadedStateBenchDataset {
  sourcePath: string;
  sha256: string;
  version: string;
  tasks: StateBenchTask[];
}

export interface TaskStepResult {
  stepId: string;
  passed: boolean;
  predictedAnswer: string;
  reason: string;
  costUsd: number;
  apiTokensConsumed: number;
  latencyMs: number;
}

export interface TaskRunRecord {
  taskId: string;
  domain: string;
  taskType: StateBenchTask["taskType"];
  system: SystemName;
  taskSuccess: boolean;
  stepPassRate: number;
  stepsPassed: number;
  totalSteps: number;
  promptTokens: number;
  completionTokens: number;
  apiTokensConsumed: number;
  costUsd: number;
  costPerTaskUsd: number;
  latencyMs: number;
  steps: TaskStepResult[];
}

export interface TaskBenchSystemSummary {
  system: SystemName;
  taskCount: number;
  tasksSucceeded: number;
  taskSuccessRate: WilsonInterval;
  meanStepPassRate: number;
  totalCostUsd: number;
  meanCostPerTaskUsd: number;
  costPerSuccessfulTaskUsd: number | null;
  meanTokensPerTask: number;
  apiTokensConsumed: number;
  latency: LatencySummary;
}

export interface TaskBenchRunResult {
  runId: string;
  datasetPath: string;
  systems: SystemName[];
  summaries: TaskBenchSystemSummary[];
  taskRecords: TaskRunRecord[];
  reportMarkdown: string;
  outDir?: string;
}

export interface RunTaskBenchOptions {
  runId?: string;
  datasetPath?: string;
  tasks?: StateBenchTask[];
  systems?: SystemName[];
  protocol?: Partial<EvalProtocolConfig>;
  cachePath?: string;
  outDir?: string;
  answerClient?: EvalLlmClient;
  embedder?: EvalEmbedder;
  memoryServer?: MemoryServerRunnerOptions;
}

export function loadStateBenchDataset(filePath = DEFAULT_STATE_BENCH_PATH): LoadedStateBenchDataset {
  const rawText = readFileSync(filePath, "utf8");
  const sha256 = createHash("sha256").update(rawText).digest("hex");
  const parsed = JSON.parse(rawText) as { version?: string; tasks?: StateBenchTask[] } | StateBenchTask[];
  const tasks = Array.isArray(parsed) ? parsed : (parsed.tasks ?? []);
  const version = !Array.isArray(parsed) && parsed.version ? parsed.version : "1.0.0";
  return {
    sourcePath: filePath,
    sha256,
    version,
    tasks,
  };
}

function gradeTaskStep(step: StateBenchStep, predictedAnswer: string): { passed: boolean; reason: string } {
  const abstained = isAbstentionResponse(predictedAnswer);
  if (step.isAbstention) {
    return {
      passed: abstained,
      reason: abstained
        ? "Correctly abstained when required state is absent."
        : "Failed to abstain when required state was not provided.",
    };
  }
  if (abstained || !predictedAnswer.trim()) {
    return {
      passed: false,
      reason: "Abstained or produced empty answer on answerable task step.",
    };
  }

  const lower = predictedAnswer.toLowerCase();
  for (const forbidden of step.forbiddenKeywords ?? []) {
    if (lower.includes(forbidden.toLowerCase())) {
      return {
        passed: false,
        reason: `Answer contained stale/forbidden keyword "${forbidden}".`,
      };
    }
  }

  const required = step.requiredKeywords ?? [];
  if (required.length > 0) {
    const missing = required.filter((kw) => !lower.includes(kw.toLowerCase()));
    if (missing.length > 0) {
      return {
        passed: false,
        reason: `Missing required state keywords: ${missing.join(", ")}`,
      };
    }
    return { passed: true, reason: "Matched all required state keywords without forbidden terms." };
  }

  const expectedTokens = tokenizeKeywords(step.expectedStateCheck);
  const predTokens = new Set(tokenizeKeywords(predictedAnswer));
  if (expectedTokens.length === 0) {
    return { passed: true, reason: "No expected tokens configured." };
  }
  const matched = expectedTokens.filter((t) => predTokens.has(t)).length;
  const recall = matched / expectedTokens.length;
  return {
    passed: recall >= 0.7,
    reason: `Token recall ${Math.round(recall * 100)}% against expectedStateCheck.`,
  };
}

export function summarizeTaskRecords(records: ReadonlyArray<TaskRunRecord>): TaskBenchSystemSummary[] {
  const bySystem = new Map<SystemName, TaskRunRecord[]>();
  for (const r of records) {
    const list = bySystem.get(r.system) ?? [];
    list.push(r);
    bySystem.set(r.system, list);
  }

  const summaries: TaskBenchSystemSummary[] = [];
  for (const [system, rows] of bySystem.entries()) {
    const taskCount = rows.length;
    const tasksSucceeded = rows.filter((r) => r.taskSuccess).length;
    const totalCostUsd = rows.reduce((s, r) => s + r.costUsd, 0);
    const totalTokens = rows.reduce((s, r) => s + r.promptTokens + r.completionTokens, 0);
    const apiTokensConsumed = rows.reduce((s, r) => s + r.apiTokensConsumed, 0);
    const meanStepPassRate =
      taskCount > 0 ? round4(rows.reduce((s, r) => s + r.stepPassRate, 0) / taskCount) : 0;

    summaries.push({
      system,
      taskCount,
      tasksSucceeded,
      taskSuccessRate: wilsonInterval(tasksSucceeded, taskCount),
      meanStepPassRate,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      meanCostPerTaskUsd: taskCount > 0 ? Math.round((totalCostUsd / taskCount) * 1_000_000) / 1_000_000 : 0,
      costPerSuccessfulTaskUsd:
        tasksSucceeded > 0 ? Math.round((totalCostUsd / tasksSucceeded) * 1_000_000) / 1_000_000 : null,
      meanTokensPerTask: taskCount > 0 ? round4(totalTokens / taskCount) : 0,
      apiTokensConsumed,
      latency: summarizeLatency(rows.map((r) => r.latencyMs)),
    });
  }
  return summaries;
}

export function formatTaskBenchReport(result: Omit<TaskBenchRunResult, "reportMarkdown">): string {
  const lines: string[] = [];
  lines.push(`# STATE-Bench Task-Level Evaluation (${result.runId})`);
  lines.push("");
  lines.push("| System | Tasks | Succeeded | Task Success (95% Wilson CI) | Step Pass Rate | Cost / Task (USD) | Cost / Successful Task (USD) | Latency p95 (ms) |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of result.summaries) {
    const rate = `${(s.taskSuccessRate.estimate * 100).toFixed(1)}% [${(s.taskSuccessRate.lower * 100).toFixed(1)}%, ${(s.taskSuccessRate.upper * 100).toFixed(1)}%]`;
    const costSuccess = s.costPerSuccessfulTaskUsd !== null ? `$${s.costPerSuccessfulTaskUsd.toFixed(6)}` : "n/a";
    lines.push(
      `| ${s.system} | ${s.taskCount} | ${s.tasksSucceeded} | ${rate} | ${(s.meanStepPassRate * 100).toFixed(1)}% | $${s.meanCostPerTaskUsd.toFixed(6)} | ${costSuccess} | ${s.latency.p95Ms.toFixed(2)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function createTaskAnswerClient(
  opts: { protocol: EvalProtocolConfig; answerClient?: EvalLlmClient; cachePath?: string },
): EvalLlmClient {
  const cache = opts.cachePath ? new ResponseCache(opts.cachePath) : new ResponseCache();
  const raw: EvalLlmClient =
    opts.answerClient ??
    (opts.protocol.mode === "live"
      ? new OpenAICompatibleLlmClient({
          baseUrl: process.env["LLM_BASE_URL"] ?? "https://api.openai.com/v1",
          apiKey: process.env["LLM_API_KEY"] ?? process.env["OPENAI_API_KEY"],
          model: opts.protocol.answerModel,
          pricing: opts.protocol.pricing.answer,
        })
      : new DeterministicFakeLlmClient(opts.protocol.answerModel, opts.protocol.pricing.answer));
  return new CachedLlmClient(raw, cache);
}

async function executeTasksWithRunner(
  runner: SystemRunner,
  tasks: ReadonlyArray<StateBenchTask>,
): Promise<TaskRunRecord[]> {
  const records: TaskRunRecord[] = [];
  for (const task of tasks) {
    const stepResults: TaskStepResult[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let apiTokensConsumed = 0;
    let costUsd = 0;
    let latencyMs = 0;

    for (const step of task.steps) {
      const q: EvalQuestion = {
        id: `${task.id}::${step.stepId}`,
        benchmark: "longmemeval-s",
        category: task.taskType,
        query: step.prompt,
        questionDate: task.questionDate,
        goldAnswer: step.expectedStateCheck,
        isAbstention: Boolean(step.isAbstention),
        goldEvidenceSessionIds: task.sessions.map((s) => s.sessionId),
        sessions: task.sessions,
      };
      const out = await runner.answerQuestion(q);
      const grade = gradeTaskStep(step, out.predictedAnswer);
      stepResults.push({
        stepId: step.stepId,
        passed: grade.passed,
        predictedAnswer: out.predictedAnswer,
        reason: grade.reason,
        costUsd: out.costUsd,
        apiTokensConsumed: out.apiTokensConsumed,
        latencyMs: out.latencyMs,
      });
      promptTokens += out.promptTokens;
      completionTokens += out.completionTokens;
      apiTokensConsumed += out.apiTokensConsumed;
      costUsd += out.costUsd;
      latencyMs += out.latencyMs;
    }

    const totalSteps = task.steps.length;
    const stepsPassed = stepResults.filter((s) => s.passed).length;
    const stepPassRate = totalSteps > 0 ? round4(stepsPassed / totalSteps) : 1;
    const taskSuccess = stepPassRate >= task.successCriteria.minStepPassRate;
    const roundedCost = Math.round(costUsd * 1_000_000) / 1_000_000;

    records.push({
      taskId: task.id,
      domain: task.domain,
      taskType: task.taskType,
      system: runner.system,
      taskSuccess,
      stepPassRate,
      stepsPassed,
      totalSteps,
      promptTokens,
      completionTokens,
      apiTokensConsumed,
      costUsd: roundedCost,
      costPerTaskUsd: roundedCost,
      latencyMs: round4(latencyMs),
      steps: stepResults,
    });
  }
  return records;
}

/**
 * H1.9: Runs STATE-Bench-style task-level benchmark scoring task success together with cost per task.
 */
export async function runStateBenchEvaluation(
  opts: RunTaskBenchOptions = {},
): Promise<TaskBenchRunResult> {
  const protocol = createProtocolConfig(opts.protocol);
  const systems: SystemName[] = opts.systems ?? ["no-memory", "plain-rag", "full-context"];
  const runId = opts.runId ?? `task-bench-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const loaded = opts.tasks
    ? { sourcePath: "inline", sha256: "inline", version: "1.0.0", tasks: opts.tasks }
    : loadStateBenchDataset(opts.datasetPath ?? DEFAULT_STATE_BENCH_PATH);

  const answerClient = createTaskAnswerClient({
    protocol,
    answerClient: opts.answerClient,
    cachePath: opts.cachePath,
  });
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
          throw new Error("memoryServer options are required for memory-server task-bench runner.");
        }
        return new MemoryServerRunner(answerClient, protocol, opts.memoryServer);
      }
      default:
        throw new Error(`Unsupported system "${sys}" in task-bench.`);
    }
  });

  const taskRecords: TaskRunRecord[] = [];
  for (const runner of runners) {
    const recs = await executeTasksWithRunner(runner, loaded.tasks);
    taskRecords.push(...recs);
  }

  const summaries = summarizeTaskRecords(taskRecords);
  const partial: Omit<TaskBenchRunResult, "reportMarkdown"> = {
    runId,
    datasetPath: loaded.sourcePath,
    systems,
    summaries,
    taskRecords,
    outDir: opts.outDir,
  };
  const reportMarkdown = formatTaskBenchReport(partial);

  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(
      join(opts.outDir, "task-bench-summary.json"),
      JSON.stringify({ ...partial, reportMarkdown }, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(join(opts.outDir, "task-bench-report.md"), reportMarkdown, "utf8");
  }

  return { ...partial, reportMarkdown };
}

export interface StoredProcedure {
  id: string;
  namespace: string;
  task: string;
  action: string;
  outcome: "success" | "failure" | "partial";
  lesson: string;
  vector: number[];
  terms: Set<string>;
}

/**
 * In-process procedural memory store mirroring `POST /v1/procedures` and `POST /v1/procedures/search`
 * for deterministic offline A6.4 repeated-task evaluation.
 */
export class InProcessProceduralStore {
  private readonly items: StoredProcedure[] = [];

  constructor(private readonly embedder: EvalEmbedder) {}

  async recordOutcome(namespace: string, spec: ProcedureLessonSpec): Promise<StoredProcedure> {
    const text = `${spec.task} | ${spec.action} | ${spec.lesson}`;
    const [vec] = await this.embedder.embed([text], "document");
    const entry: StoredProcedure = {
      id: `proc-${this.items.length + 1}`,
      namespace,
      task: spec.task,
      action: spec.action,
      outcome: spec.outcome,
      lesson: spec.lesson,
      vector: vec!,
      terms: new Set(tokenizeKeywords(text)),
    };
    this.items.push(entry);
    return entry;
  }

  async searchLessons(namespace: string, query: string, limit = 3): Promise<StoredProcedure[]> {
    const scoped = this.items.filter((i) => i.namespace === namespace);
    if (scoped.length === 0) return [];
    const [qVec] = await this.embedder.embed([query], "query");
    const qTerms = tokenizeKeywords(query);
    return scoped
      .map((item) => {
        const sim = cosineSimilarity(item.vector, qVec!);
        const overlap = qTerms.filter((t) => item.terms.has(t)).length / Math.max(1, qTerms.length);
        return { item, score: 0.55 * sim + 0.45 * overlap };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.item);
  }
}

class ProceduralTaskRunner implements SystemRunner {
  readonly system: SystemName = "procedural-memory";

  constructor(
    private readonly answerClient: EvalLlmClient,
    private readonly protocol: EvalProtocolConfig,
    private readonly searchLessons: (query: string) => Promise<string[]>,
  ) {}

  async answerQuestion(question: EvalQuestion): Promise<Awaited<ReturnType<SystemRunner["answerQuestion"]>>> {
    const t0 = performance.now();
    const lessons = await this.searchLessons(question.query);
    const sessionLines = question.sessions.flatMap((s) =>
      s.turns.map((t) => `[${t.timestamp ?? s.timestamp}] ${t.role}: ${t.content}`),
    );
    const contextLines = [
      ...lessons.map((l) => `[procedural-lesson] ${l}`),
      ...sessionLines,
    ];
    const ctx = contextLines.length > 0 ? contextLines.join("\n") : "(none)";
    const prompt = [
      `QUESTION: ${question.query}`,
      `QUESTION_DATE: ${question.questionDate}`,
      "CONTEXT_START",
      ctx,
      "CONTEXT_END",
      "INSTRUCTIONS: Answer concisely using only the context above. If the context does not contain enough information, state clearly that you don't have enough information.",
    ].join("\n");

    const res = await this.answerClient.complete({
      model: this.protocol.answerModel,
      temperature: this.protocol.temperature,
      responseFormat: "text",
      promptVersion: this.protocol.promptVersions.answer,
      messages: [
        { role: "system", content: "You are a helpful assistant with access to procedural lessons and session history." },
        { role: "user", content: prompt },
      ],
    });

    return {
      predictedAnswer: res.text,
      retrievedEvidenceIds: lessons.length > 0 ? ["procedural-memory"] : [],
      retrievedSnippets: contextLines,
      abstained: isAbstentionResponse(res.text),
      contextTokens: Math.ceil(ctx.length / 4),
      promptTokens: res.tokensIn,
      completionTokens: res.tokensOut,
      apiTokensConsumed: res.apiTokensConsumed,
      cached: res.cached,
      costUsd: res.costUsd,
      latencyMs: round4(Math.max(res.latencyMs, performance.now() - t0)),
      truncated: false,
    };
  }
}

export interface ProceduralBenchOptions {
  runId?: string;
  datasetPath?: string;
  tasks?: StateBenchTask[];
  trials?: number;
  protocol?: Partial<EvalProtocolConfig>;
  cachePath?: string;
  outDir?: string;
  answerClient?: EvalLlmClient;
  embedder?: EvalEmbedder;
  /** Optional live Memory Server connection using `POST /v1/procedures` and `POST /v1/procedures/search`. */
  memoryServer?: {
    baseUrl: string;
    apiKey: string;
    namespace?: string;
    fetchImpl?: typeof fetch;
  };
}

export interface ProceduralTrialPoint {
  trial: number;
  noMemorySuccessRate: number;
  proceduralSuccessRate: number;
  noMemoryCostPerTaskUsd: number;
  proceduralCostPerTaskUsd: number;
}

export interface ProceduralBenchResult {
  runId: string;
  trials: number;
  taskCount: number;
  baselineSummary: TaskBenchSystemSummary;
  proceduralSummary: TaskBenchSystemSummary;
  liftPts: number;
  improvementOverBaseline: boolean;
  trialProgression: ProceduralTrialPoint[];
  reportMarkdown: string;
}

/**
 * A6.4: Repeated-task procedural benchmark measuring task success improvement across trials
 * when procedural lessons are captured and retrieved, compared against the `no-memory` baseline.
 */
export async function runRepeatedTaskProceduralBenchmark(
  opts: ProceduralBenchOptions = {},
): Promise<ProceduralBenchResult> {
  const protocol = createProtocolConfig(opts.protocol);
  const runId = opts.runId ?? `procedural-bench-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const trials = Math.max(2, opts.trials ?? 3);

  const allTasks = opts.tasks ?? loadStateBenchDataset(opts.datasetPath ?? DEFAULT_STATE_BENCH_PATH).tasks;
  const proceduralTasks = allTasks.filter((t) => Boolean(t.procedureLesson));
  if (proceduralTasks.length === 0) {
    throw new Error("No tasks with procedureLesson found for repeated-task procedural benchmark.");
  }

  const answerClient = createTaskAnswerClient({
    protocol,
    answerClient: opts.answerClient,
    cachePath: opts.cachePath,
  });
  const embedder = opts.embedder ?? new HashEvalEmbedder(protocol.embeddingDim);
  const noMemRunner = new NoMemoryRunner(answerClient, protocol);

  const namespace = opts.memoryServer?.namespace ?? `proc-bench-${runId}`;
  const fetchFn = opts.memoryServer?.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const localStore = new InProcessProceduralStore(embedder);

  const recordOutcome = async (spec: ProcedureLessonSpec): Promise<void> => {
    if (opts.memoryServer) {
      const base = opts.memoryServer.baseUrl.replace(/\/+$/, "");
      const res = await fetchFn(`${base}/v1/procedures`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.memoryServer.apiKey}`,
        },
        body: JSON.stringify({ namespace, ...spec }),
      });
      if (!res.ok) {
        throw new Error(`POST /v1/procedures failed (${res.status})`);
      }
      return;
    }
    await localStore.recordOutcome(namespace, spec);
  };

  const searchLessons = async (query: string): Promise<string[]> => {
    if (opts.memoryServer) {
      const base = opts.memoryServer.baseUrl.replace(/\/+$/, "");
      const res = await fetchFn(`${base}/v1/procedures/search`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.memoryServer.apiKey}`,
        },
        body: JSON.stringify({ namespace, query, limit: 3 }),
      });
      if (!res.ok) {
        throw new Error(`POST /v1/procedures/search failed (${res.status})`);
      }
      const data = (await res.json()) as {
        procedures?: Array<{ lesson: string }>;
        hits?: Array<{ lesson?: string; procedure?: { lesson: string } }>;
      };
      if (Array.isArray(data.procedures)) return data.procedures.map((p) => p.lesson);
      if (Array.isArray(data.hits)) {
        return data.hits.map((h) => h.lesson ?? h.procedure?.lesson ?? "").filter(Boolean);
      }
      return [];
    }
    const hits = await localStore.searchLessons(namespace, query, 3);
    return hits.map((h) => h.lesson);
  };

  const procRunner = new ProceduralTaskRunner(answerClient, protocol, searchLessons);

  // Use clean repeated-task copies without raw session transcripts so only procedural memory carries learning
  const cleanTasks: StateBenchTask[] = proceduralTasks.map((t) => ({ ...t, sessions: [] }));

  const trialProgression: ProceduralTrialPoint[] = [];
  const allBaselineRecords: TaskRunRecord[] = [];
  const allProceduralRecords: TaskRunRecord[] = [];

  for (let trial = 1; trial <= trials; trial++) {
    const baseRecords = await executeTasksWithRunner(noMemRunner, cleanTasks);
    const procRecords = await executeTasksWithRunner(procRunner, cleanTasks);

    allBaselineRecords.push(...baseRecords);
    allProceduralRecords.push(...procRecords);

    const baseSum = summarizeTaskRecords(baseRecords)[0]!;
    const procSum = summarizeTaskRecords(procRecords)[0]!;

    trialProgression.push({
      trial,
      noMemorySuccessRate: baseSum.taskSuccessRate.estimate,
      proceduralSuccessRate: procSum.taskSuccessRate.estimate,
      noMemoryCostPerTaskUsd: baseSum.meanCostPerTaskUsd,
      proceduralCostPerTaskUsd: procSum.meanCostPerTaskUsd,
    });

    // After trial 1, record procedural lessons from task execution outcomes
    if (trial === 1) {
      for (const task of proceduralTasks) {
        if (task.procedureLesson) {
          await recordOutcome(task.procedureLesson);
        }
      }
    }
  }

  const baselineSummary = summarizeTaskRecords(allBaselineRecords)[0]!;
  const proceduralSummary = summarizeTaskRecords(allProceduralRecords)[0]!;
  const liftPts = round4(
    (proceduralSummary.taskSuccessRate.estimate - baselineSummary.taskSuccessRate.estimate) * 100,
  );
  const improvementOverBaseline =
    proceduralSummary.taskSuccessRate.estimate > baselineSummary.taskSuccessRate.estimate;

  const lines: string[] = [
    `# Repeated-Task Procedural Benchmark (${runId})`,
    "",
    `- **Tasks:** ${proceduralTasks.length} | **Trials:** ${trials}`,
    `- **No-Memory Baseline Success:** ${(baselineSummary.taskSuccessRate.estimate * 100).toFixed(1)}% (Cost/Task: $${baselineSummary.meanCostPerTaskUsd.toFixed(6)})`,
    `- **Procedural Memory Success:** ${(proceduralSummary.taskSuccessRate.estimate * 100).toFixed(1)}% (Cost/Task: $${proceduralSummary.meanCostPerTaskUsd.toFixed(6)})`,
    `- **Lift vs Baseline:** ${liftPts >= 0 ? "+" : ""}${liftPts.toFixed(1)} pts`,
    "",
    "| Trial | No-Memory Success | Procedural Success | No-Memory Cost/Task | Procedural Cost/Task |",
    "|---:|---:|---:|---:|---:|",
    ...trialProgression.map(
      (p) =>
        `| ${p.trial} | ${(p.noMemorySuccessRate * 100).toFixed(1)}% | ${(p.proceduralSuccessRate * 100).toFixed(1)}% | $${p.noMemoryCostPerTaskUsd.toFixed(6)} | $${p.proceduralCostPerTaskUsd.toFixed(6)} |`,
    ),
    "",
  ];
  const reportMarkdown = lines.join("\n");

  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true });
    writeFileSync(
      join(opts.outDir, "procedural-bench.json"),
      JSON.stringify(
        { runId, trials, taskCount: proceduralTasks.length, baselineSummary, proceduralSummary, liftPts, improvementOverBaseline, trialProgression },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(join(opts.outDir, "procedural-bench.md"), reportMarkdown, "utf8");
  }

  return {
    runId,
    trials,
    taskCount: proceduralTasks.length,
    baselineSummary,
    proceduralSummary,
    liftPts,
    improvementOverBaseline,
    trialProgression,
    reportMarkdown,
  };
}
