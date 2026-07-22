import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@contracts": resolve(__dirname, "packages/contracts/src"),
      "@broker-core": resolve(__dirname, "packages/broker-core/src"),
      "@broker/persistence-sqlite": resolve(__dirname, "packages/persistence-sqlite/src"),
      "@broker/broker-transport-unix": resolve(__dirname, "packages/broker-transport-unix/src"),
      "@broker/runtime": resolve(__dirname, "packages/runtime/src"),
      "@broker/cmux": resolve(__dirname, "packages/cmux/src"),
    },
  },
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["packages/broker-core/**/*.ts"],
      exclude: [
        "packages/**/*.test.ts",
        "**/index.ts",
        "**/infrastructure/in-memory/**",
        "**/test-support/**",
      ],
      thresholds: {
        statements: 85,
        branches: 80,
        functions: 85,
        lines: 85,
      },
    },
  },
});
