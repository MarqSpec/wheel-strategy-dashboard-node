import { MockAgent, fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";

import { silentLogger } from "./app.js";
import { BacktestCachePurgeJob, defaultBacktestCacheJobOptions } from "./backtest/backtest-cache-purge.js";
import { BacktestCoordinator } from "./backtest/backtest-coordinator.js";
import { BacktestDataLoader } from "./backtest/backtest-data-loader.js";
import { defaultBacktestDataOptions } from "./backtest/backtest-data-options.js";
import { BacktestFeeds } from "./backtest/backtest-data-request.js";
import { BacktestService } from "./backtest/backtest-service.js";
import { composeServices, type ComposeOptions } from "./compose.js";
import { LegKind } from "./ledger/leg-kind.js";
import { AlpacaMarketDataProvider } from "./market-data/alpaca/alpaca-market-data.js";
import { createMarketDataProvider } from "./market-data/alpaca/create-market-data.js";
import { SyntheticMarketDataProvider } from "./market-data/synthetic/synthetic-market.js";
import { Ticker } from "./market-data/ticker.js";
import { type CycleRow, type CycleStore } from "./positions/cycle-store.js";
import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "./test/credentials.js";

// reference: REQUIREMENTS.md D-2; ARCHITECTURE.md *Market data*

const NOW = new Date("2026-03-10T15:00:00.000Z");
const clock = { utcNow: () => NOW };
const KEY = syntheticAlpacaKeyId("0008");
const SECRET = syntheticAlpacaSecret("0008");

const cycle: CycleRow = {
  id: "7",
  underlying: "ACME",
  openedAt: new Date("2026-03-02T15:00:00.000Z"),
  closedAt: null,
  voidedAt: null,
  voidReason: null,
  savedRuleSetId: "1",
  scanCandidateId: "4",
  ruleSet: {
    id: "1",
    name: "Default",
    createdAt: NOW,
    profitTakePercent: "50",
    rollAtDaysToExpiry: 21,
    rollWhenStrikeTested: true,
    stopLossMultiple: "2",
    maxDaysToExpiry: 45,
    maxDelta: "0.3",
    maxSpreadPercent: "10",
    minDaysToExpiry: 30,
    minDelta: "0.2",
    minOpenInterest: 100,
  },
  scanCandidate: {
    id: "4",
    underlying: "ACME",
    quotedAt: new Date("2026-03-02T14:30:00.000Z"),
    underlyingPrice: "112",
    freshness: "Simulated",
  },
  legs: [
    {
      id: "10",
      kind: LegKind.sellCashSecuredPut,
      right: "put",
      strike: "110",
      expiry: "2026-03-20",
      contracts: 1,
      premiumPerShare: "2.1",
      buyBackPerShare: "0",
      fees: "0.65",
      filledAt: new Date("2026-03-02T15:00:00.000Z"),
      underlying: "ACME",
      replacesLegId: null,
      voidedAt: null,
      voidReason: null,
      revisions: [],
    },
  ],
  revisions: [],
};

/** Only what the positions view reads; the scan services are built over it but never run here. */
const store = { db: {}, load: () => Promise.resolve(cycle) } as unknown as CycleStore;

function options(market: ComposeOptions["market"]): ComposeOptions {
  return {
    now: () => NOW,
    logger: silentLogger(),
    scanner: {
      scheduleEnabled: false,
      intervalMinutes: 15,
      rateLimitRetries: 0,
      rateLimitBackoffSeconds: 0,
      maxBackoffSeconds: 0,
    },
    retention: { candidateDays: 730, purgeEnabled: false, purgeIntervalHours: 24, purgeBatch: 100 },
    backtestData: defaultBacktestDataOptions,
    backtestCache: defaultBacktestCacheJobOptions,
    history: { followingDays: 10, readEnabled: false, readIntervalMinutes: 60, readBatch: 100 },
    market,
  };
}

function requestHref(input: string | URL | { readonly url: string }): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function underlyingPrice(view: Record<string, unknown>): Record<string, unknown> | null {
  return (view["prices"] as Record<string, Record<string, unknown> | null>)["underlying"] ?? null;
}

describe("composeServices", () => {
  it("should read the positions' prices from Alpaca when both keys are configured", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const data = agent.get("https://data.alpaca.invalid");
    data.intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" }).reply(
      200,
      JSON.stringify({
        latestTrade: { t: "2026-03-10T14:59:50.000Z", p: 104.5 },
        latestQuote: { t: "2026-03-10T14:59:55.000Z", bp: 104.4, ap: 104.6 },
      }),
      { headers: { "content-type": "application/json" } },
    );
    data
      .intercept({ path: /.*/, method: "GET" })
      .reply(404, "{}", { headers: { "content-type": "application/json" } })
      .persist();
    const seen: string[] = [];
    const composed = composeServices(
      store,
      {
        Alpaca__KeyId: KEY,
        Alpaca__SecretKey: SECRET,
        Alpaca__DataBaseUrl: "https://data.alpaca.invalid",
        Alpaca__TradingBaseUrl: "https://paper-api.alpaca.invalid",
        Alpaca__RetryDelay: "00:00:00.001",
        SyntheticMarket__Seed: "99",
      },
      options({
        clock,
        logger: { warn: () => undefined },
        http: {
          dispatcher: agent,
          sleep: () => Promise.resolve(),
          random: () => 0,
          fetch: async (input, init) => {
            seen.push(requestHref(input));
            return undiciFetch(input, { ...init, dispatcher: agent });
          },
        },
      }),
    );

    expect(composed.market).toBeInstanceOf(AlpacaMarketDataProvider);
    const view = await composed.cycles.get("7");
    expect(seen.some((href) => href.startsWith("https://data.alpaca.invalid/v2/stocks/ACME/snapshot"))).toBe(true);
    expect(underlyingPrice(view)).toEqual({ value: 104.5, freshness: "live", asOf: "2026-03-10T14:59:55.000Z" });
    await agent.close();
  });

  it("should fall back to the synthetic market, at the configured seed, when no Alpaca key is configured", async () => {
    const composed = composeServices(store, { SyntheticMarket__Seed: "99" }, options({ clock }));

    expect(composed.market).toBeInstanceOf(SyntheticMarketDataProvider);
    const view = await composed.cycles.get("7");
    const quote = await createMarketDataProvider({ SyntheticMarket__Seed: "99" }, { clock }).getLatestStockQuote(
      Ticker.parse("ACME"),
      new AbortController().signal,
    );
    const price = underlyingPrice(view);
    expect(price?.["freshness"]).toBe("simulated");
    expect(price?.["value"]).toBe(quote.last);
    // The default seed prices ACME differently, so the configured seed is the one read.
    const unseeded = await createMarketDataProvider({}, { clock }).getLatestStockQuote(
      Ticker.parse("ACME"),
      new AbortController().signal,
    );
    expect(unseeded.last).not.toBe(quote.last);
  });

  it("should give the scanner and the positions routes the same provider", () => {
    const composed = composeServices(store, {}, options({ clock }));
    const scanned = (composed.scans as unknown as { market: unknown }).market;
    const priced = (composed.cycles as unknown as { market: unknown }).market;
    expect(scanned).toBe(composed.market);
    expect(priced).toBe(composed.market);
  });

  // The wheel's host hands `ScanService` the backtest's loader and settings: a scan's closes
  // and option-bar volumes are read through the same cache, under the same feed, as the backtest's.
  it("should read the scanner's and History's completed sessions through the backtest's cache and feed", () => {
    const composed = composeServices(
      store,
      { Alpaca__KeyId: KEY, Alpaca__SecretKey: SECRET, Alpaca__StockFeed: "iex", Alpaca__OptionFeed: "indicative" },
      options({ clock }),
    );

    const cache = (composed.scans as unknown as { cache: { loader: unknown; feed: unknown } | undefined }).cache;
    expect(cache?.loader).toBe(composed.backtestLoader);
    expect(cache?.feed).toBe("alpaca:iex/indicative");
    expect(cache?.feed).toBe(composed.backtestSettings.feed);
    // History's put-path reader reads through the same cache under the same feed.
    const reader = (
      composed.putPaths as unknown as { reader: { cache: { loader: unknown; feed: unknown } | undefined } }
    ).reader;
    expect(reader.cache?.loader).toBe(composed.backtestLoader);
    expect(reader.cache?.feed).toBe("alpaca:iex/indicative");
  });

  // Ports the wheel's `Host_ShouldRegisterThePurgeJob…` test: the host runs the backtest cache purge job,
  // over the same loader the backtests read through, with the configured retention and schedule.
  it("should build the backtest cache purge job over the loader the backtests read through", () => {
    const composed = composeServices(store, {}, options({ clock }));

    expect(composed.backtestPurge).toBeInstanceOf(BacktestCachePurgeJob);
    expect(composed.backtestLoader).toBeInstanceOf(BacktestDataLoader);
    const purge = composed.backtestPurge as unknown as { purge: unknown; retention: unknown; schedule: unknown };
    expect(purge.purge).toBe(composed.backtestLoader);
    expect(purge.retention).toBe(defaultBacktestDataOptions);
    expect(purge.schedule).toBe(defaultBacktestCacheJobOptions);
    expect(composed.backtests).toBeInstanceOf(BacktestService);
    expect(composed.backtestCoordinator).toBeInstanceOf(BacktestCoordinator);
    expect((composed.backtests as unknown as { loader: unknown }).loader).toBe(composed.backtestLoader);
    expect((composed.backtestLoader as unknown as { market: unknown }).market).toBe(composed.market);
  });

  it("should cache the backtest's bars under the synthetic feed when no Alpaca key is configured", () => {
    const composed = composeServices(store, {}, options({ clock }));

    expect(composed.backtestSettings.feed).toBe(BacktestFeeds.synthetic);
    expect(composed.backtestSettings.spreadPercent.equals(defaultBacktestDataOptions.spreadPercent)).toBe(true);
  });

  it("should cache the backtest's bars under the Alpaca feeds when both keys are configured", () => {
    const composed = composeServices(
      store,
      {
        Alpaca__KeyId: KEY,
        Alpaca__SecretKey: SECRET,
        Alpaca__StockFeed: "delayed_sip",
        Alpaca__OptionFeed: "opra",
      },
      options({ clock }),
    );

    expect(composed.backtestSettings.feed).toBe("alpaca:sip/opra");
  });
});
