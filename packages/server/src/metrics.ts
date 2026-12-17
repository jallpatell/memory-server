import type { Queryable } from "./db.js";

const DEFAULT_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function parseLabelKey(key: string): Labels {
  const entries = JSON.parse(key) as Array<[string, string]>;
  return Object.fromEntries(entries);
}

function formatLabels(labels: Labels, extra?: [string, string]): string {
  const entries = Object.entries(labels);
  if (extra) entries.push(extra);
  if (entries.length === 0) return "";
  entries.sort(([a], [b]) => a.localeCompare(b));
  const parts = entries.map(([k, v]) => {
    const escaped = v.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
    return `${k}="${escaped}"`;
  });
  return `{${parts.join(",")}}`;
}

class CounterMetric {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  inc(labels: Labels = {}, delta = 1): void {
    const k = labelKey(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + delta);
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const [k, v] of this.values) {
      lines.push(`${this.name}${formatLabels(parseLabelKey(k))} ${v}`);
    }
    return lines;
  }
}

class GaugeMetric {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  set(labels: Labels, value: number): void {
    this.values.set(labelKey(labels), value);
  }

  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  clear(): void {
    this.values.clear();
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const [k, v] of this.values) {
      lines.push(`${this.name}${formatLabels(parseLabelKey(k))} ${v}`);
    }
    return lines;
  }
}

interface HistogramEntry {
  counts: number[];
  sum: number;
  count: number;
}

class HistogramMetric {
  private readonly entries = new Map<string, HistogramEntry>();
  private readonly buckets: number[];

  constructor(
    readonly name: string,
    readonly help: string,
    buckets: readonly number[] = DEFAULT_DURATION_BUCKETS,
  ) {
    this.buckets = [...buckets].sort((a, b) => a - b);
  }

