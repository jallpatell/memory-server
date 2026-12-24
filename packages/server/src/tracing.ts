import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { ValidationError } from "./errors.js";

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACE_FLAGS_RE = /^[0-9a-f]{2}$/;
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;
const ALL_ZERO_TRACE_ID = "00000000000000000000000000000000";
const ALL_ZERO_SPAN_ID = "0000000000000000";

export interface TraceContext {
  version: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
  sampled: boolean;
  tracestate?: string;
}

export interface SpanRecord {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startedAt: number;
  endedAt?: number;
  attributes?: Record<string, string | number | boolean>;
  status: "ok" | "error";
  error?: string;
}

export const traceStorage = new AsyncLocalStorage<TraceContext>();

export function generateTraceId(): string {
  let id = randomBytes(16).toString("hex");
  if (id === ALL_ZERO_TRACE_ID) {
    id = "00000000000000000000000000000001";
  }
  return id;
}

export function generateSpanId(): string {
  let id = randomBytes(8).toString("hex");
  if (id === ALL_ZERO_SPAN_ID) {
    id = "0000000000000001";
  }
  return id;
}

/**
 * Parse a W3C Trace Context `traceparent` header:
 * `<version>-<trace-id>-<parent-id>-<trace-flags>` (e.g. `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`).
 * Returns `null` if missing or invalid.
 */
export function parseTraceparent(header: string | undefined | null): TraceContext | null {
  if (typeof header !== "string") return null;
  const trimmed = header.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;

  const [, version, traceId, spanId, traceFlags] = match;
  if (!version || !traceId || !spanId || !traceFlags) return null;
  if (version === "ff") return null;
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) return null;
  if (!TRACE_ID_RE.test(traceId) || !SPAN_ID_RE.test(spanId) || !TRACE_FLAGS_RE.test(traceFlags)) {
    return null;
  }

  const flagsByte = Number.parseInt(traceFlags, 16);
  return {
    version: version === "00" ? "00" : version,
    traceId,
    spanId,
    traceFlags,
    sampled: (flagsByte & 0x01) === 1,
  };
}

/** Format a TraceContext as a W3C `traceparent` header string. */
export function formatTraceparent(ctx: Pick<TraceContext, "version" | "traceId" | "spanId" | "traceFlags" | "sampled">): string {
  const version = ctx.version && /^[0-9a-f]{2}$/.test(ctx.version) && ctx.version !== "ff" ? ctx.version : "00";
  if (!TRACE_ID_RE.test(ctx.traceId) || ctx.traceId === ALL_ZERO_TRACE_ID) {
    throw new ValidationError("invalid traceId for traceparent");
  }
  if (!SPAN_ID_RE.test(ctx.spanId) || ctx.spanId === ALL_ZERO_SPAN_ID) {
    throw new ValidationError("invalid spanId for traceparent");
  }
  const flags =
    ctx.traceFlags && TRACE_FLAGS_RE.test(ctx.traceFlags)
      ? ctx.traceFlags
      : ctx.sampled
        ? "01"
        : "00";
  return `${version}-${ctx.traceId}-${ctx.spanId}-${flags}`;
}

/**
 * Create a root TraceContext (or child of an explicit parent).
 */
export function createTraceContext(opts: {
  traceId?: string;
  parentSpanId?: string;
  sampled?: boolean;
  tracestate?: string;
} = {}): TraceContext {
  const sampled = opts.sampled ?? true;
  const traceId =
    opts.traceId && TRACE_ID_RE.test(opts.traceId.toLowerCase()) && opts.traceId !== ALL_ZERO_TRACE_ID
      ? opts.traceId.toLowerCase()
      : generateTraceId();
  return {
    version: "00",
    traceId,
    spanId: generateSpanId(),
    ...(opts.parentSpanId && SPAN_ID_RE.test(opts.parentSpanId.toLowerCase())
      ? { parentSpanId: opts.parentSpanId.toLowerCase() }
      : {}),
    traceFlags: sampled ? "01" : "00",
    sampled,
    ...(opts.tracestate ? { tracestate: opts.tracestate } : {}),
  };
}

/** Create a child span context preserving `traceId` and `sampled` flags. */
export function childTraceContext(parent: TraceContext): TraceContext {
  return {
    version: "00",
    traceId: parent.traceId,
    spanId: generateSpanId(),
    parentSpanId: parent.spanId,
    traceFlags: parent.sampled ? "01" : "00",
    sampled: parent.sampled,
    ...(parent.tracestate ? { tracestate: parent.tracestate } : {}),
  };
}

function normalizeHeaderValue(val: string | string[] | undefined): string | undefined {
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" ? val : undefined;
}

/**
 * Extract W3C `traceparent` (or fallback `X-Trace-Id`) from HTTP headers and return
 * a new child span context for the incoming request, or start a fresh root trace.
 */
