import { type DateOnly } from "./date-only.js";
import { type OptionSymbol } from "./option-symbol.js";
import { type Ticker } from "./ticker.js";

/** How current a market value is. The synthetic market is always `simulated`. */
export const Freshness = {
  live: "live",
  delayed: "delayed",
  simulated: "simulated",
} as const;

export type Freshness = (typeof Freshness)[keyof typeof Freshness];

/**
 * Where a value came from. `asOf` is a UTC instant stored as a millisecond timestamp, not .NET's
 * 100-nanosecond ticks. The parity harness accepts that resolution.
 */
export class Provenance {
  readonly source: string;
  readonly freshness: Freshness;
  readonly asOf: Date;

  constructor(source: string, freshness: Freshness, asOf: Date) {
    if (source.trim().length === 0) {
      throw new Error("A provenance names its source.");
    }
    this.source = source;
    this.freshness = freshness;
    this.asOf = asOf;
  }
}

export const OptionRight = {
  call: "call",
  put: "put",
} as const;

export type OptionRight = (typeof OptionRight)[keyof typeof OptionRight];

/** Why a provider call failed. The synthetic market does not raise these; the Alpaca client does. */
export const MarketDataErrorKind = {
  authentication: "authentication",
  notEntitled: "notEntitled",
  rateLimited: "rateLimited",
  unavailable: "unavailable",
  invalidResponse: "invalidResponse",
  invalidRequest: "invalidRequest",
} as const;

export type MarketDataErrorKind = (typeof MarketDataErrorKind)[keyof typeof MarketDataErrorKind];

/** A typed provider failure. Its message never carries a key, a secret, or a vendor body. */
export class MarketDataError extends Error {
  readonly kind: MarketDataErrorKind;
  readonly retryAfterMs: number | undefined;

  constructor(kind: MarketDataErrorKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "MarketDataError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface OptionableAsset {
  readonly ticker: Ticker;
  readonly name: string;
  readonly exchange: string;
  readonly provenance: Provenance;
}

export interface StockQuote {
  readonly ticker: Ticker;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly last: number | null;
  readonly lastTradeAt: Date | null;
  readonly provenance: Provenance;
}

export interface DailyBar {
  readonly ticker: Ticker;
  readonly date: DateOnly;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly provenance: Provenance;
}

export interface OptionChainEntry {
  readonly symbol: OptionSymbol;
  readonly underlying: Ticker;
  readonly expiry: DateOnly;
  readonly right: OptionRight;
  readonly strike: number;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly last: number | null;
  readonly lastTradeAt: Date | null;
  readonly volume: number | null;
  readonly openInterest: number | null;
  readonly openInterestDate: DateOnly | null;
  readonly impliedVolatility: number | null;
  readonly delta: number | null;
  readonly provenance: Provenance;
}

export interface OptionContract {
  readonly symbol: OptionSymbol;
  readonly underlying: Ticker;
  readonly expiry: DateOnly;
  readonly right: OptionRight;
  readonly strike: number;
  readonly provenance: Provenance;
}

export interface OptionBar {
  readonly symbol: OptionSymbol;
  readonly date: DateOnly;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly tradeCount: number;
  readonly provenance: Provenance;
}

export interface Dividend {
  readonly ticker: Ticker;
  readonly exDate: DateOnly;
  readonly payableDate: DateOnly | null;
  readonly cashPerShare: number;
  readonly special: boolean;
  readonly provenance: Provenance;
}

export interface Split {
  readonly ticker: Ticker;
  readonly exDate: DateOnly;
  readonly oldRate: number;
  readonly newRate: number;
  readonly provenance: Provenance;
}

export interface CorporateActions {
  readonly dividends: readonly Dividend[];
  readonly splits: readonly Split[];
}

/**
 * The one way the product reads market data. It only reads: there is no order method, and none may be added (D-8).
 * A `first` after `last` throws. Cancelling `signal` throws. A value the provider does not have is null.
 */
export interface MarketDataProvider {
  getOptionableAssets(signal: AbortSignal): Promise<readonly OptionableAsset[]>;
  getLatestStockQuote(ticker: Ticker, signal: AbortSignal): Promise<StockQuote>;
  getDailyBars(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly DailyBar[]>;
  getOptionChain(underlying: Ticker, expiry: DateOnly, signal: AbortSignal): Promise<readonly OptionChainEntry[]>;
  getOptionContracts(
    underlying: Ticker,
    firstExpiry: DateOnly,
    lastExpiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionContract[]>;
  getOptionBars(
    contract: OptionSymbol,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionBar[]>;
  getCorporateActions(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<CorporateActions>;
}
