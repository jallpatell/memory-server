import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CachedLlmClient,
  DeterministicFakeLlmClient,
  OpenAICompatibleLlmClient,
  ResponseCache,
} from "../src/llm.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("llm & caching: zero-token replay and OpenAI-compatible client", () => {
  it("replays cached responses with zero provider calls and zero API tokens consumed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eval-cache-"));
    tempDirs.push(dir);
    const cachePath = join(dir, "cache.jsonl");

    const inner1 = new DeterministicFakeLlmClient("fake-v1", {
      inputCostPer1MUsd: 2.5,
      outputCostPer1MUsd: 10.0,
      embedCostPer1MUsd: 0,
    });
    const client1 = new CachedLlmClient(inner1, new ResponseCache(cachePath));

    const req = {
      model: "fake-v1",
      temperature: 0,
      promptVersion: "ans-v1",
      messages: [
        { role: "system" as const, content: "You are a helpful assistant." },
        {
          role: "user" as const,
          content: "QUESTION: What is the pet name?\nCONTEXT_START\nMy dog is named Maple.\nCONTEXT_END",
        },
      ],
    };

    const first = await client1.complete(req);
    expect(first.cached).toBe(false);
    expect(first.apiTokensConsumed).toBeGreaterThan(0);
    expect(inner1.callCount).toBe(1);

    // Reload cache from disk in a brand-new client instance
    const inner2 = new DeterministicFakeLlmClient("fake-v1", {
      inputCostPer1MUsd: 2.5,
      outputCostPer1MUsd: 10.0,
      embedCostPer1MUsd: 0,
    });
    const client2 = new CachedLlmClient(inner2, new ResponseCache(cachePath));
    const replay = await client2.complete(req);

    expect(replay.cached).toBe(true);
    expect(replay.text).toBe(first.text);
    expect(replay.apiTokensConsumed).toBe(0);
    expect(replay.costUsd).toBe(0);
    expect(inner2.callCount).toBe(0);
    expect(client2.cacheHits).toBe(1);
  });

  it("retries 429 responses and accounts for usage tokens and cost", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "0.01" },
        });
      }
      return new Response(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: "Austin" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 50 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = new OpenAICompatibleLlmClient({
      baseUrl: "https://example.invalid/v1",
      apiKey: "test-key",
      model: "gpt-4o-mini",
      pricing: { inputCostPer1MUsd: 1.0, outputCostPer1MUsd: 4.0, embedCostPer1MUsd: 0 },
      fetchImpl: mockFetch,
    });

    const res = await client.complete({
      model: "gpt-4o-mini",
      temperature: 0,
      promptVersion: "ans-v1",
      messages: [{ role: "user", content: "Where does the user live?" }],
    });

    expect(calls).toBe(2);
    expect(res.text).toBe("Austin");
    expect(res.tokensIn).toBe(1000);
    expect(res.tokensOut).toBe(50);
    expect(res.apiTokensConsumed).toBe(1050);
    // 1000/1e6 * $1 + 50/1e6 * $4 = 0.001 + 0.0002 = 0.0012
    expect(res.costUsd).toBeCloseTo(0.0012, 8);
  });
});
