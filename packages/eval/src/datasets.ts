import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BenchmarkName,
  EvalQuestion,
  EvalSession,
  EvalTurn,
  ExtractionBatchSample,
  LoadedBenchmarkDataset,
} from "./types.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DATASETS_DIR = resolve(THIS_DIR, "../datasets");

export const DEFAULT_DATASET_FILES: Record<BenchmarkName, string> = {
  "longmemeval-s": "longmemeval-s-sample.json",
  locomo: "locomo-sample.json",
  "meme-dependency": "meme-dependency-sample.json",
  abstention: "abstention-sample.json",
  extraction: "extraction-labelled.json",
};

function sha256File(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function normalizeTurn(raw: Record<string, unknown>, idx: number): EvalTurn {
  const roleRaw = String(raw["role"] ?? "user").toLowerCase();
  const role: EvalTurn["role"] =
    roleRaw === "assistant" || roleRaw === "system" || roleRaw === "tool" ? roleRaw : "user";
  return {
    role,
    content: String(raw["content"] ?? raw["text"] ?? ""),
    timestamp: raw["timestamp"] ? String(raw["timestamp"]) : undefined,
    messageId: raw["messageId"] ? String(raw["messageId"]) : `turn-${idx + 1}`,
    hasAnswer: typeof raw["has_answer"] === "boolean" ? raw["has_answer"] : Boolean(raw["hasAnswer"]),
  };
}

/**
 * Loads LongMemEval-S in either normalized EvalQuestion[] format or official raw LongMemEval-S JSON
 * (`question_id`, `question_type`, `question`, `question_date`, `answer`, `answer_session_ids`, `haystack_sessions`, ...).
 */
export function loadLongMemEvalDataset(filePath: string): LoadedBenchmarkDataset {
  const rawText = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(rawText) as unknown;
  const rows: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { questions?: unknown }).questions)
      ? ((parsed as { questions: Array<Record<string, unknown>> }).questions)
      : [];

  const questions: EvalQuestion[] = rows.map((row, idx) => {
    if ("sessions" in row && "query" in row) {
      const q = row as unknown as EvalQuestion;
      return {
        ...q,
        benchmark: "longmemeval-s",
        isAbstention: Boolean(q.isAbstention || q.id.endsWith("_abs")),
      };
    }

    const qid = String(row["question_id"] ?? `lme-${idx + 1}`);
    const haystackSessions = (row["haystack_sessions"] as Array<Array<Record<string, unknown>>> | undefined) ?? [];
    const haystackDates = (row["haystack_dates"] as string[] | undefined) ?? [];
    const haystackIds = (row["haystack_session_ids"] as string[] | undefined) ?? [];

    const sessions: EvalSession[] = haystackSessions.map((turns, sIdx) => ({
      sessionId: haystackIds[sIdx] ?? `session-${sIdx + 1}`,
      timestamp: haystackDates[sIdx] ?? String(row["question_date"] ?? "2026-01-01T00:00:00Z"),
      turns: turns.map((t, tIdx) => normalizeTurn(t, tIdx)),
    }));

    return {
      id: qid,
      benchmark: "longmemeval-s",
      category: String(row["question_type"] ?? "single-session-user"),
      query: String(row["question"] ?? ""),
      questionDate: String(row["question_date"] ?? "2026-01-01T00:00:00Z"),
      goldAnswer: String(row["answer"] ?? ""),
      isAbstention: qid.endsWith("_abs") || Boolean(row["is_abstention"]),
      goldEvidenceSessionIds: ((row["answer_session_ids"] as unknown[]) ?? []).map(String),
      sessions,
    };
  });

  return {
    benchmark: "longmemeval-s",
    sourcePath: filePath,
    sha256: sha256File(rawText),
    questions,
    filteredOutCount: 0,
    notes: [
      "LongMemEval-S 6-category benchmark with official category-specific judges and abstention support.",
    ],
  };
}

const LOCOMO_CATEGORY_MAP: Record<number, string> = {
  1: "single-hop",
  2: "temporal",
  3: "open-domain",
  4: "multi-hop",
  5: "adversarial",
};

/**
 * Loads LoCoMo non-adversarial subset (excludes category 5 adversarial questions).
 * Supports both normalized EvalQuestion[] fixtures and raw LoCoMo (`locomo10.json`) conversation objects.
 */
