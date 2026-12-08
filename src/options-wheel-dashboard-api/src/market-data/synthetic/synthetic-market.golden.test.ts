import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DateOnly } from "../date-only.js";
import { OptionSymbol } from "../option-symbol.js";
import { Ticker } from "../ticker.js";
import { OptionRight, type OptionBar, type OptionChainEntry, type OptionContract } from "../types.js";
import { DeterministicRandom, fnv1aUtf16 } from "./deterministic-random.js";
import { SyntheticMarketDataProvider, syntheticMarketParameters, type UtcClock } from "./synthetic-market.js";

/**
 * Golden output of the .NET version's SyntheticMarketDataProvider.
 * Decimal fields are compared as the fixture's strings (cents after rounding, so "7.37").
 * FNV and Key values are decimal strings of UInt64. PRNG doubles are the fixture's G17 strings,
 * accepted when `Number(g17)` is the same IEEE value.
 *
 * Timestamps: .NET stores 100-nanosecond ticks and prints 7 fractional digits. Node's `Date` is
 * milliseconds. Comparison keeps only the first three fractional digits and ignores the rest.
 */

interface DateOnlyRow {
  readonly date: string;
  readonly dayNumber: number;
}

interface FnvString {
  readonly name: string;
  readonly fnv1aUtf16: string;
  readonly key: string;
}

interface PrngSeed {
  readonly seed: number;
  readonly key: string;
  readonly uniform: readonly string[];
  readonly normal: readonly string[];
}

interface QuoteItem {
  readonly ticker: string;
  readonly bid: string | null;
  readonly ask: string | null;
  readonly last: string | null;
  readonly lastTradeAt: string | null;
}

interface BarItem {
  readonly ticker: string;
  readonly date: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: number;
  readonly asOf: string;
}

interface ChainEntry {
  readonly symbol: string;
  readonly underlying: string;
  readonly expiry: string;
  readonly right: string;
  readonly strike: string;
  readonly bid: string | null;
  readonly ask: string | null;
  readonly last: string | null;
  readonly lastTradeAt: string | null;
  readonly volume: number | null;
  readonly openInterest: number | null;
  readonly openInterestDate: string | null;
  readonly impliedVolatility: string;
  readonly delta: string;
}

interface ContractItem {
  readonly symbol: string;
  readonly underlying: string;
  readonly expiry: string;
  readonly right: string;
  readonly strike: string;
}

interface OptionBarItem {
  readonly symbol: string;
  readonly date: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: number;
  readonly tradeCount: number;
  readonly asOf: string;
}

interface DividendItem {
  readonly ticker: string;
  readonly exDate: string;
  readonly payableDate: string;
  readonly cashPerShare: string;
  readonly special: boolean;
}

interface MarketFixture {
  readonly seed: number;
  readonly clock: string;
  readonly quotes: { readonly items: readonly QuoteItem[] };
  readonly dailyBars: {
    readonly firstDate: string;
    readonly lastDate: string;
    readonly items: readonly { readonly ticker: string; readonly bars: readonly BarItem[] }[];
  };
  readonly chains: {
    readonly expiry: string;
    readonly items: readonly {
      readonly underlying: string;
      readonly chainCount: number;
      readonly entries: readonly ChainEntry[];
    }[];
  };
  readonly contracts: {
    readonly underlying: string;
    readonly firstExpiry: string;
    readonly lastExpiry: string;
    readonly contractCount: number;
    readonly selectStrikes: readonly string[];
    readonly items: readonly ContractItem[];
  };
  readonly optionBars: {
    readonly symbol: string;
    readonly firstDate: string;
    readonly lastDate: string;
    readonly barCount: number;
    readonly items: readonly OptionBarItem[];
  };
  readonly dividends: {
    readonly firstDate: string;
    readonly lastDate: string;
    readonly items: readonly {
      readonly ticker: string;
      readonly splitCount: number;
      readonly dividends: readonly DividendItem[];
    }[];
  };
}

interface GoldenFile {
  readonly dateOnly: readonly DateOnlyRow[];
  readonly fnv: { readonly seed: number; readonly strings: readonly FnvString[] };
  readonly prng: {
    readonly name: string;
    readonly streamUniform: number;
    readonly streamNormal: number;
    readonly seeds: readonly PrngSeed[];
  };
  readonly markets: readonly MarketFixture[];
}

const fixture = JSON.parse(
  readFileSync(new URL("./synthetic-market.golden.json", import.meta.url), "utf8"),
) as GoldenFile;
const signal = new AbortController().signal;

