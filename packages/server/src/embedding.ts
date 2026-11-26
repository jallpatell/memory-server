import { createHash } from "node:crypto";
import type { Config } from "./config.js";

export interface EmbedOptions {
  /** Asymmetric models embed queries and documents differently (see the *_PREFIX settings). */
  kind: "document" | "query";
  signal?: AbortSignal;
}

export interface Embedder {
  /** Stored next to every vector. Vectors from different models live in different spaces and must never be compared. */
  readonly model: string;
  readonly dim: number;
  /** Returns one L2-normalised vector per input, in order. */
  embed(texts: string[], opts: EmbedOptions): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

/** True for errors that retrying can never fix (bad input, bad config). */
export function isPermanent(err: unknown): boolean {
  return err instanceof EmbeddingError && !err.retryable;
}

function normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm === 0 ? v : v.map((x) => x / norm);
}

export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

// ---------------------------------------------------------------------------------------

export interface OpenAIEmbedderOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  dim: number;
  sendDimensions: boolean;
  queryPrefix: string;
  documentPrefix: string;
  batchSize: number;
  timeoutMs: number;
}

/**
 * Talks to any OpenAI-compatible `POST {baseUrl}/embeddings`:
 * OpenAI, Ollama (/v1), vLLM, Hugging Face TEI, LiteLLM, many hosted providers.
 */
export class OpenAICompatibleEmbedder implements Embedder {
  readonly model: string;
  readonly dim: number;
  private readonly o: OpenAIEmbedderOptions;

  constructor(options: OpenAIEmbedderOptions) {
    this.o = { ...options, baseUrl: options.baseUrl.replace(/\/+$/, "") };
    this.model = options.model;
    this.dim = options.dim;
  }

  async embed(texts: string[], { kind, signal }: EmbedOptions): Promise<number[][]> {
    const prefix = kind === "query" ? this.o.queryPrefix : this.o.documentPrefix;
    const inputs = texts.map((t) => prefix + t);
    const out: number[][] = [];
    for (let i = 0; i < inputs.length; i += this.o.batchSize) {
      out.push(...(await this.requestBatch(inputs.slice(i, i + this.o.batchSize), signal)));
    }
    return out;
  }

  private async requestBatch(input: string[], signal?: AbortSignal): Promise<number[][]> {
    const timeout = AbortSignal.timeout(this.o.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.o.baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.o.apiKey ? { authorization: `Bearer ${this.o.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.o.model,
          input,
          encoding_format: "float",
          ...(this.o.sendDimensions ? { dimensions: this.o.dim } : {}),
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      // Network failure or timeout: transient by nature. Never echo headers (they hold the key).
      throw new EmbeddingError(`embedding request failed: ${(err as Error).message}`, true);
    }

    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      throw new EmbeddingError(`embedding API returned ${res.status}: ${body}`, retryable, res.status);
    }

    const json = (await res.json().catch(() => null)) as { data?: Array<{ index?: number; embedding?: unknown }> } | null;
    const data = json?.data;
    if (!Array.isArray(data) || data.length !== input.length) {
      throw new EmbeddingError(`embedding API returned ${data?.length ?? 0} vectors for ${input.length} inputs`, true);
    }
    const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((d) => {
      const v = d.embedding;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw new EmbeddingError("embedding API returned a non-numeric vector", true);
      }
      if (v.length !== this.dim) {
        throw new EmbeddingError(
          `model "${this.model}" returned ${v.length} dimensions but EMBEDDING_DIM=${this.dim}` +
            (this.o.sendDimensions ? "" : " (set EMBEDDING_SEND_DIMENSIONS=true if the model supports shortening)"),
          false,
        );
      }
      return normalize(v as number[]);
    });
  }
}

// ---------------------------------------------------------------------------------------

/**
 * Deterministic feature hashing. Offline and free, which makes it ideal for tests and demos,
 * but it only captures word overlap: it is NOT a semantic model. Never use it in production.
 */
export class HashEmbedder implements Embedder {
  readonly model = "hash-v1";
  constructor(readonly dim: number) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.one(t));
  }

  private one(text: string): number[] {
    const v = new Array<number>(this.dim).fill(0);
    for (const term of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const h = createHash("sha256").update(term).digest();
      const bucket = h.readUInt32BE(0) % this.dim;
      v[bucket] = (v[bucket] ?? 0) + (h[4]! & 1 ? 1 : -1);
    }
    return normalize(v);
  }
}

// ---------------------------------------------------------------------------------------

/** Small LRU for query embeddings: agents repeat queries, and embedding calls cost latency and money. */
export class QueryCachingEmbedder implements Embedder {
  private readonly cache = new Map<string, number[]>();
  constructor(
    private readonly inner: Embedder,
    private readonly max = 500,
  ) {}
  get model() {
    return this.inner.model;
  }
  get dim() {
    return this.inner.dim;
  }
  async embed(texts: string[], opts: EmbedOptions): Promise<number[][]> {
    if (opts.kind !== "query" || texts.length !== 1) return this.inner.embed(texts, opts);
    const text = texts[0]!;
    const hit = this.cache.get(text);
    if (hit) {
      this.cache.delete(text);
      this.cache.set(text, hit); // refresh recency
      return [hit];
    }
    const [vec] = await this.inner.embed(texts, opts);
    if (!vec) throw new EmbeddingError("embedder returned no vector", true);
    this.cache.set(text, vec);
    if (this.cache.size > this.max) this.cache.delete(this.cache.keys().next().value as string);
    return [vec];
  }
}

export function createEmbedder(config: Config): Embedder {
  if (config.EMBEDDING_PROVIDER === "hash") return new HashEmbedder(config.EMBEDDING_DIM);
  return new QueryCachingEmbedder(
    new OpenAICompatibleEmbedder({
      baseUrl: config.EMBEDDING_BASE_URL,
      apiKey: config.EMBEDDING_API_KEY,
      model: config.EMBEDDING_MODEL,
      dim: config.EMBEDDING_DIM,
      sendDimensions: config.EMBEDDING_SEND_DIMENSIONS,
      queryPrefix: config.EMBEDDING_QUERY_PREFIX,
      documentPrefix: config.EMBEDDING_DOCUMENT_PREFIX,
      batchSize: config.EMBEDDING_BATCH_SIZE,
      timeoutMs: config.EMBEDDING_TIMEOUT_MS,
    }),
  );
}
