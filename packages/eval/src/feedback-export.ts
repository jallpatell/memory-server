import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EvalQuestion, EvalSession } from "./types.js";

export type EvalPiiType = "API_KEY" | "EMAIL" | "SSN" | "CREDIT_CARD" | "IPV4" | "PHONE";

export interface PiiScrubResult {
  scrubbedText: string;
  redactions: Array<{ type: EvalPiiType; count: number }>;
  piiFound: boolean;
}

export interface RawFeedbackRecord {
  id: string;
  retrievalId?: string;
  memoryId?: string;
  namespace?: string;
  query: string;
  rating: -1 | 1;
  comment?: string;
  retrievedMemoryIds?: string[];
  retrievedTexts?: string[];
  createdAt: string;
  tenantId?: string;
  metadata?: Record<string, unknown>;
}

export interface InHouseEvalCandidate {
  id: string;
  sourceFeedbackId: string;
  retrievalId?: string;
  namespace?: string;
  scrubbedQuery: string;
  rating: -1 | 1;
  scrubbedComment?: string;
  candidateMemoryIds: string[];
  candidateSnippets: string[];
  expectedMemoryIds: string[];
  expectedAnswer?: string;
  isAbstention: boolean;
  labelStatus: "pending" | "labelled" | "rejected";
  provenance: {
    exportedAt: string;
    source: "feedback-api" | "jsonl";
    sourceCreatedAt: string;
    piiRedactedTypes: EvalPiiType[];
    reviewer?: string;
    labelledAt?: string;
  };
}

export interface QueryLabelInput {
  candidateId: string;
  expectedMemoryIds: string[];
  expectedAnswer?: string;
  isAbstention?: boolean;
  reviewer: string;
  status?: "labelled" | "rejected";
}

export interface InHouseEvalSet {
  version: string;
  createdAt: string;
  totalSampled: number;
  labelledCount: number;
  candidates: InHouseEvalCandidate[];
  questions: EvalQuestion[];
}

function luhnCheck(rawDigits: string): boolean {
  const digits = rawDigits.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  if (/^0+$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface PiiPattern {
  type: EvalPiiType;
  regex: RegExp;
  validate?: (match: string, text: string, start: number, end: number) => boolean;
}

const PII_PATTERNS: readonly PiiPattern[] = [
  {
    type: "API_KEY",
    regex:
      /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b|\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|mk_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
  },
  {
    type: "EMAIL",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: "SSN",
    regex: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
  },
  {
    type: "CREDIT_CARD",
    regex: /(?<![\d.+\w-])\d(?:[ -]?\d){12,18}\b(?![\d-]|\.\d)/g,
    validate: (match, text, start) => {
      if (start > 0 && text[start - 1] === "+") return false;
      return luhnCheck(match);
    },
  },
  {
    type: "IPV4",
    regex: /\b(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\b/g,
    validate: (_match, text, start, end) => {
      const prev = start > 0 ? text[start - 1] : "";
      const next = end < text.length ? text[end] : "";
      const next2 = end + 1 < text.length ? text[end + 1] : "";
      if (prev === "v" || prev === "V" || prev === ".") return false;
      if (next === "." && /\d/.test(next2)) return false;
      return true;
    },
  },
  {
    type: "PHONE",
    regex:
      /(?<![\w.-])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)|\d{1,4})[\s.-]?\d{2,4}[\s.-]?\d{3,4}(?:[\s.-]?\d{2,4})?|\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}|\d{3}[\s.-]\d{3}[\s.-]\d{4}|\+\d{1,3}\d{7,12})\b/g,
    validate: (match) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(match)) return false;
      const digits = match.replace(/\D/g, "");
      return digits.length >= 7 && digits.length <= 15;
    },
  },
];

const TYPE_PRIORITY: Record<EvalPiiType, number> = {
  API_KEY: 6,
  SSN: 5,
  CREDIT_CARD: 4,
  EMAIL: 3,
  IPV4: 2,
  PHONE: 1,
};

/**
 * Scrubs PII (API keys, emails, SSNs, Luhn-valid credit cards, IPv4 addresses, phone numbers)
 * from raw user queries and snippets before storing them in the in-house evaluation dataset.
 */
