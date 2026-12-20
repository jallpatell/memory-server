import { resolveRelativeDate, toUtcDate } from "./bitemporal.js";

export interface ConversationTurn {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp?: string;
}

export interface QueryRewriteResult {
  originalQuery: string;
  rewrittenQuery: string;
  changed: boolean;
  resolvedEntities: string[];
  strategy: "none" | "pronoun" | "ellipsis" | "pronoun+ellipsis";
}

export interface TimeIntentResult {
  asOf?: string;
  timeRange?: {
    from?: string;
    to?: string;
  };
  matchedExpression?: string;
  cleanedQuery: string;
}

export interface MultiHopStep {
  hop: number;
  subquery: string;
  dependsOnHop?: number;
  extractBridgeEntity?: boolean;
}

export interface MultiHopPlan {
  originalQuery: string;
  isMultiHop: boolean;
  strategy: "single" | "conjunctive" | "bridge" | "comparison";
  hops: MultiHopStep[];
}

export interface MultiHopStageReport {
  hop: number;
  subquery: string;
  resolvedSubquery: string;
  status: "ok" | "timeout" | "error" | "skipped_budget";
  latencyMs: number;
  hitCount: number;
  bridgeEntities: string[];
  error?: string;
}

export interface ExecuteMultiHopOptions<THit> {
  maxHops?: number;
  totalBudgetMs?: number;
  perStageBudgetMs?: number;
  now?: () => number;
  extractBridge?: (hits: readonly THit[], hopQuery: string) => string[];
  dedupeKey?: (hit: THit) => string;
}

export interface MultiHopExecutionResult<THit> {
  plan: MultiHopPlan;
  hits: THit[];
  stages: MultiHopStageReport[];
  totalLatencyMs: number;
  budgetExceeded: boolean;
  degraded: boolean;
}

// ---- Query Rewriting (Pronoun & Ellipsis Resolution) -------------------------------------

const NON_ENTITY_CAPITALS = new Set([
  "I", "The", "A", "An", "This", "That", "These", "Those", "It", "Its", "He", "His", "Him",
  "She", "Her", "Hers", "They", "Them", "Their", "We", "Our", "You", "Your", "Yes", "No",
  "What", "Where", "When", "Who", "Whom", "Whose", "Which", "Why", "How", "Does", "Did", "Do",
  "Is", "Are", "Was", "Were", "Can", "Could", "Would", "Should", "Will", "Has", "Have", "Had",
  "And", "Or", "But", "If", "Then", "Else", "Because", "Since", "Before", "After", "During",
  "January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
  "Saturday", "Sunday", "Today", "Yesterday", "Tomorrow", "Currently", "Recently", "Actually",
  "Please", "Tell", "Show", "Find", "List", "Explain", "Describe", "Compare",
]);

const FEMALE_NAME_HINTS = new Set([
  "alice", "sarah", "sara", "priya", "emily", "emma", "olivia", "sophia", "maya", "elena",
  "rachel", "claire", "hannah", "anna", "maria", "lisa", "laura", "julia", "kate", "jane",
  "wife", "mother", "mom", "sister", "daughter", "aunt", "grandmother", "girlfriend",
]);

const MALE_NAME_HINTS = new Set([
  "bob", "marcus", "david", "john", "alex", "michael", "daniel", "james", "lucas", "liam",
  "noah", "ethan", "sam", "tom", "ben", "ryan", "eric", "mark", "paul", "peter",
  "husband", "father", "dad", "brother", "son", "uncle", "grandfather", "boyfriend",
]);

const PLACE_ORG_HINTS = new Set([
  "city", "town", "country", "state", "office", "company", "corp", "inc", "llc", "ltd",
  "labs", "studio", "university", "college", "hospital", "restaurant", "cafe", "hotel",
  "seattle", "tokyo", "london", "paris", "berlin", "boston", "austin", "kyoto", "nyc",
  "california", "texas", "japan", "france", "germany", "canada", "project", "service",
]);

interface CandidateEntity {
  text: string;
  kind: "female" | "male" | "person" | "place" | "thing";
}

