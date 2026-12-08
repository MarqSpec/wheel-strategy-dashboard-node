import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type BacktestData,
  BacktestDataSettings,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { MarketDataError, type MarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { loadRows, loaderOver, type OptionRow, optionRows, signal } from "./support/backtest-cache-rows.js";
import { callsOf, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-13, D-10;
// Ports the .NET version's BacktestDataLoaderTests: the backtest's market-data cache against a real, migrated Postgres
// 17 and the synthetic market at a fixed clock. A range is read from the provider once and from the cache after; only
// the sessions no matching load covers are read again. Every test keeps to its own ticker, so others' rows do not reach
// it.

const now = new Date("2026-07-01T15:30:00.000Z");
const from = DateOnly.of(2026, 3, 2);
const to = DateOnly.of(2026, 3, 13);
const settings = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10") });

function market(): ReturnType<typeof recordingMarket> {
  return recordingMarket(now);
}

function intrinsic(bar: OptionRow): Decimal {
  return bar.right === "Put" ? bar.strike.subtract(bar.underlyingClose) : bar.underlyingClose.subtract(bar.strike);
}

function within(value: Decimal, low: string, high: string): boolean {
  return Decimal.parse(low).lessThanOrEqual(value) && value.lessThanOrEqual(Decimal.parse(high));
}

describe("BacktestDataLoader on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  function load(
    provider: MarketDataProvider,
    ticker: string,
    options: { from?: DateOnly; to?: DateOnly; settings?: BacktestDataSettings; maxDaysToExpiry?: number } = {},
  ): Promise<BacktestData> {
    return loaderOver(store(), provider, now).load(
      [ticker],
      options.from ?? from,
      options.to ?? to,
      options.maxDaysToExpiry ?? 30,
      options.settings ?? settings,
      signal,
    );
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

  it("Load should cache the sessions and each option bar's greeks when the range is loaded for the first time", async () => {
    const data = await load(market(), "ACME");

    expect(data.tickers).toHaveLength(1);
    const ticker = data.tickers[0];
    expect(ticker).toEqual({
      ticker: "ACME",
      dataFrom: from,
      dataTo: to,
      sessions: 10,
      optionBars: ticker?.optionBars,
      unknownBars: ticker?.unknownBars,
      fromCache: false,
    });
    expect(data.freshness).toBe("Simulated");
    expect(data.assumptions.some((a) => a.startsWith("No historical option quotes"))).toBe(true);

    const bars = (await optionRows(store().db, "ACME")).filter((bar) => !bar.noTrade);
    expect(bars.length).toBe(ticker?.optionBars);
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) {
      expect(bar.date.dayNumber).toBeGreaterThanOrEqual(from.dayNumber);
      expect(bar.date.dayNumber).toBeLessThanOrEqual(to.dayNumber);
      expect(bar.expiry.dayNumber).toBeGreaterThanOrEqual(bar.date.dayNumber);
      expect(bar.expiry.dayNumber).toBeLessThanOrEqual(to.addDays(30).dayNumber);
      expect(bar.close.isZero() || bar.close.isNegative()).toBe(false);
      expect(bar.underlyingClose.isZero() || bar.underlyingClose.isNegative()).toBe(false);
    }
    // A synthetic bar before expiry is a Black-Scholes price, so only one with no time value left to solve from has
    // no IV.
    for (const bar of bars.filter((b) => b.expiry.dayNumber > b.date.dayNumber && b.impliedVolatility === null)) {
      const gap = bar.close.subtract(intrinsic(bar));
      expect(within(gap, "-0.05", "0.05")).toBe(true);
    }
    const solved = bars.filter((bar) => bar.impliedVolatility !== null).length;
    expect(solved).toBeGreaterThan(Math.trunc((bars.length * 9) / 10));
    for (const bar of bars) {
      if (bar.delta !== null) {
        expect(within(bar.delta, bar.right === "Put" ? "-1" : "0", bar.right === "Put" ? "0" : "1")).toBe(true);
      }
      if (bar.impliedVolatility !== null) {
        expect(Decimal.parse("0.05").lessThan(bar.impliedVolatility)).toBe(true);
        expect(bar.impliedVolatility.lessThan(Decimal.parse("1.5"))).toBe(true);
      }
    }
  });

  it("Load should read the cache and call no provider when the same range is loaded again", async () => {
    const first = await load(market(), "GLBX");
    const again = market();

    const second = await load(again, "GLBX");

    expect(again.calls).toEqual([]);
    expect(second.tickers).toEqual([{ ...first.tickers[0], fromCache: true }]);
  });

  it("Load should read only the missing sessions when the range runs past what is cached", async () => {
    await load(market(), "INIT");
    const inside = market();
    await load(inside, "INIT", { from: DateOnly.of(2026, 3, 4), to: DateOnly.of(2026, 3, 10) });
    const wider = market();

    const data = await load(wider, "INIT", { from, to: DateOnly.of(2026, 3, 20) });

    expect(inside.calls).toEqual([]);
    expect(callsOf(wider, "bars")).toEqual(["bars INIT 2026-03-14 2026-03-20"]);
    expect(data.tickers).toHaveLength(1);
    expect(data.tickers[0]).toMatchObject({ sessions: 15, dataTo: DateOnly.of(2026, 3, 20), fromCache: false });
  });

  it("Load should solve the bars again when the risk-free rate changes", async () => {
    await load(market(), "STRK");
    const before = new Map((await optionRows(store().db, "STRK")).map((bar) => [bar.id, bar]));
    const again = market();
    const higher = settings.with({ riskFreeRate: Decimal.parse("0.08") });

    const data = await load(again, "STRK", { settings: higher });

    expect(again.calls.length).toBeGreaterThan(0);
    expect(data.tickers[0]?.fromCache).toBe(false);
    const after = await optionRows(store().db, "STRK");
    // The same bars are solved again in place.
    expect(after.map((bar) => bar.id).sort()).toEqual([...before.keys()].sort());
    expect(after.every((bar) => bar.riskFreeRate?.equals(Decimal.parse("0.08")) === true)).toBe(true);
    const bothSolved = after.filter(
      (bar) => bar.impliedVolatility !== null && before.get(bar.id)?.impliedVolatility !== null,
    );
    expect(bothSolved.length).toBeGreaterThan(0);
    // A higher rate gives other IVs.
    for (const bar of bothSolved) {
      expect(bar.impliedVolatility?.equals(before.get(bar.id)?.impliedVolatility ?? Decimal.parse("0"))).toBe(false);
    }
    const loads = await loadRows(store().db, "STRK");
    expect(loads.map((row) => row.riskFreeRate?.toString())).toEqual(["0.08"]);
  });

  it("Load should store the greeks as unknown when a bar has no trades or no volatility prices it", async () => {
    const reshaped = market();
    reshaped.reshapeOptionBars = (bars) =>
      bars.map((bar, i) => {
        switch (i % 3) {
          case 0:
            return { ...bar, tradeCount: 0 };
          case 1:
            return { ...bar, close: bar.close + 10_000 }; // worth more than any volatility makes it
          default:
            return bar;
        }
      });

    const data = await load(reshaped, "TYRL");

    const bars = (await optionRows(store().db, "TYRL")).filter((bar) => !bar.noTrade);
    const unpriceable = bars.filter((bar) => bar.tradeCount === 0 || Decimal.parse("10000").lessThan(bar.close));
    expect(unpriceable.length).toBeGreaterThan(0);
    // Unknown, never zero or the last value.
    expect(unpriceable.every((bar) => bar.impliedVolatility === null && bar.delta === null)).toBe(true);
    expect(data.tickers[0]?.unknownBars).toBeGreaterThanOrEqual(unpriceable.length);
  });

  it("Load should leave the range unloaded when the provider fails part way", async () => {
    const failing = market();
    failing.failOptionBarsAfter = 3;

    await expect(load(failing, "UMBR")).rejects.toBeInstanceOf(MarketDataError);
    expect(await loadRows(store().db, "UMBR")).toEqual([]);
    expect(await optionRows(store().db, "UMBR")).toEqual([]);

    const retry = market();
    const data = await load(retry, "UMBR");
    expect(retry.calls.length).toBeGreaterThan(0);
    expect(data.tickers[0]?.optionBars).toBeGreaterThan(0);
  });

  // .NET throws ArgumentException; the port's argument errors are an Error whose message starts "Validation:".
  it("Load should refuse the request when the feed is longer than its column", async () => {
    await expect(load(market(), "WAYN", { settings: settings.with({ feed: "x".repeat(33) }) })).rejects.toThrow(
      /^Validation:/,
    );
  });

  it("Load should refuse the request when the range is reversed", async () => {
    await expect(load(market(), "WAYN", { from: to, to: from })).rejects.toThrow(/^Validation:/);
  });
});
