import { z } from "zod";

export const EXTRACTION_PROMPT_VERSION = "extract-v1.0.0";

export interface LlmUsage {
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  costUsdMicros: number;
  latencyMs: number;
  model: string;
  promptVersion: string;
}

export interface LlmJsonRequest<T> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  temperature?: number;
  maxTokens?: number;
  promptVersion?: string;
  signal?: AbortSignal;
}

export interface LlmJsonResponse<T> {
  data: T;
  rawText: string;
  usage: LlmUsage;
}

export interface LlmProvider {
  readonly provider: string;
  readonly model: string;
  completeJson<T>(req: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly retryAfterMs?: number,
    readonly rawText?: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export class LlmSchemaError extends LlmError {
  constructor(message: string, rawText: string) {
    super(message, false, undefined, undefined, rawText);
    this.name = "LlmSchemaError";
  }
}

export function isPermanentLlmError(err: unknown): boolean {
  return err instanceof LlmError && !err.retryable;
}

export interface ModelPricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}

const DEFAULT_MODEL_PRICING: Array<{ prefix: string; pricing: ModelPricing }> = [
  { prefix: "gpt-4o-mini", pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 } },
  { prefix: "gpt-4o", pricing: { inputUsdPerMillion: 2.5, outputUsdPerMillion: 10.0 } },
  { prefix: "gpt-4.1-mini", pricing: { inputUsdPerMillion: 0.4, outputUsdPerMillion: 1.6 } },
  { prefix: "gpt-4.1", pricing: { inputUsdPerMillion: 2.0, outputUsdPerMillion: 8.0 } },
  { prefix: "claude-3-5-haiku", pricing: { inputUsdPerMillion: 0.8, outputUsdPerMillion: 4.0 } },
  { prefix: "claude-3-5-sonnet", pricing: { inputUsdPerMillion: 3.0, outputUsdPerMillion: 15.0 } },
];

export function estimateCostUsdMicros(model: string, tokensIn: number, tokensOut: number, override?: ModelPricing): number {
  const pricing =
    override ??
    DEFAULT_MODEL_PRICING.find((p) => model.toLowerCase().startsWith(p.prefix))?.pricing ?? {
      inputUsdPerMillion: 0.5,
      outputUsdPerMillion: 1.5,
    };
  const usd = (tokensIn * pricing.inputUsdPerMillion + tokensOut * pricing.outputUsdPerMillion) / 1_000_000;
  return Math.round(usd * 1_000_000);
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const ts = Date.parse(trimmed);
  if (!Number.isNaN(ts)) {
    return Math.max(0, ts - Date.now());
  }
  return undefined;
}

export function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface OpenAILlmOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  useResponseFormat?: boolean;
  pricing?: ModelPricing;
  fetchImpl?: typeof fetch;
}

/**
 * Talks to any OpenAI-compatible `POST {baseUrl}/chat/completions` endpoint:
 * OpenAI, LiteLLM, vLLM, Ollama, etc.
 */
export class OpenAICompatibleLlmProvider implements LlmProvider {
  readonly provider = "openai-compatible";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly useResponseFormat: boolean;
  private readonly pricing?: ModelPricing;
  private readonly fetchFn: typeof fetch;

  constructor(opts: OpenAILlmOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.baseRetryDelayMs = opts.baseRetryDelayMs ?? 250;
    this.useResponseFormat = opts.useResponseFormat ?? true;
    this.pricing = opts.pricing;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  async completeJson<T>(req: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>> {
    const promptVersion = req.promptVersion ?? EXTRACTION_PROMPT_VERSION;
    const started = Date.now();
    let lastErr: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await this.singleRequest(req, promptVersion, started);
        return result;
      } catch (err) {
        lastErr = err;
        if (!(err instanceof LlmError) || !err.retryable || attempt === this.maxRetries) {
          throw err;
        }
        const backoff = err.retryAfterMs ?? Math.min(30_000, this.baseRetryDelayMs * 2 ** attempt);
        const jitter = err.retryAfterMs ? 0 : Math.round(backoff * (Math.random() * 0.25));
        await sleep(backoff + jitter, req.signal);
      }
    }
    throw lastErr;
  }