function classifyEntity(text: string, contextAround: string): CandidateEntity["kind"] {
  const lower = text.toLowerCase();
  const ctxLower = contextAround.toLowerCase();
  const firstWord = lower.split(/\s+/)[0] ?? lower;

  if (FEMALE_NAME_HINTS.has(firstWord) || new RegExp(`\\b(wife|sister|mother|mom|daughter)\\s+${escapeRegex(lower)}\\b`).test(ctxLower)) {
    return "female";
  }
  if (MALE_NAME_HINTS.has(firstWord) || new RegExp(`\\b(husband|brother|father|dad|son)\\s+${escapeRegex(lower)}\\b`).test(ctxLower)) {
    return "male";
  }
  if (
    PLACE_ORG_HINTS.has(firstWord) ||
    lower.split(/\s+/).some((w) => PLACE_ORG_HINTS.has(w)) ||
    new RegExp(`\\b(in|at|to|from|visited|moved to|lives in)\\s+${escapeRegex(lower)}\\b`).test(ctxLower)
  ) {
    return "place";
  }
  if (/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+$/.test(text)) {
    return "person";
  }
  return "thing";
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractTurnEntities(turns: readonly ConversationTurn[]): CandidateEntity[] {
  const entities: CandidateEntity[] = [];
  const seen = new Set<string>();

  // Scan most recent turns first so recent antecedents win.
  for (let i = turns.length - 1; i >= 0; i--) {
    const content = turns[i]!.content;

    // 1. Relational phrases: "my wife Priya", "my manager Marcus Chen"
    for (const m of content.matchAll(/\b(?:my|our|the)\s+(wife|husband|partner|manager|boss|brother|sister|friend|doctor|mentor|colleague|company|team|project)\s+([A-Z][A-Za-z0-9_.-]+(?:\s+[A-Z][A-Za-z0-9_.-]+)?)/g)) {
      const rel = m[1]!.toLowerCase();
      const name = m[2]!.trim();
      if (!NON_ENTITY_CAPITALS.has(name) && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        const kind: CandidateEntity["kind"] =
          rel === "wife" || rel === "sister"
            ? "female"
            : rel === "husband" || rel === "brother"
              ? "male"
              : rel === "company" || rel === "team" || rel === "project"
                ? "thing"
                : classifyEntity(name, content);
        entities.push({ text: name, kind });
      }
    }

    // 2. Multi-word or single capitalized proper nouns / project names.
    for (const m of content.matchAll(/\b([A-Z][A-Za-z0-9_.-]{1,40}(?:\s+[A-Z][A-Za-z0-9_.-]{1,40}){0,2})\b/g)) {
      const cand = m[1]!.trim();
      const words = cand.split(/\s+/);
      const filteredWords = words.filter((w) => !NON_ENTITY_CAPITALS.has(w));
      if (filteredWords.length === 0) continue;
      const cleaned = filteredWords.join(" ");
      if (cleaned.length < 2) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entities.push({ text: cleaned, kind: classifyEntity(cleaned, content) });
    }

    // 3. Quoted phrases or hyphenated/scoped identifiers.
    for (const m of content.matchAll(/"([^"]{2,60})"/g)) {
      const cand = m[1]!.trim();
      if (cand && !seen.has(cand.toLowerCase())) {
        seen.add(cand.toLowerCase());
        entities.push({ text: cand, kind: "thing" });
      }
    }
  }

  return entities;
}

function toPossessive(entity: string): string {
  return entity.endsWith("s") || entity.endsWith("S") ? `${entity}'` : `${entity}'s`;
}

function pickEntityForPronoun(
  pronoun: string,
  entities: readonly CandidateEntity[],
): CandidateEntity | undefined {
  const p = pronoun.toLowerCase();
  if (p === "she" || p === "her" || p === "hers") {
    return (
      entities.find((e) => e.kind === "female") ??
      entities.find((e) => e.kind === "person") ??
      entities[0]
    );
  }
  if (p === "he" || p === "him" || p === "his") {
    return (
      entities.find((e) => e.kind === "male") ??
      entities.find((e) => e.kind === "person") ??
      entities[0]
    );
  }
  if (p === "they" || p === "them" || p === "their" || p === "theirs") {
    return (
      entities.find((e) => e.kind === "person" || e.kind === "female" || e.kind === "male" || e.kind === "thing") ??
      entities[0]
    );
  }
  if (p === "there") {
    return entities.find((e) => e.kind === "place") ?? entities[0];
  }
  if (p === "it" || p === "its") {
    return (
      entities.find((e) => e.kind === "thing" || e.kind === "place") ??
      entities[0]
    );
  }
  return entities[0];
}

function normalizeTurns(recentTurns?: readonly (ConversationTurn | string)[]): ConversationTurn[] {
  if (!recentTurns || recentTurns.length === 0) return [];
  return recentTurns
    .map((t) =>
      typeof t === "string"
        ? ({ role: "user", content: t } satisfies ConversationTurn)
        : t,
    )
    .filter((t) => t.content.trim().length > 0);
}