describe("synthetic market parameters", () => {
  it("should keep the .NET constants", () => {
    expect(syntheticMarketParameters.drift).toBe(0.06);
    expect(syntheticMarketParameters.riskFreeRate).toBe(0.04);
    expect(syntheticMarketParameters.tradingDaysPerYear).toBe(252);
    expect(syntheticMarketParameters.listedDays).toBe(400);
    expect(syntheticMarketParameters.skew).toBe(0.15);
    expect(syntheticMarketParameters.volatilityFloor).toBe(0.2);
    expect(syntheticMarketParameters.volatilitySpan).toBe(0.4);
  });
});

describe("the .NET golden fixture", () => {
  it("should match DateOnly day numbers", () => {
    const mismatches: string[] = [];
    for (const row of fixture.dateOnly) {
      const actual = DateOnly.parse(row.date).dayNumber;
      if (actual !== row.dayNumber) {
        mismatches.push(`${row.date} dayNumber expected ${String(row.dayNumber)} got ${String(actual)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("should match FNV-1a over UTF-16 code units and DeterministicRandom.Key", () => {
    const mismatches: string[] = [];
    for (const row of fixture.fnv.strings) {
      const hash = fnv1aUtf16(row.name).toString();
      const key = DeterministicRandom.key(fixture.fnv.seed, row.name).toString();
      if (hash !== row.fnv1aUtf16) {
        mismatches.push(`fnv ${JSON.stringify(row.name)} expected ${row.fnv1aUtf16} got ${hash}`);
      }
      if (key !== row.key) {
        mismatches.push(`key ${JSON.stringify(row.name)} expected ${row.key} got ${key}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("should match the PRNG uniform and normal vectors", () => {
    const mismatches: string[] = [];
    for (const row of fixture.prng.seeds) {
      const key = DeterministicRandom.key(row.seed, fixture.prng.name);
      if (key.toString() !== row.key) {
        mismatches.push(`prng key seed ${String(row.seed)} expected ${row.key} got ${key.toString()}`);
      }
      row.uniform.forEach((expected, index) => {
        const actual = DeterministicRandom.uniform(key, index, fixture.prng.streamUniform);
        if (!sameDouble(actual, expected)) {
          mismatches.push(
            `uniform seed ${String(row.seed)} [${String(index)}] expected ${expected} got ${String(actual)}`,
          );
        }
      });
      row.normal.forEach((expected, index) => {
        const actual = DeterministicRandom.normal(key, index, fixture.prng.streamNormal);
        if (!sameDouble(actual, expected)) {
          mismatches.push(
            `normal seed ${String(row.seed)} [${String(index)}] expected ${expected} got ${String(actual)}`,
          );
        }
      });
    }
    expect(mismatches).toEqual([]);
  });

  it("should match every market field for field", async () => {
    const mismatches: string[] = [];
    for (const [marketIndex, market] of fixture.markets.entries()) {
      const prefix = `markets[${String(marketIndex)}] seed ${String(market.seed)} ${market.clock}`;
      const provider = new SyntheticMarketDataProvider({ seed: market.seed }, clockAt(market.clock));
      await compareQuotes(prefix, provider, market, mismatches);
      await compareBars(prefix, provider, market, mismatches);
      await compareChains(prefix, provider, market, mismatches);
      await compareContracts(prefix, provider, market, mismatches);
      await compareOptionBars(prefix, provider, market, mismatches);
      await compareDividends(prefix, provider, market, mismatches);
    }
    expect(mismatches).toEqual([]);
  });
});

async function compareQuotes(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  for (const expected of market.quotes.items) {
    const quote = await provider.getLatestStockQuote(Ticker.parse(expected.ticker), signal);
    const path = `${prefix} quote ${expected.ticker}`;
    check(mismatches, `${path}.bid`, money(quote.bid), expected.bid);
    check(mismatches, `${path}.ask`, money(quote.ask), expected.ask);
    check(mismatches, `${path}.last`, money(quote.last), expected.last);
    const actualAt = quote.lastTradeAt === null ? null : quote.lastTradeAt.getTime();
    const expectedAt =
      expected.lastTradeAt === null
        ? null
        : expected.lastTradeAt === "clock"
          ? instantMs(market.clock)
          : instantMs(expected.lastTradeAt);
    check(mismatches, `${path}.lastTradeAt`, actualAt, expectedAt);
  }
}

async function compareBars(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  for (const group of market.dailyBars.items) {
    const bars = await provider.getDailyBars(
      Ticker.parse(group.ticker),
      DateOnly.parse(market.dailyBars.firstDate),
      DateOnly.parse(market.dailyBars.lastDate),
      signal,
    );
    const path = `${prefix} bars ${group.ticker}`;
    if (bars.length !== group.bars.length) {
      mismatches.push(`${path} count expected ${String(group.bars.length)} got ${String(bars.length)}`);
    }
    group.bars.forEach((expected, index) => {
      const actual = bars[index];
      if (actual === undefined) {
        return;
      }
      compareDailyBar(mismatches, `${path}[${String(index)}]`, actual, expected);
    });
  }
}

function compareDailyBar(
  mismatches: string[],
  path: string,
  actual: {
    date: DateOnly;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    provenance: { asOf: Date };
  },
  expected: BarItem,
): void {
  check(mismatches, `${path}.date`, actual.date.toString(), expected.date);
  check(mismatches, `${path}.open`, money(actual.open), expected.open);
  check(mismatches, `${path}.high`, money(actual.high), expected.high);
  check(mismatches, `${path}.low`, money(actual.low), expected.low);
  check(mismatches, `${path}.close`, money(actual.close), expected.close);
  check(mismatches, `${path}.volume`, actual.volume, expected.volume);
  check(mismatches, `${path}.asOf`, actual.provenance.asOf.getTime(), instantMs(expected.asOf));
}

async function compareChains(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  for (const group of market.chains.items) {
    const chain = await provider.getOptionChain(
      Ticker.parse(group.underlying),
      DateOnly.parse(market.chains.expiry),
      signal,
    );
    const path = `${prefix} chain ${group.underlying}`;
    check(mismatches, `${path}.count`, chain.length, group.chainCount);
    let previous = -1;
    for (const expected of group.entries) {
      const index = chain.findIndex((entry) => entry.symbol.value === expected.symbol);
      if (index < 0) {
        mismatches.push(`${path} missing ${expected.symbol}`);
        continue;
      }
      if (index <= previous) {
        mismatches.push(`${path} ${expected.symbol} is out of chain order at ${String(index)}`);
      }
      previous = index;
      const actual = chain[index];
      if (actual === undefined) {
        continue;
      }
      compareChainEntry(mismatches, `${path} ${expected.symbol}`, actual, expected);
    }
  }
}

function compareChainEntry(mismatches: string[], path: string, actual: OptionChainEntry, expected: ChainEntry): void {
  check(mismatches, `${path}.right`, actual.right, expected.right === "call" ? OptionRight.call : OptionRight.put);
  check(mismatches, `${path}.strike`, strikeString(actual.strike), expected.strike);
  check(mismatches, `${path}.bid`, money(actual.bid), expected.bid);
  check(mismatches, `${path}.ask`, money(actual.ask), expected.ask);
  check(mismatches, `${path}.last`, money(actual.last), expected.last);
  check(mismatches, `${path}.volume`, actual.volume, expected.volume);
  check(mismatches, `${path}.openInterest`, actual.openInterest, expected.openInterest);
  check(mismatches, `${path}.openInterestDate`, actual.openInterestDate?.toString() ?? null, expected.openInterestDate);
  check(
    mismatches,
    `${path}.iv`,
    atScale(actual.impliedVolatility, expected.impliedVolatility),
    expected.impliedVolatility,
  );
  check(mismatches, `${path}.delta`, atScale(actual.delta, expected.delta), expected.delta);
  const actualAt = actual.lastTradeAt === null ? null : actual.lastTradeAt.getTime();
  const expectedAt = expected.lastTradeAt === null ? null : instantMs(expected.lastTradeAt);
  check(mismatches, `${path}.lastTradeAt`, actualAt, expectedAt);
}

async function compareContracts(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  const contracts = await provider.getOptionContracts(
    Ticker.parse(market.contracts.underlying),
    DateOnly.parse(market.contracts.firstExpiry),
    DateOnly.parse(market.contracts.lastExpiry),
    signal,
  );
  const path = `${prefix} contracts`;
  check(mismatches, `${path}.count`, contracts.length, market.contracts.contractCount);
  const selected = contracts.filter((contract) =>
    market.contracts.selectStrikes.includes(strikeString(contract.strike)),
  );
  if (selected.length !== market.contracts.items.length) {
    mismatches.push(
      `${path} selected expected ${String(market.contracts.items.length)} got ${String(selected.length)}`,
    );
  }
  market.contracts.items.forEach((expected, index) => {
    const actual = selected[index];
    if (actual === undefined) {
      return;
    }
    compareContract(mismatches, `${path}[${String(index)}]`, actual, expected);
  });
}

function compareContract(mismatches: string[], path: string, actual: OptionContract, expected: ContractItem): void {
  check(mismatches, `${path}.symbol`, actual.symbol.value, expected.symbol);
  check(mismatches, `${path}.right`, actual.right, expected.right === "call" ? OptionRight.call : OptionRight.put);
  check(mismatches, `${path}.strike`, strikeString(actual.strike), expected.strike);
  check(mismatches, `${path}.expiry`, actual.expiry.toString(), expected.expiry);
}

async function compareOptionBars(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  const bars = await provider.getOptionBars(
    OptionSymbol.parse(market.optionBars.symbol),
    DateOnly.parse(market.optionBars.firstDate),
    DateOnly.parse(market.optionBars.lastDate),
    signal,
  );
  const path = `${prefix} optionBars ${market.optionBars.symbol}`;
  check(mismatches, `${path}.count`, bars.length, market.optionBars.barCount);
  for (const expected of market.optionBars.items) {
    const actual = bars.find((bar) => bar.date.toString() === expected.date);
    if (actual === undefined) {
      mismatches.push(`${path} missing ${expected.date}`);
      continue;
    }
    compareOptionBar(mismatches, `${path} ${expected.date}`, actual, expected);
  }
}

function compareOptionBar(mismatches: string[], path: string, actual: OptionBar, expected: OptionBarItem): void {
  check(mismatches, `${path}.open`, money(actual.open), expected.open);
  check(mismatches, `${path}.high`, money(actual.high), expected.high);
  check(mismatches, `${path}.low`, money(actual.low), expected.low);
  check(mismatches, `${path}.close`, money(actual.close), expected.close);
  check(mismatches, `${path}.volume`, actual.volume, expected.volume);
  check(mismatches, `${path}.tradeCount`, actual.tradeCount, expected.tradeCount);
  check(mismatches, `${path}.asOf`, actual.provenance.asOf.getTime(), instantMs(expected.asOf));
}

async function compareDividends(
  prefix: string,
  provider: SyntheticMarketDataProvider,
  market: MarketFixture,
  mismatches: string[],
): Promise<void> {
  for (const group of market.dividends.items) {
    const actions = await provider.getCorporateActions(
      Ticker.parse(group.ticker),
      DateOnly.parse(market.dividends.firstDate),
      DateOnly.parse(market.dividends.lastDate),
      signal,
    );
    const path = `${prefix} dividends ${group.ticker}`;
    check(mismatches, `${path}.splits`, actions.splits.length, group.splitCount);
    if (actions.dividends.length !== group.dividends.length) {
      mismatches.push(
        `${path} count expected ${String(group.dividends.length)} got ${String(actions.dividends.length)}`,
      );
    }
    group.dividends.forEach((expected, index) => {
      const actual = actions.dividends[index];
      if (actual === undefined) {
        return;
      }
      check(mismatches, `${path}[${String(index)}].exDate`, actual.exDate.toString(), expected.exDate);
      check(
        mismatches,
        `${path}[${String(index)}].payable`,
        actual.payableDate?.toString() ?? null,
        expected.payableDate,
      );
      check(mismatches, `${path}[${String(index)}].cash`, money(actual.cashPerShare), expected.cashPerShare);
      check(mismatches, `${path}[${String(index)}].special`, actual.special, expected.special);
    });
  }
}

function check(mismatches: string[], path: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    mismatches.push(`${path} expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
  }
}

/** Prints a money value that is already on a cent. Re-rounding would hide a missing `cents()` after ±. */
function money(value: number | null): string | null {
  return atScale(value, value === null ? null : "0.00");
}

function strikeString(value: number): string {
  return String(value);
}

/**
 * Formats `actual` at the fixture string's scale and refuses a value that is not already there.
 * `toFixed` is only the print; `Number(printed) === actual` means that print did not round.
 */
function atScale(actual: number | null, fixture: string | null): string | null {
  if (actual === null || fixture === null) {
    return actual === null ? null : `NOT-NULL:${String(actual)}`;
  }
  const dot = fixture.indexOf(".");
  const scale = dot === -1 ? 0 : fixture.length - dot - 1;
  const printed = actual.toFixed(scale);
  if (Number(printed) !== actual) {
    return `NOT-EXACT:${String(actual)}`;
  }
  return printed;
}

/**
 * Milliseconds of a .NET timestamp. The extra digits past three are 100-nanosecond ticks and are
 * cut off, not rounded. Chain `lastTradeAt` is computed with the same tick truncation, because a
 * float millisecond subtraction is about 1 ms late when those ticks sit just under the next millisecond.
 */
function instantMs(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(value);
  if (match === null) {
    throw new Error(`not a UTC timestamp: ${value}`);
  }
  const fraction = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const time = match[1];
  if (time === undefined) {
    throw new Error(`not a UTC timestamp: ${value}`);
  }
  return Date.parse(`${time}.${fraction}Z`);
}

function sameDouble(actual: number, g17: string): boolean {
  return actual === Number(g17);
}

function clockAt(iso: string): UtcClock {
  const instant = new Date(instantMs(iso));
  return { utcNow: () => instant };
}
