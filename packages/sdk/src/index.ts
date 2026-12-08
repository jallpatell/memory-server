/**
 * @memory/sdk: a small, dependency-free client for the memory server.
 *
 * Design goals
 *  - Safe retries: network errors, 408/429/5xx are retried with exponential backoff and
 *    full jitter. Writes carry an Idempotency-Key that stays the same across retries, so a
 *    retry after a lost response can never create a duplicate or double-bump a revision.
 *  - Typed errors: a stale write throws MemoryConflictError carrying the current revision.
 *  - Connection reuse comes from Node's built-in fetch (undici keep-alive); pass your own
 *    `fetch` to plug in a custom dispatcher, proxies or tracing.
 */

export interface Memory {
  namespace: string;
  key: string;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  /** false while the background job has not embedded this memory yet (keyword search still works). */
  embedded: boolean;
}

export interface PutInput {
  namespace: string;
  /** Omit to create a new memory with a server-generated id. */
  key?: string;
  text: string;
  /** Provenance: where this fact came from (a URL, "chat:2026-12-11", "policies/cache.md:12" ...). */
  source: string;
  metadata?: Record<string, unknown>;
  /**
   * Omit (or 0) to create; throws MemoryConflictError if the key already exists.
   * Pass the revision you last read to update; throws MemoryConflictError if it has moved on.
   */
  expectedRevision?: number;
  /** Expire after N seconds. `null` on an update clears an existing expiry. */
  ttlSeconds?: number | null;
  /** Reuse the same key to make your own retries safe. Generated automatically when omitted. */
  idempotencyKey?: string;
}

export interface PutResult {
  memory: Memory;
  created: boolean;
  /** true when the server recognised the Idempotency-Key and returned the earlier result. */
  replayed: boolean;
}

export interface SearchInput {
  namespace: string;
  query: string;
  /** 1..50, default 10 */
  limit?: number;
  /** 0..1. Drop vector matches whose cosine similarity is below this. */
  minSimilarity?: number;
}

export interface SearchHit {
  memory: Memory;
  /** 0..1, relative rank strength within this result set (not a probability). */
  score: number;
  /** Cosine similarity to the query, or null if this hit came only from keyword search. */
  similarity: number | null;
  matched: Array<"vector" | "keyword">;
}

export interface SearchResult {
  hits: SearchHit[];
  /** true if the embedding provider was unavailable and only keyword search ran. */
  degraded: boolean;
}

export interface Revision {
  revision: number;
  text: string;
  source: string;
  metadata: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export interface ListPage {
  items: Memory[];
  nextCursor: string | null;
}

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Per-attempt timeout. Default 10s. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 3. */
  maxRetries?: number;
  /** Base for exponential backoff. Default 200ms; capped at 5s. */
  retryBaseMs?: number;
  fetch?: typeof fetch;
}

export class MemoryApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "MemoryApiError";
  }
}