export function scrubPii(text: string): PiiScrubResult {
  if (!text) {
    return { scrubbedText: "", redactions: [], piiFound: false };
  }

  interface Span {
    type: EvalPiiType;
    start: number;
    end: number;
  }

  const candidates: Span[] = [];
  for (const spec of PII_PATTERNS) {
    const re = new RegExp(spec.regex.source, spec.regex.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!spec.validate || spec.validate(m[0], text, start, end)) {
        candidates.push({ type: spec.type, start, end });
      }
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }

  candidates.sort((a, b) => {
    const prio = TYPE_PRIORITY[b.type] - TYPE_PRIORITY[a.type];
    if (prio !== 0) return prio;
    const len = b.end - b.start - (a.end - a.start);
    if (len !== 0) return len;
    return a.start - b.start;
  });

  const accepted: Span[] = [];
  for (const c of candidates) {
    if (accepted.some((a) => a.start < c.end && c.start < a.end)) continue;
    accepted.push(c);
  }
  accepted.sort((a, b) => a.start - b.start);

  if (accepted.length === 0) {
    return { scrubbedText: text, redactions: [], piiFound: false };
  }

  const counts = new Map<EvalPiiType, number>();
  let out = "";
  let cursor = 0;
  for (const span of accepted) {
    out += text.slice(cursor, span.start);
    out += `[REDACTED_${span.type}]`;
    cursor = span.end;
    counts.set(span.type, (counts.get(span.type) ?? 0) + 1);
  }
  out += text.slice(cursor);

  return {
    scrubbedText: out,
    redactions: [...counts.entries()].map(([type, count]) => ({ type, count })),
    piiFound: true,
  };
}

/**
 * Fetches production retrieval feedback records from Memory Server (`GET /v1/feedback`).
 */
export async function fetchFeedbackRecords(opts: {
  baseUrl: string;
  apiKey: string;
  limit?: number;
  fetchImpl?: typeof fetch;
}): Promise<RawFeedbackRecord[]> {
  const fetchFn = opts.fetchImpl ?? ((...args) => fetch(...args));
  const base = opts.baseUrl.replace(/\/+$/, "");
  const qs = opts.limit ? `?limit=${encodeURIComponent(String(opts.limit))}` : "";
  const res = await fetchFn(`${base}/v1/feedback${qs}`, {
    method: "GET",
    headers: { authorization: `Bearer ${opts.apiKey}` },
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`GET /v1/feedback failed (${res.status}): ${body}`);
  }
  const data = (await res.json()) as
    | Array<Record<string, unknown>>
    | { feedback?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };

  const rows = Array.isArray(data) ? data : (data.feedback ?? data.items ?? []);
  return rows.map((row, idx) => ({
    id: String(row["id"] ?? `fb-${idx + 1}`),
    retrievalId: row["retrievalId"]
      ? String(row["retrievalId"])
      : row["retrieval_id"]
        ? String(row["retrieval_id"])
        : undefined,
    memoryId: row["memoryId"]
      ? String(row["memoryId"])
      : row["memory_id"]
        ? String(row["memory_id"])
        : undefined,
    namespace: row["namespace"] ? String(row["namespace"]) : undefined,
    query: String(row["query"] ?? row["scrubbedQuery"] ?? row["scrubbed_query"] ?? ""),
    rating: Number(row["rating"]) < 0 ? -1 : 1,
    comment: row["comment"] ? String(row["comment"]) : undefined,
    retrievedMemoryIds: Array.isArray(row["retrievedMemoryIds"])
      ? (row["retrievedMemoryIds"] as unknown[]).map(String)
      : row["memoryId"] || row["memory_id"]
        ? [String(row["memoryId"] ?? row["memory_id"])]
        : [],
    retrievedTexts: Array.isArray(row["retrievedTexts"])
      ? (row["retrievedTexts"] as unknown[]).map(String)
      : [],
    createdAt: String(row["createdAt"] ?? row["created_at"] ?? new Date().toISOString()),
    tenantId: row["tenantId"]
      ? String(row["tenantId"])
      : row["tenant_id"]
        ? String(row["tenant_id"])
        : undefined,
    metadata:
      row["metadata"] && typeof row["metadata"] === "object"
        ? (row["metadata"] as Record<string, unknown>)
        : undefined,
  }));
}

