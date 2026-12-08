import { DateOnly } from "../date-only.js";
import { OptionSymbol } from "../option-symbol.js";
import { Ticker } from "../ticker.js";
import {
  Freshness,
  OptionRight,
  Provenance,
  type CorporateActions,
  type DailyBar,
  type Dividend,
  type MarketDataProvider,
  type OptionBar,
  type OptionChainEntry,
  type OptionContract,
  type OptionableAsset,
  type StockQuote,
} from "../types.js";
import { BlackScholes } from "./black-scholes.js";
import { DeterministicRandom } from "./deterministic-random.js";

/** Seeds every price, quote and dividend. The same seed gives the same market. Default 20261129. */
export interface SyntheticMarketOptions {
  readonly seed?: number;
}

/** UTC clock. Tests pass a fixed instant. */
export interface UtcClock {
  utcNow(): Date;
}

const SOURCE_NAME = "synthetic";

/**
 * The .NET synthetic market's constants. Tests pin these literals so a silent edit of the rate,
 * the trading-day count, the skew, or the volatility range fails here, ahead of the golden fixture.
 */
export const syntheticMarketParameters = {
  drift: 0.06,
  riskFreeRate: 0.04,
  tradingDaysPerYear: 252,
  listedDays: 400,
  /** Put skew: volatility rises as the strike falls below spot. `vol * (1 + skew * (1 - strike / spot))`. */
  skew: 0.15,
  volatilityFloor: 0.2,
  volatilitySpan: 0.4,
} as const;

const DRIFT = syntheticMarketParameters.drift;
const RISK_FREE_RATE = syntheticMarketParameters.riskFreeRate;
const TRADING_DAYS_PER_YEAR = syntheticMarketParameters.tradingDaysPerYear;
const LISTED_DAYS = syntheticMarketParameters.listedDays;
const EPOCH = DateOnly.of(2020, 1, 6);
const DEFAULT_SEED = 20261129;
const DIVIDEND_MONTHS = [2, 5, 8, 11] as const;
const RIGHTS = [OptionRight.call, OptionRight.put] as const;

const UNIVERSE = [
  { ticker: "ACME", name: "Acme Synthetic Corp", exchange: "NYSE" },
  { ticker: "GLBX", name: "Globex Synthetic Inc", exchange: "NASDAQ" },
  { ticker: "INIT", name: "Initech Synthetic Holdings", exchange: "NASDAQ" },
  { ticker: "STRK", name: "Stark Synthetic Industries", exchange: "NYSE" },
  { ticker: "TYRL", name: "Tyrell Synthetic Corp", exchange: "NYSE" },
  { ticker: "UMBR", name: "Umbrella Synthetic Group", exchange: "NYSE" },
  { ticker: "WAYN", name: "Wayne Synthetic Enterprises", exchange: "NASDAQ" },
  { ticker: "WHLX", name: "Wheel Synthetic Index ETF", exchange: "ARCA" },
] as const;

interface Stock {
  readonly key: bigint;
  readonly basePrice: number;
  readonly volatility: number;
  readonly dividendYield: number;
}

/**
 * A deterministic synthetic market: a fixed universe whose prices, chains and dividends follow from the seed
 * alone. Everything it returns is simulated. It has no splits, prices are unadjusted, and it never places an
 * order (D-8). Ported from the .NET version's SyntheticMarketDataProvider.
 */
export class SyntheticMarketDataProvider implements MarketDataProvider {
  static readonly sourceName = SOURCE_NAME;

  private readonly seed: number;
  private readonly clock: UtcClock;

  constructor(options: SyntheticMarketOptions = {}, clock: UtcClock = { utcNow: () => new Date() }) {
    this.seed = options.seed ?? DEFAULT_SEED;
    this.clock = clock;
  }

