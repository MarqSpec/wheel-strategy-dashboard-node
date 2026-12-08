import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BacktestDataSettings,
  type BacktestHistory,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { clearTicker, loaderOver, signal } from "./support/backtest-cache-rows.js";
import { type RecordingMarket, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-13, D-21;
// Ports the .NET version's BacktestCacheRaceTests. The cache keeps one option bar per contract, session and
// feed, at whichever rate solved it last, so two loads of one ticker at different rates rewrite each other's bars.
// Each test holds one load part-way, at a provider call, while a load at another rate is started, then lets both
// finish and compares each one's read with a straight load of its own request: the second load waits for the first
// instead of rewriting the bars the first has checked and is about to read. The file has a database of its own.
//
// The wheel's first test holds a load while it fills a contract carried across two loads; this port has
// no such fill, so a request both loads cover makes no provider call there. Its counterpart here holds the load at the
// corporate actions of a gap fetch instead, a later point of the load than the daily bars the second test holds it at.

// Wednesday 2026-07-01, 11:30 in New York.
const now = new Date("2026-07-01T15:30:00.000Z");
const atFour = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10") });
const atEight = new BacktestDataSettings({
  strikeBandPercent: Decimal.parse("10"),
  riskFreeRate: Decimal.parse("0.08"),
});
const january = DateOnly.of(2026, 1, 5);
const januaryEnd = DateOnly.of(2026, 1, 31);
const februaryEnd = DateOnly.of(2026, 2, 28);

type Hold = { market: RecordingMarket; reached: Promise<void>; release: () => void };

function held(at: "beforeDailyBars" | "beforeActions"): Hold {
  const market = recordingMarket(now);
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  market[at] = () => {
    reach();
    return released;
  };
  return { market, reached, release };
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error("timed out"));
      }, ms),
    ),
  ]);
}

// The history as values: what a run would see, without the cache's keys.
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

describe("BacktestCacheRace on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  // A load's own read: what it read while it held the ticker.
  async function load(
    ticker: string,
    first: DateOnly,
    last: DateOnly,
    settings: BacktestDataSettings,
    market: RecordingMarket = recordingMarket(now),
  ): Promise<BacktestHistory> {
    const data = await loaderOver(store(), market, now).load([ticker], first, last, 30, settings, signal);
    expect(data.histories).toHaveLength(1);
    const [history] = data.histories;
    if (history === undefined) {
      throw new Error("the load read no history");
    }
    return history;
  }

  async function assertSameAsAStraightLoad(
    ticker: string,
    loaded: BacktestHistory,
    first: DateOnly,
    last: DateOnly,
    settings: BacktestDataSettings,
  ): Promise<void> {
    await clearTicker(store().db, ticker);
    const straight = await load(ticker, first, last, settings);

    expect(loaded.optionBars.length).toBeGreaterThan(0);
    expect(values(loaded)).toEqual(values(straight));
  }

  // True once the load is waiting on an advisory lock in this file's database; false when it ended first, or had not
  // begun to wait after 30 seconds.
  async function waitedForTheTicker(pending: Promise<unknown>): Promise<boolean> {
    const state = { done: false };
    const end = (): void => {
      state.done = true;
    };
    pending.then(end, end);
    const deadline = Date.now() + 30_000;
    while (!state.done && Date.now() < deadline) {
      const result = await sql<{ waiting: boolean }>`
        SELECT EXISTS (SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting`.execute(
        store().db,
      );
      if (result.rows[0]?.waiting === true) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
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

  // Adapted from the wheel's carried-contract race (see above): the load at 4% has fetched February's sessions and is
  // held at its corporate actions when a load of the same request at 8% starts.
  it("Load should read what a straight load would when a load at another rate starts while it is held at the corporate actions", async () => {
    await clearTicker(store().db, "WHLX");
    await load("WHLX", january, januaryEnd, atFour);
    const hold = held("beforeActions");

    const first = load("WHLX", january, februaryEnd, atFour, hold.market);
    await within(hold.reached, 60_000);
    const second = load("WHLX", january, februaryEnd, atEight);
    const waited = await waitedForTheTicker(second);
    hold.release();
    const [fourPercent, eightPercent] = [await first, await second];

    await assertSameAsAStraightLoad("WHLX", fourPercent, january, februaryEnd, atFour);
    await assertSameAsAStraightLoad("WHLX", eightPercent, january, februaryEnd, atEight);
    expect(waited, "the load at 8% waits until the load at 4% has read its result").toBe(true);
  });

  // A load with a gap is held at the provider while a load at another rate covers the same dates: the second waits,
  // then finds nothing at its rate and loads the range itself, so each reads what it would have read alone.
  it("Load should read what a straight load would when two loads at different rates start together", async () => {
    await clearTicker(store().db, "ACME");
    await load("ACME", january, januaryEnd, atFour);
    const hold = held("beforeDailyBars");

    const first = load("ACME", january, februaryEnd, atFour, hold.market);
    await within(hold.reached, 60_000);
    const second = load("ACME", january, februaryEnd, atEight);
    const waited = await waitedForTheTicker(second);
    hold.release();
    const [fourPercent, eightPercent] = [await first, await second];

    await assertSameAsAStraightLoad("ACME", fourPercent, january, februaryEnd, atFour);
    await assertSameAsAStraightLoad("ACME", eightPercent, january, februaryEnd, atEight);
    expect(waited, "the load at 8% waits until the load at 4% has read its result").toBe(true);
  });

  // A load that has read its result leaves the ticker free, and one of another ticker never waits for it.
  it("Load should not wait when another ticker is held", async () => {
    await clearTicker(store().db, "WHLX");
    await clearTicker(store().db, "GLBX");
    const hold = held("beforeDailyBars");
    const first = load("WHLX", january, januaryEnd, atFour, hold.market);
    await within(hold.reached, 60_000);

    const other = await within(load("GLBX", january, januaryEnd, atEight), 60_000);

    expect(other.sessions.length).toBeGreaterThan(0);
    hold.release();
    expect((await first).sessions.length).toBeGreaterThan(0);
    const locks = await sql<{ count: string }>`
      SELECT count(*) AS count FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.execute(store().db);
    expect(Number(locks.rows[0]?.count), "every load released the ticker it held").toBe(0);
  });
});
