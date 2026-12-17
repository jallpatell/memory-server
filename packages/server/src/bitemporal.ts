import type { Queryable } from "./db.js";

export type TemporalPrecision = "timestamp" | "day" | "week" | "month" | "year" | "range";

export interface ResolvedTemporalRef {
  validFrom: Date;
  validTo: Date | null;
  precision: TemporalPrecision;
  expression: string;
}

export interface TemporalWindow {
  validFrom: Date;
  validTo: Date | null;
  resolvedExpression: string | null;
  precision: TemporalPrecision;
}

export interface BitemporalRecord {
  id?: string;
  key?: string;
  validFrom: Date | string | null;
  validTo: Date | string | null;
  ingestedAt?: Date | string | null;
  createdAt?: Date | string | null;
  supersedesId?: string | null;
  supersededById?: string | null;
}

export interface TimeRange {
  from?: Date | string;
  to?: Date | string;
}

export interface BitemporalQueryOptions {
  asOf?: Date | string;
  transactionAsOf?: Date | string;
  timeRange?: TimeRange;
  includeSuperseded?: boolean;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTHS: Record<string, number> = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
};

export function toUtcDate(value: Date | string): Date {
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`invalid timestamp: ${String(value)}`);
  }
  return d;
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
}

function addUtcDays(d: Date, days: number): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

function addUtcMonths(d: Date, months: number): Date {
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + months;
  const day = d.getUTCDate();
  const firstOfTarget = new Date(Date.UTC(year, month, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(firstOfTarget.getUTCFullYear(), firstOfTarget.getUTCMonth() + 1, 0)).getUTCDate();
  firstOfTarget.setUTCDate(Math.min(day, lastDay));
  return firstOfTarget;
}

function startOfUtcMonth(year: number, monthIndex: number): Date {
  return new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0, 0));
}

/**
 * Resolve an explicit or relative temporal expression anchored on `anchorTs` in UTC.
 * Returns null if the string cannot be interpreted as a temporal reference.
 */
