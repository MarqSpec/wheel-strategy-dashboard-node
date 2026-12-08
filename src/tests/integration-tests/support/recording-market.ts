import { type DateOnly } from "../../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { type OptionSymbol } from "../../../options-wheel-dashboard-api/src/market-data/option-symbol.js";
import { SyntheticMarketDataProvider } from "../../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { type Ticker } from "../../../options-wheel-dashboard-api/src/market-data/ticker.js";
import {
  type CorporateActions,
  type DailyBar,
  type MarketDataProvider,
  MarketDataError,
  MarketDataErrorKind,
  type OptionableAsset,
  type OptionBar,
  type OptionChainEntry,
  type OptionContract,
  type StockQuote,
} from "../../../options-wheel-dashboard-api/src/market-data/types.js";

// Ported from the .NET version's src/tests/MarqSpec.WheelStrategyDashboard.IntegrationTests/Backtest/
// RecordingMarket.cs: the synthetic market, with every call recorded and its option bars optionally
// reshaped or failed. Quotes and chains are recorded too, as the wheel's `CallLog` in BacktestCacheRetentionTests.cs
// does. Synthetic data only; nothing here reaches a network or places an order.

/** The synthetic market at a fixed clock, recorded. */
export function recordingMarket(now: Date): RecordingMarket {
  return new RecordingMarket(new SyntheticMarketDataProvider({}, { utcNow: () => now }));
}

/** The calls of one kind (`quote`, `bars`, `chain`, `contracts`, `option` or `actions`), in order. */
export function callsOf(market: RecordingMarket, kind: string): string[] {
  return market.calls.filter((call) => call.startsWith(`${kind} `));
}

/** The provider, with each call recorded as `<kind> <subject> <first> <last>`. */
export class RecordingMarket implements MarketDataProvider {
  readonly calls: string[] = [];
  reshapeOptionBars: ((bars: readonly OptionBar[]) => readonly OptionBar[]) | undefined;
  reshapeDailyBars: ((bars: readonly DailyBar[]) => readonly DailyBar[]) | undefined;
  reshapeActions: ((actions: CorporateActions) => CorporateActions) | undefined;
  /** Option-bar reads after this many throw `MarketDataError` (unavailable). */
  failOptionBarsAfter: number | undefined;
  /** Runs before each option-bar read, with how many have been asked for so far. */
  beforeOptionBars: ((asked: number) => void) | undefined;
  /** Runs after a daily-bar call is recorded and before the provider is asked, so two loads can overlap. */
  beforeDailyBars: ((signal: AbortSignal) => Promise<void>) | undefined;
  /** Runs after a corporate-actions call is recorded and before the provider is asked, so a load can be held there. */
  beforeActions: ((signal: AbortSignal) => Promise<void>) | undefined;

  constructor(private readonly inner: MarketDataProvider) {}

  getOptionableAssets(signal: AbortSignal): Promise<readonly OptionableAsset[]> {
    return this.inner.getOptionableAssets(signal);
  }

  getLatestStockQuote(ticker: Ticker, signal: AbortSignal): Promise<StockQuote> {
    this.calls.push(`quote ${ticker.value}`);
    return this.inner.getLatestStockQuote(ticker, signal);
  }

  async getDailyBars(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly DailyBar[]> {
    this.calls.push(`bars ${ticker.value} ${firstDate.toString()} ${lastDate.toString()}`);
    if (this.beforeDailyBars !== undefined) {
      await this.beforeDailyBars(signal);
    }
    const bars = await this.inner.getDailyBars(ticker, firstDate, lastDate, signal);
    return this.reshapeDailyBars?.(bars) ?? bars;
  }

  getOptionChain(underlying: Ticker, expiry: DateOnly, signal: AbortSignal): Promise<readonly OptionChainEntry[]> {
    this.calls.push(`chain ${underlying.value} ${expiry.toString()}`);
    return this.inner.getOptionChain(underlying, expiry, signal);
  }

  getOptionContracts(
    underlying: Ticker,
    firstExpiry: DateOnly,
    lastExpiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionContract[]> {
    this.calls.push(`contracts ${underlying.value} ${firstExpiry.toString()} ${lastExpiry.toString()}`);
    return this.inner.getOptionContracts(underlying, firstExpiry, lastExpiry, signal);
  }

  async getOptionBars(
    contract: OptionSymbol,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionBar[]> {
    this.calls.push(`option ${contract.value} ${firstDate.toString()} ${lastDate.toString()}`);
    const asked = callsOf(this, "option").length;
    this.beforeOptionBars?.(asked);
    signal.throwIfAborted();
    if (this.failOptionBarsAfter !== undefined && asked > this.failOptionBarsAfter) {
      throw new MarketDataError(MarketDataErrorKind.unavailable, "Unavailable: synthetic failure.");
    }
    const bars = await this.inner.getOptionBars(contract, firstDate, lastDate, signal);
    return this.reshapeOptionBars?.(bars) ?? bars;
  }

  async getCorporateActions(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<CorporateActions> {
    this.calls.push(`actions ${ticker.value} ${firstDate.toString()} ${lastDate.toString()}`);
    if (this.beforeActions !== undefined) {
      await this.beforeActions(signal);
    }
    const actions = await this.inner.getCorporateActions(ticker, firstDate, lastDate, signal);
    return this.reshapeActions?.(actions) ?? actions;
  }
}

/**
 * `new System.Random(seed)` as .NET seeds it (the Knuth subtractive generator .NET keeps for a seeded `Random`), so a
 * seeded test draws the same ranges as the .NET test it ports.
 */
export class DotNetRandom {
  private static readonly mbig = 2_147_483_647;
  private static readonly mseed = 161_803_398;
  private readonly seedArray: number[] = new Array<number>(56).fill(0);
  private inext = 0;
  private inextp = 21;

  constructor(seed: number) {
    const subtraction = seed === -2_147_483_648 ? DotNetRandom.mbig : Math.abs(seed);
    let mj = DotNetRandom.mseed - subtraction;
    this.seedArray[55] = mj;
    let mk = 1;
    for (let i = 1; i < 55; i += 1) {
      const ii = (21 * i) % 55;
      this.seedArray[ii] = mk;
      mk = mj - mk;
      if (mk < 0) {
        mk += DotNetRandom.mbig;
      }
      mj = this.seedArray[ii] ?? 0;
    }
    for (let k = 1; k < 5; k += 1) {
      for (let i = 1; i < 56; i += 1) {
        let value = (this.seedArray[i] ?? 0) - (this.seedArray[1 + ((i + 30) % 55)] ?? 0);
        if (value < 0) {
          value += DotNetRandom.mbig;
        }
        this.seedArray[i] = value;
      }
    }
  }

  /** `Random.Next(minValue, maxValue)`: at least `min`, less than `max`. */
  next(min: number, max: number): number {
    return Math.trunc(this.sample() * (max - min)) + min;
  }

  private sample(): number {
    let locINext = this.inext + 1;
    if (locINext >= 56) {
      locINext = 1;
    }
    let locINextp = this.inextp + 1;
    if (locINextp >= 56) {
      locINextp = 1;
    }
    let value = (this.seedArray[locINext] ?? 0) - (this.seedArray[locINextp] ?? 0);
    if (value === DotNetRandom.mbig) {
      value -= 1;
    }
    if (value < 0) {
      value += DotNetRandom.mbig;
    }
    this.seedArray[locINext] = value;
    this.inext = locINext;
    this.inextp = locINextp;
    return value * (1.0 / DotNetRandom.mbig);
  }
}
