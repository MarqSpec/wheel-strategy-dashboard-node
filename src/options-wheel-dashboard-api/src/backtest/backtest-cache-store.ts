import { type Kysely, sql } from "kysely";

import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { type CycleStore } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { type DataFreshness } from "../scanner/scan-store.js";
import { LoopSlice } from "./loop-slice.js";
import {
  type BacktestDataLoad,
  type BacktestDividend,
  type BacktestOptionBar,
  type BacktestUnderlyingBar,
} from "./market-rows.js";

// reference: REQUIREMENTS.md FR-13, FR-17, D-10, D-21;
// The backtest cache's four tables (`001_initial` + `002_backtest_cache_feed`) over Kysely, sharing the positions
// store's pool (one database, D-9). It stands in for the EF queries of the .NET version's
// src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestDataLoader.cs and BacktestDataLoader.Sessions.cs,
// and stores what `WheelDbContext`'s conversions store: `OptionRight` and `DataFreshness` as their .NET enum
// names (`Put`, `Call`; `Live`, `Delayed`, `Simulated`), every decimal as numeric(18,6). It reads and writes the
// cache only; nothing here reaches the market or places an order (D-8).

/** A stored load, with the key a later trim or merge deletes it by. */
export interface StoredDataLoad extends BacktestDataLoad {
  readonly id: string;
}

/** One option contract's key in the cache: expiry, right and strike. */
export interface ContractKey {
  readonly expiry: DateOnly;
  readonly right: OptionRight;
  readonly strike: Decimal;
}

interface CacheDatabase {
  BacktestDataLoad: { Id: string };
}

interface UnderlyingRecord {
  Underlying: string;
  Date: string;
  Open: string;
  High: string;
  Low: string;
  Close: string;
  Freshness: string;
  Feed: string;
}

interface OptionRecord {
  Underlying: string;
  Expiry: string;
  Right: string;
  Strike: string;
  Date: string;
  Close: string;
  Volume: string;
  TradeCount: string;
  UnderlyingClose: string;
  RiskFreeRate: string | null;
  ImpliedVolatility: string | null;
  Delta: string | null;
  Freshness: string;
  Feed: string;
  NoTrade: boolean;
}

interface DividendRecord {
  Underlying: string;
  ExDate: string;
  Cash: string;
  Feed: string;
}

interface LoadRecord {
  Id: string;
  Underlying: string;
  FirstDate: string;
  LastDate: string;
  MaxDaysToExpiry: number;
  StrikeBandPercent: string;
  RiskFreeRate: string | null;
  Feed: string;
  LoadedAt: Date;
  Freshness: string;
  ContractCount: number;
  OptionBarCount: number;
  UnknownCount: number;
}

/**
 * The most option bars one insert statement writes. A large load's bars go in statements of this many, one after the
 * other in the caller's transaction, so building and sending each statement holds the event loop for a few
 * milliseconds rather than the whole insert's worth. The driver builds a statement's parameters in one step:
 * 1,000 rows took 6 to 13 ms, 500 rows 2 to 4 ms.
 */
export const optionInsertRows = 500;

/**
 * About how many solved option bars one query of a large load's read returns: a run of sessions is read together
 * until it holds this many, and a session that holds more is read on its own. The driver can parse a whole
 * answer in one turn of the event loop, when it has all arrived: 5,000 rows held the loop up to 69 ms.
 */
export const optionReadRows = 1000;

const underlyingColumns = sql`
  "Underlying", "Date"::text AS "Date", "Open", "High", "Low", "Close", "Freshness", "Feed"
`;

const optionColumns = sql`
  "Underlying", "Expiry"::text AS "Expiry", "Right", "Strike", "Date"::text AS "Date", "Close", "Volume",
  "TradeCount", "UnderlyingClose", "RiskFreeRate", "ImpliedVolatility", "Delta", "Freshness", "Feed", "NoTrade"
`;

