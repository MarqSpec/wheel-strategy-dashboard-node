import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BarGreeks, type OptionDay } from "../../options-wheel-dashboard-api/src/backtest/bar-greeks.js";
import {
  type BacktestData,
  BacktestDataSettings,
  BacktestFeeds,
  type BacktestHistory,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { type BacktestOptionBar } from "../../options-wheel-dashboard-api/src/backtest/market-rows.js";
import * as backtestCacheFeed from "../../options-wheel-dashboard-api/src/db/migrations/002_backtest_cache_feed.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import { Freshness, OptionRight, Provenance } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import {
  clearTicker,
  loadAndRead,
  loaderOver,
  loadRows,
  optionRows,
  sessionRows,
  signal,
} from "./support/backtest-cache-rows.js";
import { callsOf, DotNetRandom, type RecordingMarket, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-13, D-10;
// Ports the .NET version's BacktestDataCacheTests. What a request reads is fixed by the request alone, whatever was
// loaded before it: each test loads a ticker one way, clears it, loads it straight, and compares. Today's session is
// never cached, and a dividend is kept only once it has gone ex. The file has a database of its own, so it can clear a
// ticker without reaching another file's rows. The seeded theories draw their ranges with .NET's seeded `Random`, so
// they test the same ranges as the .NET suite.

type MigrationDatabase = Parameters<typeof backtestCacheFeed.up>[0];
type Loaded = { data: BacktestData; history: BacktestHistory };

// A Wednesday, 11:30 in New York.
const now = new Date("2026-07-01T15:30:00.000Z");
const from = DateOnly.of(2026, 3, 2);
const to = DateOnly.of(2026, 3, 13);
const narrow = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10") });
const wide = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("30") });
const eightPercent = Decimal.parse("0.08");

function market(at: Date = now): RecordingMarket {
  return recordingMarket(at);
}

function d(text: string): Decimal {
  return Decimal.parse(text);
}

// The history as values: what a run would see, without the cache's keys. Decimals by value, as FluentAssertions
// compares them.
function values(history: BacktestHistory): unknown {
  return {
    ticker: history.ticker,
    sessions: history.sessions.map((bar) => [bar.date.toString(), bar.close.toString()]),
    bars: history.optionBars.map((bar) => [
      bar.date.toString(),
      bar.expiry.toString(),
      bar.right,
      bar.strike.toString(),
      bar.close.toString(),
      bar.riskFreeRate?.toString() ?? null,
      bar.impliedVolatility?.toString() ?? null,
      bar.delta?.toString() ?? null,
    ]),
    dividends: history.dividends.map((dividend) => [dividend.exDate.toString(), dividend.cash.toString()]),
    freshness: history.freshness,
  };
}

function optionRanges(recorded: RecordingMarket): { first: DateOnly; last: DateOnly }[] {
  return callsOf(recorded, "option").map((call) => {
    const parts = call.split(" ");
    return { first: DateOnly.parse(parts.at(-2) ?? ""), last: DateOnly.parse(parts.at(-1) ?? "") };
  });
}

