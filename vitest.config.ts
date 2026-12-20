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
    ],
    environment: "node",
    // All suites share one local test database; run files one at a time so
    // fixtures and cleanup never race each other.
    fileParallelism: false,
  },
});