function deterministicSortKey(id: string, seed: number): string {
  return createHash("sha256").update(`${seed}:${id}`).digest("hex");
}

/**
 * Samples feedback records (prioritizing negative ratings by default), scrubs PII from queries,
 * comments, and snippets, and emits labelling candidates with full provenance.
 */
export function sampleFeedbackForLabelling(
  records: ReadonlyArray<RawFeedbackRecord>,
  opts: {
    sampleSize?: number;
    prioritizeNegative?: boolean;
    seed?: number;
    source?: "feedback-api" | "jsonl";
  } = {},
): InHouseEvalCandidate[] {
  const sampleSize = opts.sampleSize ?? 100;
  const prioritizeNegative = opts.prioritizeNegative ?? true;
  const seed = opts.seed ?? 42;
  const source = opts.source ?? "feedback-api";
  const exportedAt = new Date().toISOString();

  const nonEmpty = records.filter((r) => r.query.trim().length > 0);
  const negatives = nonEmpty
    .filter((r) => r.rating === -1)
    .sort((a, b) => deterministicSortKey(a.id, seed).localeCompare(deterministicSortKey(b.id, seed)));
  const positives = nonEmpty
    .filter((r) => r.rating === 1)
    .sort((a, b) => deterministicSortKey(a.id, seed).localeCompare(deterministicSortKey(b.id, seed)));

  let selected: RawFeedbackRecord[];
  if (!prioritizeNegative) {
    selected = [...nonEmpty]
      .sort((a, b) => deterministicSortKey(a.id, seed).localeCompare(deterministicSortKey(b.id, seed)))
      .slice(0, sampleSize);
  } else {
    const negCap = Math.min(negatives.length, Math.ceil(sampleSize * 0.7));
    const chosenNeg = negatives.slice(0, negCap);
    const chosenPos = positives.slice(0, Math.max(0, sampleSize - chosenNeg.length));
    selected = [...chosenNeg, ...chosenPos];
    if (selected.length < sampleSize && negatives.length > chosenNeg.length) {
      selected.push(...negatives.slice(chosenNeg.length, chosenNeg.length + (sampleSize - selected.length)));
    }
  }

  return selected.map((rec, idx) => {
    const qScrub = scrubPii(rec.query);
    const cScrub = rec.comment ? scrubPii(rec.comment) : undefined;
    const snippetScrubs = (rec.retrievedTexts ?? []).map((t) => scrubPii(t));

    const piiTypes = new Set<EvalPiiType>();
    for (const r of qScrub.redactions) piiTypes.add(r.type);
    for (const r of cScrub?.redactions ?? []) piiTypes.add(r.type);
    for (const s of snippetScrubs) {
      for (const r of s.redactions) piiTypes.add(r.type);
    }

    const candidateMemoryIds =
      rec.retrievedMemoryIds && rec.retrievedMemoryIds.length > 0
        ? rec.retrievedMemoryIds
        : rec.memoryId
          ? [rec.memoryId]
          : [];

    return {
      id: `inhouse-${idx + 1}-${rec.id.slice(0, 12)}`,
      sourceFeedbackId: rec.id,
      retrievalId: rec.retrievalId,
      namespace: rec.namespace,
      scrubbedQuery: qScrub.scrubbedText,
      rating: rec.rating,
      ...(cScrub ? { scrubbedComment: cScrub.scrubbedText } : {}),
      candidateMemoryIds,
      candidateSnippets: snippetScrubs.map((s) => s.scrubbedText),
      expectedMemoryIds: [],
      isAbstention: false,
      labelStatus: "pending",
      provenance: {
        exportedAt,
        source,
        sourceCreatedAt: rec.createdAt,
        piiRedactedTypes: [...piiTypes].sort(),
      },
    };
  });
}

/**
 * Applies human reviewer labels (`expectedMemoryIds`, `expectedAnswer`, `isAbstention`)
 * to sampled candidates, recording reviewer identity and timestamp.
 */