const loadColumns = sql`
  "Id", "Underlying", "FirstDate"::text AS "FirstDate", "LastDate"::text AS "LastDate", "MaxDaysToExpiry",
  "StrikeBandPercent", "RiskFreeRate", "Feed", "LoadedAt", "Freshness", "ContractCount", "OptionBarCount",
  "UnknownCount"
`;

/** The cache tables. Every read is by ticker and feed; a write is one statement per table. */
export class BacktestCacheStore {
  private readonly db: Kysely<CacheDatabase>;
  private readonly cycles: CycleStore;

  private constructor(db: Kysely<CacheDatabase>, cycles: CycleStore) {
    this.db = db;
    this.cycles = cycles;
  }

  /** The cache store on the same connection as `cycles`. */
  static over(cycles: CycleStore): BacktestCacheStore {
    return new BacktestCacheStore(cycles.db as unknown as Kysely<CacheDatabase>, cycles);
  }

  /** Runs `work` in one transaction. */
  transaction<T>(work: (store: BacktestCacheStore) => Promise<T>): Promise<T> {
    return this.cycles.transaction((cycles) => work(BacktestCacheStore.over(cycles)));
  }

  /** Takes the ticker's advisory lock until the transaction ends; a load and the purge both hold it while they write. */
  async lockTicker(ticker: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${ticker}::text))`.execute(this.db);
  }

  /**
   * Runs `work` while this process holds the ticker's load lock: a session-level advisory lock in a key space of its
   * own (`hashtext('backtest-load')`, `hashtext(ticker)`), so History's and the scanner's short writes under
   * `lockTicker` never wait for a load's provider calls. It is taken and released on one connection kept for it, and
   * released even when `work` throws or is cancelled. A load of the ticker in this process or another waits here
   * until the one before it has read its result. A cancel does not interrupt the wait itself, only the work after it.
   */
  async holdingLoad<T>(ticker: string, work: () => Promise<T>): Promise<T> {
    return this.db.connection().execute(async (connection) => {
      await sql`SELECT pg_advisory_lock(hashtext('backtest-load'), hashtext(${ticker}::text))`.execute(connection);
      try {
        return await work();
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtext('backtest-load'), hashtext(${ticker}::text))`.execute(connection);
      }
    });
  }

  // ---- underlying bars ----

  /**
   * The ticker's sessions for `feed` from `from` to `to`, in date order. A cancel of `signal` stops the read at the next
   * turn of the event loop it gives back.
   */
  async underlyingBars(
    ticker: string,
    feed: string,
    from: DateOnly,
    to: DateOnly,
    signal?: AbortSignal,
  ): Promise<BacktestUnderlyingBar[]> {
    const rows = await sql<UnderlyingRecord>`
      SELECT ${underlyingColumns} FROM "BacktestUnderlyingBar"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND "Date" >= ${iso(from)}::date AND "Date" <= ${iso(to)}::date
      ORDER BY "Date"
    `.execute(this.db);
    return new LoopSlice(signal).map(rows.rows, underlyingRow);
  }

  /** The closes cached from `scopeFirst` to `scopeLast` outside `first` to `last`, in date order. */
  async closesOutside(
    ticker: string,
    feed: string,
    scopeFirst: DateOnly,
    scopeLast: DateOnly,
    first: DateOnly,
    last: DateOnly,
  ): Promise<{ date: DateOnly; close: Decimal }[]> {
    const rows = await sql<{ Date: string; Close: string }>`
      SELECT "Date"::text AS "Date", "Close" FROM "BacktestUnderlyingBar"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed}
        AND "Date" >= ${iso(scopeFirst)}::date AND "Date" <= ${iso(scopeLast)}::date
        AND ("Date" < ${iso(first)}::date OR "Date" > ${iso(last)}::date)
      ORDER BY "Date"
    `.execute(this.db);
    return rows.rows.map((row) => ({ date: DateOnly.parse(row.Date), close: Decimal.parse(row.Close) }));
  }

  /** Inserts the sessions; one already stored for its ticker, date and feed is kept. */
  async insertUnderlying(bars: readonly BacktestUnderlyingBar[]): Promise<void> {
    if (bars.length === 0) {
      return;
    }
    await sql`
      INSERT INTO "BacktestUnderlyingBar" ("Underlying", "Date", "Open", "High", "Low", "Close", "Freshness", "Feed")
      SELECT u, d, o, h, l, c, f, feed
      FROM unnest(
        ${bars.map((b) => b.underlying)}::text[],
        ${bars.map((b) => iso(b.date))}::date[],
        ${bars.map((b) => b.open.toString())}::numeric[],
        ${bars.map((b) => b.high.toString())}::numeric[],
        ${bars.map((b) => b.low.toString())}::numeric[],
        ${bars.map((b) => b.close.toString())}::numeric[],
        ${bars.map((b) => b.freshness)}::text[],
        ${bars.map((b) => b.feed)}::text[])
        AS t(u, d, o, h, l, c, f, feed)
      ON CONFLICT ("Underlying", "Date", "Feed") DO NOTHING
    `.execute(this.db);
  }

  // ---- option bars ----

  /**
   * The traded bars at `rate` from `from` to `to` that are within `maxDaysToExpiry` days of their expiry, in date
   * order. A bar with no rate (History or the scanner stored it) never matches, at any rate. A cancel of `signal` stops
   * the read before its next run of sessions or at the next turn of the event loop it gives back.
   */
  async solvedOptionBars(
    ticker: string,
    feed: string,
    rate: Decimal,
    from: DateOnly,
    to: DateOnly,
    maxDaysToExpiry: number,
    signal?: AbortSignal,
  ): Promise<BacktestOptionBar[]> {
    const solved = sql`
      "Underlying" = ${ticker} AND "Feed" = ${feed} AND NOT "NoTrade"
        AND "RiskFreeRate" = ${rate.toString()}::numeric
        AND "Date" >= "Expiry" - ${maxDaysToExpiry}::integer
    `;
    // A large load reads back a few hundred thousand rows. Read in one query, the driver parses a burst of them in
    // each turn of the event loop, so they are read in runs of sessions of about `optionReadRows` bars, which the
    // (ticker, date) index finds on their own, and each row is mapped in a slice of the loop.
    const counts = await sql<{ Date: string; Bars: string }>`
      SELECT "Date"::text AS "Date", count(*)::text AS "Bars" FROM "BacktestOptionBar"
      WHERE ${solved} AND "Date" >= ${iso(from)}::date AND "Date" <= ${iso(to)}::date
      GROUP BY "Date" ORDER BY "Date"
    `.execute(this.db);
    const slice = new LoopSlice(signal);
    const bars: BacktestOptionBar[] = [];
    const perSession = counts.rows.map((row) => ({ date: DateOnly.parse(row.Date), bars: Number(row.Bars) }));
    for (const run of sessionRuns(from, to, perSession)) {
      signal?.throwIfAborted();
      const rows = await sql<OptionRecord>`
        SELECT ${optionColumns} FROM "BacktestOptionBar"
        WHERE ${solved} AND "Date" >= ${iso(run.first)}::date AND "Date" <= ${iso(run.last)}::date
        ORDER BY "Date", "Id"
      `.execute(this.db);
      for (const row of rows.rows) {
        bars.push(optionRow(row));
        if (slice.due()) {
          await slice.yield();
        }
      }
    }
    return bars;
  }

  /** One contract's traded bars from `from` to `to`, at any rate or none, in date order. */
  async contractBars(
    ticker: string,
    feed: string,
    contract: ContractKey,
    from: DateOnly,
    to: DateOnly,
  ): Promise<BacktestOptionBar[]> {
    const rows = await sql<OptionRecord>`
      SELECT ${optionColumns} FROM "BacktestOptionBar"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND NOT "NoTrade"
        AND "Expiry" = ${iso(contract.expiry)}::date AND "Right" = ${rightName(contract.right)}
        AND "Strike" = ${contract.strike.toString()}::numeric
        AND "Date" >= ${iso(from)}::date AND "Date" <= ${iso(to)}::date
      ORDER BY "Date"
    `.execute(this.db);
    return rows.rows.map(optionRow);
  }

  /** The dates one contract has a stored row on, traded or not, at any rate or none. */
  async contractDates(
    ticker: string,
    feed: string,
    contract: ContractKey,
    from: DateOnly,
    to: DateOnly,
  ): Promise<DateOnly[]> {
    const rows = await sql<{ Date: string }>`
      SELECT "Date"::text AS "Date" FROM "BacktestOptionBar"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed}
        AND "Expiry" = ${iso(contract.expiry)}::date AND "Right" = ${rightName(contract.right)}
        AND "Strike" = ${contract.strike.toString()}::numeric
        AND "Date" >= ${iso(from)}::date AND "Date" <= ${iso(to)}::date
    `.execute(this.db);
    return rows.rows.map((row) => DateOnly.parse(row.Date));
  }

  /**
   * The (contract, date) keys stored at `rate`, traded or not, from `from` to `to`. A cancel of `signal` stops the read
   * at the next turn of the event loop it gives back.
   */
  async optionKeysAtRate(
    ticker: string,
    feed: string,
    rate: Decimal,
    from: DateOnly,
    to: DateOnly,
    signal?: AbortSignal,
  ): Promise<(ContractKey & { readonly date: DateOnly })[]> {
    const rows = await sql<{ Expiry: string; Right: string; Strike: string; Date: string }>`
      SELECT "Expiry"::text AS "Expiry", "Right", "Strike", "Date"::text AS "Date" FROM "BacktestOptionBar"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND "RiskFreeRate" = ${rate.toString()}::numeric
        AND "Date" >= ${iso(from)}::date AND "Date" <= ${iso(to)}::date
    `.execute(this.db);
    return new LoopSlice(signal).map(rows.rows, (row) => ({
      expiry: DateOnly.parse(row.Expiry),
      right: rightOf(row.Right),
      strike: Decimal.parse(row.Strike),
      date: DateOnly.parse(row.Date),
    }));
  }

  /**
   * Stores the option bars, in statements of at most `optionInsertRows` each; a caller that needs them stored together
   * calls it in a transaction, as the loader does. With `replace` a stored row of the same contract, date and feed
   * takes every solved value of the new one; without it, a stored row is kept. The bars name each key once.
   */
  async insertOptionBars(bars: readonly BacktestOptionBar[], replace: boolean): Promise<void> {
    for (let start = 0; start < bars.length; start += optionInsertRows) {
      await this.insertOptionChunk(bars.slice(start, start + optionInsertRows), replace);
    }
  }

  private async insertOptionChunk(bars: readonly BacktestOptionBar[], replace: boolean): Promise<void> {
    const conflict = replace
      ? sql`DO UPDATE SET
          "Close" = EXCLUDED."Close",
          "Volume" = EXCLUDED."Volume",
          "TradeCount" = EXCLUDED."TradeCount",
          "UnderlyingClose" = EXCLUDED."UnderlyingClose",
          "RiskFreeRate" = EXCLUDED."RiskFreeRate",
          "ImpliedVolatility" = EXCLUDED."ImpliedVolatility",
          "Delta" = EXCLUDED."Delta",
          "Freshness" = EXCLUDED."Freshness",
          "NoTrade" = EXCLUDED."NoTrade"`
      : sql`DO NOTHING`;
    await sql`
      INSERT INTO "BacktestOptionBar"
        ("Underlying", "Expiry", "Right", "Strike", "Date", "Close", "Volume", "TradeCount",
         "UnderlyingClose", "RiskFreeRate", "ImpliedVolatility", "Delta", "Freshness", "Feed", "NoTrade")
      SELECT u, e, r, s, d, c, v, n, uc, rate, iv, delta, f, feed, quiet
      FROM unnest(
        ${bars.map((b) => b.underlying)}::text[],
        ${bars.map((b) => iso(b.expiry))}::date[],
        ${bars.map((b) => rightName(b.right))}::text[],
        ${bars.map((b) => b.strike.toString())}::numeric[],
        ${bars.map((b) => iso(b.date))}::date[],
        ${bars.map((b) => b.close.toString())}::numeric[],
        ${bars.map((b) => String(b.volume))}::bigint[],
        ${bars.map((b) => String(b.tradeCount))}::bigint[],
        ${bars.map((b) => b.underlyingClose.toString())}::numeric[],
        ${bars.map((b) => b.riskFreeRate?.toString() ?? null)}::numeric[],
        ${bars.map((b) => b.impliedVolatility?.toString() ?? null)}::numeric[],
        ${bars.map((b) => b.delta?.toString() ?? null)}::numeric[],
        ${bars.map((b) => b.freshness)}::text[],
        ${bars.map((b) => b.feed)}::text[],
        ${bars.map((b) => b.noTrade)}::boolean[])
        AS t(u, e, r, s, d, c, v, n, uc, rate, iv, delta, f, feed, quiet)
      ON CONFLICT ("Underlying", "Expiry", "Right", "Strike", "Date", "Feed") ${conflict}
    `.execute(this.db);
  }

  // ---- dividends ----

  /** The ticker's dividends for `feed`, in ex-date order; with `from` and `to`, only those that go ex in them. */
  async dividends(ticker: string, feed: string, from?: DateOnly, to?: DateOnly): Promise<BacktestDividend[]> {
    const range =
      from === undefined || to === undefined
        ? sql`TRUE`
        : sql`"ExDate" >= ${iso(from)}::date AND "ExDate" <= ${iso(to)}::date`;
    const rows = await sql<DividendRecord>`
      SELECT "Underlying", "ExDate"::text AS "ExDate", "Cash", "Feed" FROM "BacktestDividend"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND ${range}
      ORDER BY "ExDate"
    `.execute(this.db);
    return rows.rows.map((row) => ({
      underlying: row.Underlying,
      exDate: DateOnly.parse(row.ExDate),
      cash: Decimal.parse(row.Cash),
      feed: row.Feed,
    }));
  }

  /** Inserts the dividends; one already stored for its ticker, ex-date and feed is kept. */
  async insertDividends(dividends: readonly BacktestDividend[]): Promise<void> {
    if (dividends.length === 0) {
      return;
    }
    await sql`
      INSERT INTO "BacktestDividend" ("Underlying", "ExDate", "Cash", "Feed")
      SELECT u, d, c, feed
      FROM unnest(
        ${dividends.map((d) => d.underlying)}::text[],
        ${dividends.map((d) => iso(d.exDate))}::date[],
        ${dividends.map((d) => d.cash.toString())}::numeric[],
        ${dividends.map((d) => d.feed)}::text[])
        AS t(u, d, c, feed)
      ON CONFLICT ("Underlying", "ExDate", "Feed") DO NOTHING
    `.execute(this.db);
  }

  // ---- loads ----

  /** Every load of the ticker for `feed`, whatever its settings. */
  async loads(ticker: string, feed: string): Promise<StoredDataLoad[]> {
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad" WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /** Every load of the ticker, any feed. */
  async loadsOf(ticker: string): Promise<StoredDataLoad[]> {
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad" WHERE "Underlying" = ${ticker} ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /**
   * The loads a request reads from: the same feed and rate, with the same or longer days to expiry and the same or
   * wider band. With `from` and `through`, only those that overlap them.
   */
  async matchingLoads(
    ticker: string,
    feed: string,
    rate: Decimal,
    maxDaysToExpiry: number,
    strikeBandPercent: Decimal,
    overlapping?: { readonly from: DateOnly; readonly through: DateOnly },
  ): Promise<StoredDataLoad[]> {
    const range =
      overlapping === undefined
        ? sql`TRUE`
        : sql`"LastDate" >= ${iso(overlapping.from)}::date AND "FirstDate" <= ${iso(overlapping.through)}::date`;
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND "RiskFreeRate" = ${rate.toString()}::numeric
        AND "MaxDaysToExpiry" >= ${maxDaysToExpiry} AND "StrikeBandPercent" >= ${strikeBandPercent.toString()}::numeric
        AND ${range}
      ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /** The loads of the feed, any settings, that overlap `earliest` to `latest`. */
  async overlappingLoads(
    ticker: string,
    feed: string,
    earliest: DateOnly,
    latest: DateOnly,
  ): Promise<StoredDataLoad[]> {
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed}
        AND "LastDate" >= ${iso(earliest)}::date AND "FirstDate" <= ${iso(latest)}::date
      ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /** The loads of exactly these settings. */
  async exactLoads(
    ticker: string,
    feed: string,
    rate: Decimal,
    maxDaysToExpiry: number,
    strikeBandPercent: Decimal,
  ): Promise<StoredDataLoad[]> {
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad"
      WHERE "Underlying" = ${ticker} AND "Feed" = ${feed} AND "RiskFreeRate" = ${rate.toString()}::numeric
        AND "MaxDaysToExpiry" = ${maxDaysToExpiry} AND "StrikeBandPercent" = ${strikeBandPercent.toString()}::numeric
      ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /** The loads of the ticker, any feed, that begin before `cutoff`. */
  async loadsBefore(ticker: string, cutoff: DateOnly): Promise<StoredDataLoad[]> {
    const rows = await sql<LoadRecord>`
      SELECT ${loadColumns} FROM "BacktestDataLoad"
      WHERE "Underlying" = ${ticker} AND "FirstDate" < ${iso(cutoff)}::date
      ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(loadRow);
  }

  /** Deletes the loads with these keys. */
  async deleteLoads(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await sql`DELETE FROM "BacktestDataLoad" WHERE "Id" = ANY(${[...ids]}::bigint[])`.execute(this.db);
  }

  /** Inserts the loads. */
  async insertLoads(loads: readonly BacktestDataLoad[]): Promise<void> {
    for (const load of loads) {
      await sql`
        INSERT INTO "BacktestDataLoad" (
          "Underlying", "FirstDate", "LastDate", "MaxDaysToExpiry", "StrikeBandPercent", "RiskFreeRate", "Feed",
          "LoadedAt", "Freshness", "ContractCount", "OptionBarCount", "UnknownCount"
        ) VALUES (
          ${load.underlying}, ${iso(load.firstDate)}::date, ${iso(load.lastDate)}::date, ${load.maxDaysToExpiry},
          ${load.strikeBandPercent.toString()}::numeric, ${load.riskFreeRate?.toString() ?? null}::numeric, ${load.feed},
          ${load.loadedAt}, ${load.freshness}, ${load.contractCount}, ${load.optionBarCount}, ${load.unknownCount}
        )
      `.execute(this.db);
    }
  }

  // ---- purge ----

  /** Every ticker any of the four tables holds, in ordinal order. */
  async tickers(): Promise<string[]> {
    const rows = await sql<{ Underlying: string }>`
      SELECT "Underlying" FROM "BacktestUnderlyingBar"
      UNION SELECT "Underlying" FROM "BacktestOptionBar"
      UNION SELECT "Underlying" FROM "BacktestDividend"
      UNION SELECT "Underlying" FROM "BacktestDataLoad"
    `.execute(this.db);
    return rows.rows.map((row) => row.Underlying).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Deletes the ticker's bars, option bars and dividends dated before `cutoff`, every feed. */
  async deleteRowsBefore(ticker: string, cutoff: DateOnly): Promise<void> {
    const day = iso(cutoff);
    await sql`DELETE FROM "BacktestOptionBar" WHERE "Underlying" = ${ticker} AND "Date" < ${day}::date`.execute(
      this.db,
    );
    await sql`DELETE FROM "BacktestUnderlyingBar" WHERE "Underlying" = ${ticker} AND "Date" < ${day}::date`.execute(
      this.db,
    );
    await sql`DELETE FROM "BacktestDividend" WHERE "Underlying" = ${ticker} AND "ExDate" < ${day}::date`.execute(
      this.db,
    );
  }
}

/**
 * `from` to `to` cut into runs of sessions that each hold at most `limit` of the counted bars, or one session that
 * holds more. The runs meet end to end, so together they read every date of the range whatever the counts say.
 */
export function sessionRuns(
  from: DateOnly,
  to: DateOnly,
  counts: readonly { readonly date: DateOnly; readonly bars: number }[],
  limit: number = optionReadRows,
): { first: DateOnly; last: DateOnly }[] {
  const runs: { first: DateOnly; last: DateOnly }[] = [];
  let first = from;
  let held = 0;
  for (const { date, bars } of counts) {
    if (held > 0 && held + bars > limit) {
      runs.push({ first, last: date.addDays(-1) });
      first = date;
      held = 0;
    }
    held += bars;
  }
  runs.push({ first, last: to });
  return runs;
}

/** The text a `DateOnly` is sent as. */
function iso(date: DateOnly): string {
  return date.toString();
}

/** `OptionRight` as .NET's enum name, the way `WheelDbContext` stores it. */
export function rightName(right: OptionRight): "Put" | "Call" {
  return right === OptionRight.put ? "Put" : "Call";
}

function rightOf(stored: string): OptionRight {
  if (stored === "Put") {
    return OptionRight.put;
  }
  if (stored === "Call") {
    return OptionRight.call;
  }
  throw new Error("A stored option right is neither Put nor Call.");
}

function freshnessOf(stored: string): DataFreshness {
  if (stored === "Live" || stored === "Delayed" || stored === "Simulated") {
    return stored;
  }
  throw new Error("A stored freshness is not Live, Delayed or Simulated.");
}

function nullableDecimal(value: string | null): Decimal | null {
  return value === null ? null : Decimal.parse(value);
}

function underlyingRow(row: UnderlyingRecord): BacktestUnderlyingBar {
  return {
    underlying: row.Underlying,
    date: DateOnly.parse(row.Date),
    open: Decimal.parse(row.Open),
    high: Decimal.parse(row.High),
    low: Decimal.parse(row.Low),
    close: Decimal.parse(row.Close),
    freshness: freshnessOf(row.Freshness),
    feed: row.Feed,
  };
}

function optionRow(row: OptionRecord): BacktestOptionBar {
  return {
    underlying: row.Underlying,
    expiry: DateOnly.parse(row.Expiry),
    right: rightOf(row.Right),
    strike: Decimal.parse(row.Strike),
    date: DateOnly.parse(row.Date),
    close: Decimal.parse(row.Close),
    volume: Number(row.Volume),
    tradeCount: Number(row.TradeCount),
    underlyingClose: Decimal.parse(row.UnderlyingClose),
    riskFreeRate: nullableDecimal(row.RiskFreeRate),
    impliedVolatility: nullableDecimal(row.ImpliedVolatility),
    delta: nullableDecimal(row.Delta),
    freshness: freshnessOf(row.Freshness),
    feed: row.Feed,
    noTrade: row.NoTrade,
  };
}

function loadRow(row: LoadRecord): StoredDataLoad {
  return {
    id: row.Id,
    underlying: row.Underlying,
    firstDate: DateOnly.parse(row.FirstDate),
    lastDate: DateOnly.parse(row.LastDate),
    maxDaysToExpiry: row.MaxDaysToExpiry,
    strikeBandPercent: Decimal.parse(row.StrikeBandPercent),
    riskFreeRate: nullableDecimal(row.RiskFreeRate),
    feed: row.Feed,
    loadedAt: row.LoadedAt,
    freshness: freshnessOf(row.Freshness),
    contractCount: row.ContractCount,
    optionBarCount: row.OptionBarCount,
    unknownCount: row.UnknownCount,
  };
}
