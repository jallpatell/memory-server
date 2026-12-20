import { describe, expect, it } from "vitest";
import {
  EVAL_RESULT_SCHEMA_VERSION,
  buildRunManifest,
  createProtocolConfig,
} from "../src/protocol.js";
import type { LoadedBenchmarkDataset } from "../src/types.js";

const dataset: LoadedBenchmarkDataset = {
  benchmark: "longmemeval-s",
  sourcePath: "fixture.json",
  sha256: "dataset-hash-a",
  questions: [],
  filteredOutCount: 0,
  notes: [],
};

function manifestFor(
  protocol = createProtocolConfig(),
  loadedDataset = dataset,
) {
  return buildRunManifest({
    runId: "protocol-test",
    protocol,
    systems: ["plain-rag"],
    benchmarks: ["longmemeval-s"],
    datasets: [loadedDataset],
  });
}

describe("evaluation protocol manifest", () => {
  it("records the seed, dataset hash, and result schema version", () => {
    const manifest = manifestFor();

    expect(manifest.protocol.seed).toBe(42);
    expect(manifest.datasets[0]?.sha256).toBe(dataset.sha256);
    expect(manifest.resultSchemaVersion).toBe(EVAL_RESULT_SCHEMA_VERSION);
  });

  it("changes the run configuration hash when a seed or dataset changes", () => {
    const baseline = manifestFor();
    const changedSeed = manifestFor({ ...createProtocolConfig(), seed: 43 });
    const changedDataset = manifestFor(createProtocolConfig(), {
      ...dataset,
      sha256: "dataset-hash-b",
    });

    expect(changedSeed.configHash).not.toBe(baseline.configHash);
    expect(changedDataset.configHash).not.toBe(baseline.configHash);
  });

  it("rejects invalid seeds", () => {
    expect(() => createProtocolConfig({ seed: -1 })).toThrow(/non-negative safe integer/);
    expect(() => createProtocolConfig({ seed: 1.5 })).toThrow(/non-negative safe integer/);
  });
});