function isEllipticalQuery(query: string): boolean {
  const q = query.trim();
  if (/^(?:what|how)\s+about\b/i.test(q)) return true;
  if (/^(?:and|or|also|still)\b/i.test(q)) return true;
  if (/^(?:why|when|where|who|which(?:\s+one)?|any\s+updates?|what\s+else)\s*\??$/i.test(q)) return true;
  const wordCount = q.split(/\s+/).filter(Boolean).length;
  return wordCount <= 3 && !/\b(?:is|are|was|were|did|does|do|has|have|had|live|work|use|prefer|like)\b/i.test(q);
}

function extractAnchorClause(turns: readonly ConversationTurn[]): string | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (t.role === "user" || i === turns.length - 1) {
      const cleaned = t.content.trim().replace(/[?!.]+$/, "");
      if (cleaned.length >= 4) return cleaned;
    }
  }
  return null;
}

/**
 * Rewrite a conversational query by resolving third-person pronouns and elliptical
 * follow-ups ("What about in 2025?", "And his sister?") against recent turns.
 */
export function rewriteQuery(
  query: string,
  recentTurns?: readonly (ConversationTurn | string)[],
): QueryRewriteResult {
  const trimmed = query.trim();
  const turns = normalizeTurns(recentTurns);
  if (!trimmed || turns.length === 0) {
    return {
      originalQuery: query,
      rewrittenQuery: trimmed,
      changed: false,
      resolvedEntities: [],
      strategy: "none",
    };
  }

  const entities = extractTurnEntities(turns);
  const resolvedSet = new Set<string>();
  let working = trimmed;
  let usedPronoun = false;
  let usedEllipsis = false;

  // 1. Pronoun resolution (skip dummy expletives like "there is", "there are", "it is a fact that").
  if (entities.length > 0) {
    // Handle possessive vs object "her" carefully:
    working = working.replace(
      /\b(he|him|his|she|hers|her|they|them|their|theirs|it|its|there)\b(\s+(?:is|are|was|were|will|would|seems?|appears?|looks?)\b)?(\s+[a-z][a-z0-9_-]*)?/gi,
      (full, rawPronoun: string, expletiveVerb: string | undefined, nextWord: string | undefined, offset: number, source: string) => {
        const lower = rawPronoun.toLowerCase();
        // Skip existential dummy expletives: "there is/are/was/were" and inverted "is/are/was/were there"
        const prefix = source.slice(Math.max(0, offset - 12), offset);
        if (lower === "there" && (expletiveVerb || /\b(?:is|are|was|were|will|would)\s+$/i.test(prefix))) {
          return full;
        }
        const ent = pickEntityForPronoun(lower, entities);
        if (!ent) return full;

        resolvedSet.add(ent.text);
        usedPronoun = true;

        if (lower === "his" || lower === "hers" || lower === "their" || lower === "theirs" || lower === "its") {
          return `${toPossessive(ent.text)}${expletiveVerb ?? ""}${nextWord ?? ""}`;
        }
        if (lower === "her") {
          // "her office" -> "Alice's office"; "told her" -> "told Alice"
          if (nextWord && !expletiveVerb) {
            return `${toPossessive(ent.text)}${nextWord}`;
          }
          return `${ent.text}${expletiveVerb ?? ""}${nextWord ?? ""}`;
        }
        if (lower === "there") {
          return `${ent.text}${expletiveVerb ?? ""}${nextWord ?? ""}`;
        }
        return `${ent.text}${expletiveVerb ?? ""}${nextWord ?? ""}`;
      },
    );
  }

  // 2. Ellipsis resolution for short follow-up questions.
  if (isEllipticalQuery(working)) {
    const anchor = extractAnchorClause(turns);
    if (anchor) {
      const strippedFollowUp = working
        .replace(/^(?:what\s+about|how\s+about|and\s+what\s+about|and|or|also)\s+/i, "")
        .replace(/[?!.]+$/, "")
        .trim();

      if (/^(?:why|when|where|who|which(?:\s+one)?|any\s+updates?|what\s+else)\s*\??$/i.test(working)) {
        const qWord = working.replace(/\?+$/, "").trim();
        working = `${qWord}: ${anchor}`;
        usedEllipsis = true;
      } else if (strippedFollowUp.length > 0) {
        // If anchor has a trailing temporal modifier and follow-up supplies a new temporal modifier, swap it cleanly.
        const temporalTailRe = /\s+(?:in\s+(?:19|20)\d{2}|last\s+(?:year|month|week|[a-z]+)|yesterday|today|before\s+.+|since\s+.+)$/i;
        const followUpIsTemporal = /^(?:in\s+(?:19|20)\d{2}|last\s+.+|yesterday|today|before\s+.+|since\s+.+)$/i.test(strippedFollowUp);
        if (followUpIsTemporal && temporalTailRe.test(anchor)) {
          working = `${anchor.replace(temporalTailRe, "")} ${strippedFollowUp}?`;
        } else if (entities.length > 0 && !working.toLowerCase().includes(entities[0]!.text.toLowerCase())) {
          resolvedSet.add(entities[0]!.text);
          working = `${anchor} (${strippedFollowUp})`;
        } else {
          working = `${anchor} ${strippedFollowUp}`;
        }
        usedEllipsis = true;
      }
    }
  }

  working = working.replace(/\s+/g, " ").trim().slice(0, 1_000);
  const changed = working !== trimmed;
  const strategy: QueryRewriteResult["strategy"] =
    usedPronoun && usedEllipsis
      ? "pronoun+ellipsis"
      : usedPronoun
        ? "pronoun"
        : usedEllipsis
          ? "ellipsis"
          : "none";

  return {
    originalQuery: query,
    rewrittenQuery: working,
    changed,
    resolvedEntities: [...resolvedSet],
    strategy,
  };
}

