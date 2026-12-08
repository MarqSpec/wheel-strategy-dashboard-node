import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestDataLoader } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import { BacktestDataSettings } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import type * as Engine from "../../options-wheel-dashboard-api/src/backtest/backtest-engine.js";
import { BacktestRunStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-run-store.js";
import { BacktestService } from "../../options-wheel-dashboard-api/src/backtest/backtest-service.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { RunStatus } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md NFR-5;
// The service simulates through the sliced path at the engine's own slice, so the API answers while a run simulates.
// The engine is wrapped to record which entry point runs and with what slice; the run itself is the real one, on a
// real, migrated Postgres 17. A service switched back to the uninterrupted `runBacktest`, or given a slice of its own,
// fails here; the slice's length is guarded by the engine's own test (backtest-engine-yielding.test.ts).

const calls = vi.hoisted(() => ({ sliced: [] as unknown[][], whole: 0 }));

vi.mock("../../options-wheel-dashboard-api/src/backtest/backtest-engine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Engine>();
  return {
    ...actual,
    runBacktest: (...args: Parameters<typeof Engine.runBacktest>) => {
      calls.whole += 1;
      return actual.runBacktest(...args);
    },
    runBacktestYielding: (...args: Parameters<typeof Engine.runBacktestYielding>) => {
      calls.sliced.push(args);
      return actual.runBacktestYielding(...args);
    },
  };
});

const now = new Date("2026-07-01T15:30:00.000Z");
const settings = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10") });

describe("BacktestService's simulation on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    cycles = CycleStore.open(database.connectionString);
  });

  afterAll(async () => {
    await cycles?.close();
    await closeDatabase?.();
  });

  it("Run should simulate through the sliced path at the engine's own slice by default", async () => {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    const loader = new BacktestDataLoader(BacktestCacheStore.over(cycles), recordingMarket(now), () => now);
    const service = new BacktestService(BacktestRunStore.over(cycles), loader, settings, () => now);
    const started = await service.start({
      tickers: ["ACME", "GLBX"],
      from: DateOnly.of(2026, 1, 5),
      to: DateOnly.of(2026, 4, 30),
      startingCash: Decimal.parse("1000000"),
      ruleSetId: null,
      spreadFraction: null,
      commissionPerContract: null,
    });

    const ended = await service.run(started.id, new AbortController().signal);

    expect(ended.status).toBe(RunStatus.complete);
    expect(calls.sliced, "one sliced simulation").toHaveLength(1);
    expect(calls.sliced[0]?.[3], "no slice of the service's own; the engine's default").toBeUndefined();
    expect(calls.whole, "the uninterrupted runBacktest is not used").toBe(0);
  });
});
