import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextOverflowError,
  DeterministicFakeLlmClient,
  MemoryServerRunner,
  auditMethodologyRules,
  buildFullContextPrompt,
  createProtocolConfig,
  runEvaluation,
  validateUniformProtocol,
  type EvalQuestion,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runners, baselines, methodology & CI gates", () => {
  it("forbids silent truncation in Full-Context runner and throws ContextOverflowError", () => {
    const bigQuestion: EvalQuestion = {
      id: "overflow-q1",
      benchmark: "longmemeval-s",
      category: "single-session-user",
      query: "What did the user say?",
      questionDate: "2026-06-15T10:00:00Z",
      goldAnswer: "secret",
      isAbstention: false,
      goldEvidenceSessionIds: ["s1"],
      sessions: [
        {
          sessionId: "s1",
          timestamp: "2026-05-01T10:00:00Z",
          turns: [{ role: "user", content: "word ".repeat(2_000) }],
        },
      ],
    };

    expect(() => buildFullContextPrompt(bigQuestion, 500)).toThrow(ContextOverflowError);
  });

  it("runs deterministic offline evaluation end-to-end, writes artifacts, and passes CI gates", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "eval-out-"));
    const cachePath = join(outDir, "llm-cache.jsonl");
    tempDirs.push(outDir);

    const res = await runEvaluation({
      runId: "ci-smoke-1",
      benchmarks: ["longmemeval-s", "locomo", "meme-dependency", "abstention", "extraction"],
      systems: ["no-memory", "plain-rag", "full-context"],
      outDir,
      cachePath,
    });

    expect(res.summary.gate.passed).toBe(true);
    expect(res.summary.gate.methodology.passed).toBe(true);

    // Plain-RAG beats No-Memory on LongMemEval-S
    const plainLme = res.summary.systemSummaries.find(
      (s) => s.system === "plain-rag" && s.benchmark === "longmemeval-s",
    );
    const noMemLme = res.summary.systemSummaries.find(
      (s) => s.system === "no-memory" && s.benchmark === "longmemeval-s",
    );
    expect(plainLme).toBeDefined();
    expect(noMemLme).toBeDefined();
    expect(plainLme!.accuracy.estimate).toBeGreaterThan(noMemLme!.accuracy.estimate);
    expect(plainLme!.retrievalRecall).toBeGreaterThan(0.5);
    expect(plainLme!.truncationCount).toBe(0);

    // Extraction quality targets verified
    const ext = res.summary.extractionSummaries[0]!;
    expect(ext.precision).toBeGreaterThanOrEqual(0.95);
    expect(ext.recall).toBeGreaterThanOrEqual(0.85);
    expect(ext.duplicateRate).toBeLessThan(0.05);
    expect(ext.supersessionRate).toBeGreaterThanOrEqual(0.95);

    // Artifacts written properly
    expect(existsSync(res.artifacts!.manifestPath)).toBe(true);
    expect(existsSync(res.artifacts!.questionsJsonlPath)).toBe(true);
    expect(existsSync(res.artifacts!.summaryJsonPath)).toBe(true);
    expect(existsSync(res.artifacts!.reportMdPath)).toBe(true);

    const jsonlLines = readFileSync(res.artifacts!.questionsJsonlPath, "utf8")
      .trim()
      .split("\n");
    expect(jsonlLines.length).toBe(res.questionLogs.length);

    // Second run with same cache path consumes zero API tokens
    const res2 = await runEvaluation({
      runId: "ci-smoke-2",
      benchmarks: ["longmemeval-s"],
      systems: ["no-memory", "plain-rag", "full-context"],
      cachePath,
    });
    const totalApiTokensRun2 = res2.summary.systemSummaries.reduce(
      (s, x) => s + x.apiTokensConsumed,
      0,
    );
    expect(totalApiTokensRun2).toBe(0);
    expect(res2.cacheStats!.answerHits).toBeGreaterThan(0);
    expect(res2.cacheStats!.judgeHits).toBeGreaterThan(0);
  });

  it("enforces Methodology Rules 1 & 2 (rejects model mismatch and silent truncation)", () => {
    const protocol = createProtocolConfig();
    expect(() =>
      validateUniformProtocol(protocol, [{ system: "plain-rag", answerModel: "different-model" }]),
    ).toThrow(/Methodology Rule 1/);

    const audit = auditMethodologyRules({
      manifest: {
        runId: "bad-run",
        createdAt: new Date().toISOString(),
        configHash: "abc",
        resultSchemaVersion: "1.0.0",
        protocol,
        systems: ["plain-rag"], // missing full-context
        benchmarks: ["longmemeval-s"],
        datasets: [],
      },
      questionLogs: [
        {
          runId: "bad-run",
          timestamp: new Date().toISOString(),
          system: "plain-rag",
          benchmark: "longmemeval-s",
          questionId: "q1",
          category: "single-session-user",
          query: "q",
          goldAnswer: "a",
          predictedAnswer: "a",
          correct: true,
          judgeScore: 1,
          judgeReason: "ok",
          judgePromptVersion: "longmemeval-official-v1",
          retrievedEvidenceIds: [],
          retrievedSnippets: [],
          goldEvidenceIds: [],
          retrievalRecall: 1,
          abstained: false,
          expectedAbstain: false,
          contextTokens: 10,
          promptTokens: 20,
          completionTokens: 5,
          apiTokensConsumed: 25,
          cached: false,
          costUsd: 0,
          latencyMs: 1,
          truncated: true, // silent truncation!
        },
      ],
      summaries: [],
      comparisons: [],
      requireBaselines: true,
    });

    expect(audit.passed).toBe(false);
    expect(audit.rules.find((r) => r.rule === 1)?.passed).toBe(false);
    expect(audit.rules.find((r) => r.rule === 2)?.passed).toBe(false);
  });

  it("supports M1 MemoryServerRunner with conversation ingest, batch polling, context assembly, and abstention", async () => {
    const protocol = createProtocolConfig();
    const answerClient = new DeterministicFakeLlmClient(protocol.answerModel);
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${new URL(url).pathname}`);
      if (url.endsWith("/v1/conversations/messages")) {
        return new Response(
          JSON.stringify({ batchId: "batch-1", accepted: 1, deduped: 0, status: "queued" }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/ingest/batches/batch-1")) {
        return new Response(
          JSON.stringify({ batch: { id: "batch-1", status: "completed", extractedCount: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/search")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("license plate")) {
          return new Response(
            JSON.stringify({ hits: [], abstained: true, context: { text: "", tokensUsed: 0 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            hits: [
              {
                memory: {
                  key: "k1",
                  text: "User relocated and now lives in Austin Texas.",
                  source: "conversation:s-ku-1b:m2",
                },
              },
            ],
            abstained: false,
            context: {
              text: "[valid: 2026-05-20..present] User relocated and now lives in Austin Texas.",
              tokensUsed: 18,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const runner = new MemoryServerRunner(answerClient, protocol, {
      baseUrl: "http://127.0.0.1:0",
      apiKey: "mem_test_key",
      useConversationIngest: true,
      fetchImpl: mockFetch,
    });

    const out = await runner.answerQuestion({
      id: "m1-q1",
      benchmark: "longmemeval-s",
      category: "knowledge-update",
      query: "Where does the user currently live?",
      questionDate: "2026-06-15T10:00:00Z",
      goldAnswer: "Austin",
      isAbstention: false,
      goldEvidenceSessionIds: ["s-ku-1b"],
      sessions: [
        {
          sessionId: "s-ku-1b",
          timestamp: "2026-05-20T10:00:00Z",
          turns: [{ role: "user", content: "I now live in Austin Texas." }],
        },
      ],
    });

    expect(calls).toEqual([
      "POST /v1/conversations/messages",
      "GET /v1/ingest/batches/batch-1",
      "POST /v1/search",
    ]);
    expect(out.predictedAnswer).toContain("Austin");
    expect(out.retrievedEvidenceIds).toEqual(["s-ku-1b"]);
    expect(out.contextTokens).toBe(18);
    expect(out.abstained).toBe(false);

    const absOut = await runner.answerQuestion({
      id: "m1-abs",
      benchmark: "abstention",
      category: "abstention",
      query: "What is the license plate?",
      questionDate: "2026-06-15T10:00:00Z",
      goldAnswer: "Not mentioned",
      isAbstention: true,
      goldEvidenceSessionIds: [],
      sessions: [],
    });
    expect(absOut.abstained).toBe(true);
  });
});
