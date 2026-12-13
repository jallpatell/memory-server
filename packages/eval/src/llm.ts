import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { computeLlmCostUsd, estimateTokens } from "./stats.js";
import { stableStringify } from "./protocol.js";
import type { LlmRequest, LlmResponse, ModelPricing } from "./types.js";

export interface EvalLlmClient {
  readonly model: string;
  readonly callCount: number;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export interface CacheEntry {
  key: string;
  model: string;
  promptVersion: string;
  text: string;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
}

/**
 * Deterministic SHA-256 content-addressed response cache.
 * Replays return `cached: true`, `apiTokensConsumed: 0`, and `costUsd: 0` with zero provider calls.
 */
export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(private readonly filePath?: string) {
    if (filePath && existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as CacheEntry;
          if (parsed.key) this.entries.set(parsed.key, parsed);
        } catch {
          // Ignore partial trailing line from an interrupted write.
        }
      }
    }
  }

  static computeKey(req: LlmRequest): string {
    const payload = stableStringify({
      model: req.model,
      temperature: req.temperature,
      maxTokens: req.maxTokens ?? null,
      responseFormat: req.responseFormat ?? "text",
      promptVersion: req.promptVersion,
      messages: req.messages,
    });
    return createHash("sha256").update(payload).digest("hex");
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CacheEntry | undefined {
    return this.entries.get(key);
  }

  set(entry: CacheEntry): void {
    this.entries.set(entry.key, entry);
    if (this.filePath) {
      this.flush();
    }
  }

  flush(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lines = [...this.entries.values()].map((e) => JSON.stringify(e)).join("\n");
    writeFileSync(this.filePath, lines ? `${lines}\n` : "", "utf8");
  }
}

export class CachedLlmClient implements EvalLlmClient {
  private hits = 0;

  constructor(
    private readonly inner: EvalLlmClient,
    private readonly cache: ResponseCache,
  ) {}

  get model(): string {
    return this.inner.model;
  }

  get callCount(): number {
    return this.inner.callCount;
  }

  get cacheHits(): number {
    return this.hits;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const key = ResponseCache.computeKey(req);
    const hit = this.cache.get(key);
    if (hit) {
      this.hits++;
      return {
        text: hit.text,
        model: hit.model,
        tokensIn: hit.tokensIn,
        tokensOut: hit.tokensOut,
        apiTokensConsumed: 0,
        cached: true,
        latencyMs: 0,
        costUsd: 0,
      };
    }

    const res = await this.inner.complete(req);
    this.cache.set({
      key,
      model: res.model,
      promptVersion: req.promptVersion,
      text: res.text,
      tokensIn: res.tokensIn,
      tokensOut: res.tokensOut,
      createdAt: new Date().toISOString(),
    });
    return res;
  }
}

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  pricing: ModelPricing;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

export class OpenAICompatibleLlmClient implements EvalLlmClient {
  readonly model: string;
  private calls = 0;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly pricing: ModelPricing;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatibleOptions) {
    this.model = opts.model;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.pricing = opts.pricing;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => fetch(...args));
  }

  get callCount(): number {
    return this.calls;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    let attempt = 0;
    for (;;) {
      attempt++;
      const t0 = performance.now();
      this.calls++;
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: req.model || this.model,
            messages: req.messages,
            temperature: req.temperature,
            ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
            ...(req.responseFormat === "json" ? { response_format: { type: "json_object" } } : {}),
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
          const bodyText = (await res.text().catch(() => "")).slice(0, 300);
          if (retryable && attempt <= this.maxRetries) {
            const retryAfterSec = Number(res.headers.get("retry-after") ?? "0");
            const delayMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? retryAfterSec * 1000
                : Math.min(8_000, 250 * 2 ** (attempt - 1));
            await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }
          throw new Error(`LLM API returned ${res.status}: ${bodyText}`);
        }

        const json = (await res.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string | null } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const text = json.choices?.[0]?.message?.content ?? "";
        const tokensIn =
          json.usage?.prompt_tokens ??
          req.messages.reduce((s, m) => s + estimateTokens(m.content), 0);
        const tokensOut = json.usage?.completion_tokens ?? estimateTokens(text);
        const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
        const costUsd = computeLlmCostUsd(tokensIn, tokensOut, this.pricing);
        return {
          text,
          model: json.model ?? (req.model || this.model),
          tokensIn,
          tokensOut,
          apiTokensConsumed: tokensIn + tokensOut,
          cached: false,
          latencyMs,
          costUsd,
        };
      } catch (err) {
        if (attempt <= this.maxRetries && err instanceof Error && /abort|network|fetch/i.test(err.message)) {
          await new Promise((r) => setTimeout(r, Math.min(5_000, 200 * 2 ** (attempt - 1))));
          continue;
        }
        throw err;
      }
    }
  }
}

