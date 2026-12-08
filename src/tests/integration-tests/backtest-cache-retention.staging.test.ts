import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import {
  defaultBacktestDataOptions,
  retentionCutoff,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-options.js";
import {
  BacktestDataSettings,
  type BacktestHistory,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import {
  type BacktestDataLoad,
  type BacktestDividend,
  type BacktestOptionBar,
  type BacktestUnderlyingBar,
} from "../../options-wheel-dashboard-api/src/backtest/market-rows.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { OptionSymbol } from "../../options-wheel-dashboard-api/src/market-data/option-symbol.js";
import { Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import { OptionRight } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import {
  clearTicker,
  dividendDates,
  loaderOver,
  loadRows,
  optionRows,
  sessionRows,
  signal,
} from "./support/backtest-cache-rows.js";
import { callsOf, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-12, FR-13, D-21;
// Ports the .NET version's BacktestCacheRetentionTests: the purge keeps the
// session dated on its cutoff and drops the day before it, waits for a load's ticker lock, and History's sessions-only
// coverage and rate-less option bars are read through the cache. Not ported here:
// ReadDue_ShouldNotCallTheProvider_WhenThePathWasCached, which drives the .NET PutPathReader through the loader, is in
// history.staging.test.ts with the History reader, and
// Run_ShouldReadCachedClosesWithoutTheProvider_AndStillQuoteLive is in scan-service.staging.test.ts with the scanner

const now = new Date("2026-07-01T15:30:00.000Z");
const today = DateOnly.of(2026, 7, 1);
// The default window's cutoff: exactly three years before today, which is kept, and the day before it.
const kept = DateOnly.of(2023, 7, 1);
const purged = DateOnly.of(2023, 6, 30);
const settings = new BacktestDataSettings();
const one = Decimal.parse("1");

function bar(date: DateOnly): BacktestUnderlyingBar {
  return {
    underlying: "ZZZZ",
    date,
    open: one,
    high: one,
    low: one,
    close: one,
    freshness: "Simulated",
    feed: settings.feed,
  };
}

function option(date: DateOnly): BacktestOptionBar {
  return {
    underlying: "ZZZZ",
    expiry: date.addDays(7),
    right: OptionRight.put,
    strike: Decimal.parse("10"),
    date,
    close: one,
    volume: 1,
    tradeCount: 1,
    underlyingClose: one,
    riskFreeRate: settings.riskFreeRate,
    impliedVolatility: null,
    delta: null,
    freshness: "Simulated",
    feed: settings.feed,
    noTrade: false,
  };
}

function dividend(exDate: DateOnly): BacktestDividend {
  return { underlying: "ZZZZ", exDate, cash: Decimal.parse("0.25"), feed: settings.feed };
}

function coverage(first: DateOnly, last: DateOnly): BacktestDataLoad {
  return {
    underlying: "ZZZZ",
    firstDate: first,
    lastDate: last,
    maxDaysToExpiry: 30,
    strikeBandPercent: Decimal.parse("30"),
    riskFreeRate: settings.riskFreeRate,
    feed: settings.feed,
    loadedAt: now,
    freshness: "Simulated",
    contractCount: 0,
    optionBarCount: 0,
    unknownCount: 0,
  };
}

describe("backtest cache retention on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  function cache(): BacktestCacheStore {
    return BacktestCacheStore.over(store());
  }

  function loader(): ReturnType<typeof loaderOver> {
    return loaderOver(store(), recordingMarket(now), now);
  }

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

  it("PurgeOlderThan should drop the day before the cutoff, and keep the cutoff", async () => {
    await clearTicker(store().db, "ZZZZ");
    await cache().insertUnderlying([bar(purged), bar(kept)]);
    await cache().insertOptionBars([option(purged), option(kept)], false);
    await cache().insertDividends([dividend(purged), dividend(kept)]);
    await cache().insertLoads([coverage(purged, kept.addDays(30))]);

    const cutoff = retentionCutoff(defaultBacktestDataOptions, today);
    expect(cutoff).toEqual(kept);
    await loader().purgeOlderThan(cutoff, signal);

    expect((await sessionRows(store().db, "ZZZZ")).map((row) => row.date)).toEqual([kept]);
    expect((await optionRows(store().db, "ZZZZ")).map((row) => row.date)).toEqual([kept]);
    expect(await dividendDates(store().db, "ZZZZ")).toEqual([kept]);
    const loads = await loadRows(store().db, "ZZZZ");
    expect(loads).toHaveLength(1);
    expect(loads[0]?.firstDate).toEqual(kept);
    expect(loads[0]?.lastDate).toEqual(kept.addDays(30));
  });

  it("ReadDailyBars should fetch only the purged gap when coverage was trimmed", async () => {
    await clearTicker(store().db, "ZZZZ");
    await cache().insertUnderlying([bar(kept)]);
    await cache().insertLoads([coverage(purged, kept.addDays(30))]);
    await loader().purgeOlderThan(kept, signal);

    const market = recordingMarket(now);
    await loaderOver(store(), market, now).readDailyBars(
      Ticker.parse("ZZZZ"),
      purged,
      kept.addDays(30),
      settings.feed,
      signal,
    );

    expect(callsOf(market, "bars")).toEqual(["bars ZZZZ 2023-06-30 2023-06-30"]);
  });

  // A load holds the ticker's advisory lock while it writes bars and coverage. The purge takes the same lock, so it
  // waits for a load in flight instead of deleting and trimming under it.
  it("PurgeOlderThan should wait for the ticker's lock when a load holds it", async () => {
    await clearTicker(store().db, "ZZZZ");
    await cache().insertUnderlying([bar(purged)]);
    await cache().insertLoads([coverage(purged, kept)]);

    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = store().transaction(async (held) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${"ZZZZ"}))`.execute(held.db);
      locked();
      await released;
    });
    await lockTaken;

    let purging: Promise<number> | undefined;
    try {
      purging = loader().purgeOlderThan(kept, signal);
      const first = await Promise.race([
        purging.then(() => "purge"),
        new Promise<string>((resolve) =>
          setTimeout(() => {
            resolve("delay");
          }, 1_000),
        ),
      ]);

      // The purge waits for the lock the load holds.
      expect(first).toBe("delay");
      expect((await sessionRows(store().db, "ZZZZ")).some((row) => row.date.dayNumber === purged.dayNumber)).toBe(true);
      const before = await loadRows(store().db, "ZZZZ");
      expect(before).toHaveLength(1);
      expect(before[0]?.firstDate).toEqual(purged);
    } finally {
      release();
      await holder;
    }

    await withTimeout(purging, 30_000);

    expect(await sessionRows(store().db, "ZZZZ")).toEqual([]);
    const after = await loadRows(store().db, "ZZZZ");
    expect(after).toHaveLength(1);
    expect(after[0]?.firstDate).toEqual(kept);
    expect(after[0]?.lastDate).toEqual(kept);
  });

  // History and the scanner store a contract's bars with no rate and no IV. A backtest at a 0% rate, which the options
  // allow, must solve those bars itself and read what a straight load at that rate reads.
  it("Load should solve the bars History stored when the rate is zero", async () => {
    const zero = new BacktestDataSettings({ riskFreeRate: Decimal.parse("0"), strikeBandPercent: Decimal.parse("10") });
    const from = DateOnly.of(2026, 3, 2);
    const to = DateOnly.of(2026, 3, 13);
    await clearTicker(store().db, "STRK");
    const first = loader();
    await first.load(["STRK"], from, to, 30, zero, signal);
    const straight = await first.read("STRK", from, to, 30, zero);

    expect(straight.optionBars.some((row) => row.impliedVolatility !== null)).toBe(true);
    await clearTicker(store().db, "STRK");
    const contracts = new Map<string, { expiry: DateOnly; right: OptionRight; strike: Decimal }>();
    for (const row of straight.optionBars) {
      contracts.set(`${row.expiry.toString()}|${row.right}|${row.strike.toString()}`, row);
    }
    const history = loader();
    for (const { expiry, right, strike } of contracts.values()) {
      const symbol = OptionSymbol.create(Ticker.parse("STRK"), expiry, right, strike.toNumber());
      await history.readOptionBars(symbol, from, to, zero.feed, signal);
    }

    const stored = (await optionRows(store().db, "STRK")).filter((row) => !row.noTrade);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((row) => row.impliedVolatility === null && row.delta === null)).toBe(true);

    const again = loader();
    await again.load(["STRK"], from, to, 30, zero, signal);
    const after = await again.read("STRK", from, to, 30, zero);

    expect(greeksOf(after)).toEqual(greeksOf(straight));
  });

  // The sessions-only coverage History writes has no rate, so a backtest at another rate does not cut it back, and
  // History reads those sessions again from the cache.
  it("Load should leave the sessions-only coverage when a backtest loads the same dates", async () => {
    const from = DateOnly.of(2026, 3, 2);
    const to = DateOnly.of(2026, 3, 13);
    await clearTicker(store().db, "WAYN");
    await loader().readDailyBars(Ticker.parse("WAYN"), from, to, settings.feed, signal);

    await loader().load(["WAYN"], from, to, 30, settings, signal);

    const sessionsOnly = (await loadRows(store().db, "WAYN")).filter((row) => row.maxDaysToExpiry === 0);
    expect(sessionsOnly).toHaveLength(1);
    expect(sessionsOnly[0]).toMatchObject({ firstDate: from, lastDate: to, riskFreeRate: null });

    const market = recordingMarket(now);
    await loaderOver(store(), market, now).readDailyBars(Ticker.parse("WAYN"), from, to, settings.feed, signal);
    expect(market.calls).toEqual([]);
  });
});

function greeksOf(history: BacktestHistory): unknown[] {
  return history.optionBars.map((row) => [
    row.expiry.toString(),
    row.right,
    row.strike.toString(),
    row.date.toString(),
    row.impliedVolatility?.toString() ?? null,
    row.delta?.toString() ?? null,
  ]);
}

async function withTimeout<T>(promise: Promise<T> | undefined, ms: number): Promise<void> {
  if (promise === undefined) {
    throw new Error("the purge did not start");
  }
  await Promise.race([
    promise,
    new Promise<void>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error("timed out"));
      }, ms),
    ),
  ]);
}
