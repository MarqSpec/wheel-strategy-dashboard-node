import { BacktestCacheStore } from "../../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestDataLoader } from "../../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import {
  type BacktestData,
  type BacktestDataSettings,
  type BacktestHistory,
} from "../../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { DateOnly } from "../../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { type MarketDataProvider } from "../../../options-wheel-dashboard-api/src/market-data/types.js";
import { type CycleStore, sql } from "../../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../../options-wheel-dashboard-api/src/rules/decimal.js";

// The backtest cache's rows as the integration tests read them back: what EF's `db.Backtest*` queries read in the
// .NET tests. Synthetic tickers only.

/** A cached option bar, with its row id. */
export interface OptionRow {
  readonly id: string;
  readonly underlying: string;
  readonly date: DateOnly;
  readonly expiry: DateOnly;
  readonly right: "Put" | "Call";
  readonly strike: Decimal;
  readonly close: Decimal;
  readonly volume: number;
  readonly tradeCount: number;
  readonly underlyingClose: Decimal;
  readonly riskFreeRate: Decimal | null;
  readonly impliedVolatility: Decimal | null;
  readonly delta: Decimal | null;
  readonly freshness: string;
  readonly feed: string;
  readonly noTrade: boolean;
}

/** A cached underlying bar. */
export interface SessionRow {
  readonly underlying: string;
  readonly date: DateOnly;
  readonly open: Decimal;
  readonly high: Decimal;
  readonly low: Decimal;
  readonly close: Decimal;
  readonly freshness: string;
  readonly feed: string;
}

/** A cached load. */
export interface LoadRow {
  readonly firstDate: DateOnly;
  readonly lastDate: DateOnly;
  readonly maxDaysToExpiry: number;
  readonly strikeBandPercent: Decimal;
  readonly riskFreeRate: Decimal | null;
  readonly feed: string;
  readonly freshness: string;
  readonly contractCount: number;
  readonly optionBarCount: number;
  readonly unknownCount: number;
}

type Db = CycleStore["db"];

function decimalOrNull(value: string | null): Decimal | null {
  return value === null ? null : Decimal.parse(value);
}

export const signal = new AbortController().signal;

/** A loader over `cycles` and `market` at the fixed clock `now`. */
export function loaderOver(cycles: CycleStore, market: MarketDataProvider, now: Date): BacktestDataLoader {
  return new BacktestDataLoader(BacktestCacheStore.over(cycles), market, () => now);
}

/** `LoadAsync` then `ReadAsync` with one loader, as the .NET cache tests do. */
export async function loadAndRead(
  cycles: CycleStore,
  market: MarketDataProvider,
  now: Date,
  ticker: string,
  from: DateOnly,
  to: DateOnly,
  settings: BacktestDataSettings,
  maxDaysToExpiry = 30,
): Promise<{ data: BacktestData; history: BacktestHistory }> {
  const loader = loaderOver(cycles, market, now);
  const data = await loader.load([ticker], from, to, maxDaysToExpiry, settings, signal);
  return { data, history: await loader.read(ticker, from, to, maxDaysToExpiry, settings) };
}

/** Deletes every cached row of `ticker`, in each feed. */
export async function clearTicker(db: Db, ticker: string): Promise<void> {
  await sql`DELETE FROM "BacktestOptionBar" WHERE "Underlying" = ${ticker}`.execute(db);
  await sql`DELETE FROM "BacktestUnderlyingBar" WHERE "Underlying" = ${ticker}`.execute(db);
  await sql`DELETE FROM "BacktestDividend" WHERE "Underlying" = ${ticker}`.execute(db);
  await sql`DELETE FROM "BacktestDataLoad" WHERE "Underlying" = ${ticker}`.execute(db);
}

