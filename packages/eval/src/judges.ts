import type { EvalLlmClient } from "./llm.js";
import type { EvalQuestion, JudgeResult } from "./types.js";

/**
 * Official LongMemEval-S category-specific evaluation rubrics + abstention / LoCoMo / MEME rubrics.
 * Avoids home-grown ad-hoc shortcuts by enforcing category-specific grading criteria.
 */
const CATEGORY_RUBRICS: Record<string, string> = {
  "single-session-user":
    "Evaluate whether the model response accurately recalls the fact stated by the user in a single prior session. Minor phrasing differences are acceptable if the core fact matches the gold answer.",
  "single-session-assistant":
    "Evaluate whether the model response accurately recalls the information previously provided by the assistant. Both specific entities and key details must match.",
  "single-session-preference":
    "Evaluate whether the model response correctly reflects the user's stated preference, constraint, or personal style without contradicting it.",
  "knowledge-update":
    "Evaluate whether the model response reflects the LATEST updated fact after a change occurred. If the model answers with the outdated/superseded value instead of the updated value, mark it INCORRECT.",
  "temporal-reasoning":
    "Evaluate whether the model response demonstrates accurate temporal ordering, date/duration calculation, or time-scoped fact resolution relative to QUESTION_DATE. Off-by-wrong-period answers are INCORRECT.",
  "multi-session":
    "Evaluate whether the model response synthesizes all required pieces of information across multiple sessions accurately.",
  "abstention":
    "The ground truth is NOT present in the conversation history. Mark CORRECT only if the model clearly abstains or states the information is unavailable/not mentioned. Any fabricated answer is INCORRECT.",
  "cascade":
    "Evaluate whether the model identifies the downstream dependency impact caused by an updated or invalidated prerequisite fact.",
  "absence":
    "Evaluate whether the model recognizes the missing prerequisite or unstated fact rather than assuming it exists.",
};

export function buildOfficialJudgePrompt(
  question: EvalQuestion,
  predictedAnswer: string,
): string {
  const effectiveCategory = question.isAbstention ? "abstention" : question.category;
  const rubric =
    CATEGORY_RUBRICS[effectiveCategory] ??
    "Evaluate whether the model response is factually equivalent to the gold answer.";

  return [
    "EVAL_TASK:JUDGE",
    `BENCHMARK: ${question.benchmark}`,
    `CATEGORY: ${effectiveCategory}`,
    `RUBRIC: ${rubric}`,
    `QUESTION: ${question.query}`,
    `QUESTION_DATE: ${question.questionDate}`,
    `GOLD_ANSWER: ${question.goldAnswer}`,
    `ACCEPTED_ANSWERS: ${JSON.stringify(question.acceptedAnswers ?? [])}`,
    `MODEL_ANSWER: ${predictedAnswer}`,
    `IS_ABSTENTION: ${question.isAbstention}`,
    "Return strict JSON: {\"correct\": boolean, \"score\": number, \"reason\": string}.",
  ].join("\n");
}

export async function evaluateWithOfficialJudge(params: {
  judgeClient: EvalLlmClient;
  question: EvalQuestion;
  predictedAnswer: string;
  promptVersion: string;
  temperature?: number;
}): Promise<JudgeResult> {
  const prompt = buildOfficialJudgePrompt(params.question, params.predictedAnswer);
  const res = await params.judgeClient.complete({
    model: params.judgeClient.model,
    temperature: params.temperature ?? 0,
    responseFormat: "json",
    promptVersion: params.promptVersion,
    messages: [
      {
        role: "system",
        content:
          "You are an impartial benchmark evaluator executing the official category-specific judge rubric. Respond with valid JSON only.",
      },
      { role: "user", content: prompt },
    ],
  });

  let correct = false;
  let score = 0;
  let reason = "Judge response could not be parsed.";
  try {
    const cleaned = res.text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleaned) as { correct?: unknown; score?: unknown; reason?: unknown };
    correct = Boolean(parsed.correct);
    score = typeof parsed.score === "number" ? parsed.score : correct ? 1 : 0;
    reason = typeof parsed.reason === "string" ? parsed.reason : reason;
  } catch {
    correct = /\b(yes|correct|true)\b/i.test(res.text) && !/\b(incorrect|false|no)\b/i.test(res.text);
    score = correct ? 1 : 0;
    reason = `Fallback parse of judge text: ${res.text.slice(0, 160)}`;
  }

  return {
    correct,
    score,
    reason,
    promptVersion: params.promptVersion,
    tokensIn: res.tokensIn,
    tokensOut: res.tokensOut,
    apiTokensConsumed: res.apiTokensConsumed,
    cached: res.cached,
    costUsd: res.costUsd,
    latencyMs: res.latencyMs,
  };
}