// ---- Time-Intent Parser ------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
};

const MONTH_PATTERN =
  "(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)";

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
}

function endOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999));
}

function addUtcDays(d: Date, days: number): Date {
  const out = new Date(d.getTime());
  out.setUTCDate(out.getUTCDate() + days);
  return out;
}

function monthBoundsUtc(year: number, monthIndex: number): { from: Date; to: Date } {
  const from = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0, 0));
  const nextMonth = new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0, 0));
  const to = new Date(nextMonth.getTime() - 1);
  return { from, to };
}

function yearBoundsUtc(year: number): { from: Date; to: Date } {
  return {
    from: new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0)),
    to: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
  };
}

function stripMatchedPhrase(query: string, matchText: string): string {
  return query
    .replace(matchText, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([?.!,;:])/g, "$1")
    .trim();
}

function resolveLastNamedMonth(monthName: string, ref: Date): { from: Date; to: Date } | null {
  const monthIdx = MONTHS[monthName.toLowerCase()];
  if (monthIdx === undefined) return null;
  const refYear = ref.getUTCFullYear();
  const refMonth = ref.getUTCMonth();
  const targetYear = refMonth > monthIdx ? refYear : refYear - 1;
  return monthBoundsUtc(targetYear, monthIdx);
}

/**
 * Parse natural-language temporal intent from a search query relative to `referenceNow`
 * into `{ asOf?, timeRange? }` suitable for bitemporal retrieval.
 */