export async function optionRows(db: Db, ticker: string): Promise<OptionRow[]> {
  const result = await sql<{
    Id: string;
    Underlying: string;
    Date: string;
    Expiry: string;
    Right: "Put" | "Call";
    Strike: string;
    Close: string;
    Volume: string | number;
    TradeCount: string | number;
    UnderlyingClose: string;
    RiskFreeRate: string | null;
    ImpliedVolatility: string | null;
    Delta: string | null;
    Freshness: string;
    Feed: string;
    NoTrade: boolean;
  }>`
    SELECT "Id"::text AS "Id", "Underlying", "Date"::text AS "Date", "Expiry"::text AS "Expiry", "Right", "Strike",
      "Close", "Volume", "TradeCount", "UnderlyingClose", "RiskFreeRate", "ImpliedVolatility", "Delta", "Freshness",
      "Feed", "NoTrade"
    FROM "BacktestOptionBar" WHERE "Underlying" = ${ticker} ORDER BY "Id"
  `.execute(db);
  return result.rows.map((row) => ({
    id: row.Id,
    underlying: row.Underlying,
    date: DateOnly.parse(row.Date),
    expiry: DateOnly.parse(row.Expiry),
    right: row.Right,
    strike: Decimal.parse(row.Strike),
    close: Decimal.parse(row.Close),
    volume: Number(row.Volume),
    tradeCount: Number(row.TradeCount),
    underlyingClose: Decimal.parse(row.UnderlyingClose),
    riskFreeRate: decimalOrNull(row.RiskFreeRate),
    impliedVolatility: decimalOrNull(row.ImpliedVolatility),
    delta: decimalOrNull(row.Delta),
    freshness: row.Freshness,
    feed: row.Feed,
    noTrade: row.NoTrade,
  }));
}

export async function sessionRows(db: Db, ticker: string): Promise<SessionRow[]> {
  const result = await sql<{
    Underlying: string;
    Date: string;
    Open: string;
    High: string;
    Low: string;
    Close: string;
    Freshness: string;
    Feed: string;
  }>`
    SELECT "Underlying", "Date"::text AS "Date", "Open", "High", "Low", "Close", "Freshness", "Feed"
    FROM "BacktestUnderlyingBar" WHERE "Underlying" = ${ticker} ORDER BY "Date", "Feed"
  `.execute(db);
  return result.rows.map((row) => ({
    underlying: row.Underlying,
    date: DateOnly.parse(row.Date),
    open: Decimal.parse(row.Open),
    high: Decimal.parse(row.High),
    low: Decimal.parse(row.Low),
    close: Decimal.parse(row.Close),
    freshness: row.Freshness,
    feed: row.Feed,
  }));
}

export async function dividendDates(db: Db, ticker: string): Promise<DateOnly[]> {
  const result = await sql<{ ExDate: string }>`
    SELECT "ExDate"::text AS "ExDate" FROM "BacktestDividend" WHERE "Underlying" = ${ticker} ORDER BY "ExDate"
  `.execute(db);
  return result.rows.map((row) => DateOnly.parse(row.ExDate));
}

export async function loadRows(db: Db, ticker: string): Promise<LoadRow[]> {
  const result = await sql<{
    FirstDate: string;
    LastDate: string;
    MaxDaysToExpiry: number;
    StrikeBandPercent: string;
    RiskFreeRate: string | null;
    Feed: string;
    Freshness: string;
    ContractCount: number;
    OptionBarCount: number;
    UnknownCount: number;
  }>`
    SELECT "FirstDate"::text AS "FirstDate", "LastDate"::text AS "LastDate", "MaxDaysToExpiry", "StrikeBandPercent",
      "RiskFreeRate", "Feed", "Freshness", "ContractCount", "OptionBarCount", "UnknownCount"
    FROM "BacktestDataLoad" WHERE "Underlying" = ${ticker} ORDER BY "Id"
  `.execute(db);
  return result.rows.map((row) => ({
    firstDate: DateOnly.parse(row.FirstDate),
    lastDate: DateOnly.parse(row.LastDate),
    maxDaysToExpiry: row.MaxDaysToExpiry,
    strikeBandPercent: Decimal.parse(row.StrikeBandPercent),
    riskFreeRate: decimalOrNull(row.RiskFreeRate),
    feed: row.Feed,
    freshness: row.Freshness,
    contractCount: row.ContractCount,
    optionBarCount: row.OptionBarCount,
    unknownCount: row.UnknownCount,
  }));
}

/** Whether two decimals are equal, a null equal only to null. */
export function sameDecimal(left: Decimal | null, right: Decimal | null): boolean {
  return left === null || right === null ? left === right : left.equals(right);
}
