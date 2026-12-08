import { configDefaults, defineConfig } from "vitest/config";

// The test tiers (CONVENTIONS.md §8): unit tests beside the code in each backend package,
// the integration tier under src/tests/. An integration file runs only with a .deployment-none or .staging suffix.
//
// The timing files measure how long the API holds the event loop (ARCHITECTURE.md DN-6), so they run on their own,
// after their tier and without coverage, where nothing else in the same run stretches what they measure
// ().
const timingUnit = ["src/options-wheel-dashboard-api/src/backtest/backtest-engine-yielding.test.ts"];
const timingIntegration = ["src/tests/integration-tests/backtest-load-slices.staging.test.ts"];
const integrationTimeouts = { testTimeout: 120_000, hookTimeout: 120_000 };

export default defineConfig({
  test: {
    coverage: { provider: "v8", reporter: ["text", "cobertura"], include: ["src/options-wheel-dashboard-*/src/**"] },
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/options-wheel-dashboard-*/src/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...timingUnit],
        },
      },
      { test: { name: "timing", include: timingUnit } },
      {
        test: {
          name: "integration",
          include: ["src/tests/integration-tests/**/*.{deployment-none,staging}.test.ts"],
          exclude: [...configDefaults.exclude, ...timingIntegration],
          ...integrationTimeouts,
        },
      },
      { test: { name: "integration-timing", include: timingIntegration, ...integrationTimeouts } },
      {
        test: {
          name: "integration-none",
          include: ["src/tests/integration-tests/**/*.deployment-none.test.ts"],
          ...integrationTimeouts,
        },
      },
    ],
  },
});
