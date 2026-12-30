import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      ".benchmark/**",
      "tests/integration/**",
      "tests/corpus/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/scip/scip_pb.ts",
      ],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 78,
        statements: 88,
      },
    },
  },
});
