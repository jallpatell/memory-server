import { createHmac } from "node:crypto";
import { ValidationError } from "./errors.js";

export type PiiType = "EMAIL" | "PHONE" | "SSN" | "CREDIT_CARD" | "API_KEY" | "IPV4";
export type PiiPolicy = "allow" | "redact" | "tokenize";

export interface PiiSpan {
  type: PiiType;
  start: number;
  end: number;
  value: string;
}

export interface PiiDetectionResult {
  spans: PiiSpan[];
  piiFlags: PiiType[];
  hasPii: boolean;
}

export interface PiiPolicyResult {
  text: string;
  policy: PiiPolicy;
  piiFlags: PiiType[];
  spans: PiiSpan[];
  modified: boolean;
}

const VALID_POLICIES = new Set<PiiPolicy>(["allow", "redact", "tokenize"]);
const DEFAULT_TOKENIZE_SECRET = "memory-server-default-pii-hmac-secret";

const TYPE_PRIORITY: Record<PiiType, number> = {
  API_KEY: 6,
  SSN: 5,
  CREDIT_CARD: 4,
  EMAIL: 3,
  IPV4: 2,
  PHONE: 1,
};

/** Validate a digit string against the Luhn mod-10 checksum algorithm. */
export function luhnCheck(rawDigits: string): boolean {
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

interface PatternSpec {
  type: PiiType;
  regex: RegExp;
  validate?: (match: string, text: string, start: number, end: number) => boolean;
}

const PATTERNS: readonly PatternSpec[] = [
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
      // Reject ISO-like dates such as 2025-01-15 if ever matched
      if (/^\d{4}-\d{2}-\d{2}$/.test(match)) return false;
      const digits = match.replace(/\D/g, "");
      return digits.length >= 7 && digits.length <= 15;
    },
  },
];

function overlaps(a: PiiSpan, b: PiiSpan): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Detect PII spans (email, phone, SSN, Luhn-valid credit cards, bearer/API keys, IPv4)
 * in arbitrary text, resolving overlaps deterministically by type priority and length.
 */
export function detectPii(text: string): PiiDetectionResult {
  if (!text) {
    return { spans: [], piiFlags: [], hasPii: false };
  }

  const candidates: PiiSpan[] = [];
  for (const spec of PATTERNS) {
    const re = new RegExp(spec.regex.source, spec.regex.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const value = m[0];
      const start = m.index;
      const end = start + value.length;
      if (!spec.validate || spec.validate(value, text, start, end)) {
        candidates.push({ type: spec.type, start, end, value });
      }
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }

  candidates.sort((a, b) => {
    const prioDiff = TYPE_PRIORITY[b.type] - TYPE_PRIORITY[a.type];
    if (prioDiff !== 0) return prioDiff;
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted: PiiSpan[] = [];
  for (const cand of candidates) {
    if (accepted.some((existing) => overlaps(existing, cand))) continue;
    accepted.push(cand);
  }

  accepted.sort((a, b) => a.start - b.start);

  const piiFlags: PiiType[] = [];
  const seen = new Set<PiiType>();
  for (const span of accepted) {
    if (!seen.has(span.type)) {
      seen.add(span.type);
      piiFlags.push(span.type);
    }
  }

  return {
    spans: accepted,
    piiFlags,
    hasPii: accepted.length > 0,
  };
}

/** Deterministic HMAC-SHA256 replacement token for a single PII value. */
export function tokenizePiiValue(type: PiiType, value: string, hmacSecret: string): string {
  const digest = createHmac("sha256", hmacSecret).update(`${type}:${value}`).digest("hex").slice(0, 16);
  return `[PII:${type}:${digest}]`;
}

/**
 * Apply a tenant PII policy (`allow`, `redact`, or `tokenize`) to input text before storage.
 */
export function applyPiiPolicy(text: string, policy: PiiPolicy, hmacSecret?: string): PiiPolicyResult {
  if (!VALID_POLICIES.has(policy)) {
    throw new ValidationError(`invalid pii policy: ${String(policy)}`);
  }

  const detected = detectPii(text);
  if (policy === "allow" || detected.spans.length === 0) {
    return {
      text,
      policy,
      piiFlags: detected.piiFlags,
      spans: detected.spans,
      modified: false,
    };
  }

  const secret = hmacSecret && hmacSecret.length > 0 ? hmacSecret : DEFAULT_TOKENIZE_SECRET;
  const parts: string[] = [];
  let cursor = 0;

  for (const span of detected.spans) {
    if (span.start > cursor) {
      parts.push(text.slice(cursor, span.start));
    }
    if (policy === "redact") {
      parts.push(`[REDACTED:${span.type}]`);
    } else {
      parts.push(tokenizePiiValue(span.type, span.value, secret));
    }
    cursor = span.end;
  }

  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }

  return {
    text: parts.join(""),
    policy,
    piiFlags: detected.piiFlags,
    spans: detected.spans,
    modified: true,
  };
}