export function parseTimeIntent(
  query: string,
  referenceNow: Date | string = new Date(),
): TimeIntentResult {
  const ref = toUtcDate(referenceNow);
  const trimmed = query.trim();
  if (!trimmed) {
    return { cleanedQuery: "" };
  }

  // 1. Explicit "as of <date/month/year>"
  const asOfMatch = new RegExp(
    `\\bas\\s+of\\s+(\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?|${MONTH_PATTERN}\\s+(?:19|20)\\d{2}|(?:19|20)\\d{2}|yesterday|today|last\\s+week)\\b`,
    "i",
  ).exec(trimmed);
  if (asOfMatch) {
    const resolved = resolveRelativeDate(asOfMatch[1]!, ref);
    if (resolved) {
      return {
        asOf: resolved.validFrom.toISOString(),
        matchedExpression: asOfMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, asOfMatch[0]),
      };
    }
  }

  // 2. "between <expr> and <expr>" or "from <expr> to <expr>"
  const rangeMatch = /\b(?:between|from)\s+(\d{4}-\d{2}-\d{2}|(?:19|20)\d{2})\s+(?:and|to|through|until|-)\s+(\d{4}-\d{2}-\d{2}|(?:19|20)\d{2})\b/i.exec(
    trimmed,
  );
  if (rangeMatch) {
    const startIsYear = /^\d{4}$/.test(rangeMatch[1]!);
    const endIsYear = /^\d{4}$/.test(rangeMatch[2]!);
    const fromDate = startIsYear
      ? yearBoundsUtc(Number(rangeMatch[1])).from
      : resolveRelativeDate(rangeMatch[1]!, ref)?.validFrom;
    const toDate = endIsYear
      ? yearBoundsUtc(Number(rangeMatch[2])).to
      : resolveRelativeDate(rangeMatch[2]!, ref)
        ? endOfUtcDay(resolveRelativeDate(rangeMatch[2]!, ref)!.validFrom)
        : undefined;
    if (fromDate && toDate && toDate >= fromDate) {
      return {
        timeRange: { from: fromDate.toISOString(), to: toDate.toISOString() },
        matchedExpression: rangeMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, rangeMatch[0]),
      };
    }
  }

  // 3. "before <month year | last month | month | year | ISO date>"
  const beforeMatch = new RegExp(
    `\\b(?:before|prior\\s+to|until)\\s+(last\\s+${MONTH_PATTERN}|${MONTH_PATTERN}\\s+(?:19|20)\\d{2}|${MONTH_PATTERN}|\\d{4}-\\d{2}-\\d{2}|(?:19|20)\\d{2}|yesterday|last\\s+week)\\b`,
    "i",
  ).exec(trimmed);
  if (beforeMatch) {
    const expr = beforeMatch[1]!.trim();
    const lastNamed = new RegExp(`^last\\s+(${MONTH_PATTERN})$`, "i").exec(expr);
    let boundaryStart: Date | null = null;
    if (lastNamed) {
      boundaryStart = resolveLastNamedMonth(lastNamed[1]!, ref)?.from ?? null;
    } else if (MONTHS[expr.toLowerCase()] !== undefined) {
      const mIdx = MONTHS[expr.toLowerCase()]!;
      const y = ref.getUTCMonth() >= mIdx ? ref.getUTCFullYear() : ref.getUTCFullYear() - 1;
      boundaryStart = monthBoundsUtc(y, mIdx).from;
    } else {
      boundaryStart = resolveRelativeDate(expr, ref)?.validFrom ?? null;
    }
    if (boundaryStart) {
      const exclusiveTo = new Date(boundaryStart.getTime() - 1);
      return {
        timeRange: { to: exclusiveTo.toISOString() },
        matchedExpression: beforeMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, beforeMatch[0]),
      };
    }
  }

  // 4. "since <ISO date | month year | last month | year | yesterday | last week>"
  const sinceMatch = new RegExp(
    `\\b(?:since|after|from)\\s+(last\\s+${MONTH_PATTERN}|${MONTH_PATTERN}\\s+(?:19|20)\\d{2}|\\d{4}-\\d{2}-\\d{2}(?:T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?|(?:19|20)\\d{2}|yesterday|last\\s+week|last\\s+month)\\b`,
    "i",
  ).exec(trimmed);
  if (sinceMatch) {
    const expr = sinceMatch[1]!.trim();
    const lastNamed = new RegExp(`^last\\s+(${MONTH_PATTERN})$`, "i").exec(expr);
    let fromDate: Date | null = null;
    if (lastNamed) {
      fromDate = resolveLastNamedMonth(lastNamed[1]!, ref)?.from ?? null;
    } else {
      fromDate = resolveRelativeDate(expr, ref)?.validFrom ?? null;
    }
    if (fromDate) {
      return {
        timeRange: { from: fromDate.toISOString() },
        matchedExpression: sinceMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, sinceMatch[0]),
      };
    }
  }

  // 5. "last <Month>" (e.g. "last March")
  const lastMonthNameMatch = new RegExp(`\\blast\\s+(${MONTH_PATTERN})\\b`, "i").exec(trimmed);
  if (lastMonthNameMatch) {
    const bounds = resolveLastNamedMonth(lastMonthNameMatch[1]!, ref);
    if (bounds) {
      return {
        timeRange: { from: bounds.from.toISOString(), to: bounds.to.toISOString() },
        matchedExpression: lastMonthNameMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, lastMonthNameMatch[0]),
      };
    }
  }

  // 6. "last week" / "last month" / "last year"
  const lastPeriodMatch = /\blast\s+(week|month|year)\b/i.exec(trimmed);
  if (lastPeriodMatch) {
    const unit = lastPeriodMatch[1]!.toLowerCase();
    if (unit === "week") {
      const from = addUtcDays(startOfUtcDay(ref), -7);
      return {
        timeRange: { from: from.toISOString(), to: ref.toISOString() },
        matchedExpression: lastPeriodMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, lastPeriodMatch[0]),
      };
    }
    if (unit === "month") {
      const bounds = monthBoundsUtc(ref.getUTCFullYear(), ref.getUTCMonth() - 1);
      return {
        timeRange: { from: bounds.from.toISOString(), to: bounds.to.toISOString() },
        matchedExpression: lastPeriodMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, lastPeriodMatch[0]),
      };
    }
    if (unit === "year") {
      const bounds = yearBoundsUtc(ref.getUTCFullYear() - 1);
      return {
        timeRange: { from: bounds.from.toISOString(), to: bounds.to.toISOString() },
        matchedExpression: lastPeriodMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, lastPeriodMatch[0]),
      };
    }
  }

  // 7. "yesterday"
  const yesterdayMatch = /\byesterday\b/i.exec(trimmed);
  if (yesterdayMatch) {
    const yDay = addUtcDays(startOfUtcDay(ref), -1);
    return {
      timeRange: { from: yDay.toISOString(), to: endOfUtcDay(yDay).toISOString() },
      matchedExpression: yesterdayMatch[0],
      cleanedQuery: stripMatchedPhrase(trimmed, yesterdayMatch[0]),
    };
  }

  // 8. "in <Month> <Year>" / "during <Month> <Year>"
  const monthYearMatch = new RegExp(`\\b(?:in|during)\\s+(${MONTH_PATTERN})\\s+((?:19|20)\\d{2})\\b`, "i").exec(trimmed);
  if (monthYearMatch) {
    const mIdx = MONTHS[monthYearMatch[1]!.toLowerCase()]!;
    const bounds = monthBoundsUtc(Number(monthYearMatch[2]), mIdx);
    return {
      timeRange: { from: bounds.from.toISOString(), to: bounds.to.toISOString() },
      matchedExpression: monthYearMatch[0],
      cleanedQuery: stripMatchedPhrase(trimmed, monthYearMatch[0]),
    };
  }

  // 9. "in <Year>" / "during <Year>" (e.g. "in 2025")
  const inYearMatch = /\b(?:in|during)\s+((?:19|20)\d{2})\b/i.exec(trimmed);
  if (inYearMatch) {
    const bounds = yearBoundsUtc(Number(inYearMatch[1]));
    return {
      timeRange: { from: bounds.from.toISOString(), to: bounds.to.toISOString() },
      matchedExpression: inYearMatch[0],
      cleanedQuery: stripMatchedPhrase(trimmed, inYearMatch[0]),
    };
  }

  // 10. Explicit "on <YYYY-MM-DD>"
  const onIsoMatch = /\bon\s+(\d{4}-\d{2}-\d{2})\b/i.exec(trimmed);
  if (onIsoMatch) {
    const resolved = resolveRelativeDate(onIsoMatch[1]!, ref);
    if (resolved) {
      return {
        timeRange: {
          from: resolved.validFrom.toISOString(),
          to: endOfUtcDay(resolved.validFrom).toISOString(),
        },
        matchedExpression: onIsoMatch[0],
        cleanedQuery: stripMatchedPhrase(trimmed, onIsoMatch[0]),
      };
    }
  }

  // 11. Present-tense explicit "currently" / "right now"
  const nowMatch = /\b(?:currently|right\s+now)\b/i.exec(trimmed);
  if (nowMatch) {
    return {
      asOf: ref.toISOString(),
      matchedExpression: nowMatch[0],
      cleanedQuery: stripMatchedPhrase(trimmed, nowMatch[0]),
    };
  }

  return { cleanedQuery: trimmed };
}