export class MemoryConflictError extends MemoryApiError {
  readonly currentRevision: number | null;
  constructor(message: string, details: Record<string, unknown> | undefined, requestId?: string) {
    super(409, "revision_conflict", message, details, requestId);
    this.name = "MemoryConflictError";
    const r = details?.["currentRevision"];
    this.currentRevision = typeof r === "number" ? r : null;
  }
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

interface RawResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export class MemoryClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ClientOptions) {
    if (!opts.apiKey) throw new Error("apiKey is required");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 200;
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args));
  }

  /** The URL to give MCP clients (Claude Code, Cursor, MCP Inspector ...). */
  get mcpUrl(): string {
    return `${this.baseUrl}/mcp`;
  }

  async put(input: PutInput, opts: { signal?: AbortSignal } = {}): Promise<PutResult> {
    const { idempotencyKey, ...body } = input;
    const res = await this.request<{ memory: Memory }>("POST", "/v1/memories", {
      body,
      headers: { "idempotency-key": idempotencyKey ?? crypto.randomUUID() },
      signal: opts.signal,
    });
    return {
      memory: res.data.memory,
      created: res.status === 201,
      replayed: res.headers.get("idempotent-replay") === "true",
    };
  }

  async get(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<Memory | null> {
    try {
      const res = await this.request<{ memory: Memory }>("GET", `/v1/memories/${enc(namespace)}/${enc(key)}`, opts);
      return res.data.memory;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return null;
      throw err;
    }
  }

  async list(namespace: string, opts: { limit?: number; after?: string; signal?: AbortSignal } = {}): Promise<ListPage> {
    const res = await this.request<ListPage>("GET", "/v1/memories", {
      query: { namespace, limit: opts.limit, after: opts.after },
      signal: opts.signal,
    });
    return res.data;
  }

  /** Iterate every memory in a namespace, page by page. */
  async *iterate(namespace: string, opts: { pageSize?: number; signal?: AbortSignal } = {}): AsyncGenerator<Memory> {
    let after: string | undefined;
    for (;;) {
      const page = await this.list(namespace, { limit: opts.pageSize, after, signal: opts.signal });
      yield* page.items;
      if (!page.nextCursor) return;
      after = page.nextCursor;
    }
  }

  async history(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<Revision[]> {
    const res = await this.request<{ revisions: Revision[] }>(
      "GET",
      `/v1/memories/${enc(namespace)}/${enc(key)}/history`,
      opts,
    );
    return res.data.revisions;
  }

  /** Returns true if something was deleted. Deletion is permanent and includes revision history. */
  async delete(namespace: string, key: string, opts: { signal?: AbortSignal } = {}): Promise<boolean> {
    try {
      await this.request("DELETE", `/v1/memories/${enc(namespace)}/${enc(key)}`, opts);
      return true;
    } catch (err) {
      if (err instanceof MemoryApiError && err.status === 404) return false;
      throw err;
    }
  }

  /** "Forget everything about this user": removes every memory (and history) in the namespace. */
  async deleteNamespace(namespace: string, opts: { signal?: AbortSignal } = {}): Promise<number> {
    const res = await this.request<{ deleted: number }>("DELETE", `/v1/namespaces/${enc(namespace)}`, opts);
    return res.data.deleted;
  }

  async search(input: SearchInput, opts: { signal?: AbortSignal } = {}): Promise<SearchResult> {
    const res = await this.request<SearchResult>("POST", "/v1/search", { body: input, signal: opts.signal });
    return res.data;
  }

  // ---- transport -----------------------------------------------------------------------

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<RawResponse<T>> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "application/json",
      "user-agent": "memory-sdk-ts/0.1",
      ...opts.headers,
    };
    let payload: string | undefined;
    if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let retryAfterMs: number | undefined;
      try {
        const res = await this.fetchImpl(url, { method, headers, body: payload, signal });
        const text = await res.text();
        const parsed = text ? safeJson(text) : undefined;
        if (res.ok) return { status: res.status, headers: res.headers, data: parsed as T };

        const err = toApiError(res, parsed);
        if (!RETRYABLE_STATUS.has(res.status)) throw err;
        lastError = err;
        retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      } catch (err) {
        if (err instanceof MemoryApiError) {
          if (!RETRYABLE_STATUS.has(err.status)) throw err;
          lastError = err;
        } else if (opts.signal?.aborted) {
          throw err; // the caller cancelled: never retry
        } else {
          lastError = err; // network error or per-attempt timeout
        }
      }
      if (attempt === this.maxRetries) break;
      await sleep(retryAfterMs ?? backoff(attempt, this.retryBaseMs), opts.signal);
    }
    throw lastError;
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toApiError(res: Response, body: unknown): MemoryApiError {
  const e = (body as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | undefined)?.error;
  const requestId = res.headers.get("x-request-id") ?? undefined;
  const message = e?.message ?? `HTTP ${res.status}`;
  if (res.status === 409 && e?.code === "revision_conflict") {
    return new MemoryConflictError(message, e.details, requestId);
  }
  return new MemoryApiError(res.status, e?.code ?? "http_error", message, e?.details, requestId);
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
  return undefined;
}

/** Exponential backoff with full jitter: random(0, min(cap, base * 2^attempt)). */
function backoff(attempt: number, base: number): number {
  return Math.random() * Math.min(5_000, base * 2 ** attempt);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