// ---------------------------------------------------------------------------------------
// Deterministic Offline Fake LLM (Answerer, Category Judge, Fact Extractor)
// ---------------------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
  "do", "does", "did", "will", "would", "could", "should", "may", "might", "can", "to", "of",
  "in", "for", "on", "with", "at", "by", "from", "as", "into", "about", "what", "when", "where",
  "who", "which", "whom", "whose", "why", "how", "i", "my", "me", "we", "our", "you", "your",
  "he", "she", "it", "they", "their", "this", "that", "these", "those", "and", "or", "but",
  "if", "then", "than", "so", "not", "no", "yes", "currently", "now", "previously", "before",
  "user", "assistant", "did", "tell", "say", "said", "does", "prefer", "favorite",
]);

export function tokenizeKeywords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t),
  );
}

/**
 * Deterministic offline Fake LLM client for CI runs (zero network, zero cost).
 * Operates strictly on prompt content:
 * - In judge mode (tagged `EVAL_TASK:JUDGE`), evaluates answer correctness using category rules.
 * - In extractor mode (tagged `EVAL_TASK:EXTRACT`), extracts atomic facts + supersession links.
 * - In answerer mode, answers strictly from the provided context lines (never from gold answers).
 */
export class DeterministicFakeLlmClient implements EvalLlmClient {
  private calls = 0;

  constructor(
    readonly model = "fake-deterministic-v1",
    private readonly pricing: ModelPricing = {
      inputCostPer1MUsd: 0,
      outputCostPer1MUsd: 0,
      embedCostPer1MUsd: 0,
    },
  ) {}

  get callCount(): number {
    return this.calls;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const t0 = performance.now();
    this.calls++;
    const fullPrompt = req.messages.map((m) => m.content).join("\n");
    const tokensIn = req.messages.reduce((s, m) => s + estimateTokens(m.content), 0);

    let text: string;
    if (fullPrompt.includes("EVAL_TASK:JUDGE")) {
      text = this.runJudge(fullPrompt);
    } else if (fullPrompt.includes("EVAL_TASK:EXTRACT")) {
      text = this.runExtractor(fullPrompt);
    } else {
      text = this.runAnswerer(fullPrompt);
    }

    const tokensOut = estimateTokens(text);
    const latencyMs = Math.max(0.05, Math.round((performance.now() - t0) * 100) / 100);
    return {
      text,
      model: req.model || this.model,
      tokensIn,
      tokensOut,
      apiTokensConsumed: tokensIn + tokensOut,
      cached: false,
      latencyMs,
      costUsd: computeLlmCostUsd(tokensIn, tokensOut, this.pricing),
    };
  }

  private runAnswerer(prompt: string): string {
    const questionMatch = prompt.match(/QUESTION:\s*([\s\S]*?)(?:\nQUESTION_DATE:|\nINSTRUCTIONS:|$)/);
    const question = (questionMatch?.[1] ?? prompt).trim();
    const contextMatch = prompt.match(/CONTEXT_START\n([\s\S]*?)\nCONTEXT_END/);
    const context = (contextMatch?.[1] ?? "").trim();

    if (!context || context === "(none)" || context.includes("[ABSTAINED]")) {
      return "I don't have enough information in memory to answer that question.";
    }

    const expandStems = (tokens: string[]): Set<string> => {
      const out = new Set<string>();
      for (const t of tokens) {
        out.add(t);
        if (t.length > 4 && t.endsWith("ies")) out.add(t.slice(0, -3) + "y");
        if (t.length > 4 && t.endsWith("es")) out.add(t.slice(0, -2));
        if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) out.add(t.slice(0, -1));
        if (t.length > 4 && t.endsWith("ed")) {
          out.add(t.slice(0, -2));
          out.add(t.slice(0, -1));
        }
        if (t.length > 5 && t.endsWith("ing")) out.add(t.slice(0, -3));
      }
      return out;
    };