function isWeekday(day: DateOnly): boolean {
  const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

describe("BacktestDataCache on Postgres 17", () => {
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
    ticker: string,
    first: DateOnly,
    last: DateOnly,
    settings: BacktestDataSettings,
    options: { maxDaysToExpiry?: number; market?: RecordingMarket; now?: Date } = {},
  ): Promise<Loaded> {
    const at = options.now ?? now;
    return loadAndRead(
      store(),
      options.market ?? market(at),
      at,
      ticker,
      first,
      last,
      settings,
      options.maxDaysToExpiry ?? 30,
    );
  }

  function clear(ticker: string): Promise<void> {
    return clearTicker(store().db, ticker);
  }

  async function assertSameAsAStraightLoad(
    ticker: string,
    loaded: Loaded,
    first: DateOnly,
    last: DateOnly,
    settings: BacktestDataSettings,
    maxDaysToExpiry = 30,
  ): Promise<void> {
    await clear(ticker);
    const straight = await load(ticker, first, last, settings, { maxDaysToExpiry });

    expect(loaded.history.optionBars.length).toBeGreaterThan(0);
    expect(values(loaded.history)).toEqual(values(straight.history));
    expect(loaded.data.tickers).toHaveLength(1);
    expect(loaded.data.tickers[0]).toEqual({
      ...straight.data.tickers[0],
      fromCache: loaded.data.tickers[0]?.fromCache,
    });
  }

  async function assertUnionMatchesStraightLoad(
    ticker: string,
    first: DateOnly,
    last: DateOnly,
    settings: BacktestDataSettings,
    maxDaysToExpiry = 30,
  ): Promise<void> {
    const loaded = await loaderOver(store(), market(), now).read(ticker, first, last, maxDaysToExpiry, settings);

    await clear(ticker);
    const straight = await load(ticker, first, last, settings, { maxDaysToExpiry });
    expect(loaded.optionBars.length).toBeGreaterThan(0);
    expect(values(loaded)).toEqual(values(straight.history));
  }

  async function dividendPayer(): Promise<string> {
    const recorded = market();
    for (const asset of await recorded.getOptionableAssets(signal)) {
      const actions = await recorded.getCorporateActions(
        asset.ticker,
        DateOnly.of(2026, 2, 1),
        DateOnly.of(2026, 2, 28),
        signal,
      );
      if (actions.dividends.length > 0) {
        return asset.ticker.value;
      }
    }
    throw new Error("No synthetic ticker pays a dividend.");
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

  it("Load should read only bars at the new rate, and count what a straight load would, when the rate and the band change", async () => {
    await load("GLBX", from, to, wide);
    const settings = narrow.with({ riskFreeRate: eightPercent });

    const loaded = await load("GLBX", from, to, settings);

    expect(loaded.history.optionBars.every((bar) => bar.riskFreeRate?.equals(eightPercent) === true)).toBe(true);
    // The wide band's bars outside the narrow one are still cached at the old rate, and read by nothing.
    expect((await optionRows(store().db, "GLBX")).some((bar) => bar.riskFreeRate?.equals(d("0.04")) === true)).toBe(
      true,
    );

    await assertSameAsAStraightLoad("GLBX", loaded, from, to, settings);
  });

  // Not in the wheel's suite: a load at a new rate re-solves every bar it overlaps, so the loads above never leave two
  // rates' bars in one request's band, and the read's own rate filter goes untested. Here the cache holds two
  // contracts' bars, each solved at its own rate, and the read takes only the request's.
  it("Read should take only the bars solved at the request's rate when the cache holds two rates", async () => {
    const ticker = "RATE";
    await clearTicker(store().db, ticker);
    const expiry = from.addDays(20);
    const bar = (strike: string, rate: Decimal): BacktestOptionBar => ({
      underlying: ticker,
      expiry,
      right: OptionRight.put,
      strike: d(strike),
      date: from,
      close: d("1"),
      volume: 1,
      tradeCount: 1,
      underlyingClose: d("100"),
      riskFreeRate: rate,
      impliedVolatility: d("0.3"),
      delta: d("-0.25"),
      freshness: "Simulated",
      feed: narrow.feed,
      noTrade: false,
    });
    const cache = BacktestCacheStore.over(store());
    await cache.insertOptionBars([bar("95", narrow.riskFreeRate), bar("90", eightPercent)], false);

    const read = await cache.solvedOptionBars(ticker, narrow.feed, narrow.riskFreeRate, from, to, 30);

    expect(read.map((row) => [row.strike.toString(), row.riskFreeRate?.toString()])).toEqual([
      ["95", narrow.riskFreeRate.toString()],
    ]);
    await clearTicker(store().db, ticker);
  });

  // A load at another rate re-solves the bars it overlaps, so the load at the first rate no longer describes them and
  // is dropped: going back to the first rate loads again rather than reading a cache that holds the other rate's bars.
  it("Load should load again, and read what a straight load would, when the rate goes back after a load at another", async () => {
    // The first load is wider, so the one at 8% does not cover it: only its other rate makes it superseded, and a load
    // left behind would answer the last request from bars the 8% load rewrote.
    await clear("WAYN");
    await load("WAYN", from, to, wide);
    await load("WAYN", from, to, narrow.with({ riskFreeRate: eightPercent }));
    const recorded = market();

    const loaded = await load("WAYN", from, to, narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars WAYN 2026-03-02 2026-03-13"]);
    expect(loaded.data.tickers[0]?.fromCache).toBe(false);
    expect(loaded.history.optionBars.every((bar) => bar.riskFreeRate?.equals(d("0.04")) === true)).toBe(true);
    await assertSameAsAStraightLoad("WAYN", loaded, from, to, narrow);
  });

  it("Load should count only the request's band when a wider load answers it from the cache", async () => {
    await load("INIT", from, to, wide, { maxDaysToExpiry: 45 });
    const recorded = market();

    const loaded = await load("INIT", from, to, narrow, { market: recorded });

    expect(recorded.calls).toEqual([]);
    expect(loaded.data.tickers[0]?.fromCache).toBe(true);
    await assertSameAsAStraightLoad("INIT", loaded, from, to, narrow);
  });

  it("Load should load only the later sessions, and read what a straight load would, when the range runs on past the cache", async () => {
    const through = DateOnly.of(2026, 3, 27);
    await load("STRK", from, DateOnly.of(2026, 3, 6), narrow);
    const recorded = market();

    const loaded = await load("STRK", from, through, narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars STRK 2026-03-07 2026-03-27"]);
    await assertSameAsAStraightLoad("STRK", loaded, from, through, narrow);
  });

  it("Load should load only the earlier gap, and read what a straight load would, when the cache begins inside it", async () => {
    await load("TYRL", DateOnly.of(2026, 3, 9), to, narrow);
    const recorded = market();

    const loaded = await load("TYRL", from, to, narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars TYRL 2026-03-02 2026-03-08"]);
    for (const range of optionRanges(recorded).filter((r) => r.first.dayNumber >= DateOnly.of(2026, 3, 9).dayNumber)) {
      expect(range.last.dayNumber).toBeLessThanOrEqual(DateOnly.of(2026, 3, 10).dayNumber);
    }
    // The earlier gap is merged into the load.
    const loads = await loadRows(store().db, "TYRL");
    expect(loads.map((row) => [row.firstDate, row.lastDate])).toEqual([[from, to]]);

    await assertSameAsAStraightLoad("TYRL", loaded, from, to, narrow);
  });

  it("Load should load only the hole when two loads leave a disjoint gap", async () => {
    await clear("WHLX");
    await load("WHLX", from, DateOnly.of(2026, 3, 6), narrow);
    await load("WHLX", DateOnly.of(2026, 3, 16), DateOnly.of(2026, 3, 20), narrow);
    const recorded = market();

    const loaded = await load("WHLX", DateOnly.of(2026, 3, 7), DateOnly.of(2026, 3, 15), narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars WHLX 2026-03-07 2026-03-15"]);
    expect(loaded.data.tickers[0]?.fromCache).toBe(false);
    const loads = await loadRows(store().db, "WHLX");
    expect(loads.map((row) => [row.firstDate, row.lastDate])).toEqual([[from, DateOnly.of(2026, 3, 20)]]);
  });

  it("Load should load only the gaps when the request spans two disjoint loads", async () => {
    await clear("WHLX");
    await load("WHLX", DateOnly.of(2026, 3, 9), DateOnly.of(2026, 3, 11), narrow);
    await load("WHLX", DateOnly.of(2026, 3, 16), DateOnly.of(2026, 3, 18), narrow);
    const recorded = market();

    const loaded = await load("WHLX", from, DateOnly.of(2026, 3, 20), narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual([
      "bars WHLX 2026-03-02 2026-03-08",
      "bars WHLX 2026-03-12 2026-03-15",
      "bars WHLX 2026-03-19 2026-03-20",
    ]);
    const loads = await loadRows(store().db, "WHLX");
    expect(loads.map((row) => [row.firstDate, row.lastDate])).toEqual([[from, DateOnly.of(2026, 3, 20)]]);

    await assertSameAsAStraightLoad("WHLX", loaded, from, DateOnly.of(2026, 3, 20), narrow);
  });

  it("Load should record coverage when the missing interval has no sessions", async () => {
    await clear("WHLX");
    const weekend = DateOnly.of(2026, 3, 7);
    const recorded = market();

    const first = await load("WHLX", weekend, weekend.addDays(1), narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars WHLX 2026-03-07 2026-03-08"]);
    expect(first.history.sessions).toEqual([]);
    expect(await sessionRows(store().db, "WHLX")).toEqual([]);
    const loads = await loadRows(store().db, "WHLX");
    expect(loads).toHaveLength(1);
    expect(loads[0]?.lastDate).toEqual(weekend.addDays(1));

    const again = market();
    const second = await load("WHLX", weekend, weekend.addDays(1), narrow, { market: again });

    expect(again.calls).toEqual([]);
    expect(second.data.tickers[0]?.fromCache).toBe(true);
  });

  // Two loads of the same range at once: the second waits while the first holds the ticker, then reads the range the
  // first stored, so the provider is asked once and one coverage row is written (as in the .NET version).
  it("Load should wait for the first, and read its range from the cache, when two loads of the same range run together", async () => {
    await clear("WHLX");
    const firstMarket = market();
    const secondMarket = market();
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    firstMarket.beforeDailyBars = () => {
      reach();
      return released;
    };

    const first = load("WHLX", from, to, narrow, { market: firstMarket });
    await withTimeout(reached, 30_000);
    let secondDone = false;
    const second = load("WHLX", from, to, narrow, { market: secondMarket }).finally(() => {
      secondDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(secondDone, "the second load waits while the first holds the ticker").toBe(false);
    release();

    const [one, two] = await Promise.all([first, second]);
    expect(callsOf(firstMarket, "bars")).toEqual(["bars WHLX 2026-03-02 2026-03-13"]);
    expect(secondMarket.calls, "the first load stored the range before the second read the cache").toEqual([]);
    expect(two.data.tickers[0]?.fromCache).toBe(true);
    expect(one.data.histories).toHaveLength(1);
    expect(two.data.histories.map(values)).toEqual(one.data.histories.map(values));
    const dates = (await sessionRows(store().db, "WHLX")).map((bar) => bar.date.toString());
    expect(new Set(dates).size).toBe(dates.length);
    expect(await loadRows(store().db, "WHLX")).toHaveLength(1);
  });

  it("Load should load the range again when the feed changes", async () => {
    await clear("WHLX");
    await load("WHLX", from, to, narrow);
    const recorded = market();
    const otherFeed = narrow.with({ feed: "sip/opra" });

    const loaded = await load("WHLX", from, to, otherFeed, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars WHLX 2026-03-02 2026-03-13"]);
    expect(loaded.data.tickers[0]?.fromCache).toBe(false);
    const again = market();
    const cached = await load("WHLX", from, to, otherFeed, { market: again });
    expect(again.calls).toEqual([]);
    expect(cached.data.tickers[0]?.fromCache).toBe(true);
    const feeds = new Set((await sessionRows(store().db, "WHLX")).map((bar) => bar.feed));
    expect([...feeds].sort()).toEqual(["sip/opra", BacktestFeeds.synthetic].sort());
    const ours = await loaderOver(store(), market(), now).read("WHLX", from, to, 30, narrow);
    expect(ours.sessions.length).toBeGreaterThan(0);
    expect(ours.sessions.every((bar) => bar.feed === narrow.feed)).toBe(true);
    expect(ours.optionBars.length).toBeGreaterThan(0);
    expect(ours.optionBars.every((bar) => bar.feed === narrow.feed)).toBe(true);
  });

  it("Load should leave today uncached, and load it the next day, when the range reaches today", async () => {
    const first = DateOnly.of(2026, 6, 22);
    const today = DateOnly.of(2026, 7, 1);
    const recorded = market();

    const loaded = await load("UMBR", first, today, narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars UMBR 2026-06-22 2026-06-30"]);
    expect(loaded.data.tickers[0]?.dataTo).toEqual(DateOnly.of(2026, 6, 30));
    expect(loaded.history.optionBars.length).toBeGreaterThan(0);
    expect(loaded.history.optionBars.every((bar) => bar.date.dayNumber < today.dayNumber)).toBe(true);
    expect((await sessionRows(store().db, "UMBR")).some((bar) => bar.date.dayNumber >= today.dayNumber)).toBe(false);
    expect((await optionRows(store().db, "UMBR")).some((bar) => bar.date.dayNumber >= today.dayNumber)).toBe(false);
    const loads = await loadRows(store().db, "UMBR");
    expect(loads).toHaveLength(1);
    expect(loads[0]?.lastDate).toEqual(DateOnly.of(2026, 6, 30));

    const nextDay = new Date(now.getTime() + 86_400_000);
    const later = market(nextDay);
    const second = await load("UMBR", first, today, narrow, { market: later, now: nextDay });

    expect(callsOf(later, "bars")).toEqual(["bars UMBR 2026-07-01 2026-07-01"]);
    expect(second.data.tickers[0]).toMatchObject({ dataTo: today, fromCache: false });
    expect(second.history.optionBars.some((bar) => bar.date.dayNumber === today.dayNumber)).toBe(true);
  });

  it("Load should solve with a dividend announced after the range, but keep it only once the range reaches its ex-date", async () => {
    const ticker = await dividendPayer();
    await clear(ticker);
    const exDate = DateOnly.of(2026, 2, 16); // the synthetic dividends go ex on the business day from the 15th of February
    const first = DateOnly.of(2026, 2, 2);

    const before = await load(ticker, first, DateOnly.of(2026, 2, 13), narrow);

    expect(before.history.dividends).toEqual([]);
    // Its IVs are solved with the dividend announced after the range, which an IV without it would miss.
    const announced = await market().getCorporateActions(Ticker.parse(ticker), exDate, exDate, signal);
    expect(announced.dividends).toHaveLength(1);
    const cash = Decimal.parse(String(announced.dividends[0]?.cashPerShare));
    const spanning = before.history.optionBars.find(
      (bar) => bar.expiry.dayNumber >= exDate.dayNumber && bar.impliedVolatility !== null,
    );
    if (spanning === undefined || spanning.riskFreeRate === null || spanning.impliedVolatility === null) {
      throw new Error("no bar spans the ex-date");
    }
    const day: OptionDay = {
      right: spanning.right,
      strike: spanning.strike,
      expiry: spanning.expiry,
      date: spanning.date,
      close: spanning.close,
      tradeCount: spanning.tradeCount,
      underlyingClose: spanning.underlyingClose,
    };
    const rate = spanning.riskFreeRate.toNumber();
    const withDividend = BarGreeks.solve(day, rate, [{ exDate, cash }]).impliedVolatility;
    const withoutDividend = BarGreeks.solve(day, rate, []).impliedVolatility;
    if (withDividend === null || withoutDividend === null) {
      throw new Error("the spanning bar did not solve");
    }
    expect(Math.abs(spanning.impliedVolatility.subtract(withDividend).toNumber())).toBeLessThanOrEqual(0.000001);
    // The dividend moves the IV.
    expect(Math.abs(withoutDividend.subtract(withDividend).toNumber())).toBeGreaterThan(0.0001);
    // It has not gone ex in the range.
    const held = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM "BacktestDividend" WHERE "Underlying" = ${ticker}
    `.execute(store().db);
    expect(held.rows[0]?.n).toBe("0");

    const through = DateOnly.of(2026, 2, 27);
    const loaded = await load(ticker, first, through, narrow);

    expect(loaded.history.dividends.map((dividend) => dividend.exDate)).toEqual([exDate]);
    // A read keeps the dividends that go ex from its first session on: one that went ex the day before is not its.
    const reader = loaderOver(store(), market(), now);
    expect((await reader.read(ticker, exDate, through, 30, narrow)).dividends).toHaveLength(1);
    expect((await reader.read(ticker, exDate.addDays(1), through, 30, narrow)).dividends).toEqual([]);

    expect(
      loaded.history.optionBars.some(
        (bar) =>
          bar.date.dayNumber < exDate.dayNumber &&
          bar.expiry.dayNumber >= exDate.dayNumber &&
          bar.impliedVolatility !== null,
      ),
    ).toBe(true);
    await assertSameAsAStraightLoad(ticker, loaded, first, through, narrow);
  });

  it("Load should match a straight load when a gap sits between two separate loads", async () => {
    await clear("ACME");
    const first = DateOnly.of(2026, 1, 5);
    const last = DateOnly.of(2026, 4, 30);
    await load("ACME", first, DateOnly.of(2026, 2, 6), narrow);
    await load("ACME", DateOnly.of(2026, 3, 2), last, narrow);

    const loaded = await load("ACME", first, last, narrow);

    await assertSameAsAStraightLoad("ACME", loaded, first, last, narrow);
  });

  it("Read should match a straight load when an adjacent load ends the day before", async () => {
    await clear("WHLX");
    const blockFrom = DateOnly.of(2026, 1, 5);
    const blockTo = DateOnly.of(2026, 3, 31);
    await load("WHLX", blockFrom, DateOnly.of(2026, 1, 30), narrow);
    await load("WHLX", DateOnly.of(2026, 1, 31), blockTo, narrow);

    await assertUnionMatchesStraightLoad("WHLX", blockFrom, blockTo, narrow);
  });

  it("Read should match a straight load when an adjacent load starts the day after", async () => {
    await clear("WHLX");
    const blockFrom = DateOnly.of(2026, 1, 5);
    const blockTo = DateOnly.of(2026, 5, 29);
    await load("WHLX", DateOnly.of(2026, 5, 1), blockTo, narrow);
    await load("WHLX", blockFrom, DateOnly.of(2026, 4, 30), narrow);

    await assertUnionMatchesStraightLoad("WHLX", blockFrom, blockTo, narrow);
  });

  it.each(Array.from({ length: 8 }, (_unused, i) => 24000 + i))(
    "Load should match a straight load when a seeded pair of loads leaves a gap (%i)",
    async (seed) => {
      const random = new DotNetRandom(seed);
      const first = DateOnly.of(2026, 1, 5).addDays(random.next(0, 20));
      const last = first.addDays(50 + random.next(0, 40));
      const firstEnd = first.addDays(8 + random.next(0, 12));
      const secondStart = firstEnd.addDays(3 + random.next(0, 8));

      await clear("STRK");
      await load("STRK", first, firstEnd, narrow);
      await load("STRK", secondStart, last, narrow);
      const loaded = await load("STRK", first, last, narrow);

      await assertSameAsAStraightLoad("STRK", loaded, first, last, narrow);
    },
  );

  it("Load should match a straight load when the request has a gap on both sides of a load", async () => {
    await clear("ACME");
    const middleFrom = DateOnly.of(2026, 2, 2);
    const middleTo = DateOnly.of(2026, 2, 13);
    const requestFrom = DateOnly.of(2026, 1, 5);
    const requestTo = DateOnly.of(2026, 5, 29);
    await load("ACME", middleFrom, middleTo, narrow);
    const recorded = market();

    const loaded = await load("ACME", requestFrom, requestTo, narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars ACME 2026-01-05 2026-02-01", "bars ACME 2026-02-14 2026-05-29"]);
    const again = market();
    await load("ACME", requestFrom, requestTo, narrow, { market: again });
    expect(again.calls).toEqual([]);
    await assertSameAsAStraightLoad("ACME", loaded, requestFrom, requestTo, narrow);
  });

  it.each(
    Array.from({ length: 4 }, (_unused, i) => [
      [23000 + i, false],
      [23000 + i, true],
    ]).flat() as [number, boolean][],
  )(
    "Load should match a straight load when a seeded middle load sits inside the request (%i, wider %s)",
    async (seed, widerMiddle) => {
      const random = new DotNetRandom(seed);
      const middleFrom = DateOnly.of(2026, 2, 2).addDays(random.next(0, 30));
      const middleTo = middleFrom.addDays(4 + random.next(0, 15));
      const requestFrom = middleFrom.addDays(-(8 + random.next(0, 20)));
      let requestTo = middleTo.addDays(8 + random.next(0, 25));
      if (requestTo.dayNumber > DateOnly.of(2026, 6, 26).dayNumber) {
        requestTo = DateOnly.of(2026, 6, 26);
      }

      await clear("WHLX");
      await load("WHLX", middleFrom, middleTo, widerMiddle ? wide : narrow);
      const loaded = await load("WHLX", requestFrom, requestTo, narrow);

      await assertSameAsAStraightLoad("WHLX", loaded, requestFrom, requestTo, narrow);
    },
  );

  it("Load should not fetch the covered day again when a load ends on the request's start", async () => {
    await clear("WHLX");
    await load("WHLX", from, DateOnly.of(2026, 3, 6), narrow);
    const recorded = market();

    await load("WHLX", DateOnly.of(2026, 3, 6), DateOnly.of(2026, 3, 13), narrow, { market: recorded });

    expect(callsOf(recorded, "bars")).toEqual(["bars WHLX 2026-03-07 2026-03-13"]);
  });

  it("Load should not ask for a weekend when the gap starts on Saturday", async () => {
    await clear("WHLX");
    await load("WHLX", from, DateOnly.of(2026, 3, 6), narrow);
    const recorded = market();

    await load("WHLX", DateOnly.of(2026, 3, 7), DateOnly.of(2026, 3, 10), narrow, { market: recorded });

    expect(optionRanges(recorded).every((range) => isWeekday(range.first))).toBe(true);
  });

  it("Load should keep the narrower load when a wider load covers only its end", async () => {
    await clear("WHLX");
    await load("WHLX", from, DateOnly.of(2026, 3, 27), narrow);
    await load("WHLX", DateOnly.of(2026, 3, 16), DateOnly.of(2026, 3, 20), wide);
    const recorded = market();

    await load("WHLX", from, DateOnly.of(2026, 3, 6), narrow, { market: recorded });

    expect(recorded.calls).toEqual([]);
    const loads = await loadRows(store().db, "WHLX");
    expect(
      loads.some(
        (row) => row.strikeBandPercent.equals(narrow.strikeBandPercent) && row.firstDate.dayNumber === from.dayNumber,
      ),
    ).toBe(true);
  });

  it("Load should sum the merged load when a gap is joined to an earlier load", async () => {
    await clear("WHLX");
    await load("WHLX", from, DateOnly.of(2026, 3, 6), narrow);
    await sql`UPDATE "BacktestDataLoad" SET "Freshness" = 'Live' WHERE "Underlying" = 'WHLX'`.execute(store().db);
    const before = await loadRows(store().db, "WHLX");
    expect(before).toHaveLength(1);
    const firstBars = before[0]?.optionBarCount ?? 0;

    await load("WHLX", from, to, narrow);

    const merged = await loadRows(store().db, "WHLX");
    expect(merged).toHaveLength(1);
    expect(merged[0]?.firstDate).toEqual(from);
    expect(merged[0]?.lastDate).toEqual(to);
    expect(merged[0]?.freshness).toBe("Simulated");
    expect(merged[0]?.optionBarCount).toBeGreaterThan(firstBars);
    expect(merged[0]?.contractCount).toBeGreaterThan(0);
  });

  it("Load should keep each feed's dividends when the feed changes", async () => {
    await clear("ACME");
    const first = DateOnly.of(2026, 2, 2);
    const last = DateOnly.of(2026, 2, 27);
    const synthetic = await load("ACME", first, last, narrow);
    const cash = synthetic.history.dividends.map((dividend) => dividend.cash);
    expect(cash.length).toBeGreaterThan(0);

    const doubled = market();
    doubled.reshapeActions = (actions) => ({
      ...actions,
      dividends: actions.dividends.map((dividend) => ({ ...dividend, cashPerShare: dividend.cashPerShare * 2 })),
    });
    const other = narrow.with({ feed: "alpaca:sip/opra" });
    await load("ACME", first, last, other, { market: doubled });

    const reader = loaderOver(store(), market(), now);
    const syntheticRead = await reader.read("ACME", first, last, 30, narrow);
    const alpacaRead = await reader.read("ACME", first, last, 30, other);
    expect(syntheticRead.dividends.map((dividend) => dividend.cash.toString())).toEqual(
      cash.map((value) => value.toString()),
    );
    expect(syntheticRead.dividends.every((dividend) => dividend.feed === BacktestFeeds.synthetic)).toBe(true);
    expect(alpacaRead.dividends.map((dividend) => dividend.cash.toString())).toEqual(
      cash.map((value) => value.multiply(d("2")).toString()),
    );
    expect(alpacaRead.dividends.every((dividend) => dividend.feed === other.feed)).toBe(true);
    const exDate = syntheticRead.dividends[0]?.exDate ?? first;
    const left = syntheticRead.optionBars.find(
      (bar) => bar.impliedVolatility !== null && bar.expiry.dayNumber >= exDate.dayNumber,
    );
    if (left === undefined) {
      throw new Error("no bar spans the ex-date");
    }
    const right = alpacaRead.optionBars.filter(
      (bar) =>
        bar.expiry.dayNumber === left.expiry.dayNumber &&
        bar.right === left.right &&
        bar.strike.equals(left.strike) &&
        bar.date.dayNumber === left.date.dayNumber,
    );
    expect(right).toHaveLength(1);
    expect(right[0]?.impliedVolatility?.toString()).not.toBe(left.impliedVolatility?.toString());
  });

  // Order-dependent, as in .NET: run alone on a fresh database this test fails in .NET too (stale is 0),
  // because the reload writes a no-trade row at the new rate on every session it did not return. In the .NET suite
  // it runs after the ACME tests above, which leave bars at 4% outside 2 to 13 March; it is placed after them here
  // so it reads the same database state.
  it("Read should read no bar solved at the old rate when a reload at a new rate does not return every bar", async () => {
    await load("ACME", from, to, narrow);
    const halved = market();
    halved.reshapeOptionBars = (bars) => bars.filter((_bar, i) => i % 2 === 0);

    const loaded = await load("ACME", from, to, narrow.with({ riskFreeRate: eightPercent }), { market: halved });

    const stale = (await optionRows(store().db, "ACME")).filter(
      (bar) => bar.riskFreeRate?.equals(d("0.04")) === true,
    ).length;
    // The bars the reload did not return keep the rate they were solved at.
    expect(stale).toBeGreaterThan(0);
    expect(loaded.history.optionBars.length).toBeGreaterThan(0);
    expect(loaded.history.optionBars.every((bar) => bar.riskFreeRate?.equals(eightPercent) === true)).toBe(true);
    expect(loaded.data.tickers[0]?.optionBars).toBe(loaded.history.optionBars.length);
  });

  it("Load should keep the last option bar when the provider returns it twice", async () => {
    await clear("WHLX");
    const twice = market();
    twice.reshapeOptionBars = (bars) => [
      ...bars.map((bar) => ({ ...bar, close: 1.11 })),
      ...bars.map((bar) => ({ ...bar, close: 2.22 })),
    ];

    await expect(load("WHLX", from, to, narrow, { market: twice })).resolves.toBeDefined();
    const rows = await optionRows(store().db, "WHLX");
    const traded = rows.filter((bar) => !bar.noTrade);
    expect(traded.length).toBeGreaterThan(0);
    expect(traded.every((bar) => bar.close.equals(d("2.22")))).toBe(true);
    const loads = await loadRows(store().db, "WHLX");
    expect(loads).toHaveLength(1);
    expect(loads[0]?.optionBarCount).toBe(rows.length);
  });

  // A provider that repeats an underlying session no longer aborts the load: the last bar in its order is the one
  // stored and the one every option bar is solved against, as for a repeated option bar (as in the .NET version).
  // History's and the scanner's reads keep the same one.
  it("Load should keep the last session when the provider returns it twice", async () => {
    await clear("WHLX");
    const twice = market();
    twice.reshapeDailyBars = (bars) => [...bars.map((bar) => ({ ...bar, close: bar.close + 1 })), ...bars];

    await expect(load("WHLX", from, to, narrow, { market: twice })).resolves.toBeDefined();

    const plain = await market().getDailyBars(Ticker.parse("WHLX"), from, to, signal);
    const expected = new Map(plain.map((bar) => [bar.date.toString(), d(String(bar.close)).toString()]));
    const sessions = await sessionRows(store().db, "WHLX");
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.filter((bar) => bar.close.toString() !== expected.get(bar.date.toString()))).toEqual([]);
    const bars = await optionRows(store().db, "WHLX");
    expect(bars.length).toBeGreaterThan(0);
    expect(bars.filter((bar) => bar.underlyingClose.toString() !== expected.get(bar.date.toString()))).toEqual([]);
  });

  it("ReadDailyBars should keep the last session when the provider returns it twice", async () => {
    await clear("WHLX");
    const twice = market();
    twice.reshapeDailyBars = (bars) => [...bars.map((bar) => ({ ...bar, close: bar.close + 1 })), ...bars];
    const expected = (await market().getDailyBars(Ticker.parse("WHLX"), from, to, signal)).map((bar) => [
      bar.date.toString(),
      bar.close,
    ]);

    const read = await loaderOver(store(), twice, now).readDailyBars(
      Ticker.parse("WHLX"),
      from,
      to,
      narrow.feed,
      signal,
    );

    expect(read.map((bar) => [bar.date.toString(), bar.close])).toEqual(expected);
  });

  it("Load should store every column the provider returned", async () => {
    await clear("WHLX");
    const reshaped = market();
    reshaped.reshapeDailyBars = (bars) =>
      bars.map((bar) => ({
        ...bar,
        open: 11.11,
        high: 22.22,
        low: 5.55,
        provenance: new Provenance(bar.provenance.source, Freshness.delayed, bar.provenance.asOf),
      }));
    reshaped.reshapeOptionBars = (bars) =>
      bars.map((bar) => ({
        ...bar,
        volume: 999,
        tradeCount: 7,
        provenance: new Provenance(bar.provenance.source, Freshness.delayed, bar.provenance.asOf),
      }));

    await load("WHLX", from, to, narrow, { market: reshaped });

    const sessions = await sessionRows(store().db, "WHLX");
    const session = sessions[0];
    expect(session).toEqual({
      underlying: "WHLX",
      date: session?.date,
      open: d("11.11"),
      high: d("22.22"),
      low: d("5.55"),
      close: session?.close,
      freshness: "Delayed",
      feed: narrow.feed,
    });
    const bar = (await optionRows(store().db, "WHLX")).find((row) => !row.noTrade);
    if (bar === undefined) {
      throw new Error("no traded bar was stored");
    }
    const sameDay = sessions.filter((row) => row.date.dayNumber === bar.date.dayNumber);
    expect(sameDay).toHaveLength(1);
    expect(bar.underlying).toBe("WHLX");
    expect(bar.expiry.dayNumber).toBeGreaterThanOrEqual(bar.date.dayNumber);
    expect(["Put", "Call"]).toContain(bar.right);
    expect(bar.strike.isZero() || bar.strike.isNegative()).toBe(false);
    expect(bar.close.isZero() || bar.close.isNegative()).toBe(false);
    expect(bar.volume).toBe(999);
    expect(bar.tradeCount).toBe(7);
    expect(bar.underlyingClose.equals(sameDay[0]?.close ?? d("0"))).toBe(true);
    expect(bar.riskFreeRate?.equals(narrow.riskFreeRate)).toBe(true);
    expect(bar.impliedVolatility).not.toBeNull();
    expect(bar.delta).not.toBeNull();
    expect(bar.freshness).toBe("Delayed");
    expect(bar.feed).toBe(narrow.feed);
    expect(bar.noTrade).toBe(false);
  });

  it("Load should replace a no-trade row when a later load finds a trade", async () => {
    await clear("WHLX");
    const quiet = market();
    quiet.reshapeOptionBars = () => [];
    await load("WHLX", from, to, narrow, { market: quiet });
    expect((await optionRows(store().db, "WHLX")).filter((bar) => bar.noTrade).length).toBeGreaterThan(0);

    const reloaded = await load("WHLX", from, to, narrow.with({ riskFreeRate: eightPercent }));

    expect(reloaded.history.optionBars.length).toBeGreaterThan(0);
    expect(reloaded.history.optionBars.every((bar) => !bar.noTrade)).toBe(true);
    const traded = (await optionRows(store().db, "WHLX")).filter((bar) => !bar.noTrade);
    expect(traded.length).toBeGreaterThan(0);
    expect(
      traded.every(
        (bar) => !bar.close.isZero() && !bar.close.isNegative() && bar.riskFreeRate?.equals(eightPercent) === true,
      ),
    ).toBe(true);
  });

  it("Load should hold the ticker lock while it writes", async () => {
    await clear("WHLX");
    let locked!: () => void;
    const tableLocked = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const gate = store().transaction(async (held) => {
      await sql`LOCK TABLE "BacktestUnderlyingBar" IN SHARE ROW EXCLUSIVE MODE`.execute(held.db);
      locked();
      await released;
    });
    await tableLocked;

    const day = DateOnly.of(2026, 3, 2);
    const loading = load("WHLX", day, day, narrow);
    let seen: boolean;
    try {
      seen = await waitUntilTheWriteHoldsTheLock();
    } finally {
      release();
      await gate;
    }

    // The insert holds the ticker advisory lock.
    expect(seen).toBe(true);
    await loading;
    expect((await sessionRows(store().db, "WHLX")).length).toBeGreaterThan(0);
    expect(await loadRows(store().db, "WHLX")).toHaveLength(1);
  });

  // The intent of .NET's MigrateDown test, on the Kysely migration that stands in for both EF migrations
  // (002_backtest_cache_feed): Down clears a cache holding two feeds, which the old key could not hold, and drops the
  // Feed column; Up then clears a row written in the old shape. The schema round trip itself is
  // migrated-database.staging.test.ts's.
  it("MigrateDown should clear the cache when both feeds are cached", async () => {
    const db = store().db;
    const migrations = db as unknown as MigrationDatabase;
    await clear("ZZZZ");
    await sql`
      INSERT INTO "BacktestUnderlyingBar" ("Underlying", "Date", "Open", "High", "Low", "Close", "Freshness", "Feed")
      VALUES ('ZZZZ', DATE '2026-03-02', 1, 1, 1, 1, 'Simulated', 'iex/indicative'),
             ('ZZZZ', DATE '2026-03-02', 1, 1, 1, 1, 'Simulated', 'synthetic')
    `.execute(db);
    await sql`
      INSERT INTO "BacktestDividend" ("Underlying", "ExDate", "Cash", "Feed")
      VALUES ('ZZZZ', DATE '2026-03-02', 0.25, 'synthetic')
    `.execute(db);
    await sql`
      INSERT INTO "BacktestOptionBar" ("Underlying", "Expiry", "Right", "Strike", "Date", "Close", "Volume",
        "TradeCount", "UnderlyingClose", "RiskFreeRate", "Freshness", "Feed", "NoTrade")
      VALUES ('ZZZZ', DATE '2026-03-20', 'Put', 10, DATE '2026-03-02', 1, 2, 3, 4, 0.04, 'Simulated', 'synthetic', false)
    `.execute(db);
    await sql`
      INSERT INTO "BacktestDataLoad" ("Underlying", "FirstDate", "LastDate", "MaxDaysToExpiry", "StrikeBandPercent",
        "RiskFreeRate", "Feed", "LoadedAt", "Freshness", "ContractCount", "OptionBarCount", "UnknownCount")
      VALUES ('ZZZZ', DATE '2026-03-02', DATE '2026-03-13', 30, 10, 0.04, 'synthetic',
        TIMESTAMPTZ '2026-03-01T00:00:00Z', 'Simulated', 1, 1, 0)
    `.execute(db);

    let down = false;
    try {
      await backtestCacheFeed.down(migrations);
      down = true;

      for (const table of ["BacktestUnderlyingBar", "BacktestOptionBar", "BacktestDividend", "BacktestDataLoad"]) {
        const rows = await sql<{ Underlying: string }>`
          SELECT "Underlying" FROM ${sql.table(table)} WHERE "Underlying" = 'ZZZZ'
        `.execute(db);
        expect(rows.rows).toEqual([]);
      }
      const feed = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'BacktestUnderlyingBar' AND column_name = 'Feed'
      `.execute(db);
      expect(feed.rows).toEqual([]);

      await sql`
        INSERT INTO "BacktestUnderlyingBar" ("Underlying", "Date", "Open", "High", "Low", "Close", "Freshness")
        VALUES ('ZZZZ', DATE '2026-03-02', 1, 1, 1, 1, 'Simulated')
      `.execute(db);
      await backtestCacheFeed.up(migrations);
      down = false;
      expect(await sessionRows(db, "ZZZZ")).toEqual([]);
    } finally {
      if (down) {
        await backtestCacheFeed.up(migrations);
      }
    }
  });

  // One round trip. Postgres waits, at 50ms steps, until the insert is blocked on the table lock while holding the
  // ticker lock, and gives up after 4 seconds.
  async function waitUntilTheWriteHoldsTheLock(): Promise<boolean> {
    try {
      await sql
        .raw(
          `DO $$
          DECLARE
              seen boolean := false;
              step integer := 0;
          BEGIN
              WHILE step < 80 AND NOT seen LOOP
                  SELECT EXISTS (
                      SELECT 1
                      FROM pg_locks waiting
                      JOIN pg_class locked ON locked.oid = waiting.relation
                      JOIN pg_locks held ON held.pid = waiting.pid
                      WHERE NOT waiting.granted
                        AND locked.relname = 'BacktestUnderlyingBar'
                        AND held.locktype = 'advisory'
                        AND held.granted)
                  INTO seen;
                  IF NOT seen THEN
                      PERFORM pg_sleep(0.05);
                  END IF;
                  step := step + 1;
              END LOOP;
              IF NOT seen THEN
                  RAISE EXCEPTION 'advisory lock not observed';
              END IF;
          END $$;`,
        )
        .execute(store().db);
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === "P0001") {
        return false;
      }
      throw error;
    }
  }
});

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return Promise.race([
    promise,
    new Promise<void>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error("timed out"));
      }, ms),
    ),
  ]);
}