  private async singleRequest<T>(
    req: LlmJsonRequest<T>,
    promptVersion: string,
    startedAt: number,
  ): Promise<LlmJsonResponse<T>> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          temperature: req.temperature ?? 0,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
          ...(this.useResponseFormat ? { response_format: { type: "json_object" } } : {}),
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
        }),
        signal,
      });
    } catch (err) {
      throw new LlmError(`LLM request failed: ${(err as Error).message}`, true);
    }

    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined;
      throw new LlmError(`LLM API returned ${res.status}: ${body}`, retryable, res.status, retryAfterMs);
    }

    const payload = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    } | null;

    const rawContent = payload?.choices?.[0]?.message?.content;
    if (typeof rawContent !== "string") {
      throw new LlmError("LLM API returned empty or non-text completion", true);
    }

    const cleaned = stripJsonCodeFence(rawContent);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch (err) {
      throw new LlmSchemaError(`LLM returned invalid JSON: ${(err as Error).message}`, rawContent);
    }

    const validated = req.schema.safeParse(parsedJson);
    if (!validated.success) {
      const msg = validated.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
      throw new LlmSchemaError(`LLM JSON failed schema validation: ${msg}`, rawContent);
    }

    const tokensIn = payload?.usage?.prompt_tokens ?? Math.ceil((req.system.length + req.prompt.length) / 4);
    const tokensOut = payload?.usage?.completion_tokens ?? Math.ceil(rawContent.length / 4);
    const totalTokens = payload?.usage?.total_tokens ?? tokensIn + tokensOut;

    return {
      data: validated.data,
      rawText: rawContent,
      usage: {
        tokensIn,
        tokensOut,
        totalTokens,
        costUsdMicros: estimateCostUsdMicros(this.model, tokensIn, tokensOut, this.pricing),
        latencyMs: Date.now() - startedAt,
        model: this.model,
        promptVersion,
      },
    };
  }
}

// ---------------------------------------------------------------------------------------
// Deterministic offline provider for CI & unit tests
// ---------------------------------------------------------------------------------------

export interface FakeLlmScriptedReply {
  rawText: string;
}

export interface FakeLlmOptions {
  model?: string;
  /** Optional scripted raw JSON responses consumed in order before falling back to deterministic extraction. */
  scriptedResponses?: Array<string | Error>;
  /** Custom responder hook for specialized tests. */
  responder?: (req: { system: string; prompt: string; callIndex: number }) => string;
}

interface ParsedPromptMessage {
  messageId: string;
  role: string;
  timestamp: string;
  content: string;
}

interface ParsedExistingMemory {
  id: string;
  key: string;
  text: string;
}

interface FakeExtractedFact {
  fact: string;
  speaker: "user" | "assistant" | "system" | "tool";
  category: string;
  confidence: number;
  sourceMessageId: string;
  evidenceSpan: string;
  validFromExpression: string | null;
  validToExpression: string | null;
  supersedesMemoryId: string | null;
}

const TEMPORAL_CUE_RE =
  /\b(last\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month|year)|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month|year)|this\s+(?:week|month|year)|yesterday|tomorrow|today|\d+\s+(?:day|days|week|weeks|month|months|year|years)\s+ago|in\s+\d+\s+(?:day|days|week|weeks|month|months|year|years)|(?:since|in|from|during)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+(?:19|20)\d{2}|(?:since|in|from|during)\s+(?:19|20)\d{2}|\d{4}-\d{2}-\d{2})\b/i;

