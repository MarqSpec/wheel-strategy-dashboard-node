import { type DateOnly } from "../market-data/date-only.js";
import { type OptionRight } from "../market-data/types.js";
import { type Decimal } from "../rules/decimal.js";
import { type DataFreshness } from "../scanner/scan-store.js";

// reference: REQUIREMENTS.md FR-13, D-10;
// The backtest's cache of historical market data, ported from the .NET version's
// src/MarqSpec.WheelStrategyDashboard.Core/Data/BacktestMarketData.cs: read from the provider once per
// ticker, feed and date range, and read back from here by every later run (FR-13). Prices are unadjusted, as the
// provider gives them. `feed` names the provider that served the row: `synthetic`, or `alpaca:<stock>/<option>`.

/** One underlying's daily bar. */
export interface BacktestUnderlyingBar {
  readonly underlying: string;
  readonly date: DateOnly;
  readonly open: Decimal;
  readonly high: Decimal;
  readonly low: Decimal;
  readonly close: Decimal;
  readonly freshness: DataFreshness;
  readonly feed: string;
}

/**
 * One option contract's daily bar. `riskFreeRate` is null when no IV was solved for it (a History or scanner read);
 * `impliedVolatility` and `delta` are null when the IV did not converge or the bar had no trades (`noTrade`).
 */
export interface BacktestOptionBar {
  readonly underlying: string;
  readonly expiry: DateOnly;
  readonly right: OptionRight;
  readonly strike: Decimal;
  readonly date: DateOnly;
  readonly close: Decimal;
  readonly volume: number;
  readonly tradeCount: number;
  readonly underlyingClose: Decimal;
  readonly riskFreeRate: Decimal | null;
  readonly impliedVolatility: Decimal | null;
  readonly delta: Decimal | null;
  readonly freshness: DataFreshness;
  readonly feed: string;
  readonly noTrade: boolean;
}

/** One cash dividend, by ex-date. */
export interface BacktestDividend {
  readonly underlying: string;
  readonly exDate: DateOnly;
  readonly cash: Decimal;
  readonly feed: string;
}

/**
 * One load of a ticker's history: the dates, feed, expiry window, strike band and rate it covered. `riskFreeRate` is
 * null for a sessions-only load (`maxDaysToExpiry` 0), which reads no options.
 */
export interface BacktestDataLoad {
  readonly underlying: string;
  readonly firstDate: DateOnly;
  readonly lastDate: DateOnly;
  readonly maxDaysToExpiry: number;
  readonly strikeBandPercent: Decimal;
  readonly riskFreeRate: Decimal | null;
  readonly feed: string;
  readonly loadedAt: Date;
  readonly freshness: DataFreshness;
  readonly contractCount: number;
  readonly optionBarCount: number;
  readonly unknownCount: number;
}

/** The cached history a run reads: underlying bars, option bars with their solved delta, and dividends. */
export interface BacktestMarket {
  readonly underlying: readonly BacktestUnderlyingBar[];
  readonly options: readonly BacktestOptionBar[];
  readonly dividends: readonly BacktestDividend[];
}
