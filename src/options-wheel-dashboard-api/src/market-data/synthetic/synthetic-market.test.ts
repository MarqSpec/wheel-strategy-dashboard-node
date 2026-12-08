import { describe, expect, it } from "vitest";

import { DateOnly } from "../date-only.js";
import { OptionSymbol } from "../option-symbol.js";
import { Ticker } from "../ticker.js";
import { Freshness, OptionRight } from "../types.js";
import { SyntheticMarketDataProvider, roundToEven, type UtcClock } from "./synthetic-market.js";

const NOW = new Date(Date.UTC(2026, 10, 27, 18, 0, 0));
const TODAY = DateOnly.of(2026, 11, 27);
const LISTED_EXPIRY = DateOnly.of(2027, 1, 8);
function cancelled(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function clockAt(instant: Date): UtcClock {
  return { utcNow: () => instant };
}

function provider(seed = 7, now: Date = NOW): SyntheticMarketDataProvider {
  return new SyntheticMarketDataProvider({ seed }, clockAt(now));
}

async function firstTicker(market: SyntheticMarketDataProvider): Promise<Ticker> {
  const assets = await market.getOptionableAssets(new AbortController().signal);
  const ticker = assets[0]?.ticker;
  if (ticker === undefined) {
    throw new Error("universe is empty");
  }
  return ticker;
}

describe("SyntheticMarketDataProvider", () => {
  it("should label every asset simulated and list tickers in order", async () => {
    const assets = await provider().getOptionableAssets(new AbortController().signal);

    expect(assets.length).toBeGreaterThan(0);
    expect(
      assets.every(
        (asset) => asset.provenance.freshness === Freshness.simulated && asset.provenance.source === "synthetic",
      ),
    ).toBe(true);
    const tickers = assets.map((asset) => asset.ticker.value);
    expect([...tickers].sort((left, right) => (left < right ? -1 : 1))).toEqual(tickers);
  });

  it("should return the same bars for the same seed", async () => {
    const ticker = await firstTicker(provider(11));
    const a = await provider(11).getDailyBars(ticker, TODAY.addDays(-60), TODAY, new AbortController().signal);
    const b = await provider(11).getDailyBars(ticker, TODAY.addDays(-60), TODAY, new AbortController().signal);

    expect(a.length).toBeGreaterThan(0);
    expect(a).toEqual(b);
  });

  it("should return other closes when the seed differs", async () => {
    const ticker = await firstTicker(provider());
    const a = await provider(1).getDailyBars(ticker, TODAY.addDays(-30), TODAY, new AbortController().signal);
    const b = await provider(2).getDailyBars(ticker, TODAY.addDays(-30), TODAY, new AbortController().signal);

    expect(a.map((bar) => bar.close)).not.toEqual(b.map((bar) => bar.close));
  });

  it("should give the same bar when the range around it changes", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const day = DateOnly.of(2025, 6, 2);
    const narrow = await market.getDailyBars(ticker, day, day, new AbortController().signal);
    const wide = await market.getDailyBars(ticker, day.addDays(-200), day.addDays(10), new AbortController().signal);

    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toEqual(wide.find((bar) => bar.date.dayNumber === day.dayNumber));
  });

  it("should skip weekends", async () => {
    const market = provider();
    const bars = await market.getDailyBars(
      await firstTicker(market),
      DateOnly.of(2026, 11, 2),
      DateOnly.of(2026, 11, 15),
      new AbortController().signal,
    );

    expect(bars).toHaveLength(10);
    expect(bars.every((bar) => bar.date.dayOfWeek !== 0 && bar.date.dayOfWeek !== 6)).toBe(true);
    expect(bars.map((bar) => bar.date.dayNumber)).toEqual(
      [...bars.map((bar) => bar.date.dayNumber)].sort((left, right) => left - right),
    );
  });

  it("should end at today when the range runs into the future", async () => {
    const market = provider();
    const bars = await market.getDailyBars(
      await firstTicker(market),
      TODAY.addDays(-3),
      TODAY.addDays(30),
      new AbortController().signal,
    );

    expect(Math.max(...bars.map((bar) => bar.date.dayNumber))).toBe(TODAY.dayNumber);
  });

  it("should keep every price inside its range", async () => {
    const market = provider();
    const bars = await market.getDailyBars(
      await firstTicker(market),
      TODAY.addDays(-365),
      TODAY,
      new AbortController().signal,
    );

    expect(
      bars.every(
        (bar) =>
          bar.low <= bar.open &&
          bar.low <= bar.close &&
          bar.high >= bar.open &&
          bar.high >= bar.close &&
          bar.low > 0 &&
          bar.volume > 0 &&
          bar.provenance.freshness === Freshness.simulated,
      ),
    ).toBe(true);
  });

  it("should return no bars for a ticker outside the universe", async () => {
    const bars = await provider().getDailyBars(
      Ticker.parse("NOPE"),
      TODAY.addDays(-10),
      TODAY,
      new AbortController().signal,
    );

    expect(bars).toEqual([]);
  });

  it("should reject a reversed range", async () => {
    const market = provider();
    const ticker = await firstTicker(market);

    await expect(market.getDailyBars(ticker, TODAY, TODAY.addDays(-1), new AbortController().signal)).rejects.toThrow(
      RangeError,
    );
    await expect(market.getDailyBars(ticker, TODAY, TODAY.addDays(-1), new AbortController().signal)).rejects.toThrow(
      /firstDate/,
    );
  });

  it("should reject a cancelled read", async () => {
    const market = provider();
    const ticker = await firstTicker(market);

    await expect(market.getDailyBars(ticker, TODAY.addDays(-10), TODAY, cancelled())).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("should quote around today's close", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const todaysBar = (await market.getDailyBars(ticker, TODAY, TODAY, new AbortController().signal))[0];
    const quote = await market.getLatestStockQuote(ticker, new AbortController().signal);

    expect(todaysBar).toBeDefined();
    expect(quote.last).toBe(todaysBar?.close);
    expect(quote.bid).not.toBeNull();
    expect(quote.ask).not.toBeNull();
    expect(quote.bid ?? 0).toBeLessThan(quote.ask ?? 0);
    expect(quote.provenance.source).toBe("synthetic");
    expect(quote.provenance.freshness).toBe(Freshness.simulated);
    expect(quote.provenance.asOf).toEqual(NOW);
  });

  it("should return nulls for an unknown quote", async () => {
    const quote = await provider().getLatestStockQuote(Ticker.parse("NOPE"), new AbortController().signal);

    expect(quote.bid).toBeNull();
    expect(quote.ask).toBeNull();
    expect(quote.last).toBeNull();
    expect(quote.lastTradeAt).toBeNull();
  });

  it("should list calls and puts for a listed Friday", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const chain = await market.getOptionChain(ticker, LISTED_EXPIRY, new AbortController().signal);

    expect(chain.length).toBeGreaterThan(0);
    expect(
      chain.every(
        (entry) => entry.underlying.value === ticker.value && entry.expiry.dayNumber === LISTED_EXPIRY.dayNumber,
      ),
    ).toBe(true);
    expect(chain.every((entry) => entry.symbol.strike === entry.strike && entry.symbol.right === entry.right)).toBe(
      true,
    );
    expect(new Set(chain.map((entry) => entry.right))).toEqual(new Set([OptionRight.call, OptionRight.put]));
    expect(chain.map((entry) => entry.strike)).toEqual(
      [...chain.map((entry) => entry.strike)].sort((left, right) => left - right),
    );
    expect(new Set(chain.map((entry) => entry.symbol.value)).size).toBe(chain.length);
  });

  it("should keep delta on the right side of zero", async () => {
    const market = provider();
    const chain = await market.getOptionChain(await firstTicker(market), LISTED_EXPIRY, new AbortController().signal);

    expect(
      chain
        .filter((entry) => entry.right === OptionRight.put)
        .every((entry) => (entry.delta ?? 1) >= -1 && (entry.delta ?? 1) <= 0),
    ).toBe(true);
    expect(
      chain
        .filter((entry) => entry.right === OptionRight.call)
        .every((entry) => (entry.delta ?? -1) >= 0 && (entry.delta ?? -1) <= 1),
    ).toBe(true);
    expect(chain.every((entry) => (entry.impliedVolatility ?? 0) > 0)).toBe(true);
  });

  it("should never cross the quote", async () => {
    const market = provider();
    const chain = await market.getOptionChain(await firstTicker(market), LISTED_EXPIRY, new AbortController().signal);

    expect(
      chain.every((entry) => entry.ask !== null && entry.ask > 0 && (entry.bid === null || entry.bid < entry.ask)),
    ).toBe(true);
  });

  it("should report no bid as null when a contract is too cheap to bid for", async () => {
    const market = provider();
    const chain = await market.getOptionChain(
      await firstTicker(market),
      DateOnly.of(2026, 12, 4),
      new AbortController().signal,
    );

    expect(chain.some((entry) => entry.bid === 0)).toBe(false);
    expect(chain.some((entry) => entry.bid === null)).toBe(true);
  });

  it("should leave trade fields null when a contract has not traded", async () => {
    const market = provider();
    const chain = await market.getOptionChain(await firstTicker(market), LISTED_EXPIRY, new AbortController().signal);
    const untraded = chain.filter((entry) => entry.last === null);

    expect(untraded.length).toBeGreaterThan(0);
    expect(untraded.every((entry) => entry.volume === null && entry.lastTradeAt === null)).toBe(true);
    expect(chain.some((entry) => entry.last === 0 || entry.volume === 0 || entry.openInterest === 0)).toBe(false);
  });

  it("should label every chain entry simulated as of now", async () => {
    const market = provider();
    const chain = await market.getOptionChain(await firstTicker(market), LISTED_EXPIRY, new AbortController().signal);

    expect(
      chain.every(
        (entry) => entry.provenance.source === "synthetic" && entry.provenance.asOf.getTime() === NOW.getTime(),
      ),
    ).toBe(true);
  });

  it("should return the same chain for the same seed", async () => {
    const ticker = await firstTicker(provider(5));
    const a = await provider(5).getOptionChain(ticker, LISTED_EXPIRY, new AbortController().signal);
    const b = await provider(5).getOptionChain(ticker, LISTED_EXPIRY, new AbortController().signal);

    expect(a).toEqual(b);
  });

  it.each(["2027-01-07", "2026-11-20", "2028-12-29"])("should return no chain for %s", async (expiry) => {
    const market = provider();
    const chain = await market.getOptionChain(
      await firstTicker(market),
      DateOnly.parse(expiry),
      new AbortController().signal,
    );

    expect(chain).toEqual([]);
  });

  it("should return no chain for an unknown underlying", async () => {
    const chain = await provider().getOptionChain(Ticker.parse("NOPE"), LISTED_EXPIRY, new AbortController().signal);

    expect(chain).toEqual([]);
  });

  it("should omit days without trades", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const chain = await market.getOptionChain(ticker, LISTED_EXPIRY, new AbortController().signal);
    const put = [...chain]
      .filter((entry) => entry.right === OptionRight.put)
      .sort((left, right) => Math.abs((left.delta ?? 0) + 0.3) - Math.abs((right.delta ?? 0) + 0.3))[0];
    if (put === undefined) {
      throw new Error("no put");
    }
    const bars = await market.getOptionBars(put.symbol, TODAY.addDays(-120), TODAY, new AbortController().signal);
    const businessDays = Array.from({ length: 121 }, (_, index) => TODAY.addDays(-120 + index)).filter(
      (day) => day.dayOfWeek !== 0 && day.dayOfWeek !== 6,
    ).length;

    expect(bars.length).toBeGreaterThan(0);
    expect(bars.length).toBeLessThan(businessDays);
    expect(
      bars.every(
        (bar) => bar.volume > 0 && bar.tradeCount > 0 && bar.close > 0 && bar.low <= bar.close && bar.high >= bar.close,
      ),
    ).toBe(true);
    expect(new Set(bars.map((bar) => bar.date.dayNumber)).size).toBe(bars.length);
  });

  it("should stop option bars at expiry", async () => {
    const market = provider(7, new Date(Date.UTC(2027, 2, 1, 18, 0, 0)));
    const ticker = await firstTicker(market);
    const expiry = DateOnly.of(2027, 1, 15);
    const spot = (
      await market.getDailyBars(
        ticker,
        DateOnly.of(2026, 12, 1),
        DateOnly.of(2026, 12, 1),
        new AbortController().signal,
      )
    )[0];
    if (spot === undefined) {
      throw new Error("no spot");
    }
    const contract = OptionSymbol.create(ticker, expiry, OptionRight.put, roundToEven(spot.close, 0));
    const bars = await market.getOptionBars(
      contract,
      DateOnly.of(2026, 12, 1),
      DateOnly.of(2027, 2, 26),
      new AbortController().signal,
    );

    expect(bars.length).toBeGreaterThan(0);
    expect(Math.max(...bars.map((bar) => bar.date.dayNumber))).toBeLessThanOrEqual(expiry.dayNumber);
  });

  it("should return no option bars for an unknown root", async () => {
    const bars = await provider().getOptionBars(
      OptionSymbol.parse("NOPE270108P00050000"),
      TODAY.addDays(-30),
      TODAY,
      new AbortController().signal,
    );

    expect(bars).toEqual([]);
  });

  it("should list every Friday in a range of expired and live expiries", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const contracts = await market.getOptionContracts(
      ticker,
      DateOnly.of(2026, 10, 1),
      DateOnly.of(2026, 12, 31),
      new AbortController().signal,
    );
    const expiries = [...new Set(contracts.map((contract) => contract.expiry.toString()))];

    expect(expiries).toEqual(
      Array.from({ length: 13 }, (_, week) =>
        DateOnly.of(2026, 10, 2)
          .addDays(7 * week)
          .toString(),
      ),
    );
    expect(new Set(contracts.map((contract) => contract.symbol.value)).size).toBe(contracts.length);
  });

  it("should cover every close since listing", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const expiry = DateOnly.of(2026, 6, 5);
    const bars = await market.getDailyBars(ticker, expiry.addDays(-400), expiry, new AbortController().signal);
    const strikes = (await market.getOptionContracts(ticker, expiry, expiry, new AbortController().signal))
      .filter((contract) => contract.right === OptionRight.put)
      .map((contract) => contract.strike);
    const closes = bars.map((bar) => bar.close);

    expect(strikes).toEqual([...strikes].sort((left, right) => left - right));
    expect(Math.min(...strikes)).toBeLessThanOrEqual(Math.min(...closes) * 0.75);
    expect(Math.max(...strikes)).toBeGreaterThanOrEqual(Math.max(...closes) * 1.25);
  });

  it("should stop at the last listed Friday", async () => {
    const market = provider();
    const ticker = await firstTicker(market);
    const contracts = await market.getOptionContracts(ticker, TODAY, TODAY.addDays(800), new AbortController().signal);

    expect(Math.max(...contracts.map((contract) => contract.expiry.dayNumber))).toBeLessThanOrEqual(
      TODAY.addDays(400).dayNumber,
    );
  });

  it("should return no contracts for an unknown underlying", async () => {
    const contracts = await provider().getOptionContracts(
      Ticker.parse("ZZZZ"),
      TODAY,
      TODAY.addDays(30),
      new AbortController().signal,
    );

    expect(contracts).toEqual([]);
  });

  it("should list quarterly dividends and no splits", async () => {
    const market = provider();
    const assets = await market.getOptionableAssets(new AbortController().signal);
    const first = DateOnly.of(2025, 1, 1);
    const last = DateOnly.of(2025, 12, 31);
    const actions = await Promise.all(
      assets.map((asset) => market.getCorporateActions(asset.ticker, first, last, new AbortController().signal)),
    );
    const dividends = actions.flatMap((action) => action.dividends);

    expect(dividends.length).toBeGreaterThan(0);
    expect(
      dividends.every(
        (dividend) =>
          dividend.cashPerShare > 0 &&
          dividend.payableDate !== null &&
          dividend.payableDate.dayNumber > dividend.exDate.dayNumber,
      ),
    ).toBe(true);
    expect(
      actions.filter((action) => action.dividends.length > 0).every((action) => action.dividends.length === 4),
    ).toBe(true);
    expect(actions.every((action) => action.splits.length === 0)).toBe(true);
  });

  it("should round the quote bid and ask to cents after the half spread", async () => {
    const market = new SyntheticMarketDataProvider(
      { seed: 20261129 },
      clockAt(new Date(Date.UTC(2026, 11, 2, 15, 30, 0))),
    );
    const quote = await market.getLatestStockQuote(Ticker.parse("TYRL"), new AbortController().signal);

    expect(quote.bid).toBe(Number("20.89"));
    expect(quote.ask).toBe(Number("20.91"));
    expect(Number(quote.bid?.toFixed(2))).toBe(quote.bid);
    expect(Number(quote.ask?.toFixed(2))).toBe(quote.ask);
  });

  it("should round the chain bid and ask to cents after the half spread", async () => {
    const market = new SyntheticMarketDataProvider(
      { seed: 20261129 },
      clockAt(new Date(Date.UTC(2026, 11, 2, 15, 30, 0))),
    );
    const chain = await market.getOptionChain(
      Ticker.parse("ACME"),
      DateOnly.of(2026, 12, 4),
      new AbortController().signal,
    );
    const call = chain.find((item) => item.symbol.value === "ACME261204C00031000");
    const put = chain.find((item) => item.symbol.value === "ACME261204P00031000");

    expect(call?.bid).toBe(Number("0.28"));
    expect(call?.ask).toBe(Number("0.30"));
    expect(put?.bid).toBe(Number("0.61"));
    expect(put?.ask).toBe(Number("0.69"));
    for (const price of [call?.bid, call?.ask, put?.bid, put?.ask]) {
      expect(Number(price?.toFixed(2))).toBe(price);
    }
  });

  it("should expose only read methods", () => {
    const names = Object.getOwnPropertyNames(SyntheticMarketDataProvider.prototype).filter(
      (name) => name !== "constructor",
    );

    expect(names).toEqual([
      "getOptionableAssets",
      "getLatestStockQuote",
      "getDailyBars",
      "getOptionChain",
      "getOptionContracts",
      "getOptionBars",
      "getCorporateActions",
    ]);
    expect(names.join(" ")).not.toMatch(/order|exercise|liquidat/i);
  });
});