export function resolveRelativeDate(expression: string, anchorTs: Date | string): ResolvedTemporalRef | null {
  const anchor = toUtcDate(anchorTs);
  const raw = expression.trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase().replace(/\s+/g, " ");

  // 1. Explicit ISO date or datetime: 2025-03-15 or 2025-03-15T10:30:00Z
  const isoDateTime = /^(\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)$/i.exec(raw);
  if (isoDateTime) {
    const parsed = new Date(isoDateTime[1]!);
    if (!Number.isNaN(parsed.getTime())) {
      return { validFrom: parsed, validTo: null, precision: "timestamp", expression: raw };
    }
  }
  const isoDate = /^(?:on\s+|since\s+|from\s+|as\s+of\s+)?(\d{4})-(\d{2})-(\d{2})$/i.exec(normalized);
  if (isoDate) {
    const y = Number(isoDate[1]);
    const m = Number(isoDate[2]) - 1;
    const d = Number(isoDate[3]);
    const dt = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d) {
      return { validFrom: dt, validTo: null, precision: "day", expression: raw };
    }
  }

  // 2. Bounded explicit range: "from YYYY-MM-DD to YYYY-MM-DD" or "from YYYY to YYYY"
  const rangeIso = /^from\s+(\d{4}-\d{2}-\d{2})\s+(?:to|through|until|-)\s+(\d{4}-\d{2}-\d{2})$/i.exec(normalized);
  if (rangeIso) {
    const start = resolveRelativeDate(rangeIso[1]!, anchor);
    const end = resolveRelativeDate(rangeIso[2]!, anchor);
    if (start && end && end.validFrom >= start.validFrom) {
      return { validFrom: start.validFrom, validTo: end.validFrom, precision: "range", expression: raw };
    }
  }

  const rangeYear = /^(?:from\s+|between\s+)?(\d{4})\s+(?:to|and|through|until|-)\s+(\d{4})$/i.exec(normalized);
  if (rangeYear) {
    const y1 = Number(rangeYear[1]);
    const y2 = Number(rangeYear[2]);
    if (y2 >= y1) {
      return {
        validFrom: new Date(Date.UTC(y1, 0, 1, 0, 0, 0, 0)),
        validTo: new Date(Date.UTC(y2 + 1, 0, 1, 0, 0, 0, 0)),
        precision: "range",
        expression: raw,
      };
    }
  }

  // 3. Present / immediate cues
  if (/^(today|now|currently|at the moment|right now)$/.test(normalized)) {
    const validFrom = normalized === "today" ? startOfUtcDay(anchor) : anchor;
    return { validFrom, validTo: null, precision: normalized === "today" ? "day" : "timestamp", expression: raw };
  }
  if (normalized === "yesterday") {
    return { validFrom: addUtcDays(startOfUtcDay(anchor), -1), validTo: null, precision: "day", expression: raw };
  }
  if (normalized === "tomorrow") {
    return { validFrom: addUtcDays(startOfUtcDay(anchor), 1), validTo: null, precision: "day", expression: raw };
  }

  // 4. N units ago / in N units
  const agoMatch = /^(\d+)\s+(day|days|week|weeks|month|months|year|years)\s+ago$/.exec(normalized);
  if (agoMatch) {
    const n = Number(agoMatch[1]);
    const unit = agoMatch[2]!;
    const base = startOfUtcDay(anchor);
    if (unit.startsWith("day")) return { validFrom: addUtcDays(base, -n), validTo: null, precision: "day", expression: raw };
    if (unit.startsWith("week")) return { validFrom: addUtcDays(base, -n * 7), validTo: null, precision: "week", expression: raw };
    if (unit.startsWith("month")) return { validFrom: addUtcMonths(base, -n), validTo: null, precision: "month", expression: raw };
    if (unit.startsWith("year")) return { validFrom: addUtcMonths(base, -n * 12), validTo: null, precision: "year", expression: raw };
  }

  const inUnitsMatch = /^(?:in\s+(\d+)\s+(day|days|week|weeks|month|months|year|years)|(\d+)\s+(day|days|week|weeks|month|months|year|years)\s+from\s+now)$/.exec(normalized);
  if (inUnitsMatch) {
    const n = Number(inUnitsMatch[1] ?? inUnitsMatch[3]);
    const unit = (inUnitsMatch[2] ?? inUnitsMatch[4])!;
    const base = startOfUtcDay(anchor);
    if (unit.startsWith("day")) return { validFrom: addUtcDays(base, n), validTo: null, precision: "day", expression: raw };
    if (unit.startsWith("week")) return { validFrom: addUtcDays(base, n * 7), validTo: null, precision: "week", expression: raw };
    if (unit.startsWith("month")) return { validFrom: addUtcMonths(base, n), validTo: null, precision: "month", expression: raw };
    if (unit.startsWith("year")) return { validFrom: addUtcMonths(base, n * 12), validTo: null, precision: "year", expression: raw };
  }

  // 5. Named weekdays: "last Friday", "next Monday", "this Wednesday", "on Friday"
  const weekdayMatch = /^(last|next|this|on)\s+([a-z]+)$/.exec(normalized);
  if (weekdayMatch && WEEKDAYS[weekdayMatch[2]!] !== undefined) {
    const dir = weekdayMatch[1]!;
    const targetDay = WEEKDAYS[weekdayMatch[2]!]!;
    const anchorDay = anchor.getUTCDay();
    const base = startOfUtcDay(anchor);
    if (dir === "last") {
      // Most recent occurrence strictly before anchor's UTC date.
      const delta = ((anchorDay - targetDay + 7) % 7) || 7;
      return { validFrom: addUtcDays(base, -delta), validTo: null, precision: "day", expression: raw };
    }
    if (dir === "next") {
      const delta = ((targetDay - anchorDay + 7) % 7) || 7;
      return { validFrom: addUtcDays(base, delta), validTo: null, precision: "day", expression: raw };
    }
    // "this <weekday>" or "on <weekday>": upcoming/same within current week window
    const delta = (targetDay - anchorDay + 7) % 7;
    return { validFrom: addUtcDays(base, delta), validTo: null, precision: "day", expression: raw };
  }

  // 6. Relative week / month / year
  if (normalized === "last week") {
    return { validFrom: addUtcDays(startOfUtcDay(anchor), -7), validTo: null, precision: "week", expression: raw };
  }
  if (normalized === "this week") {
    const day = anchor.getUTCDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    return { validFrom: addUtcDays(startOfUtcDay(anchor), mondayOffset), validTo: null, precision: "week", expression: raw };
  }
  if (normalized === "next week") {
    return { validFrom: addUtcDays(startOfUtcDay(anchor), 7), validTo: null, precision: "week", expression: raw };
  }

  if (normalized === "last month") {
    const prev = startOfUtcMonth(anchor.getUTCFullYear(), anchor.getUTCMonth() - 1);
    return { validFrom: prev, validTo: null, precision: "month", expression: raw };
  }
  if (normalized === "this month") {
    return { validFrom: startOfUtcMonth(anchor.getUTCFullYear(), anchor.getUTCMonth()), validTo: null, precision: "month", expression: raw };
  }
  if (normalized === "next month") {
    const next = startOfUtcMonth(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1);
    return { validFrom: next, validTo: null, precision: "month", expression: raw };
  }

  if (normalized === "last year") {
    return { validFrom: new Date(Date.UTC(anchor.getUTCFullYear() - 1, 0, 1)), validTo: null, precision: "year", expression: raw };
  }
  if (normalized === "this year") {
    return { validFrom: new Date(Date.UTC(anchor.getUTCFullYear(), 0, 1)), validTo: null, precision: "year", expression: raw };
  }
  if (normalized === "next year") {
    return { validFrom: new Date(Date.UTC(anchor.getUTCFullYear() + 1, 0, 1)), validTo: null, precision: "year", expression: raw };
  }

  // 7. Month + Year: "since March 2025", "in March 2025", "March 2025"
  const monthYearMatch = /^(since|in|from|during)?\s*([a-z]+)\s+(\d{4})$/.exec(normalized);
  if (monthYearMatch && MONTHS[monthYearMatch[2]!] !== undefined) {
    const prep = monthYearMatch[1];
    const month = MONTHS[monthYearMatch[2]!]!;
    const year = Number(monthYearMatch[3]);
    const start = startOfUtcMonth(year, month);
    const validTo = prep === "in" || prep === "during" ? startOfUtcMonth(year, month + 1) : null;
    return { validFrom: start, validTo, precision: "month", expression: raw };
  }

  // 8. Year: "since 2025", "in 2025", "2025"
  const yearMatch = /^(since|in|from|during)?\s*((?:19|20)\d{2})$/.exec(normalized);
  if (yearMatch) {
    const prep = yearMatch[1];
    const year = Number(yearMatch[2]);
    const start = new Date(Date.UTC(year, 0, 1));
    const validTo = prep === "in" || prep === "during" ? new Date(Date.UTC(year + 1, 0, 1)) : null;
    return { validFrom: start, validTo, precision: "year", expression: raw };
  }

  return null;
}