// ---- Bounded Multi-Hop Query Planning & Execution ----------------------------------------

/**
 * Plan up to `maxHops` (default 3, bounded 1..5) retrieval subqueries for comparison,
 * conjunctive, or possessive/bridge multi-hop questions.
 */
export function planMultiHopSubqueries(query: string, maxHops = 3): MultiHopPlan {
  const trimmed = query.trim();
  const hopCap = Math.max(1, Math.min(5, Math.floor(maxHops)));
  if (!trimmed || hopCap === 1) {
    return {
      originalQuery: query,
      isMultiHop: false,
      strategy: "single",
      hops: trimmed ? [{ hop: 1, subquery: trimmed }] : [],
    };
  }

  // 1. Comparison: "compare X and Y" / "difference between X and Y"
  const compareMatch = /^(?:compare|what(?:'s| is)\s+the\s+difference\s+between)\s+(.+?)\s+(?:and|vs\.?|versus)\s+(.+?)\s*\??$/i.exec(
    trimmed,
  );
  if (compareMatch) {
    const left = compareMatch[1]!.trim();
    const right = compareMatch[2]!.trim();
    if (left && right) {
      const hops: MultiHopStep[] = [
        { hop: 1, subquery: left },
        { hop: 2, subquery: right },
      ].slice(0, hopCap);
      return {
        originalQuery: query,
        isMultiHop: hops.length > 1,
        strategy: "comparison",
        hops,
      };
    }
  }

  // 2. Possessive / relational bridge:
  //    e.g. "What city does Alice's manager live in?" / "Where does the author of Project Apollo work?"
  const possessiveBridge = /^(what|where|which|when|who)\s+(?:([a-z\s]+?)\s+)?(?:does|did|is|was)\s+([A-Z][A-Za-z0-9_.-]+(?:\s+[A-Z][A-Za-z0-9_.-]+)?)'s\s+([a-z][a-z\s]{1,30}?)\s+(.+?)\??$/i.exec(
    trimmed,
  );
  if (possessiveBridge && hopCap >= 2) {
    const owner = possessiveBridge[3]!.trim();
    const relation = possessiveBridge[4]!.trim();
    const tail = possessiveBridge[5]!.trim();
    const qHead = possessiveBridge[1]!.toLowerCase();
    const qFocus = possessiveBridge[2]?.trim() ? `${qHead} ${possessiveBridge[2].trim()}` : qHead;
    return {
      originalQuery: query,
      isMultiHop: true,
      strategy: "bridge",
      hops: [
        {
          hop: 1,
          subquery: `Who is ${owner}'s ${relation}?`,
          extractBridgeEntity: true,
        },
        {
          hop: 2,
          subquery: `${qFocus} {bridge} ${tail}?`,
          dependsOnHop: 1,
        },
      ],
    };
  }

  const ofBridge = /^(what|where|which|when|who)\s+(?:does|did|is|was)\s+the\s+([a-z\s]{2,30}?)\s+of\s+([A-Z][A-Za-z0-9_.-]+(?:\s+[A-Z][A-Za-z0-9_.-]+)*)\s+(.+?)\??$/i.exec(
    trimmed,
  );
  if (ofBridge && hopCap >= 2) {
    const role = ofBridge[2]!.trim();
    const target = ofBridge[3]!.trim();
    const tail = ofBridge[4]!.trim();
    return {
      originalQuery: query,
      isMultiHop: true,
      strategy: "bridge",
      hops: [
        {
          hop: 1,
          subquery: `Who is the ${role} of ${target}?`,
          extractBridgeEntity: true,
        },
        {
          hop: 2,
          subquery: `${ofBridge[1]!.toLowerCase()} {bridge} ${tail}?`,
          dependsOnHop: 1,
        },
      ],
    };
  }

  // 3. Conjunctive multi-part queries separated by ";", ", and ", or " and <question/clause>"
  const parts = trimmed
    .split(/\s*(?:;|\band\s+also\b|\band\s+(?=(?:what|where|when|who|which|why|how)\b)|,\s*and\s+)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4);

  if (parts.length > 1) {
    const hops = parts.slice(0, hopCap).map((subquery, idx) => ({
      hop: idx + 1,
      subquery,
    }));
    return {
      originalQuery: query,
      isMultiHop: true,
      strategy: "conjunctive",
      hops,
    };
  }

  return {
    originalQuery: query,
    isMultiHop: false,
    strategy: "single",
    hops: [{ hop: 1, subquery: trimmed }],
  };
}