  async getOptionableAssets(signal: AbortSignal): Promise<readonly OptionableAsset[]> {
    await Promise.resolve();
    throwIfCancelled(signal);
    const provenance = provenanceNow(this.clock);
    const assets = UNIVERSE.map((item) => ({
      ticker: Ticker.parse(item.ticker),
      name: item.name,
      exchange: item.exchange,
      provenance,
    })).sort((left, right) => left.ticker.value.localeCompare(right.ticker.value));
    return assets;
  }

  async getLatestStockQuote(ticker: Ticker, signal: AbortSignal): Promise<StockQuote> {
    await Promise.resolve();
    throwIfCancelled(signal);
    const provenance = provenanceNow(this.clock);
    const lastIndex = businessIndexOnOrBefore(calendarToday(this.clock));
    const stock = findStock(this.seed, ticker);
    if (stock === undefined || lastIndex < 0) {
      return Promise.resolve({ ticker, bid: null, ask: null, last: null, lastTradeAt: null, provenance });
    }
    const path = stockPath(stock, lastIndex);
    const last = bar(stock, path, lastIndex).close;
    const halfSpread = atLeastOneCent(cents(last * 0.0005));
    return {
      ticker,
      bid: cents(last - halfSpread),
      ask: cents(last + halfSpread),
      last,
      lastTradeAt: provenance.asOf,
      provenance,
    };
  }

