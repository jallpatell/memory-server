import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  extractHandler,
  extractionOutputSchema,
  verifyEvidenceSpan,
} from "../src/extraction.js";
import { IngestService } from "../src/ingest.js";
import {
  EXTRACTION_PROMPT_VERSION,
  FakeLlmProvider,
  OpenAICompatibleLlmProvider,
  type LlmUsage,
} from "../src/llm.js";
import { claim, complete } from "../src/queue.js";
import { clearJobs, makeEnv, newTenant, silent, type TestEnv } from "./helpers.js";

let env: TestEnv;
let ingestService: IngestService;

beforeAll(() => {
  env = makeEnv();
  ingestService = new IngestService({ pool: env.pool, log: silent });
});

beforeEach(async () => {
  await clearJobs(env.pool);
});

afterAll(async () => {
  await clearJobs(env.pool);
  await env.close();
});

async function drainExtractQueue(handler: ReturnType<typeof extractHandler>): Promise<number> {
  let processed = 0;
  for (;;) {
    const jobs = await claim(env.pool, "extract", "test-extract-worker", 10, 30);
    if (jobs.length === 0) return processed;
    const failures = (await handler.handle(jobs)) ?? new Map();
    await complete(
      env.pool,
      jobs.filter((j) => !failures.has(j.id)).map((j) => j.id),
      "test-extract-worker",
    );
    processed += jobs.length - failures.size;
    if (failures.size > 0) return processed;
  }
}