function defaultExtractBridge(hits: readonly unknown[], hopQuery: string): string[] {
  const hopLower = hopQuery.toLowerCase();
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const text =
      typeof hit === "string"
        ? hit
        : (hit as { text?: string; memory?: { text?: string } })?.memory?.text ??
          (hit as { text?: string })?.text ??
          "";
    if (!text) continue;
    for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9_.-]{1,40}(?:\s+[A-Z][A-Za-z0-9_.-]{1,40})?)\b/g)) {
      const ent = m[1]!.trim();
      const lower = ent.toLowerCase();
      if (NON_ENTITY_CAPITALS.has(ent)) continue;
      if (hopLower.includes(lower)) continue;
      if (!seen.has(lower)) {
        seen.add(lower);
        candidates.push(ent);
      }
    }
  }
  return candidates.slice(0, 3);
}

function defaultDedupeKey<THit>(hit: THit, idx: number): string {
  if (hit && typeof hit === "object") {
    const obj = hit as { id?: string; key?: string; memory?: { namespace?: string; key?: string; text?: string } };
    if (obj.memory?.namespace && obj.memory?.key) return `${obj.memory.namespace}:${obj.memory.key}`;
    if (obj.id) return String(obj.id);
    if (obj.key) return String(obj.key);
  }
  return `hit:${idx}:${JSON.stringify(hit)}`;
}

