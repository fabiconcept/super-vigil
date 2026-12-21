import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@ai/shared": path.resolve(import.meta.dirname, "packages/shared/src/index.ts"),
    },
  },
  test: {
    include: [
      "packages/shared/src/**/*.test.ts",
      "apps/api/src/**/*.test.ts",
      "apps/console/src/**/*.test.{ts,tsx}",
      // fixture meta-test only — template/test/*.test.mjs are node:test files
      "evals/code-fixtures/mini-app/fixture.test.mjs",
    ],
    environment: "node",
    // All suites share one local test database; run files one at a time so
    // fixtures and cleanup never race each other.
    fileParallelism: false,
    // Sandbox/git integration tests (T5.x) take seconds each and slower
    // still when the whole suite runs — the 5s default flakes under load.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