export function applyQueryLabels(
  candidates: ReadonlyArray<InHouseEvalCandidate>,
  labels: ReadonlyArray<QueryLabelInput>,
): InHouseEvalCandidate[] {
  const byId = new Map(labels.map((l) => [l.candidateId, l]));
  const labelledAt = new Date().toISOString();

  return candidates.map((cand) => {
    const label = byId.get(cand.id);
    if (!label) return cand;
    if (!label.reviewer.trim()) {
      throw new Error(`Reviewer identifier is required when labelling candidate "${cand.id}".`);
    }
    return {
      ...cand,
      expectedMemoryIds: [...label.expectedMemoryIds],
      ...(label.expectedAnswer !== undefined ? { expectedAnswer: label.expectedAnswer } : {}),
      isAbstention: label.isAbstention ?? cand.isAbstention,
      labelStatus: label.status ?? "labelled",
      provenance: {
        ...cand.provenance,
        reviewer: label.reviewer.trim(),
        labelledAt,
      },
    };
  });
}

/**
 * Converts labelled candidates into an `InHouseEvalSet` with standard `EvalQuestion[]` entries
 * ready for `runQuestionSuite` / `runEvaluation`, retaining provenance metadata.
 */
export function buildInHouseEvalDataset(
  candidates: ReadonlyArray<InHouseEvalCandidate>,
  opts: { version?: string; onlyLabelled?: boolean } = {},
): InHouseEvalSet {
  const onlyLabelled = opts.onlyLabelled ?? true;
  const eligible = onlyLabelled
    ? candidates.filter((c) => c.labelStatus === "labelled")
    : candidates.filter((c) => c.labelStatus !== "rejected");

  const questions: EvalQuestion[] = eligible.map((cand) => {
    const sessions: EvalSession[] = cand.candidateSnippets.map((snippet, idx) => ({
      sessionId: cand.candidateMemoryIds[idx] ?? `${cand.id}-mem-${idx + 1}`,
      timestamp: cand.provenance.sourceCreatedAt,
      turns: [{ role: "user", content: snippet }],
    }));

    return {
      id: cand.id,
      benchmark: cand.isAbstention ? "abstention" : "longmemeval-s",
      category: cand.isAbstention ? "inhouse-abstention" : "inhouse-feedback",
      query: cand.scrubbedQuery,
      questionDate: cand.provenance.exportedAt,
      goldAnswer: cand.expectedAnswer ?? (cand.isAbstention ? "Not mentioned" : ""),
      isAbstention: cand.isAbstention,
      goldEvidenceSessionIds: cand.expectedMemoryIds,
      sessions,
      metadata: {
        provenance: cand.provenance,
        sourceFeedbackId: cand.sourceFeedbackId,
        rating: cand.rating,
      },
    };
  });

  return {
    version: opts.version ?? "1.0.0",
    createdAt: new Date().toISOString(),
    totalSampled: candidates.length,
    labelledCount: candidates.filter((c) => c.labelStatus === "labelled").length,
    candidates: [...candidates],
    questions,
  };
}

export function exportInHouseEvalSetJsonl(evalSet: InHouseEvalSet, outPath: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const header = JSON.stringify({
    _type: "inhouse-eval-header",
    version: evalSet.version,
    createdAt: evalSet.createdAt,
    totalSampled: evalSet.totalSampled,
    labelledCount: evalSet.labelledCount,
  });
  const lines = [
    header,
    ...evalSet.candidates.map((c) => JSON.stringify({ _type: "candidate", ...c })),
  ];
  writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
}

export function loadInHouseEvalSetJsonl(filePath: string): InHouseEvalSet {
  const lines = readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

  let version = "1.0.0";
  let createdAt = new Date().toISOString();
  const candidates: InHouseEvalCandidate[] = [];

  for (const row of lines) {
    if (row["_type"] === "inhouse-eval-header") {
      version = String(row["version"] ?? version);
      createdAt = String(row["createdAt"] ?? createdAt);
      continue;
    }
    const { _type: _, ...rest } = row;
    candidates.push(rest as unknown as InHouseEvalCandidate);
  }

  return buildInHouseEvalDataset(candidates, { version, onlyLabelled: true });
}