export function extractTraceFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): TraceContext {
  const rawTraceparent = normalizeHeaderValue(headers.traceparent ?? headers.Traceparent);
  const rawTracestate = normalizeHeaderValue(headers.tracestate ?? headers.Tracestate);
  const parsed = parseTraceparent(rawTraceparent);
  if (parsed) {
    const child = childTraceContext(parsed);
    if (rawTracestate) child.tracestate = rawTracestate;
    return child;
  }

  const rawXTraceId = normalizeHeaderValue(headers["x-trace-id"] ?? headers["X-Trace-Id"]);
  if (rawXTraceId) {
    const normalized = rawXTraceId.trim().toLowerCase().replaceAll("-", "");
    if (TRACE_ID_RE.test(normalized) && normalized !== ALL_ZERO_TRACE_ID) {
      return createTraceContext({ traceId: normalized, sampled: true, tracestate: rawTracestate });
    }
  }

  return createTraceContext({ sampled: true, tracestate: rawTracestate });
}

/** Inject `traceparent` and `x-trace-id` into outgoing HTTP headers. */
export function injectTraceHeaders(
  ctx: TraceContext | undefined = getTraceContext(),
  headers: Record<string, string> = {},
): Record<string, string> {
  if (!ctx) return headers;
  const out: Record<string, string> = {
    ...headers,
    traceparent: formatTraceparent(ctx),
    "x-trace-id": ctx.traceId,
  };
  if (ctx.tracestate) {
    out.tracestate = ctx.tracestate;
  }
  return out;
}

export function getTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

/**
 * Run `fn` inside a child span of the active AsyncLocalStorage trace (or a new root trace).
 */
export async function withChildSpan<T>(
  name: string,
  fn: (ctx: TraceContext) => Promise<T> | T,
  opts: {
    attributes?: Record<string, string | number | boolean>;
    onFinish?: (span: SpanRecord) => void;
    parent?: TraceContext;
  } = {},
): Promise<T> {
  const parent = opts.parent ?? getTraceContext();
  const ctx = parent ? childTraceContext(parent) : createTraceContext();
  const startedAt = Date.now();
  return traceStorage.run(ctx, async () => {
    try {
      const result = await fn(ctx);
      opts.onFinish?.({
        name,
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
        startedAt,
        endedAt: Date.now(),
        ...(opts.attributes ? { attributes: opts.attributes } : {}),
        status: "ok",
      });
      return result;
    } catch (err) {
      opts.onFinish?.({
        name,
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
        startedAt,
        endedAt: Date.now(),
        ...(opts.attributes ? { attributes: opts.attributes } : {}),
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  });
}

// ---- Job queue & worker propagation (HTTP -> jobs -> worker) -----------------------------

export interface TracedJobPayload {
  _trace?: {
    traceparent: string;
    tracestate?: string;
    traceId: string;
  };
  [key: string]: unknown;
}

/**
 * Attach the current (or supplied) trace context to a job payload so `jobs` rows
 * carry the W3C traceparent from the originating HTTP request to the background worker.
 */
export function injectTraceIntoPayload<T extends Record<string, unknown>>(
  payload: T,
  ctx: TraceContext | undefined = getTraceContext(),
): T & TracedJobPayload {
  if (!ctx) return payload as T & TracedJobPayload;
  return {
    ...payload,
    _trace: {
      traceparent: formatTraceparent(ctx),
      traceId: ctx.traceId,
      ...(ctx.tracestate ? { tracestate: ctx.tracestate } : {}),
    },
  };
}

/** Extract trace context from a queued job payload (`_trace.traceparent` or `_trace.traceId`). */
export function extractTraceFromPayload(payload: unknown): TraceContext | null {
  if (!payload || typeof payload !== "object") return null;
  const trace = (payload as TracedJobPayload)._trace;
  if (!trace || typeof trace !== "object") return null;
  const parsed = parseTraceparent(trace.traceparent);
  if (parsed) {
    const child = childTraceContext(parsed);
    if (typeof trace.tracestate === "string") child.tracestate = trace.tracestate;
    return child;
  }
  if (typeof trace.traceId === "string" && TRACE_ID_RE.test(trace.traceId.toLowerCase())) {
    return createTraceContext({ traceId: trace.traceId.toLowerCase() });
  }
  return null;
}

/** Execute a worker job handler under the trace context extracted from `payload`. */
export async function runJobWithTrace<T>(
  payload: unknown,
  fn: (ctx: TraceContext) => Promise<T>,
  opts: { spanName?: string; onFinish?: (span: SpanRecord) => void } = {},
): Promise<T> {
  const extracted = extractTraceFromPayload(payload) ?? createTraceContext();
  return withChildSpan(opts.spanName ?? "worker.job", fn, {
    parent: extracted,
    onFinish: opts.onFinish,
  });
}

/**
 * Attach Fastify hooks to extract `traceparent` / `X-Trace-Id`, propagate it via
 * `AsyncLocalStorage` across async handlers, and echo headers on the response.
 */
export function registerTracingHooks(app: FastifyInstance): void {
  app.addHook("onRequest", (req, reply, done) => {
    const ctx = extractTraceFromHeaders(req.headers);
    reply.header("traceparent", formatTraceparent(ctx));
    reply.header("x-trace-id", ctx.traceId);
    traceStorage.run(ctx, () => done());
  });
}
