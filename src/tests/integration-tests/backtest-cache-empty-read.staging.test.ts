import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BacktestDataSettings } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { readDays } from "../../options-wheel-dashboard-api/src/history/history-service.js";
import { PutPathReader } from "../../options-wheel-dashboard-api/src/history/put-path-reader.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { ScanStore } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { clearTicker, loaderOver, loadRows, sessionRows, signal } from "./support/backtest-cache-rows.js";
import { callsOf, type RecordingMarket, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-12, FR-13, D-21;
// Ports the .NET version's BacktestCacheEmptyReadTests: a range the provider
// answered with no bars is not recorded as covered when it has a weekday in it, so the next read asks the provider
// again and History's day-later retries can fill an empty put path. A weekend with no bars is recorded, so it is never
// asked for again. Synthetic tickers and the synthetic market only.

// Wednesday 2026-07-01, 11:30 in New York.
const now = new Date("2026-07-01T15:30:00.000Z");
const settings = new BacktestDataSettings();
const day = 86_400_000;

// The synthetic market at `at`, recorded; `empty` answers every underlying and option bar read with none.
function market(at: Date, empty = false): RecordingMarket {
  const recorded = recordingMarket(at);
  if (empty) {
    recorded.reshapeDailyBars = () => [];
    recorded.reshapeOptionBars = () => [];
  }
  return recorded;
}

interface StoredPath {
  Reads: number;
  DayCount: number;
  DaysJson: unknown;
}

describe("backtest cache empty reads on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  async function clear(ticker: string): Promise<void> {
    await clearTicker(store().db, ticker);
    await sql`DELETE FROM "PutPath" WHERE "Underlying" = ${ticker}`.execute(store().db);
  }

  async function putPath(ticker: string): Promise<StoredPath> {
    const rows = await sql<StoredPath>`
      SELECT "Reads", "DayCount", "DaysJson" FROM "PutPath" WHERE "Underlying" = ${ticker}
    `.execute(store().db);
    expect(rows.rows).toHaveLength(1);
    const [only] = rows.rows;
    if (only === undefined) {
      throw new Error(`no put path for ${ticker}`);
    }
    return only;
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

  it("ReadDailyBars should ask the provider again when it had no bars for a week range", async () => {
    await clear("GLBX");
    const ticker = Ticker.parse("GLBX");
    const monday = DateOnly.of(2026, 6, 1);
    const friday = DateOnly.of(2026, 6, 5);

    const empty = market(now, true);
    expect(await loaderOver(store(), empty, now).readDailyBars(ticker, monday, friday, settings.feed, signal)).toEqual(
      [],
    );
    expect(callsOf(empty, "bars")).toHaveLength(1);
    expect(await loadRows(store().db, "GLBX"), "an empty answer is not coverage").toEqual([]);

    const filled = market(now);
    const read = await loaderOver(store(), filled, now).readDailyBars(ticker, monday, friday, settings.feed, signal);
    expect(read.map((bar) => bar.date)).toEqual([
      monday,
      monday.addDays(1),
      monday.addDays(2),
      monday.addDays(3),
      friday,
    ]);
    expect(callsOf(filled, "bars")).toEqual(["bars GLBX 2026-06-01 2026-06-05"]);

    const cached = market(now);
    expect(
      await loaderOver(store(), cached, now).readDailyBars(ticker, monday, friday, settings.feed, signal),
    ).toHaveLength(5);
    expect(callsOf(cached, "bars"), "the filled range is covered").toEqual([]);
  });

  it("ReadDailyBars should record a weekend with no bars, and not ask for it again", async () => {
    await clear("INIT");
    const ticker = Ticker.parse("INIT");
    const saturday = DateOnly.of(2026, 6, 6);
    const sunday = DateOnly.of(2026, 6, 7);

    const first = market(now);
    expect(
      await loaderOver(store(), first, now).readDailyBars(ticker, saturday, sunday, settings.feed, signal),
    ).toEqual([]);
    expect(callsOf(first, "bars")).toHaveLength(1);

    const second = market(now);
    await loaderOver(store(), second, now).readDailyBars(ticker, saturday, sunday, settings.feed, signal);
    expect(callsOf(second, "bars"), "a weekend has no session to wait for").toEqual([]);
  });

  // A read that spans two gaps around stored coverage: the first gap is empty on weekdays and the second has bars.
  // The second is stored and covered, and the first is left for the next read.
  it("ReadDailyBars should store a later gap with bars when an earlier gap is empty", async () => {
    await clear("UMBR");
    const ticker = Ticker.parse("UMBR");
    const monday = DateOnly.of(2026, 6, 8);
    const wednesday = DateOnly.of(2026, 6, 10);
    const friday = DateOnly.of(2026, 6, 12);

    await loaderOver(store(), market(now), now).readDailyBars(ticker, wednesday, wednesday, settings.feed, signal);

    // Monday and Tuesday come back empty; Thursday and Friday have bars.
    const split = market(now);
    split.reshapeDailyBars = (bars) => bars.filter((bar) => bar.date.dayNumber > wednesday.dayNumber);
    const read = await loaderOver(store(), split, now).readDailyBars(ticker, monday, friday, settings.feed, signal);
    expect(read.map((bar) => bar.date)).toEqual([wednesday, wednesday.addDays(1), friday]);

    expect(callsOf(split, "bars")).toEqual(["bars UMBR 2026-06-08 2026-06-09", "bars UMBR 2026-06-11 2026-06-12"]);
    expect((await loadRows(store().db, "UMBR")).map((load) => [load.firstDate, load.lastDate])).toEqual([
      [wednesday, wednesday],
      [wednesday.addDays(1), friday],
    ]);
    expect((await sessionRows(store().db, "UMBR")).map((row) => row.date)).toEqual([
      wednesday,
      wednesday.addDays(1),
      friday,
    ]);
  });

  // Holiday-shaped gaps: a lone weekday, and a weekend that runs into a Monday. Both have a weekday in them, so an
  // empty answer is not recorded and the next read asks again (one session's cost, `ARCHITECTURE.md` *Backtest*).
  it.each([
    ["STRK", DateOnly.of(2026, 5, 25), DateOnly.of(2026, 5, 25)],
    ["TYRL", DateOnly.of(2026, 5, 23), DateOnly.of(2026, 5, 25)],
  ])(
    "ReadDailyBars should not record an empty %s gap whose only weekday is its last or only day",
    async (symbol, first, last) => {
      await clear(symbol);
      const ticker = Ticker.parse(symbol);

      await loaderOver(store(), market(now, true), now).readDailyBars(ticker, first, last, settings.feed, signal);
      expect(await loadRows(store().db, symbol)).toEqual([]);

      const again = market(now, true);
      await loaderOver(store(), again, now).readDailyBars(ticker, first, last, settings.feed, signal);
      expect(callsOf(again, "bars"), "the empty gap is asked for again").toHaveLength(1);
    },
  );

  // FR-12 through the cache: one empty read, then a day later the provider has the bars, and the path fills.
  it("ReadDue should fill an empty path a day later when it reads through the cache", async () => {
    const quoted = new Date("2026-04-01T15:00:00.000Z");
    const expiry = DateOnly.of(2026, 5, 15);
    await clear("ACME");
    const first = DateOnly.of(2026, 4, 1);
    const bars = await market(now).getDailyBars(Ticker.parse("ACME"), first, first, signal);
    const strike = Math.round((bars[0]?.close ?? 0) * 0.95);

    const scans = ScanStore.over(store());
    const rule = await scans.insertDefaultRule(new Date(quoted.getTime() - 120_000));
    const run = await scans.insertRun({
      startedAt: new Date(quoted.getTime() - 120_000),
      completedAt: quoted,
      status: "Complete",
      trigger: "OnDemand",
      cashBudget: "100000",
      filterJson: '{"version":1,"cash":100000}',
      savedRuleSetId: rule.id,
      universeSize: 0,
      tickersRead: 0,
      stopReason: null,
      startTicker: null,
      nextTicker: null,
      freshness: null,
      quotedAt: null,
    });
    await scans.insertCandidate(run.id, {
      underlying: "ACME",
      underlyingPrice: (strike / 0.95).toFixed(6),
      strike: String(strike),
      expiry: expiry.toString(),
      dte: 44,
      delta: "-0.22",
      premiumPerShare: "1",
      spreadPercent: "5",
      openInterest: 800,
      collateral: String(strike * 100),
      projectedAnnualizedReturn: "0.2",
      freshness: "Simulated",
      quotedAt: quoted,
      closesJson: "[]",
      liquidityJson: "[]",
    });

    const pass = async (provider: RecordingMarket, at: Date): Promise<void> => {
      const cache = { loader: loaderOver(store(), provider, at), feed: settings.feed };
      await new PutPathReader(store(), provider, () => at, undefined, cache).readDue(10, signal);
    };

    await pass(market(now, true), now);
    const empty = await putPath("ACME");
    expect(empty.Reads).toBe(1);
    expect(empty.DayCount).toBe(0);

    const later = new Date(now.getTime() + day);
    const retry = market(later);
    await pass(retry, later);

    expect(callsOf(retry, "bars"), "the retry reaches the provider").not.toEqual([]);
    const path = await putPath("ACME");
    const days = readDays(path.DaysJson);
    expect(path.Reads).toBe(2);
    expect(path.DayCount).toBeGreaterThan(0);
    expect(path.DayCount).toBe(days.length);
    expect(
      days.some((item) => item.optionClose !== null),
      "the put's own bars are read too",
    ).toBe(true);
  });
});