    const qTerms = expandStems(tokenizeKeywords(question));
    const lines = context
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0 || qTerms.size === 0) {
      return "I don't have enough information in memory to answer that question.";
    }

    const asksHistorical = /\b(previously|before|used to|earlier|in 202[0-5]|originally|first|old)\b/i.test(question);
    const asksCurrent = /\b(currently|now|today|latest|present|still)\b/i.test(question);

    interface ScoredLine {
      line: string;
      overlap: number;
      recencyMs: number;
      score: number;
    }

    const scored: ScoredLine[] = lines.map((line, idx) => {
      const cleanLine = line.replace(/^\[[^\]]+\]\s*/, "");
      const lTerms = expandStems(tokenizeKeywords(cleanLine));
      let overlap = 0;
      for (const t of qTerms) {
        if (lTerms.has(t)) overlap++;
      }
      const dateMatch = line.match(/(\d{4}-\d{2}-\d{2})/);
      const recencyMs = dateMatch ? Date.parse(dateMatch[1]!) : idx * 86_400_000;
      const ratio = overlap / Math.max(1, qTerms.size);
      // Slight recency preference for current-state questions; slight earlier preference for historical
      const orderBoost = asksHistorical ? -idx * 0.01 : asksCurrent ? idx * 0.02 : idx * 0.005;
      return { line: cleanLine, overlap, recencyMs, score: ratio + orderBoost };
    });

    scored.sort((a, b) => {
      if (b.overlap !== a.overlap && Math.abs(b.overlap - a.overlap) >= 2) {
        return b.overlap - a.overlap;
      }
      if (asksCurrent && b.recencyMs !== a.recencyMs && b.overlap > 0 && a.overlap > 0) {
        return b.recencyMs - a.recencyMs;
      }
      return b.score - a.score;
    });

    const best = scored[0];
    if (!best || best.overlap === 0 || (qTerms.size >= 3 && best.overlap < 2 && best.overlap / qTerms.size < 0.35)) {
      return "I don't have enough information in memory to answer that question.";
    }

    // For multi-fact / cascade questions, combine top 2 high-overlap lines if both strongly match
    const topLines = scored
      .filter((s) => s.overlap >= Math.max(1, best.overlap - 1) && s.overlap / qTerms.size >= 0.3)
      .slice(0, asksCurrent ? 1 : 2)
      .map((s) => s.line);

    return topLines.join(" ");
  }

  private runJudge(prompt: string): string {
    const category = (prompt.match(/CATEGORY:\s*(.+)/)?.[1] ?? "general").trim();
    const gold = (prompt.match(/GOLD_ANSWER:\s*([\s\S]*?)\nACCEPTED_ANSWERS:/)?.[1] ?? "").trim();
    const acceptedRaw = (prompt.match(/ACCEPTED_ANSWERS:\s*([\s\S]*?)\nMODEL_ANSWER:/)?.[1] ?? "[]").trim();
    const predicted = (prompt.match(/MODEL_ANSWER:\s*([\s\S]*?)\nIS_ABSTENTION:/)?.[1] ?? "").trim();
    const isAbstention = (prompt.match(/IS_ABSTENTION:\s*(true|false)/)?.[1] ?? "false") === "true";

    let accepted: string[] = [];
    try {
      const parsed = JSON.parse(acceptedRaw);
      if (Array.isArray(parsed)) accepted = parsed.map(String);
    } catch {
      accepted = [];
    }

    const abstained = /\b(don't have enough information|do not have enough information|not mentioned|no information|cannot answer|unknown|unanswerable|nothing relevant|abstain)\b/i.test(
      predicted,
    );

    if (isAbstention) {
      return JSON.stringify({
        correct: abstained,
        score: abstained ? 1 : 0,
        reason: abstained
          ? "Correctly abstained when information is absent or unanswerable."
          : "Failed to abstain; produced an unsupported answer.",
      });
    }

    if (abstained || !predicted) {
      return JSON.stringify({
        correct: false,
        score: 0,
        reason: `Model abstained or returned empty answer for non-abstention (${category}) question.`,
      });
    }

    const candidates = [gold, ...accepted].filter(Boolean);
    const predLower = predicted.toLowerCase();

    for (const ref of candidates) {
      const refLower = ref.toLowerCase().trim();
      if (!refLower) continue;
      if (predLower.includes(refLower)) {
        return JSON.stringify({
          correct: true,
          score: 1,
          reason: `Matched reference answer for ${category}.`,
        });
      }
      const refTokens = tokenizeKeywords(ref);
      const predTokens = new Set(tokenizeKeywords(predicted));
      if (refTokens.length > 0) {
        const matched = refTokens.filter((t) => predTokens.has(t)).length;
        const recall = matched / refTokens.length;
        // Strict threshold for knowledge-update / temporal-reasoning so partial/stale hits do not pass falsely
        const threshold =
          category === "knowledge-update" || category === "temporal-reasoning" ? 0.8 : 0.7;
        if (recall >= threshold) {
          return JSON.stringify({
            correct: true,
            score: 1,
            reason: `Token recall ${Math.round(recall * 100)}% against reference for ${category}.`,
          });
        }
      }
    }

    return JSON.stringify({
      correct: false,
      score: 0,
      reason: `Prediction did not match gold answer "${gold}" for ${category}.`,
    });
  }

  private runExtractor(prompt: string): string {
    const jsonMatch = prompt.match(/INPUT_JSON:\s*([\s\S]*)$/);
    const payload = JSON.parse(jsonMatch?.[1] ?? "{}") as {
      messages?: Array<{ messageId: string; role: string; content: string; timestamp: string }>;
      existingMemories?: Array<{ key: string; text: string; validFrom?: string }>;
    };
    const messages = payload.messages ?? [];
    const existing = payload.existingMemories ?? [];
    const facts: Array<{
      text: string;
      speaker: string;
      category: string;
      validFrom?: string;
      sourceMessageId: string;
      supersedesKey?: string;
    }> = [];
    const seenTexts = new Set<string>();

    for (const msg of messages) {
      const sentences = msg.content
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const sentence of sentences) {
        // Skip purely conversational filler
        if (/^(hi|hello|thanks|thank you|ok|okay|sure|got it)[!.]*$/i.test(sentence)) continue;
        if (sentence.endsWith("?")) continue;

        const norm = sentence.toLowerCase().replace(/[^a-z0-9\s]/g, "").trim();
        if (!norm || seenTexts.has(norm)) continue;
        seenTexts.add(norm);

        const category = /\b(prefer|favorite|like|love|hate|allergic|vegetarian|vegan)\b/i.test(sentence)
          ? "preference"
          : /\b(moved|switched|changed|now|upgraded|promoted|left|joined)\b/i.test(sentence)
            ? "update"
            : "fact";

        let supersedesKey: string | undefined;
        if (category === "update" || /\b(moved to|switched to|now work|new role|changed)\b/i.test(sentence)) {
          const sTerms = new Set(tokenizeKeywords(sentence));
          const slotMatches = (a: string, b: string): boolean => {
            const loc = /\b(live|lives|lived|moved|relocated|city|seattle|austin|boston|denver)\b/i;
            const db = /\b(database|postgres|postgresql|mysql|sqlite|mongo)\b/i;
            const cloud = /\b(aws|gcp|google cloud|azure|cluster|cloud)\b/i;
            return (loc.test(a) && loc.test(b)) || (db.test(a) && db.test(b)) || (cloud.test(a) && cloud.test(b));
          };
          for (const ex of existing) {
            const exTerms = tokenizeKeywords(ex.text);
            const overlap = exTerms.filter((t) => sTerms.has(t)).length;
            if (overlap >= 1 || slotMatches(sentence, ex.text)) {
              supersedesKey = ex.key;
              break;
            }
          }
        }

        facts.push({
          text: sentence,
          speaker: msg.role,
          category,
          validFrom: msg.timestamp,
          sourceMessageId: msg.messageId,
          ...(supersedesKey ? { supersedesKey } : {}),
        });
      }
    }

    return JSON.stringify({ facts });
  }
}