  async getDailyBars(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly DailyBar[]> {
    requireRange(firstDate, lastDate);
    await Promise.resolve();
    throwIfCancelled(signal);
    const stock = findStock(this.seed, ticker);
    if (stock === undefined) {
      return Promise.resolve([]);
    }
    const days = businessDays(maxDate(firstDate, EPOCH), minDate(lastDate, calendarToday(this.clock)));
    const lastDay = days.at(-1);
    if (lastDay === undefined) {
      return Promise.resolve([]);
    }
    const path = stockPath(stock, businessIndex(lastDay));
    const bars = days.map((day) => {
      const ohlcv = bar(stock, path, businessIndex(day));
      return {
        ticker,
        date: day,
        open: ohlcv.open,
        high: ohlcv.high,
        low: ohlcv.low,
        close: ohlcv.close,
        volume: ohlcv.volume,
        provenance: sessionProvenance(this.clock, day),
      };
    });
    return bars;
  }

  async getOptionChain(
    underlying: Ticker,
    expiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionChainEntry[]> {
    await Promise.resolve();
    throwIfCancelled(signal);
    const today = calendarToday(this.clock);
    const spotIndex = businessIndexOnOrBefore(today);
    const stock = findStock(this.seed, underlying);
    if (stock === undefined || spotIndex < 0 || !isListed(expiry, today)) {
      return Promise.resolve([]);
    }
    const provenance = provenanceNow(this.clock);
    const path = stockPath(stock, spotIndex);
    const spot = bar(stock, path, spotIndex).close;
    const years = (expiry.dayNumber - today.dayNumber) / 365;
    const openInterestDate = previousBusinessDay(today);
    const chain = strikesAround(spot).flatMap((strike) =>
      RIGHTS.map((right) =>
        chainEntry(
          this.seed,
          stock,
          underlying,
          expiry,
          right,
          strike,
          spot,
          years,
          spotIndex,
          openInterestDate,
          provenance,
        ),
      ),
    );
    return chain;
  }

  async getOptionContracts(
    underlying: Ticker,
    firstExpiry: DateOnly,
    lastExpiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionContract[]> {
    requireRange(firstExpiry, lastExpiry);
    await Promise.resolve();
    throwIfCancelled(signal);
    const today = calendarToday(this.clock);
    const todayIndex = businessIndexOnOrBefore(today);
    const stock = findStock(this.seed, underlying);
    if (stock === undefined || todayIndex < 0) {
      return Promise.resolve([]);
    }
    const provenance = provenanceNow(this.clock);
    const path = stockPath(stock, todayIndex);
    const contracts: OptionContract[] = [];
    for (
      let expiry = nextFriday(maxDate(firstExpiry, EPOCH));
      expiry.dayNumber <= lastExpiry.dayNumber;
      expiry = expiry.addDays(7)
    ) {
      const listedOn = maxDate(EPOCH, expiry.addDays(-LISTED_DAYS));
      if (listedOn.dayNumber > today.dayNumber) {
        break;
      }
      const closes = businessDays(listedOn, minDate(expiry, today)).map((day) => {
        const close = path[businessIndex(day)];
        if (close === undefined) {
          throw new Error("missing synthetic close");
        }
        return close;
      });
      const reference = closes[0];
      if (reference === undefined) {
        continue;
      }
      const lowest = Math.min(...closes);
      const highest = Math.max(...closes);
      const symbols = strikesBetween(reference, lowest, highest)
        .flatMap((strike) => RIGHTS.map((right) => OptionSymbol.create(underlying, expiry, right, strike)))
        .sort(
          (left, right) =>
            left.strike - right.strike || (left.right === right.right ? 0 : left.right === OptionRight.call ? -1 : 1),
        );
      for (const symbol of symbols) {
        contracts.push({
          symbol,
          underlying,
          expiry,
          right: symbol.right,
          strike: symbol.strike,
          provenance,
        });
      }
    }
    return contracts;
  }

  async getOptionBars(
    contract: OptionSymbol,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionBar[]> {
    requireRange(firstDate, lastDate);
    await Promise.resolve();
    throwIfCancelled(signal);
    const root = Ticker.tryParse(contract.root);
    const stock = root === undefined ? undefined : findStock(this.seed, root);
    if (stock === undefined) {
      return Promise.resolve([]);
    }
    const first = maxDate(maxDate(firstDate, EPOCH), contract.expiry.addDays(-LISTED_DAYS));
    const days = businessDays(first, minDate(lastDate, minDate(calendarToday(this.clock), contract.expiry)));
    const lastDay = days.at(-1);
    if (lastDay === undefined) {
      return Promise.resolve([]);
    }
    const key = DeterministicRandom.key(this.seed, contract.value);
    const path = stockPath(stock, businessIndex(lastDay));
    const bars: OptionBar[] = [];
    for (const day of days) {
      const index = businessIndex(day);
      const spot = bar(stock, path, index).close;
      const years = (contract.expiry.dayNumber - day.dayNumber) / 365;
      const theo = theoretical(stock, contract.right, spot, contract.strike, years).price;
      if (theo < 0.01 || DeterministicRandom.uniform(key, index, 7) < 0.2) {
        continue;
      }
      const close = cents(theo);
      const open = atLeastOneCent(cents(theo * (0.95 + 0.1 * DeterministicRandom.uniform(key, index, 8))));
      const high = cents(Math.max(open, close) * (1 + 0.05 * DeterministicRandom.uniform(key, index, 9)));
      const low = atLeastOneCent(
        cents(Math.min(open, close) * (1 - 0.05 * DeterministicRandom.uniform(key, index, 10))),
      );
      const volume = 1 + Math.floor(499 * DeterministicRandom.uniform(key, index, 11));
      const trades = 1 + Math.floor((volume - 1) * DeterministicRandom.uniform(key, index, 12));
      bars.push({
        symbol: contract,
        date: day,
        open,
        high: cents(Math.max(high, open, close)),
        low: cents(Math.min(low, open, close)),
        close,
        volume,
        tradeCount: trades,
        provenance: sessionProvenance(this.clock, day),
      });
    }
    return bars;
  }

  async getCorporateActions(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<CorporateActions> {
    requireRange(firstDate, lastDate);
    await Promise.resolve();
    throwIfCancelled(signal);
    const stock = findStock(this.seed, ticker);
    if (stock === undefined || stock.dividendYield <= 0) {
      return Promise.resolve({ dividends: [], splits: [] });
    }
    const provenance = provenanceNow(this.clock);
    const announcedUntil = calendarToday(this.clock).addDays(30);
    const cash = atLeastOneCent(cents((stock.basePrice * stock.dividendYield) / 4));
    const dividends: Dividend[] = [];
    for (let year = firstDate.year; year <= lastDate.year; year += 1) {
      for (const month of DIVIDEND_MONTHS) {
        const ex = nextBusinessDay(DateOnly.of(year, month, 15));
        if (
          ex.dayNumber >= firstDate.dayNumber &&
          ex.dayNumber <= lastDate.dayNumber &&
          ex.dayNumber >= EPOCH.dayNumber &&
          ex.dayNumber <= announcedUntil.dayNumber
        ) {
          dividends.push({
            ticker,
            exDate: ex,
            payableDate: ex.addDays(14),
            cashPerShare: cash,
            special: false,
            provenance,
          });
        }
      }
    }
    return { dividends, splits: [] };
  }
}

function provenanceNow(clock: UtcClock): Provenance {
  return new Provenance(SOURCE_NAME, Freshness.simulated, new Date(clock.utcNow().getTime()));
}

function sessionProvenance(clock: UtcClock, day: DateOnly): Provenance {
  const close = new Date(Date.UTC(day.year, day.month - 1, day.day, 21, 0, 0));
  const now = clock.utcNow();
  return new Provenance(
    SOURCE_NAME,
    Freshness.simulated,
    close.getTime() < now.getTime() ? close : new Date(now.getTime()),
  );
}

function calendarToday(clock: UtcClock): DateOnly {
  const now = clock.utcNow();
  return DateOnly.of(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
}

function chainEntry(
  seed: number,
  stock: Stock,
  underlying: Ticker,
  expiry: DateOnly,
  right: (typeof RIGHTS)[number],
  strike: number,
  spot: number,
  years: number,
  dayIndex: number,
  openInterestDate: DateOnly,
  provenance: Provenance,
): OptionChainEntry {
  const symbol = OptionSymbol.create(underlying, expiry, right, strike);
  const key = DeterministicRandom.key(seed, symbol.value);
  const volatility = skewed(stock, spot, strike);
  const theo = BlackScholes.price(right, spot, strike, years, RISK_FREE_RATE, stock.dividendYield, volatility);
  const theoCents = cents(theo.price);
  const halfSpread = atLeastOneCent(cents(theo.price * (0.02 + 0.04 * DeterministicRandom.uniform(key, 0, 1))));
  // .NET decimal subtracts the already-rounded cents, then the result is still a decimal number of cents.
  // A JS number needs that second round: 7.37 - 0.00 is not always 7.37.
  const rawBid = cents(theoCents - halfSpread);
  const bid = rawBid > 0 ? rawBid : null;
  const ask = Math.max(cents((bid ?? 0) + 0.01), cents(theoCents + halfSpread));
  const traded = theo.price >= 0.01 && DeterministicRandom.uniform(key, dayIndex, 2) >= 0.15;
  const openInterestKnown = DeterministicRandom.uniform(key, 0, 4) >= 0.05;
  const minutesAgo = 1 + 30 * DeterministicRandom.uniform(key, dayIndex, 6);
  return {
    symbol,
    underlying,
    expiry,
    right,
    strike,
    bid,
    ask,
    last: traded ? atLeastOneCent(cents(theo.price)) : null,
    // .NET AddMinutes truncates the offset to a whole tick (100 ns) toward zero, then the
    // clock is read in milliseconds. Subtracting `minutes * 60_000` in a float and letting
    // `Date` truncate that float is about 1 ms late when the fractional ticks round the
    // millisecond up. The subtraction below uses the same tick truncation. The printed
    // .NET value still has 7 fractional digits; comparison keeps only milliseconds.
    lastTradeAt: traded ? subtractMinutes(provenance.asOf, minutesAgo) : null,
    volume: traded ? 1 + Math.floor(1999 * DeterministicRandom.uniform(key, dayIndex, 3)) : null,
    openInterest: openInterestKnown ? 1 + Math.floor(19999 * DeterministicRandom.uniform(key, 0, 5)) : null,
    openInterestDate: openInterestKnown ? openInterestDate : null,
    impliedVolatility: roundToEven(volatility, 4),
    delta: roundToEven(theo.delta, 4),
    provenance,
  };
}

function theoretical(
  stock: Stock,
  right: OptionRight,
  spot: number,
  strike: number,
  years: number,
): { price: number; delta: number } {
  return BlackScholes.price(
    right,
    spot,
    strike,
    years,
    RISK_FREE_RATE,
    stock.dividendYield,
    skewed(stock, spot, strike),
  );
}

function skewed(stock: Stock, spot: number, strike: number): number {
  return Math.max(0.05, stock.volatility * (1 + syntheticMarketParameters.skew * (1 - strike / spot)));
}

function strikesAround(spot: number): number[] {
  return strikesBetween(spot, spot, spot);
}

function strikesBetween(reference: number, lowest: number, highest: number): number[] {
  const step = reference < 50 ? 1 : reference < 200 ? 5 : 10;
  const low = Math.ceil((lowest * 0.7) / step) * step;
  const strikes: number[] = [];
  for (let strike = Math.max(step, low); strike <= highest * 1.3 + 1e-9; strike += step) {
    strikes.push(strike);
  }
  return strikes;
}

interface Ohlcv {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

function bar(stock: Stock, path: readonly number[], index: number): Ohlcv {
  const closeRaw = path[index];
  if (closeRaw === undefined) {
    throw new Error("missing synthetic close");
  }
  const close = cents(closeRaw);
  const previous = index === 0 ? stock.basePrice : path[index - 1];
  if (previous === undefined) {
    throw new Error("missing synthetic close");
  }
  const dailyVolatility = stock.volatility / Math.sqrt(TRADING_DAYS_PER_YEAR);
  const open = cents(previous * Math.exp(0.3 * dailyVolatility * DeterministicRandom.normal(stock.key, index, 20)));
  const high = cents(Math.max(open, close) * (1 + 0.01 * DeterministicRandom.uniform(stock.key, index, 22)));
  const low = cents(Math.min(open, close) * (1 - 0.01 * DeterministicRandom.uniform(stock.key, index, 23)));
  const volume = 100_000 + Math.floor(5_000_000 * DeterministicRandom.uniform(stock.key, index, 24));
  return {
    open,
    high: cents(Math.max(high, open, close)),
    low: cents(Math.min(low, open, close)),
    close,
    volume,
  };
}

function findStock(seed: number, ticker: Ticker): Stock | undefined {
  if (!UNIVERSE.some((item) => item.ticker === ticker.value)) {
    return undefined;
  }
  const key = DeterministicRandom.key(seed, ticker.value);
  return {
    key,
    basePrice: 20 + 380 * DeterministicRandom.uniform(key, -1, 0),
    volatility:
      syntheticMarketParameters.volatilityFloor +
      syntheticMarketParameters.volatilitySpan * DeterministicRandom.uniform(key, -1, 1),
    dividendYield:
      DeterministicRandom.uniform(key, -1, 2) < 0.5 ? 0 : 0.01 + 0.02 * DeterministicRandom.uniform(key, -1, 3),
  };
}

function stockPath(stock: Stock, lastIndex: number): number[] {
  const closes = new Array<number>(lastIndex + 1);
  const dailyVolatility = stock.volatility / Math.sqrt(TRADING_DAYS_PER_YEAR);
  const dailyDrift = (DRIFT - (stock.volatility * stock.volatility) / 2) / TRADING_DAYS_PER_YEAR;
  let logPrice = Math.log(stock.basePrice);
  for (let index = 0; index <= lastIndex; index += 1) {
    if (index > 0) {
      logPrice += dailyDrift + dailyVolatility * DeterministicRandom.normal(stock.key, index, 10);
    }
    closes[index] = Math.exp(logPrice);
  }
  return closes;
}

function isListed(expiry: DateOnly, today: DateOnly): boolean {
  return (
    expiry.dayOfWeek === 5 && expiry.dayNumber > today.dayNumber && expiry.dayNumber - today.dayNumber <= LISTED_DAYS
  );
}

function requireRange(firstDate: DateOnly, lastDate: DateOnly): void {
  if (firstDate.dayNumber > lastDate.dayNumber) {
    throw new RangeError("Validation: the first date is after the last. Parameter name: firstDate.");
  }
}

function isBusinessDay(day: DateOnly): boolean {
  return day.dayOfWeek !== 0 && day.dayOfWeek !== 6;
}

function businessDays(first: DateOnly, last: DateOnly): DateOnly[] {
  const days: DateOnly[] = [];
  for (let day = first; day.dayNumber <= last.dayNumber; day = day.addDays(1)) {
    if (isBusinessDay(day)) {
      days.push(day);
    }
  }
  return days;
}

function businessIndex(businessDay: DateOnly): number {
  const days = businessDay.dayNumber - EPOCH.dayNumber;
  return Math.trunc(days / 7) * 5 + (days % 7);
}

function businessIndexOnOrBefore(day: DateOnly): number {
  let cursor = day;
  while (!isBusinessDay(cursor)) {
    cursor = cursor.addDays(-1);
  }
  return cursor.dayNumber < EPOCH.dayNumber ? -1 : businessIndex(cursor);
}

function previousBusinessDay(day: DateOnly): DateOnly {
  let cursor = day;
  do {
    cursor = cursor.addDays(-1);
  } while (!isBusinessDay(cursor));
  return cursor;
}

function nextFriday(day: DateOnly): DateOnly {
  let cursor = day;
  while (cursor.dayOfWeek !== 5) {
    cursor = cursor.addDays(1);
  }
  return cursor;
}

function nextBusinessDay(day: DateOnly): DateOnly {
  let cursor = day;
  while (!isBusinessDay(cursor)) {
    cursor = cursor.addDays(1);
  }
  return cursor;
}

function maxDate(left: DateOnly, right: DateOnly): DateOnly {
  return left.dayNumber > right.dayNumber ? left : right;
}

function minDate(left: DateOnly, right: DateOnly): DateOnly {
  return left.dayNumber < right.dayNumber ? left : right;
}

function cents(value: number): number {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100)) / 100;
}

/** A money amount that is at least one cent, still on a cent boundary. */
function atLeastOneCent(value: number): number {
  return cents(Math.max(0.01, value));
}

/**
 * .NET `decimal.Round` halfway-to-even, then the canonical JS number for that decimal string.
 * An exact binary tie (`fraction === 0.5`) is enough for the golden fixture; a wider tie band is not.
 */
export function roundToEven(value: number, digits: number): number {
  const factor = 10 ** digits;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * factor;
  const floor = Math.floor(scaled);
  const fraction = scaled - floor;
  const rounded = fraction === 0.5 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return Number(((sign * rounded) / factor).toFixed(digits));
}

/** .NET `DateTimeOffset.AddMinutes`: truncate `minutes * TicksPerMinute` toward zero, then subtract. */
function subtractMinutes(asOf: Date, minutes: number): Date {
  const ticksPerMinute = 600_000_000;
  const ticksPerMillisecond = 10_000;
  const deltaTicks = Math.trunc(minutes * ticksPerMinute);
  const resultTicks = BigInt(asOf.getTime()) * BigInt(ticksPerMillisecond) - BigInt(deltaTicks);
  return new Date(Number(resultTicks / BigInt(ticksPerMillisecond)));
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("The operation was canceled.", "AbortError");
  }
}