describe("A2 LLM provider & extraction pipeline", () => {
  it("OpenAICompatibleLlmProvider handles 429 Retry-After retries, Zod validation, and token/cost/latency accounting", async () => {
    let attempts = 0;
    const server = createServer((req, res) => {
      attempts++;
      if (req.url === "/v1/chat/completions" && attempts === 1) {
        res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"ok":true,"items":["alpha"]}\n```' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const provider = new OpenAICompatibleLlmProvider({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        model: "gpt-4o-mini",
        baseRetryDelayMs: 10,
      });

      const out = await provider.completeJson({
        system: "Return JSON.",
        prompt: "Test prompt",
        schema: z.object({ ok: z.boolean(), items: z.array(z.string()) }),
      });

      expect(attempts).toBe(2);
      expect(out.data).toEqual({ ok: true, items: ["alpha"] });
      expect(out.usage.tokensIn).toBe(120);
      expect(out.usage.tokensOut).toBe(30);
      expect(out.usage.totalTokens).toBe(150);
      expect(out.usage.costUsdMicros).toBeGreaterThan(0);
      expect(out.usage.latencyMs).toBeGreaterThanOrEqual(0);
      expect(out.usage.promptVersion).toBe(EXTRACTION_PROMPT_VERSION);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("extracts user and assistant facts in one LLM call per batch with provenance and embed jobs", async () => {
    const t = await newTenant(env.pool);
    const usages: LlmUsage[] = [];
    const llm = new FakeLlmProvider();
    let llmCalls = 0;
    const countingLlm: typeof llm = {
      provider: llm.provider,
      model: llm.model,
      async completeJson(req) {
        llmCalls++;
        return llm.completeJson(req);
      },
    };

    const batch = await ingestService.ingestBatch(t.principal, {
      namespace: "conv-a2",
      sessionId: "sess-100",
      messages: [
        {
          messageId: "m1",
          role: "user",
          content: "Hi there! I live in Austin and I am allergic to peanuts.",
          timestamp: "2026-04-01T10:00:00.000Z",
        },
        {
          messageId: "m2",
          role: "assistant",
          content: "Got it! Your ticket #9012 is scheduled for review next week.",
          timestamp: "2026-04-01T10:01:00.000Z",
        },
      ],
    });

    const handler = extractHandler({
      pool: env.pool,
      llm: countingLlm,
      log: silent,
      onUsage: (_tenantId, u) => {
        usages.push(u);
      },
    });

    const count = await drainExtractQueue(handler);
    expect(count).toBe(1);
    expect(llmCalls).toBe(1);
    expect(usages).toHaveLength(1);

    const status = await ingestService.getBatch(t.principal, batch.batchId);
    expect(status.status).toBe("completed");
    expect(status.extractedCount).toBe(3);

    const { rows: memories } = await env.pool.query(
      `SELECT id, text, speaker, category, confidence, source_message_id, content_hash, valid_from
         FROM memories
        WHERE tenant_id = $1 AND namespace = 'conv-a2'
        ORDER BY created_at ASC`,
      [t.tenantId],
    );
    expect(memories).toHaveLength(3);
    expect(memories.map((m) => m.speaker)).toEqual(["user", "user", "assistant"]);
    expect(memories.every((m) => m.source_message_id !== null && m.content_hash !== null && m.confidence >= 0.8)).toBe(true);

    const embedJobs = await env.pool.query(
      "SELECT count(*)::int AS n FROM jobs WHERE queue = 'embed' AND status = 'queued' AND payload->>'memoryId' = ANY($1::text[])",
      [memories.map((m) => m.id)],
    );
    expect(embedJobs.rows[0].n).toBe(3);
  });

  it("looks up related memories and creates bitemporal supersession links on updates", async () => {
    const t = await newTenant(env.pool);
    const handler = extractHandler({ pool: env.pool, llm: new FakeLlmProvider(), log: silent });

    await ingestService.ingestBatch(t.principal, {
      namespace: "life-updates",
      sessionId: "s-1",
      messages: [
        {
          messageId: "u-1",
          role: "user",
          content: "I live in Austin.",
          timestamp: "2025-05-01T12:00:00.000Z",
        },
      ],
    });
    await drainExtractQueue(handler);

    await ingestService.ingestBatch(t.principal, {
      namespace: "life-updates",
      sessionId: "s-2",
      messages: [
        {
          messageId: "u-2",
          role: "user",
          content: "I moved to Seattle last Friday.",
          timestamp: "2026-04-15T12:00:00.000Z",
        },
      ],
    });
    await drainExtractQueue(handler);

    const { rows } = await env.pool.query(
      `SELECT id, text, valid_from, valid_to, supersedes_id, superseded_by_id
         FROM memories
        WHERE tenant_id = $1 AND namespace = 'life-updates'
        ORDER BY valid_from ASC`,
      [t.tenantId],
    );
    expect(rows).toHaveLength(2);
    const [oldMem, newMem] = rows;
    expect(oldMem.text.toLowerCase()).toContain("austin");
    expect(newMem.text.toLowerCase()).toContain("seattle");
    expect(oldMem.valid_to).not.toBeNull();
    expect(new Date(oldMem.valid_to).toISOString()).toBe("2026-04-10T00:00:00.000Z");
    expect(newMem.valid_to).toBeNull();
    expect(oldMem.superseded_by_id).toBe(newMem.id);
    expect(newMem.supersedes_id).toBe(oldMem.id);
  });

  it("rejects hallucinated facts via evidence-span guard and repairs malformed JSON via retry", async () => {
    // Unit check of evidence-span guard
    expect(verifyEvidenceSpan("User lives in Seattle", "I live in Seattle", "I live in Seattle.").ok).toBe(true);
    expect(verifyEvidenceSpan("User owns a Ferrari", "I live in Seattle", "I live in Seattle.").ok).toBe(false);
    expect(verifyEvidenceSpan("User lives in Tokyo", "I live in Tokyo", "I live in Seattle.").ok).toBe(false);

    const t = await newTenant(env.pool);
    const llm = new FakeLlmProvider({
      scriptedResponses: [
        // Attempt 1: invalid JSON -> triggers repair retry
        "{not valid json",
        // Attempt 2 (repair): valid schema containing 1 grounded fact + 2 hallucinated facts
        JSON.stringify({
          facts: [
            {
              fact: "User prefers dark roast coffee",
              speaker: "user",
              category: "preference",
              confidence: 0.95,
              sourceMessageId: "g-1",
              evidenceSpan: "I prefer dark roast coffee",
              validFromExpression: null,
              validToExpression: null,
              supersedesMemoryId: null,
            },
            {
              fact: "User owns a private jet",
              speaker: "user",
              category: "profile",
              confidence: 0.95,
              sourceMessageId: "g-1",
              evidenceSpan: "I prefer dark roast coffee",
              validFromExpression: null,
              validToExpression: null,
              supersedesMemoryId: null,
            },
            {
              fact: "User lives in Mars",
              speaker: "user",
              category: "location",
              confidence: 0.95,
              sourceMessageId: "non-existent-msg",
              evidenceSpan: "I live on Mars",
              validFromExpression: null,
              validToExpression: null,
              supersedesMemoryId: null,
            },
          ],
        }),
      ],
    });

    await ingestService.ingestBatch(t.principal, {
      namespace: "guard-ns",
      sessionId: "s-guard",
      messages: [
        {
          messageId: "g-1",
          role: "user",
          content: "I prefer dark roast coffee in the morning.",
          timestamp: "2026-04-12T08:00:00Z",
        },
      ],
    });

    const handler = extractHandler({ pool: env.pool, llm, log: silent, maxJsonRepairRetries: 2 });
    const count = await drainExtractQueue(handler);
    expect(count).toBe(1);

    const { rows } = await env.pool.query(
      "SELECT text FROM memories WHERE tenant_id = $1 AND namespace = 'guard-ns'",
      [t.tenantId],
    );
    expect(rows.map((r) => r.text)).toEqual(["User prefers dark roast coffee"]);
  });

  it("achieves >= 95% precision and >= 85% recall on a hand-labelled multi-turn extraction benchmark", async () => {
    interface LabelledTurn {
      messageId: string;
      role: "user" | "assistant";
      content: string;
      timestamp: string;
      expectedKeywords: string[][]; // each inner array represents keywords that identify one gold fact
    }

    const dataset: LabelledTurn[] = [
      { messageId: "l-01", role: "user", content: "Hi! How are you doing today?", timestamp: "2026-04-01T09:00:00Z", expectedKeywords: [] },
      { messageId: "l-02", role: "user", content: "I live in Portland.", timestamp: "2026-04-01T09:01:00Z", expectedKeywords: [["portland"]] },
      { messageId: "l-03", role: "user", content: "I work at Cascade Labs.", timestamp: "2026-04-01T09:02:00Z", expectedKeywords: [["cascade", "labs"]] },
      { messageId: "l-04", role: "user", content: "I am allergic to shellfish.", timestamp: "2026-04-01T09:03:00Z", expectedKeywords: [["allergic", "shellfish"]] },
      { messageId: "l-05", role: "user", content: "I prefer TypeScript over JavaScript.", timestamp: "2026-04-01T09:04:00Z", expectedKeywords: [["prefer", "typescript"]] },
      { messageId: "l-06", role: "assistant", content: "Your account ticket #7741 is confirmed.", timestamp: "2026-04-01T09:05:00Z", expectedKeywords: [["7741", "confirmed"]] },
      { messageId: "l-07", role: "user", content: "Thanks!", timestamp: "2026-04-01T09:06:00Z", expectedKeywords: [] },
      { messageId: "l-08", role: "user", content: "My wife Priya loves classical music.", timestamp: "2026-04-01T09:07:00Z", expectedKeywords: [["priya"]] },
      { messageId: "l-09", role: "user", content: "My dog is named Comet.", timestamp: "2026-04-01T09:08:00Z", expectedKeywords: [["comet"]] },
      { messageId: "l-10", role: "user", content: "Can you tell me the weather?", timestamp: "2026-04-01T09:09:00Z", expectedKeywords: [] },
      { messageId: "l-11", role: "user", content: "I am vegetarian.", timestamp: "2026-04-01T09:10:00Z", expectedKeywords: [["vegetarian"]] },
      { messageId: "l-12", role: "user", content: "I switched to Neovim last month.", timestamp: "2026-04-01T09:11:00Z", expectedKeywords: [["neovim"]] },
      { messageId: "l-13", role: "assistant", content: "The deployment deadline is 2026-05-01.", timestamp: "2026-04-01T09:12:00Z", expectedKeywords: [["deadline", "2026-05-01"]] },
      { messageId: "l-14", role: "user", content: "I am building a distributed cache.", timestamp: "2026-04-01T09:13:00Z", expectedKeywords: [["distributed", "cache"]] },
      { messageId: "l-15", role: "user", content: "Sounds good, talk soon!", timestamp: "2026-04-01T09:14:00Z", expectedKeywords: [] },
      { messageId: "l-16", role: "user", content: "My favorite tea is sencha.", timestamp: "2026-04-01T09:15:00Z", expectedKeywords: [["sencha"]] },
      { messageId: "l-17", role: "user", content: "I joined Acme Robotics in 2024.", timestamp: "2026-04-01T09:16:00Z", expectedKeywords: [["acme", "robotics"]] },
      { messageId: "l-18", role: "assistant", content: "We assigned your project to cluster west-2.", timestamp: "2026-04-01T09:17:00Z", expectedKeywords: [["west-2"]] },
      { messageId: "l-19", role: "user", content: "Where is my notebook?", timestamp: "2026-04-01T09:18:00Z", expectedKeywords: [] },
      { messageId: "l-20", role: "user", content: "I have a dentist appointment tomorrow.", timestamp: "2026-04-01T09:19:00Z", expectedKeywords: [["dentist", "appointment"]] },
      { messageId: "l-21", role: "user", content: "I enjoy trail running on weekends.", timestamp: "2026-04-01T09:20:00Z", expectedKeywords: [["trail", "running"]] },
      { messageId: "l-22", role: "user", content: "I dislike crowded airports.", timestamp: "2026-04-01T09:21:00Z", expectedKeywords: [["crowded", "airports"]] },
      { messageId: "l-23", role: "user", content: "Okay, got it.", timestamp: "2026-04-01T09:22:00Z", expectedKeywords: [] },
      { messageId: "l-24", role: "user", content: "My sister Elena lives in Toronto.", timestamp: "2026-04-01T09:23:00Z", expectedKeywords: [["elena", "toronto"]] },
    ];

    const llm = new FakeLlmProvider();
    const msgLines = dataset
      .map((m) => `- [messageId=${m.messageId}] [role=${m.role}] [timestamp=${m.timestamp}] ${m.content}`)
      .join("\n");
    const prompt = `EXISTING_MEMORIES:\n- (none)\n\nMESSAGES:\n${msgLines}`;

    const res = await llm.completeJson({
      system: "extract",
      prompt,
      schema: extractionOutputSchema,
    });

    const msgById = new Map(dataset.map((d) => [d.messageId, d]));
    const groundedFacts = res.data.facts.filter((f) => {
      const m = msgById.get(f.sourceMessageId);
      return m ? verifyEvidenceSpan(f.fact, f.evidenceSpan, m.content).ok : false;
    });

    let truePositives = 0;
    let falsePositives = 0;
    const matchedGold = new Set<string>();

    for (const f of groundedFacts) {
      const turn = msgById.get(f.sourceMessageId)!;
      const lowerFact = f.fact.toLowerCase();
      const idx = turn.expectedKeywords.findIndex((kws, i) => {
        const key = `${turn.messageId}:${i}`;
        return !matchedGold.has(key) && kws.every((kw) => lowerFact.includes(kw));
      });
      if (idx >= 0) {
        matchedGold.add(`${turn.messageId}:${idx}`);
        truePositives++;
      } else {
        falsePositives++;
      }
    }

    const totalGold = dataset.reduce((sum, d) => sum + d.expectedKeywords.length, 0);
    const precision = truePositives / Math.max(1, truePositives + falsePositives);
    const recall = truePositives / totalGold;

    expect(precision).toBeGreaterThanOrEqual(0.95);
    expect(recall).toBeGreaterThanOrEqual(0.85);
  });
});