function splitSentences(text: string): string[] {
  const rawSentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const clauses: string[] = [];
  for (const sentence of rawSentences) {
    const parts = sentence
      .split(/,?\s+\band\s+(?=(?:i\s|i'm\s|my\s|we\s|the\s|your\s))/i)
      .map((p) => p.trim())
      .filter(Boolean);
    clauses.push(...parts);
  }
  return clauses;
}

function isChitchatOrQuestion(sentence: string): boolean {
  const s = sentence.trim();
  if (!s || s.endsWith("?")) return true;
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|sure|got it|sounds good|bye|goodbye|how are you|good morning|good evening)[!.\s]*$/i.test(s)) {
    return true;
  }
  if (/^(can you|could you|would you|please|help me|tell me|what is|where is|when is|how do|do you know)\b/i.test(s)) {
    return true;
  }
  return false;
}

function classifyFact(sentence: string, role: string): { category: string; factText: string; subjectHint?: string } | null {
  const s = sentence.trim().replace(/[.!]+$/, "");
  if (isChitchatOrQuestion(sentence)) return null;

  // Residence / location
  if (/\b(?:live|living|moved|relocated|based)\s+(?:in|to)\b/i.test(s)) {
    return { category: "location", factText: s, subjectHint: "location" };
  }
  // Work / employer / role
  if (/\b(?:work|working|joined|promoted|started\s+at|role\s+is|title\s+is|employed\s+at|work\s+at|work\s+for)\b/i.test(s)) {
    return { category: "work", factText: s, subjectHint: "work" };
  }
  // Allergy / medical / dietary
  if (/\b(?:allergic\s+to|allergy\s+to|vegetarian|vegan|lactose\s+intolerant|celiac|diagnosed\s+with|takes?\s+medication)\b/i.test(s)) {
    return { category: "health", factText: s, subjectHint: "health" };
  }
  // Preferences (likes, prefers, favorite, hates, dislikes)
  if (/\b(?:prefer|prefers|favorite|favourite|love|loves|like|likes|enjoy|enjoys|hate|hates|dislike|dislikes|use|uses|switched\s+to)\b/i.test(s)) {
    return { category: "preference", factText: s, subjectHint: "preference" };
  }
  // Relationships / family / pets
  if (/\b(?:wife|husband|partner|spouse|daughter|son|child|children|kids|brother|sister|dog|cat|pet|named)\b/i.test(s)) {
    return { category: "relationship", factText: s, subjectHint: "relationship" };
  }
  // Projects / goals / plans / schedule
  if (/\b(?:building|working\s+on|launching|project|deadline|flight|meeting|appointment|scheduled|plan\s+to|planning\s+to|birthday)\b/i.test(s)) {
    return { category: "event", factText: s, subjectHint: "event" };
  }
  // Identity / bio ("My name is...", "I am a ...")
  if (/^(?:i\s+am|i'm|my\s+name\s+is|we\s+are|our\s+team|the\s+deadline|your\s+account|i\s+recommend|we\s+assigned|your\s+ticket|the\s+server)\b/i.test(s)) {
    return { category: role === "assistant" ? "assistant_statement" : "profile", factText: s, subjectHint: "profile" };
  }
  // Assistant declarative commitments / facts with concrete entities/numbers
  if (role === "assistant" && /\b(?:ticket|order|account|scheduled|assigned|confirmed|created|port|endpoint|limit|version|deadline)\b/i.test(s)) {
    return { category: "assistant_statement", factText: s, subjectHint: "assistant" };
  }
  // Possessive facts ("I have ...", "My ... is ...")
  if (/\b(?:i\s+have|i\s+own|my\s+[a-z]+\s+is)\b/i.test(s)) {
    return { category: "profile", factText: s, subjectHint: "profile" };
  }
  return null;
}

function findSupersededMemoryId(
  factText: string,
  category: string,
  existing: ParsedExistingMemory[],
): string | null {
  const lower = factText.toLowerCase();
  const isLocationUpdate =
    category === "location" && /\b(?:moved\s+to|relocated\s+to|now\s+live\s+in|live\s+in|based\s+in)\b/i.test(lower);
  const isWorkUpdate =
    category === "work" && /\b(?:joined|moved\s+to|switched\s+to|started\s+at|now\s+work|work\s+at|work\s+for)\b/i.test(lower);
  const isPreferenceUpdate =
    category === "preference" && /\b(?:switched\s+to|prefer|now\s+use|no\s+longer)\b/i.test(lower);

  for (const mem of existing) {
    const mLower = mem.text.toLowerCase();
    if (isLocationUpdate && /\b(?:live|living|moved|relocated|based)\s+(?:in|to)\b/i.test(mLower)) {
      if (mLower !== lower) return mem.id;
    }
    if (isWorkUpdate && /\b(?:work|working|joined|employed|started\s+at|role)\b/i.test(mLower)) {
      if (mLower !== lower) return mem.id;
    }
    if (isPreferenceUpdate && /\b(?:prefer|use|uses|favorite|favourite|switched)\b/i.test(mLower)) {
      if (mLower !== lower) return mem.id;
    }
  }
  return null;
}

function parsePromptSections(prompt: string): {
  messages: ParsedPromptMessage[];
  existingMemories: ParsedExistingMemory[];
} {
  const messages: ParsedPromptMessage[] = [];
  const existingMemories: ParsedExistingMemory[] = [];

  const msgMarker = "MESSAGES:\n";
  const memMarker = "EXISTING_MEMORIES:\n";
  const msgIdx = prompt.indexOf(msgMarker);
  const memIdx = prompt.indexOf(memMarker);

  const memSection = memIdx >= 0 ? prompt.slice(memIdx + memMarker.length, msgIdx > memIdx ? msgIdx : undefined) : "";
  const msgSection = msgIdx >= 0 ? prompt.slice(msgIdx + msgMarker.length) : prompt;

  for (const line of memSection.split("\n")) {
    const m = /^-\s+\[id=([^\]]+)\](?:\s+\[key=[^\]]+\])?\s+(.+)$/.exec(line.trim());
    if (m) {
      existingMemories.push({ id: m[1]!, key: m[1]!, text: m[2]!.trim() });
    }
  }

  const msgBlocks = msgSection.split(/\n(?=-\s+\[messageId=)/);
  for (const block of msgBlocks) {
    const m = /^-\s+\[messageId=([^\]]+)\]\s+\[role=([^\]]+)\]\s+\[timestamp=([^\]]+)\]\s*([\s\S]*)$/.exec(block.trim());
    if (m) {
      messages.push({
        messageId: m[1]!,
        role: m[2]!,
        timestamp: m[3]!,
        content: m[4]!.trim(),
      });
    }
  }

  return { messages, existingMemories };
}