export function loadLoCoMoDataset(filePath: string): LoadedBenchmarkDataset {
  const rawText = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(rawText) as unknown;
  const items: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { questions?: unknown }).questions)
      ? ((parsed as { questions: Array<Record<string, unknown>> }).questions)
      : [];

  const questions: EvalQuestion[] = [];
  let filteredOutCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if ("sessions" in item && "query" in item) {
      const cat = String(item["category"] ?? "");
      if (cat.toLowerCase() === "adversarial" || item["adversarial"] === true) {
        filteredOutCount++;
        continue;
      }
      const q = item as unknown as EvalQuestion;
      questions.push({
        ...q,
        benchmark: "locomo",
        isAbstention: Boolean(q.isAbstention),
      });
      continue;
    }

    // Raw LoCoMo conversation record: { sample_id, conversation: { session_1, session_1_date_time, ... }, qa: [...] }
    const conv = (item["conversation"] as Record<string, unknown> | undefined) ?? {};
    const sessions: EvalSession[] = [];
    for (const [k, v] of Object.entries(conv)) {
      const match = k.match(/^session_(\d+)$/);
      if (!match || !Array.isArray(v)) continue;
      const num = match[1]!;
      const dateVal = String(conv[`session_${num}_date_time`] ?? "2026-01-01T00:00:00Z");
      sessions.push({
        sessionId: `${item["sample_id"] ?? i}-session-${num}`,
        timestamp: dateVal,
        turns: (v as Array<Record<string, unknown>>).map((t, tIdx) => ({
          role: "user",
          content: `${t["speaker"] ? `${t["speaker"]}: ` : ""}${String(t["text"] ?? "")}`,
          messageId: t["dia_id"] ? String(t["dia_id"]) : `turn-${tIdx + 1}`,
          timestamp: dateVal,
        })),
      });
    }

    const qas = (item["qa"] as Array<Record<string, unknown>> | undefined) ?? [];
    for (let qIdx = 0; qIdx < qas.length; qIdx++) {
      const qa = qas[qIdx]!;
      const catNum = Number(qa["category"] ?? 1);
      if (catNum === 5 || String(qa["category"]).toLowerCase() === "adversarial") {
        filteredOutCount++;
        continue;
      }
      const evidenceRaw = (qa["evidence"] as unknown[] | undefined) ?? [];
      questions.push({
        id: `${item["sample_id"] ?? `locomo-${i}`}-q${qIdx + 1}`,
        benchmark: "locomo",
        category: LOCOMO_CATEGORY_MAP[catNum] ?? String(qa["category"] ?? "single-hop"),
        query: String(qa["question"] ?? ""),
        questionDate: sessions[sessions.length - 1]?.timestamp ?? "2026-01-01T00:00:00Z",
        goldAnswer: String(qa["answer"] ?? ""),
        isAbstention: false,
        goldEvidenceSessionIds: evidenceRaw.map(String),
        sessions,
      });
    }
  }

  return {
    benchmark: "locomo",
    sourcePath: filePath,
    sha256: sha256File(rawText),
    questions,
    filteredOutCount,
    notes: [
      "LoCoMo non-adversarial subset (category 5 adversarial items excluded).",
      "Reference caveat: Penfield Labs audit identified 99/1,540 (6.4%) answer-key errors; deltas < 2-3% are within noise floor.",
    ],
  };
}

export function loadSimpleQuestionDataset(
  benchmark: "meme-dependency" | "abstention",
  filePath: string,
): LoadedBenchmarkDataset {
  const rawText = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(rawText) as { questions?: EvalQuestion[] } | EvalQuestion[];
  const rawQuestions = Array.isArray(parsed) ? parsed : (parsed.questions ?? []);
  const questions: EvalQuestion[] = rawQuestions.map((q) => ({
    ...q,
    benchmark,
    isAbstention: benchmark === "abstention" ? Boolean(q.isAbstention) : Boolean(q.isAbstention),
  }));

  return {
    benchmark,
    sourcePath: filePath,
    sha256: sha256File(rawText),
    questions,
    filteredOutCount: 0,
    notes:
      benchmark === "meme-dependency"
        ? ["MEME-style dependency reasoning episodes testing cascades and absence detection."]
        : ["Calibrated abstention benchmark verifying refusal when evidence is absent."],
  };
}

export function loadExtractionDataset(filePath: string): LoadedBenchmarkDataset {
  const rawText = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(rawText) as
    | { samples?: ExtractionBatchSample[] }
    | ExtractionBatchSample[];
  const samples = Array.isArray(parsed) ? parsed : (parsed.samples ?? []);
  return {
    benchmark: "extraction",
    sourcePath: filePath,
    sha256: sha256File(rawText),
    questions: [],
    extractionSamples: samples,
    filteredOutCount: 0,
    notes: [
      "Hand-labelled conversation extraction sample measuring precision, recall, duplicate rate, and supersession flagging.",
    ],
  };
}

export function loadBenchmarkDataset(
  benchmark: BenchmarkName,
  overridePath?: string,
  datasetsDir = DEFAULT_DATASETS_DIR,
): LoadedBenchmarkDataset {
  const filePath = overridePath ?? resolve(datasetsDir, DEFAULT_DATASET_FILES[benchmark]);
  switch (benchmark) {
    case "longmemeval-s":
      return loadLongMemEvalDataset(filePath);
    case "locomo":
      return loadLoCoMoDataset(filePath);
    case "meme-dependency":
      return loadSimpleQuestionDataset("meme-dependency", filePath);
    case "abstention":
      return loadSimpleQuestionDataset("abstention", filePath);
    case "extraction":
      return loadExtractionDataset(filePath);
  }
}
