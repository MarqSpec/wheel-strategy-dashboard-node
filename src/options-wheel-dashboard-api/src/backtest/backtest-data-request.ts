import { type DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { type DataFreshness } from "../scanner/scan-store.js";
import { type BacktestDividend, type BacktestOptionBar, type BacktestUnderlyingBar } from "./market-rows.js";

// reference: REQUIREMENTS.md FR-13, FR-14, D-10;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestDataRequest.cs

/** The cache-key feeds. A caller that does not name one uses `synthetic`. */
export const BacktestFeeds = {
  /** The key when the synthetic provider is the one serving, and the default when a caller names none. */
  synthetic: "synthetic",

  /** The key for Alpaca. `delayed_sip` reads the same historical bars as `sip`, so both use `sip`. */
  alpaca(stockFeed: string, optionFeed: string): string {
    if (stockFeed.trim().length === 0) {
      throw new Error("Validation: the stock feed is empty. (Parameter 'stockFeed')");
    }
    if (optionFeed.trim().length === 0) {
      throw new Error("Validation: the option feed is empty. (Parameter 'optionFeed')");
    }
    const stock = stockFeed === "delayed_sip" ? "sip" : stockFeed;
    return `alpaca:${stock}/${optionFeed}`;
  },
} as const;

/** What `BacktestDataSettings` is built from; a field left out keeps its default. */
export interface BacktestDataSettingsInit {
  readonly riskFreeRate?: Decimal;
  readonly spreadPercent?: Decimal;
  readonly strikeBandPercent?: Decimal;
  readonly feed?: string;
}

/**
 * The settings the backtest's market data is loaded and priced with; a run stores them with its result (FR-14).
 * `riskFreeRate` is the continuous annual rate the IVs are solved at, as a fraction (0.04 is 4%). `spreadPercent` is
 * the bid-ask spread applied around each bar's close, in percent of the close (D-10). `strikeBandPercent` is how far
 * from the underlying's close a strike may be for its contract to be loaded and used from that session on, in percent.
 * `feed` is the provider that served the bars: `synthetic`, or `alpaca:` and its stock and option feeds; a different
 * feed is a different cache.
 */
export class BacktestDataSettings {
  /** The feed a caller gets when it names none: the synthetic provider. */
  static readonly defaultFeed = BacktestFeeds.synthetic;

  readonly riskFreeRate: Decimal;
  readonly spreadPercent: Decimal;
  readonly strikeBandPercent: Decimal;
  readonly feed: string;

  constructor(init: BacktestDataSettingsInit = {}) {
    this.riskFreeRate = init.riskFreeRate ?? Decimal.parse("0.04");
    this.spreadPercent = init.spreadPercent ?? Decimal.parse("5");
    this.strikeBandPercent = init.strikeBandPercent ?? Decimal.parse("30");
    this.feed = init.feed ?? BacktestFeeds.synthetic;
  }

  /**
   * The settings a stored run's `DataSettingsJson` holds, read as `System.Text.Json` web defaults read the record:
   * camelCase names, and a field the JSON leaves out keeps its default. A run stored before the feed existed has
   * none, so it is the synthetic one.
   */
  static fromJson(text: string): BacktestDataSettings {
    const parsed: unknown = JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
      typeof value === "number" && context !== undefined ? Decimal.fromJson(context.source) : value,
    );
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("Validation: the data settings are not an object.");
    }
    const record = parsed as Record<string, unknown>;
    const decimal = (name: string): Decimal | undefined => {
      const value = record[name];
      if (value === undefined) {
        return undefined;
      }
      if (!(value instanceof Decimal)) {
        throw new Error(`Validation: the data setting ${name} is not a number.`);
      }
      return value;
    };
    const feed = record["feed"];
    if (feed !== undefined && typeof feed !== "string") {
      throw new Error("Validation: the data setting feed is not a string.");
    }
    return new BacktestDataSettings({
      ...optional("riskFreeRate", decimal("riskFreeRate")),
      ...optional("spreadPercent", decimal("spreadPercent")),
      ...optional("strikeBandPercent", decimal("strikeBandPercent")),
      ...optional("feed", feed),
    });
  }

  /** A copy with `changes` applied, as a record's `with`. */
  with(changes: BacktestDataSettingsInit): BacktestDataSettings {
    return new BacktestDataSettings({
      riskFreeRate: changes.riskFreeRate ?? this.riskFreeRate,
      spreadPercent: changes.spreadPercent ?? this.spreadPercent,
      strikeBandPercent: changes.strikeBandPercent ?? this.strikeBandPercent,
      feed: changes.feed ?? this.feed,
    });
  }

  /** Value equality, as a record's. */
  equals(other: BacktestDataSettings): boolean {
    return (
      this.riskFreeRate.equals(other.riskFreeRate) &&
      this.spreadPercent.equals(other.spreadPercent) &&
      this.strikeBandPercent.equals(other.strikeBandPercent) &&
      this.feed === other.feed
    );
  }

  /** The JSON a run stores, as `System.Text.Json` web defaults write the record. */
  toJson(): string {
    return `{"riskFreeRate":${this.riskFreeRate.toJson()},"spreadPercent":${this.spreadPercent.toJson()},"strikeBandPercent":${this.strikeBandPercent.toJson()},"feed":${JSON.stringify(this.feed)}}`;
  }

  /** The spread applied to an option whose bar closed at `mid`. */
  spreadOf(mid: Decimal): Decimal {
    return mid.multiply(this.spreadPercent).divide(HUNDRED);
  }

  /** The assumptions a run made on this data, in plain words, for its record (FR-14). */
  assumptions(maxDaysToExpiry: number): readonly string[] {
    return [
      `No historical option quotes: each bar's close is taken as mid, with a spread of ${upToTwoPlaces(this.spreadPercent)}% of mid applied.`,
      `IV and delta are solved from each bar's close with European Black-Scholes at a ${upToTwoPlaces(this.riskFreeRate.multiply(HUNDRED))}% risk-free rate, with the cash dividends announced when it was loaded taken off the spot; a bar whose IV does not converge, or that had no trades, has none.`,
      `Each contract is used from ${String(maxDaysToExpiry)} days before expiry, from the first session its strike was within ${upToTwoPlaces(this.strikeBandPercent)}% of the underlying's close on.`,
      "Today's session is not used: its bar is not final until the market closes.",
      "Prices are unadjusted for splits, and a contract adjusted after a split is not loaded.",
      `Bars are cached for the ${this.feed} feed; a different feed is loaded on its own.`,
    ];
  }
}