/**
 * Deterministic rule-based LLM provider for offline CI and unit tests.
 * Supports scripted JSON/error injection as well as rule-based fact extraction.
 */
export class FakeLlmProvider implements LlmProvider {
  readonly provider = "fake";
  readonly model: string;
  private callIndex = 0;
  private readonly scripted: Array<string | Error>;
  private readonly responder?: FakeLlmOptions["responder"];

  constructor(opts: FakeLlmOptions = {}) {
    this.model = opts.model ?? "fake-extractor-v1";
    this.scripted = [...(opts.scriptedResponses ?? [])];
    this.responder = opts.responder;
  }

  async completeJson<T>(req: LlmJsonRequest<T>): Promise<LlmJsonResponse<T>> {
    const started = Date.now();
    const idx = this.callIndex++;
    const promptVersion = req.promptVersion ?? EXTRACTION_PROMPT_VERSION;

    let rawText: string;
    if (this.scripted.length > 0) {
      const next = this.scripted.shift()!;
      if (next instanceof Error) throw next;
      rawText = next;
    } else if (this.responder) {
      rawText = this.responder({ system: req.system, prompt: req.prompt, callIndex: idx });
    } else {
      rawText = this.extractDeterministic(req.prompt);
    }

    const cleaned = stripJsonCodeFence(rawText);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch (err) {
      throw new LlmSchemaError(`FakeLlmProvider invalid JSON: ${(err as Error).message}`, rawText);
    }

    const validated = req.schema.safeParse(parsedJson);
    if (!validated.success) {
      const msg = validated.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ");
      throw new LlmSchemaError(`FakeLlmProvider schema validation failed: ${msg}`, rawText);
    }

    const tokensIn = Math.ceil((req.system.length + req.prompt.length) / 4);
    const tokensOut = Math.ceil(rawText.length / 4);

    return {
      data: validated.data,
      rawText,
      usage: {
        tokensIn,
        tokensOut,
        totalTokens: tokensIn + tokensOut,
        costUsdMicros: 0,
        latencyMs: Date.now() - started,
        model: this.model,
        promptVersion,
      },
    };
  }

  private extractDeterministic(prompt: string): string {
    const { messages, existingMemories } = parsePromptSections(prompt);
    const facts: FakeExtractedFact[] = [];

    for (const msg of messages) {
      const speaker = (["user", "assistant", "system", "tool"].includes(msg.role) ? msg.role : "user") as
        | "user"
        | "assistant"
        | "system"
        | "tool";
      const sentences = splitSentences(msg.content);

      for (const sentence of sentences) {
        const classified = classifyFact(sentence, speaker);
        if (!classified) continue;

        const temporalMatch = TEMPORAL_CUE_RE.exec(sentence);
        const supersedesMemoryId = findSupersededMemoryId(classified.factText, classified.category, existingMemories);
        const speakerLabel = speaker === "assistant" ? "Assistant" : speaker === "user" ? "User" : speaker;

        let normalizedFact = classified.factText;
        if (speaker === "user" && /^i\s+/i.test(normalizedFact)) {
          normalizedFact = normalizedFact.replace(/^i\s+/i, `${speakerLabel} `);
        } else if (speaker === "user" && /^i'm\s+/i.test(normalizedFact)) {
          normalizedFact = normalizedFact.replace(/^i'm\s+/i, `${speakerLabel} is `);
        } else if (speaker === "user" && /^my\s+/i.test(normalizedFact)) {
          normalizedFact = normalizedFact.replace(/^my\s+/i, `${speakerLabel}'s `);
        }

        facts.push({
          fact: normalizedFact,
          speaker,
          category: classified.category,
          confidence: 0.92,
          sourceMessageId: msg.messageId,
          evidenceSpan: sentence,
          validFromExpression: temporalMatch ? temporalMatch[0] : null,
          validToExpression: null,
          supersedesMemoryId,
        });
      }
    }

    return JSON.stringify({ facts });
  }
}