  observe(valueSeconds: number, labels: Labels = {}): void {
    const k = labelKey(labels);
    let entry = this.entries.get(k);
    if (!entry) {
      entry = { counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.entries.set(k, entry);
    }
    for (let i = 0; i < this.buckets.length; i++) {
      if (valueSeconds <= this.buckets[i]!) {
        entry.counts[i]! += 1;
      }
    }
    entry.sum += valueSeconds;
    entry.count += 1;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    if (this.entries.size === 0) {
      for (const b of this.buckets) {
        lines.push(`${this.name}_bucket{le="${b}"} 0`);
      }
      lines.push(`${this.name}_bucket{le="+Inf"} 0`);
      lines.push(`${this.name}_sum 0`);
      lines.push(`${this.name}_count 0`);
      return lines;
    }
    for (const [k, entry] of this.entries) {
      const labels = parseLabelKey(k);
      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(`${this.name}_bucket${formatLabels(labels, ["le", String(this.buckets[i]!)])} ${entry.counts[i]}`);
      }
      lines.push(`${this.name}_bucket${formatLabels(labels, ["le", "+Inf"])} ${entry.count}`);
      lines.push(`${this.name}_sum${formatLabels(labels)} ${entry.sum}`);
      lines.push(`${this.name}_count${formatLabels(labels)} ${entry.count}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  readonly httpRequestsTotal = new CounterMetric(
    "memory_http_requests_total",
    "Total HTTP requests processed",
  );
  readonly httpRequestErrorsTotal = new CounterMetric(
    "memory_http_request_errors_total",
    "Total HTTP error responses (status >= 400)",
  );
  readonly httpRequestDurationSeconds = new HistogramMetric(
    "memory_http_request_duration_seconds",
    "HTTP request duration in seconds",
  );
  readonly embedDurationSeconds = new HistogramMetric(
    "memory_embed_duration_seconds",
    "Embedding batch duration in seconds",
  );
  readonly extractDurationSeconds = new HistogramMetric(
    "memory_extract_duration_seconds",
    "Conversation fact extraction duration in seconds",
  );
  readonly searchDurationSeconds = new HistogramMetric(
    "memory_search_duration_seconds",
    "Memory search duration in seconds",
  );
  readonly jobQueueDepth = new GaugeMetric(
    "memory_job_queue_depth",
    "Number of jobs in the background queue by queue and status",
  );
  readonly jobQueueAgeSeconds = new GaugeMetric(
    "memory_job_queue_age_seconds",
    "Age in seconds of the oldest queued job per queue",
  );
  readonly processUptimeSeconds = new GaugeMetric(
    "memory_process_uptime_seconds",
    "Process uptime in seconds",
  );

  recordHttpRequest(method: string, route: string, status: number, durationSeconds: number): void {
    const labels = { method: method.toUpperCase(), route, status: String(status) };
    this.httpRequestsTotal.inc(labels);
    if (status >= 400) {
      this.httpRequestErrorsTotal.inc(labels);
    }
    this.httpRequestDurationSeconds.observe(durationSeconds, { method: method.toUpperCase(), route });
  }

  recordEmbed(durationSeconds: number, provider = "default", status = "ok"): void {
    this.embedDurationSeconds.observe(durationSeconds, { provider, status });
  }

  recordExtract(durationSeconds: number, status = "ok"): void {
    this.extractDurationSeconds.observe(durationSeconds, { status });
  }

  recordSearch(durationSeconds: number, mode = "hybrid", status = "ok"): void {
    this.searchDurationSeconds.observe(durationSeconds, { mode, status });
  }

  async collectQueueMetrics(q: Queryable): Promise<void> {
    this.jobQueueDepth.clear();
    this.jobQueueAgeSeconds.clear();
    const { rows } = await q.query(
      `SELECT queue,
              status,
              count(*)::int AS depth,
              COALESCE(EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'queued'))), 0)::float8 AS oldest_queued_age_s
       FROM jobs
       GROUP BY queue, status`,
    );
    const maxAgeByQueue = new Map<string, number>();
    for (const r of rows) {
      const queue = r.queue as string;
      const status = r.status as string;
      const depth = Number(r.depth);
      const age = Number(r.oldest_queued_age_s ?? 0);
      this.jobQueueDepth.set({ queue, status }, depth);
      maxAgeByQueue.set(queue, Math.max(maxAgeByQueue.get(queue) ?? 0, age));
    }
    for (const [queue, age] of maxAgeByQueue) {
      this.jobQueueAgeSeconds.set({ queue }, age);
    }
  }

  renderPrometheus(): string {
    this.processUptimeSeconds.set({}, process.uptime());
    const sections = [
      this.httpRequestsTotal.render(),
      this.httpRequestErrorsTotal.render(),
      this.httpRequestDurationSeconds.render(),
      this.embedDurationSeconds.render(),
      this.extractDurationSeconds.render(),
      this.searchDurationSeconds.render(),
      this.jobQueueDepth.render(),
      this.jobQueueAgeSeconds.render(),
      this.processUptimeSeconds.render(),
    ];
    return sections.flat().join("\n") + "\n";
  }
}

export interface UsageEventInput {
  tenantId: string;
  operation: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsdMicros?: number;
  latencyMs?: number;
  status?: string;
}

export interface UsageOperationSummary {
  operation: string;
  requests: number;
  errorCount: number;
  tokensIn: number;
  tokensOut: number;
  costUsdMicros: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

export interface TenantUsageSummary {
  tenantId: string;
  totalRequests: number;
  totalTokensIn: number;
  totalTokensOut: number;
  totalCostUsdMicros: number;
  byOperation: UsageOperationSummary[];
}

export class UsageMeter {
  async record(q: Queryable, event: UsageEventInput): Promise<void> {
    await q.query(
      `INSERT INTO tenant_usage_events
         (tenant_id, operation, tokens_in, tokens_out, cost_usd_micros, latency_ms, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.tenantId,
        event.operation,
        Math.max(0, Math.trunc(event.tokensIn ?? 0)),
        Math.max(0, Math.trunc(event.tokensOut ?? 0)),
        Math.max(0, Math.trunc(event.costUsdMicros ?? 0)),
        Math.max(0, Math.trunc(event.latencyMs ?? 0)),
        event.status ?? "ok",
      ],
    );
  }

  async summarize(
    q: Queryable,
    tenantId: string,
    opts: { from?: string; to?: string; operation?: string } = {},
  ): Promise<TenantUsageSummary> {
    const params: unknown[] = [tenantId];
    const where: string[] = ["tenant_id = $1"];
    if (opts.from) {
      params.push(opts.from);
      where.push(`created_at >= $${params.length}`);
    }
    if (opts.to) {
      params.push(opts.to);
      where.push(`created_at <= $${params.length}`);
    }
    if (opts.operation) {
      params.push(opts.operation);
      where.push(`operation = $${params.length}`);
    }

    const { rows } = await q.query(
      `SELECT operation,
              count(*)::int AS requests,
              count(*) FILTER (WHERE status <> 'ok')::int AS error_count,
              COALESCE(sum(tokens_in), 0)::bigint AS tokens_in,
              COALESCE(sum(tokens_out), 0)::bigint AS tokens_out,
              COALESCE(sum(cost_usd_micros), 0)::bigint AS cost_usd_micros,
              COALESCE(avg(latency_ms), 0)::float8 AS avg_latency_ms,
              COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::float8 AS p95_latency_ms
       FROM tenant_usage_events
       WHERE ${where.join(" AND ")}
       GROUP BY operation
       ORDER BY operation`,
      params,
    );

    const byOperation: UsageOperationSummary[] = rows.map((r) => ({
      operation: r.operation as string,
      requests: Number(r.requests),
      errorCount: Number(r.error_count),
      tokensIn: Number(r.tokens_in),
      tokensOut: Number(r.tokens_out),
      costUsdMicros: Number(r.cost_usd_micros),
      avgLatencyMs: Number(r.avg_latency_ms),
      p95LatencyMs: Number(r.p95_latency_ms),
    }));

    return {
      tenantId,
      totalRequests: byOperation.reduce((acc, r) => acc + r.requests, 0),
      totalTokensIn: byOperation.reduce((acc, r) => acc + r.tokensIn, 0),
      totalTokensOut: byOperation.reduce((acc, r) => acc + r.tokensOut, 0),
      totalCostUsdMicros: byOperation.reduce((acc, r) => acc + r.costUsdMicros, 0),
      byOperation,
    };
  }
}