const HUNDRED = Decimal.parse("100");

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

/**
 * The invariant custom format `0.##` of a decimal: rounded half away from zero to two places, with no trailing zeros.
 */
function upToTwoPlaces(value: Decimal): string {
  let coefficient = value.coefficient;
  let scale = value.scale;
  if (scale > 2) {
    const divisor = 10n ** BigInt(scale - 2);
    const negative = coefficient < 0n;
    const magnitude = negative ? -coefficient : coefficient;
    let kept = magnitude / divisor;
    if ((magnitude % divisor) * 2n >= divisor) {
      kept += 1n;
    }
    coefficient = negative ? -kept : kept;
    scale = 2;
  }
  const negative = coefficient < 0n;
  const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  const text = fraction.length === 0 ? whole : `${whole}.${fraction}`;
  return negative && text !== "0" ? `-${text}` : text;
}

/**
 * What one ticker's cached history holds for a request. `dataFrom` and `dataTo` are the first and last sessions
 * cached in the range, null when there is none; `unknownBars` counts the option bars with no implied volatility;
 * `fromCache` is true when the whole range was read from the cache, with no call to the provider.
 */
export interface BacktestTickerData {
  readonly ticker: string;
  readonly dataFrom: DateOnly | null;
  readonly dataTo: DateOnly | null;
  readonly sessions: number;
  readonly optionBars: number;
  readonly unknownBars: number;
  readonly fromCache: boolean;
}

/** The cached history a backtest can run on, with its freshness and assumptions. */
export interface BacktestData {
  readonly tickers: readonly BacktestTickerData[];
  readonly freshness: DataFreshness;
  readonly assumptions: readonly string[];
  /**
   * What the cache held for each ticker's request, in `tickers` order, read while the load still held the ticker, so a
   * later load at another rate cannot have rewritten it (as in the .NET version). A run simulates on these.
   */
  readonly histories: readonly BacktestHistory[];
}

/** The first session any ticker has; null when none has any. */
export function dataFrom(data: BacktestData): DateOnly | null {
  let first: DateOnly | null = null;
  for (const ticker of data.tickers) {
    if (ticker.dataFrom !== null && (first === null || ticker.dataFrom.dayNumber < first.dayNumber)) {
      first = ticker.dataFrom;
    }
  }
  return first;
}

/** The last session any ticker has; null when none has any. */
export function dataTo(data: BacktestData): DateOnly | null {
  let last: DateOnly | null = null;
  for (const ticker of data.tickers) {
    if (ticker.dataTo !== null && (last === null || ticker.dataTo.dayNumber > last.dayNumber)) {
      last = ticker.dataTo;
    }
  }
  return last;
}

/**
 * What the cache holds for one ticker's request (`BacktestDataLoader.read`), decided by the request alone: its
 * sessions in the range in date order; the bars of each contract in scope from the first session it was in the band,
 * by date then contract; its cash dividends that go ex in the range, in date order; and the least live of the
 * sessions and bars (FR-17), simulated when there are none.
 */
export interface BacktestHistory {
  readonly ticker: string;
  readonly sessions: readonly BacktestUnderlyingBar[];
  readonly optionBars: readonly BacktestOptionBar[];
  readonly dividends: readonly BacktestDividend[];
  readonly freshness: DataFreshness;
}
