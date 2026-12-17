import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@memory/sdk": fileURLToPath(new URL("./packages/sdk/src/index.ts", import.meta.url)),
      "@memory/eval": fileURLToPath(new URL("./packages/eval/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    globalSetup: ["packages/server/test/global-setup.ts"],
    // Tests share one Postgres database (and one global job queue), so run files serially.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