async function runWithStageTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
): Promise<T> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(ac.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`multi-hop stage timed out after ${budgetMs}ms`);
          err.name = "TimeoutError";
          ac.abort(err);
          reject(err);
        }, Math.max(1, Math.floor(budgetMs)));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Execute a multi-hop query plan with strict per-stage and total time-budget guardrails.
 */
export async function executeMultiHop<THit>(
  planOrQuery: MultiHopPlan | string,
  searchFn: (subquery: string, ctx: { hop: number; timeoutMs: number; signal: AbortSignal }) => Promise<THit[]>,
  opts: ExecuteMultiHopOptions<THit> = {},
): Promise<MultiHopExecutionResult<THit>> {
  const now = opts.now ?? (() => performance.now());
  const startMs = now();
  const totalBudgetMs = Math.max(10, opts.totalBudgetMs ?? 1_500);
  const perStageBudgetMs = Math.max(5, opts.perStageBudgetMs ?? 500);
  const plan = typeof planOrQuery === "string" ? planMultiHopSubqueries(planOrQuery, opts.maxHops ?? 3) : planOrQuery;

  const extractBridge = opts.extractBridge ?? defaultExtractBridge;
  const dedupeKey = opts.dedupeKey ?? defaultDedupeKey;

  const stages: MultiHopStageReport[] = [];
  const bridgeByHop = new Map<number, string[]>();
  const mergedHits: THit[] = [];
  const seenHits = new Set<string>();
  let budgetExceeded = false;
  let degraded = false;

  for (let i = 0; i < plan.hops.length; i++) {
    const step = plan.hops[i]!;
    const elapsedTotal = now() - startMs;
    const remainingTotal = totalBudgetMs - elapsedTotal;

    if (remainingTotal <= 1) {
      budgetExceeded = true;
      degraded = true;
      for (let j = i; j < plan.hops.length; j++) {
        const remStep = plan.hops[j]!;
        stages.push({
          hop: remStep.hop,
          subquery: remStep.subquery,
          resolvedSubquery: remStep.subquery,
          status: "skipped_budget",
          latencyMs: 0,
          hitCount: 0,
          bridgeEntities: [],
        });
      }
      break;
    }

    let resolvedSubquery = step.subquery;
    if (step.dependsOnHop !== undefined) {
      const bridges = bridgeByHop.get(step.dependsOnHop) ?? [];
      if (bridges.length === 0) {
        resolvedSubquery = step.subquery.replace(/\{bridge\}/g, "").replace(/\s+/g, " ").trim();
      } else {
        resolvedSubquery = step.subquery.replace(/\{bridge\}/g, bridges[0]!);
      }
    }

    const stageBudget = Math.min(perStageBudgetMs, remainingTotal);
    const stageStart = now();
    try {
      const stageHits = await runWithStageTimeout(
        (signal) => searchFn(resolvedSubquery, { hop: step.hop, timeoutMs: stageBudget, signal }),
        stageBudget,
      );
      const stageLatency = Math.max(0, now() - stageStart);
      const bridges = step.extractBridgeEntity ? extractBridge(stageHits, resolvedSubquery) : [];
      if (bridges.length > 0) bridgeByHop.set(step.hop, bridges);

      for (let hIdx = 0; hIdx < stageHits.length; hIdx++) {
        const h = stageHits[hIdx]!;
        const k = dedupeKey(h, mergedHits.length + hIdx);
        if (!seenHits.has(k)) {
          seenHits.add(k);
          mergedHits.push(h);
        }
      }

      stages.push({
        hop: step.hop,
        subquery: step.subquery,
        resolvedSubquery,
        status: "ok",
        latencyMs: Math.round(stageLatency * 100) / 100,
        hitCount: stageHits.length,
        bridgeEntities: bridges,
      });
    } catch (err) {
      const stageLatency = Math.max(0, now() - stageStart);
      const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      if (isTimeout) budgetExceeded = true;
      degraded = true;
      stages.push({
        hop: step.hop,
        subquery: step.subquery,
        resolvedSubquery,
        status: isTimeout ? "timeout" : "error",
        latencyMs: Math.round(stageLatency * 100) / 100,
        hitCount: 0,
        bridgeEntities: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    plan,
    hits: mergedHits,
    stages,
    totalLatencyMs: Math.round((now() - startMs) * 100) / 100,
    budgetExceeded,
    degraded,
  };
}