const EMBEDDED_TEMPORAL_PATTERNS: RegExp[] = [
  /\bfrom\s+\d{4}-\d{2}-\d{2}\s+(?:to|through|until|-)\s+\d{4}-\d{2}-\d{2}\b/i,
  /\b(?:from\s+|between\s+)?(?:19|20)\d{2}\s+(?:to|and|through|until|-)\s+(?:19|20)\d{2}\b/i,
  /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/i,
  /\b(?:since|in|from|during)\s+(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\s+(?:19|20)\d{2}\b/i,
  /\b(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\s+(?:19|20)\d{2}\b/i,
  /\b(?:since|in|from|during)\s+(?:19|20)\d{2}\b/i,
  /\b\d+\s+(?:day|days|week|weeks|month|months|year|years)\s+ago\b/i,
  /\bin\s+\d+\s+(?:day|days|week|weeks|month|months|year|years)\b/i,
  /\b\d+\s+(?:day|days|week|weeks|month|months|year|years)\s+from\s+now\b/i,
  /\b(?:last|next|this)\s+(?:monday|mon|tuesday|tue|tues|wednesday|wed|thursday|thu|thur|thurs|friday|fri|saturday|sat|sunday|sun|week|month|year)\b/i,
  /\b(?:yesterday|tomorrow|today)\b/i,
];

/**
 * Extract and resolve a temporal window from a natural-language fact or expression,
 * falling back to `anchorTs` when no explicit or relative cue is detected.
 */
export function extractTemporalWindow(
  textOrExpr: string,
  anchorTs: Date | string,
  opts: { explicitValidFromExpr?: string | null; explicitValidToExpr?: string | null } = {},
): TemporalWindow {
  const anchor = toUtcDate(anchorTs);

  let resolvedFrom: ResolvedTemporalRef | null = null;
  if (opts.explicitValidFromExpr) {
    resolvedFrom = resolveRelativeDate(opts.explicitValidFromExpr, anchor);
  }

  let resolvedTo: ResolvedTemporalRef | null = null;
  if (opts.explicitValidToExpr) {
    resolvedTo = resolveRelativeDate(opts.explicitValidToExpr, anchor);
  }

  if (!resolvedFrom) {
    for (const pattern of EMBEDDED_TEMPORAL_PATTERNS) {
      const m = pattern.exec(textOrExpr);
      if (m) {
        resolvedFrom = resolveRelativeDate(m[0], anchor);
        if (resolvedFrom) break;
      }
    }
  }

  const validFrom = resolvedFrom?.validFrom ?? anchor;
  let validTo = resolvedTo?.validFrom ?? resolvedFrom?.validTo ?? null;
  if (validTo && validTo < validFrom) {
    validTo = validFrom;
  }

  return {
    validFrom,
    validTo,
    resolvedExpression: resolvedFrom?.expression ?? null,
    precision: resolvedFrom?.precision ?? "timestamp",
  };
}

/**
 * Close an old memory's validity window and link it bidirectionally to its successor
 * without overwriting the old memory's text or revision history.
 */
export async function supersedeMemory(
  db: Queryable,
  params: {
    tenantId: string;
    oldMemoryId: string;
    newMemoryId: string;
    supersededAt: Date | string;
  },
): Promise<{ closedValidTo: Date }> {
  const at = toUtcDate(params.supersededAt);
  const res = await db.query<{ valid_to: Date }>(
    `UPDATE memories
        SET valid_to = CASE
              WHEN valid_from IS NOT NULL AND valid_from > $3 THEN valid_from
              ELSE $3
            END,
            superseded_by_id = $4,
            updated_at = now()
      WHERE tenant_id = $1
        AND id = $2
      RETURNING valid_to`,
    [params.tenantId, params.oldMemoryId, at, params.newMemoryId],
  );
  if (res.rowCount === 0) {
    throw new Error(`cannot supersede missing memory ${params.oldMemoryId}`);
  }
  await db.query(
    `UPDATE memories
        SET supersedes_id = $3
      WHERE tenant_id = $1
        AND id = $2
        AND supersedes_id IS DISTINCT FROM $3`,
    [params.tenantId, params.newMemoryId, params.oldMemoryId],
  );
  return { closedValidTo: new Date(res.rows[0]!.valid_to) };
}

/**
 * Traverse a supersession chain in chronological order (oldest -> newest).
 */
export async function getSupersessionChain(
  db: Queryable,
  tenantId: string,
  memoryId: string,
): Promise<Array<{ id: string; key: string; text: string; validFrom: string | null; validTo: string | null; supersedesId: string | null; supersededById: string | null }>> {
  const { rows } = await db.query<{
    id: string;
    key: string;
    text: string;
    valid_from: Date | null;
    valid_to: Date | null;
    supersedes_id: string | null;
    superseded_by_id: string | null;
  }>(
    `WITH RECURSIVE
       ancestors AS (
         SELECT id, key, text, valid_from, valid_to, supersedes_id, superseded_by_id, 0 AS depth
           FROM memories WHERE tenant_id = $1 AND id = $2
         UNION ALL
         SELECT m.id, m.key, m.text, m.valid_from, m.valid_to, m.supersedes_id, m.superseded_by_id, a.depth - 1
           FROM memories m JOIN ancestors a ON m.id = a.supersedes_id
          WHERE m.tenant_id = $1 AND a.depth > -50
       ),
       descendants AS (
         SELECT id, key, text, valid_from, valid_to, supersedes_id, superseded_by_id, 0 AS depth
           FROM memories WHERE tenant_id = $1 AND id = $2
         UNION ALL
         SELECT m.id, m.key, m.text, m.valid_from, m.valid_to, m.supersedes_id, m.superseded_by_id, d.depth + 1
           FROM memories m JOIN descendants d ON m.id = d.superseded_by_id
          WHERE m.tenant_id = $1 AND d.depth < 50
       ),
       combined AS (
         SELECT * FROM ancestors
         UNION
         SELECT * FROM descendants
       )
     SELECT DISTINCT ON (id) id, key, text, valid_from, valid_to, supersedes_id, superseded_by_id, depth
       FROM combined
      ORDER BY id, depth`,
    [tenantId, memoryId],
  );

  // Sort strictly by depth (earliest ancestor first).
  const byDepth = rows as Array<{
    id: string;
    key: string;
    text: string;
    valid_from: Date | null;
    valid_to: Date | null;
    supersedes_id: string | null;
    superseded_by_id: string | null;
    depth: number;
  }>;
  byDepth.sort((a, b) => a.depth - b.depth);
  return byDepth.map((r) => ({
    id: r.id,
    key: r.key,
    text: r.text,
    validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
    validTo: r.valid_to ? new Date(r.valid_to).toISOString() : null,
    supersedesId: r.supersedes_id,
    supersededById: r.superseded_by_id,
  }));
}

function effectiveValidFrom(r: BitemporalRecord): Date {
  const v = r.validFrom ?? r.ingestedAt ?? r.createdAt;
  if (!v) return new Date(0);
  return toUtcDate(v);
}

/** Pure predicate: true iff `record` is valid at instant `asOf` (and ingested by `transactionAsOf` if given). */
export function isActiveAt(
  record: BitemporalRecord,
  asOf: Date | string,
  transactionAsOf?: Date | string,
): boolean {
  const point = toUtcDate(asOf);
  const start = effectiveValidFrom(record);
  if (start > point) return false;
  if (record.validTo !== null && record.validTo !== undefined) {
    const end = toUtcDate(record.validTo);
    if (end <= point) return false;
  }
  if (transactionAsOf !== undefined) {
    const txPoint = toUtcDate(transactionAsOf);
    const ingested = record.ingestedAt ?? record.createdAt;
    if (ingested && toUtcDate(ingested) > txPoint) return false;
  }
  return true;
}

/** Pure predicate: true iff `record`'s validity interval overlaps `[range.from, range.to]`. */
export function overlapsTimeRange(record: BitemporalRecord, range: TimeRange): boolean {
  const start = effectiveValidFrom(record);
  const end = record.validTo !== null && record.validTo !== undefined ? toUtcDate(record.validTo) : null;
  if (range.to !== undefined) {
    const to = toUtcDate(range.to);
    if (start > to) return false;
  }
  if (range.from !== undefined) {
    const from = toUtcDate(range.from);
    if (end !== null && end <= from) return false;
  }
  return true;
}

export function filterBitemporal<T extends BitemporalRecord>(records: T[], opts: BitemporalQueryOptions = {}): T[] {
  return records.filter((r) => {
    if (opts.asOf !== undefined) {
      if (!isActiveAt(r, opts.asOf, opts.transactionAsOf)) return false;
    } else if (opts.timeRange !== undefined) {
      if (!overlapsTimeRange(r, opts.timeRange)) return false;
      if (opts.transactionAsOf !== undefined) {
        const txPoint = toUtcDate(opts.transactionAsOf);
        const ingested = r.ingestedAt ?? r.createdAt;
        if (ingested && toUtcDate(ingested) > txPoint) return false;
      }
    } else if (!opts.includeSuperseded) {
      if (r.validTo !== null && r.validTo !== undefined) return false;
    }
    return true;
  });
}

/**
 * Build parameterized SQL WHERE clauses for bitemporal queries on `memories`.
 */
export function buildBitemporalSqlFilter(
  opts: BitemporalQueryOptions & { alias?: string; startParamIndex?: number } = {},
): { clauses: string[]; params: unknown[]; nextParamIndex: number } {
  const p = opts.alias ? `${opts.alias}.` : "";
  let idx = opts.startParamIndex ?? 1;
  const clauses: string[] = [];
  const params: unknown[] = [];

  const effectiveStart = `COALESCE(${p}valid_from, ${p}ingested_at, ${p}created_at)`;

  if (opts.asOf !== undefined) {
    const asOf = toUtcDate(opts.asOf);
    clauses.push(`${effectiveStart} <= $${idx}::timestamptz`);
    clauses.push(`(${p}valid_to IS NULL OR ${p}valid_to > $${idx}::timestamptz)`);
    params.push(asOf);
    idx += 1;
  } else if (opts.timeRange !== undefined) {
    if (opts.timeRange.from !== undefined) {
      clauses.push(`(${p}valid_to IS NULL OR ${p}valid_to > $${idx}::timestamptz)`);
      params.push(toUtcDate(opts.timeRange.from));
      idx += 1;
    }
    if (opts.timeRange.to !== undefined) {
      clauses.push(`${effectiveStart} <= $${idx}::timestamptz`);
      params.push(toUtcDate(opts.timeRange.to));
      idx += 1;
    }
  } else if (!opts.includeSuperseded) {
    clauses.push(`${p}valid_to IS NULL`);
  }

  if (opts.transactionAsOf !== undefined) {
    clauses.push(`COALESCE(${p}ingested_at, ${p}created_at) <= $${idx}::timestamptz`);
    params.push(toUtcDate(opts.transactionAsOf));
    idx += 1;
  }

  return { clauses, params, nextParamIndex: idx };
}

export interface BitemporalMemoryRow {
  id: string;
  key: string;
  text: string;
  source: string;
  speaker: string | null;
  category: string | null;
  confidence: number | null;
  validFrom: string | null;
  validTo: string | null;
  ingestedAt: string;
  supersedesId: string | null;
  supersededById: string | null;
}

/**
 * Query memories from Postgres using bitemporal `asOf`, `timeRange`, and `transactionAsOf` semantics.
 */
export async function queryMemoriesBitemporal(
  db: Queryable,
  input: BitemporalQueryOptions & {
    tenantId: string;
    namespace: string;
    limit?: number;
  },
): Promise<BitemporalMemoryRow[]> {
  const filter = buildBitemporalSqlFilter({
    asOf: input.asOf,
    transactionAsOf: input.transactionAsOf,
    timeRange: input.timeRange,
    includeSuperseded: input.includeSuperseded,
    startParamIndex: 3,
  });

  const where = [
    "tenant_id = $1",
    "namespace = $2",
    "(expires_at IS NULL OR expires_at > now())",
    ...filter.clauses,
  ].join(" AND ");

  const limitParamIdx = filter.nextParamIndex;
  const limit = Math.max(1, Math.min(200, input.limit ?? 50));

  const { rows } = await db.query<{
    id: string;
    key: string;
    text: string;
    source: string;
    speaker: string | null;
    category: string | null;
    confidence: number | null;
    valid_from: Date | null;
    valid_to: Date | null;
    ingested_at: Date;
    supersedes_id: string | null;
    superseded_by_id: string | null;
  }>(
    `SELECT id, key, text, source, speaker, category, confidence,
            valid_from, valid_to, ingested_at, supersedes_id, superseded_by_id
       FROM memories
      WHERE ${where}
      ORDER BY COALESCE(valid_from, ingested_at, created_at) DESC, created_at DESC
      LIMIT $${limitParamIdx}`,
    [input.tenantId, input.namespace, ...filter.params, limit],
  );

  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    text: r.text,
    source: r.source,
    speaker: r.speaker,
    category: r.category,
    confidence: r.confidence,
    validFrom: r.valid_from ? new Date(r.valid_from).toISOString() : null,
    validTo: r.valid_to ? new Date(r.valid_to).toISOString() : null,
    ingestedAt: new Date(r.ingested_at).toISOString(),
    supersedesId: r.supersedes_id,
    supersededById: r.superseded_by_id,
  }));
}
