import { describe, expect, it } from "vitest";
import { loadBenchmarkDataset } from "../src/datasets.js";
import { LONGMEMEVAL_CATEGORIES } from "../src/types.js";

describe("datasets: offline fixture loaders", () => {
  it("loads LongMemEval-S sample covering all 6 categories plus abstention", () => {
    const ds = loadBenchmarkDataset("longmemeval-s");
    expect(ds.questions.length).toBeGreaterThanOrEqual(14);
    expect(ds.sha256).toHaveLength(64);

    const categories = new Set(ds.questions.map((q) => q.category));
    for (const cat of LONGMEMEVAL_CATEGORIES) {
      expect(categories.has(cat)).toBe(true);
    }
    const abstentions = ds.questions.filter((q) => q.isAbstention);
    expect(abstentions.length).toBeGreaterThanOrEqual(2);
  });

  it("loads LoCoMo non-adversarial subset and filters out category 5 adversarial items", () => {
    const ds = loadBenchmarkDataset("locomo");
    expect(ds.questions.length).toBe(5);
    expect(ds.filteredOutCount).toBe(1);
    expect(ds.questions.every((q) => q.category !== "adversarial")).toBe(true);
  });

  it("loads MEME dependency cascade & absence episodes", () => {
    const ds = loadBenchmarkDataset("meme-dependency");
    const cascades = ds.questions.filter((q) => q.category === "cascade");
    const absences = ds.questions.filter((q) => q.category === "absence");
    expect(cascades.length).toBeGreaterThanOrEqual(2);
    expect(absences.length).toBeGreaterThanOrEqual(2);
    expect(absences.every((q) => q.isAbstention)).toBe(true);
  });

  it("loads abstention and labelled extraction datasets", () => {
    const abs = loadBenchmarkDataset("abstention");
    expect(abs.questions.some((q) => q.isAbstention)).toBe(true);
    expect(abs.questions.some((q) => !q.isAbstention)).toBe(true);

    const ext = loadBenchmarkDataset("extraction");
    expect(ext.extractionSamples?.length).toBeGreaterThanOrEqual(4);
    const hasSupersession = ext.extractionSamples?.some((s) =>
      s.goldFacts.some((f) => Boolean(f.supersedesKey)),
    );
    expect(hasSupersession).toBe(true);
  });
});
