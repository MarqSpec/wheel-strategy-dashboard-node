import { describe, expect, it } from "vitest";

import { createMarketDataProvider } from "../market-data/alpaca/create-market-data.js";
import { DateOnly } from "../market-data/date-only.js";
import { type Ticker } from "../market-data/ticker.js";
import { MarketDataError, MarketDataErrorKind, OptionRight, type MarketDataProvider } from "../market-data/types.js";
import { OpenOption } from "../rules/rule-set.js";
import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../test/credentials.js";
import { readCyclePrices } from "./cycle-prices.js";

// reference: REQUIREMENTS.md NFR-3, NFR-4; ARCHITECTURE.md *Market data*, *Instants on the wire*

describe("readCyclePrices", () => {
  it("should write each price's time as ISO 8601 UTC with a Z", async () => {
    const quoted = { freshness: "Delayed", asOf: new Date("2026-03-10T10:00:00-05:00") };
    const market = {
      getLatestStockQuote: () => Promise.resolve({ last: 111, bid: null, ask: null, provenance: quoted }),
      getOptionChain: () =>
        Promise.resolve([
          {
            right: OptionRight.put,
            strike: 110,
            ask: 1.1,
            last: null,
            provenance: { freshness: "Delayed", asOf: new Date("2026-03-10T10:00:00.25-05:00") },
          },
        ]),
      getDailyBars: () =>
        Promise.resolve([{ close: 112, provenance: { freshness: "Delayed", asOf: new Date("2026-03-02T21:00:00Z") } }]),
    };
    const prices = await readCyclePrices(
      market as unknown as MarketDataProvider,
      {
        underlying: "ACME",
        openedOn: DateOnly.of(2026, 3, 2),
        openOption: new OpenOption(OptionRight.put, 110, DateOnly.of(2026, 3, 20), 1, 2.1),
        needsEntry: true,
      },
      new AbortController().signal,
    );
    expect(prices.underlying?.asOf).toBe("2026-03-10T15:00:00.000Z");
    expect(prices.optionBuyBack?.asOf).toBe("2026-03-10T15:00:00.250Z");
    expect(prices.entry?.asOf).toBe("2026-03-02T21:00:00.000Z");
  });
});

describe("readCyclePrices when the provider fails", () => {
  const request = {
    underlying: "ACME",
    openedOn: DateOnly.of(2026, 3, 2),
    openOption: new OpenOption(OptionRight.put, 110, DateOnly.of(2026, 3, 20), 1, 2.1),
    needsEntry: true,
  };
  const bar = { close: 112, provenance: { freshness: "Delayed", asOf: new Date("2026-03-02T21:00:00Z") } };

  it("should leave a price null when its Alpaca read outlives the deadline, and keep the others", async () => {
    // The stock snapshot never answers; the deadline cuts it off as the positions view's five seconds would.
    const alpaca = createMarketDataProvider(
      {
        Alpaca__KeyId: syntheticAlpacaKeyId("0040"),
        Alpaca__SecretKey: syntheticAlpacaSecret("0040"),
        Alpaca__DataBaseUrl: "https://data.alpaca.invalid",
        Alpaca__TradingBaseUrl: "https://paper-api.alpaca.invalid",
      },
      {
        logger: { warn: () => undefined },
        http: {
          fetch: (_input, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(init.signal?.reason as Error);
              });
            }),
        },
      },
    );
    const market = {
      getLatestStockQuote: (ticker: Ticker, signal: AbortSignal) => alpaca.getLatestStockQuote(ticker, signal),
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => Promise.resolve([bar]),
    };
    const prices = await readCyclePrices(market as unknown as MarketDataProvider, request, AbortSignal.timeout(20));
    expect(prices.underlying).toBeNull();
    expect(prices.optionBuyBack).toBeNull();
    expect(prices.entry).toEqual({ value: 112, freshness: "delayed", asOf: "2026-03-02T21:00:00.000Z" });
  });

  it("should leave a price null on a typed provider failure", async () => {
    const market = {
      getLatestStockQuote: () => Promise.reject(new MarketDataError(MarketDataErrorKind.unavailable, "Unavailable")),
      getOptionChain: () => Promise.reject(new MarketDataError(MarketDataErrorKind.rateLimited, "RateLimited")),
      getDailyBars: () => Promise.resolve([bar]),
    };
    const prices = await readCyclePrices(
      market as unknown as MarketDataProvider,
      request,
      new AbortController().signal,
    );
    expect(prices).toEqual({
      underlying: null,
      optionBuyBack: null,
      entry: { value: 112, freshness: "delayed", asOf: "2026-03-02T21:00:00.000Z" },
    });
  });

  it("should throw an error that is not the provider's, and an abort that is not the deadline's", async () => {
    const broken = {
      getLatestStockQuote: () => Promise.reject(new TypeError("a bug")),
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => Promise.resolve([]),
    };
    await expect(
      readCyclePrices(broken as unknown as MarketDataProvider, request, new AbortController().signal),
    ).rejects.toBeInstanceOf(TypeError);
    const aborted = {
      ...broken,
      getLatestStockQuote: () => Promise.reject(new DOMException("The operation was canceled.", "AbortError")),
    };
    await expect(
      readCyclePrices(aborted as unknown as MarketDataProvider, request, new AbortController().signal),
    ).rejects.toBeInstanceOf(DOMException);
  });
});
