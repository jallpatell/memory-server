import { describe, expect, it } from "vitest";
import {
  estimateTokens,
  mcnemarExactTest,
  summarizeLatency,
  wilsonInterval,
} from "../src/stats.js";

describe("stats: McNemar exact test & Wilson CI", () => {
  it("computes exact two-sided McNemar binomial p-values", () => {
    // b = 10, c = 0 => 2 * (0.5)^10 = 2 / 1024 = 0.001953125
    const pairs = [
      ...Array.from({ length: 10 }, () => ({ aCorrect: true, bCorrect: false })),
      ...Array.from({ length: 15 }, () => ({ aCorrect: true, bCorrect: true })),
      ...Array.from({ length: 5 }, () => ({ aCorrect: false, bCorrect: false })),
    ];
    const res = mcnemarExactTest(pairs);
    expect(res.n).toBe(30);
    expect(res.aOnlyCorrect).toBe(10);
    expect(res.bOnlyCorrect).toBe(0);
    expect(res.bothCorrect).toBe(15);
    expect(res.bothWrong).toBe(5);
    expect(res.pValue).toBeCloseTo(0.001953125, 8);
    expect(res.significantAt05).toBe(true);
    expect(res.significantAt01).toBe(true);
  });

  it("handles zero discordant pairs and symmetric discordant pairs", () => {
    const identical = mcnemarExactTest([
      { aCorrect: true, bCorrect: true },
      { aCorrect: false, bCorrect: false },
    ]);
    expect(identical.pValue).toBe(1);
    expect(identical.oddsRatio).toBeNull();
    expect(identical.significantAt05).toBe(false);

    const symmetric = mcnemarExactTest([
      ...Array.from({ length: 6 }, () => ({ aCorrect: true, bCorrect: false })),
      ...Array.from({ length: 6 }, () => ({ aCorrect: false, bCorrect: true })),
    ]);
    expect(symmetric.pValue).toBeCloseTo(1, 6);
    expect(symmetric.oddsRatio).toBe(1);
    expect(symmetric.significantAt05).toBe(false);
  });

  it("handles large sample counts without floating-point overflow", () => {
    // 500 questions: b = 140, c = 80 => m = 220 (far beyond 170! factorial limit)
    const pairs = [
      ...Array.from({ length: 140 }, () => ({ aCorrect: true, bCorrect: false })),
      ...Array.from({ length: 80 }, () => ({ aCorrect: false, bCorrect: true })),
      ...Array.from({ length: 280 }, () => ({ aCorrect: true, bCorrect: true })),
    ];
    const res = mcnemarExactTest(pairs);
    expect(Number.isFinite(res.pValue)).toBe(true);
    expect(res.pValue).toBeGreaterThan(0);
    expect(res.pValue).toBeLessThan(0.001);
  });

  it("computes 95% Wilson score confidence intervals accurately", () => {
    const ci = wilsonInterval(80, 100);
    expect(ci.estimate).toBe(0.8);
    expect(ci.lower).toBeCloseTo(0.7112, 3);
    expect(ci.upper).toBeCloseTo(0.867, 3);

    const zero = wilsonInterval(0, 10);
    expect(zero.lower).toBe(0);
    expect(zero.upper).toBeGreaterThan(0);

    const full = wilsonInterval(10, 10);
    expect(full.upper).toBe(1);
    expect(full.lower).toBeLessThan(1);

    const empty = wilsonInterval(0, 0);
    expect(empty).toEqual({ estimate: 0, lower: 0, upper: 0, k: 0, n: 0 });
  });

  it("computes latency percentiles and token estimates", () => {
    const lat = summarizeLatency([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(lat.p50Ms).toBe(50);
    expect(lat.p95Ms).toBe(100);
    expect(lat.meanMs).toBe(55);
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("hello world")).toBe(3);
  });
});
