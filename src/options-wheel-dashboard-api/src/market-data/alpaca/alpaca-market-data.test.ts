import { MockAgent, fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";

import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../../test/credentials.js";
import { DateOnly } from "../date-only.js";
import { OptionSymbol } from "../option-symbol.js";
import { Ticker } from "../ticker.js";
import { Freshness, MarketDataErrorKind, OptionRight } from "../types.js";
import { AlpacaMarketDataProvider } from "./alpaca-market-data.js";
import { alpacaOptionsFrom, type AlpacaSettings } from "./alpaca-options.js";

const NOW = new Date("2026-11-27T18:00:00.000Z");
const KEY = syntheticAlpacaKeyId("0006");
const SECRET = syntheticAlpacaSecret("0006");
const ACME = Ticker.parse("ACME");
const EXPIRY = DateOnly.of(2027, 1, 8);

interface Script {
  readonly host?: "data" | "trading";
  readonly path: string | RegExp;
  readonly status?: number;
  readonly body?: unknown;
  readonly persist?: boolean;
}

function provider(scripts: Script[], feeds: Partial<AlpacaSettings> = {}) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pools = {
    data: agent.get("https://data.alpaca.invalid"),
    trading: agent.get("https://paper-api.alpaca.invalid"),
  };
  const seen: { method: string; href: string }[] = [];
  for (const script of scripts) {
    const intercept = pools[script.host ?? "data"]
      .intercept({ path: script.path, method: "GET" })
      .reply(script.status ?? 200, JSON.stringify(script.body ?? {}), {
        headers: { "content-type": "application/json" },
      });
    if (script.persist === true) {
      intercept.persist();
    }
  }
  const market = new AlpacaMarketDataProvider(
    alpacaOptionsFrom({
      keyId: KEY,
      secretKey: SECRET,
      dataBaseUrl: "https://data.alpaca.invalid",
      tradingBaseUrl: "https://paper-api.alpaca.invalid",
      stockFeed: feeds.stockFeed,
      optionFeed: feeds.optionFeed,
      attemptTimeout: "00:00:02",
      retryDelay: "00:00:00.001",
    }),
    { utcNow: () => NOW },
    { warn: () => undefined },
    {
      dispatcher: agent,
      sleep: () => Promise.resolve(),
      random: () => 0,
      fetch: async (input, init) => {
        seen.push({ method: init?.method ?? "GET", href: requestHref(input) });
        return undiciFetch(input, { ...init, dispatcher: agent });
      },
    },
  );
  return { market, seen, close: () => agent.close() };
}

function requestHref(input: string | URL | { readonly url: string }): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

describe("AlpacaMarketDataProvider", () => {
  it("should request active US equities with options and skip anything that is not one", async () => {
    const { market, seen, close } = provider([
      {
        host: "trading",
        path: "/v2/assets?status=active&asset_class=us_equity&attributes=has_options",
        body: [
          { symbol: "GLBX", name: "Globex Synthetic", exchange: "NASDAQ", class: "us_equity", status: "active" },
          { symbol: "ACME", name: "Acme Synthetic", exchange: "NYSE", class: "us_equity", status: "active" },
          { symbol: "ACME/WS", name: "Acme Warrant", exchange: "NYSE", class: "us_equity", status: "active" },
          { symbol: "SPXS", name: "Synthetic Index", exchange: "INDEX", class: "us_index", status: "active" },
        ],
      },
    ]);
    const assets = await market.getOptionableAssets(signal());
    expect(assets.map((asset) => asset.ticker.value)).toEqual(["ACME", "GLBX"]);
    expect(
      assets.every((asset) => asset.provenance.source === "alpaca" && asset.provenance.freshness === Freshness.live),
    ).toBe(true);
    expect(assets[0]?.provenance.asOf).toEqual(NOW);
    expect(
      seen.every((call) => call.method === "GET" && call.href.startsWith("https://paper-api.alpaca.invalid/")),
    ).toBe(true);
    await close();
  });

  it("should map a stock snapshot and treat a zero price or an unknown symbol as missing", async () => {
    const quoteTime = "2026-11-27T17:59:55.000Z";
    const tradeTime = "2026-11-27T17:59:51.000Z";
    const found = provider([
      {
        path: "/v2/stocks/ACME/snapshot?feed=iex",
        body: {
          latestTrade: { t: tradeTime, p: 101.25 },
          latestQuote: { t: quoteTime, bp: 101.2, ap: 101.3 },
        },
      },
    ]);
    const quote = await found.market.getLatestStockQuote(ACME, signal());
    expect(quote.bid).toBe(101.2);
    expect(quote.ask).toBe(101.3);
    expect(quote.last).toBe(101.25);
    expect(quote.lastTradeAt?.toISOString()).toBe(tradeTime);
    expect(quote.provenance.asOf.toISOString()).toBe(quoteTime);
    expect(quote.provenance.freshness).toBe(Freshness.live);
    await found.close();

    const quiet = provider([{ path: /snapshot/, body: { latestQuote: { t: quoteTime, bp: 0, ap: 0 } } }]);
    const emptyPrices = await quiet.market.getLatestStockQuote(ACME, signal());
    expect(emptyPrices.bid).toBeNull();
    expect(emptyPrices.ask).toBeNull();
    expect(emptyPrices.last).toBeNull();
    expect(emptyPrices.lastTradeAt).toBeNull();
    await quiet.close();

    const missing = provider([{ path: /snapshot/, status: 404, body: {} }]);
    const unknown = await missing.market.getLatestStockQuote(ACME, signal());
    expect(unknown.bid).toBeNull();
    expect(unknown.last).toBeNull();
    expect(unknown.provenance.asOf).toEqual(NOW);
    await missing.close();
  });

  it("should label a delayed stock feed and ask historical bars for sip", async () => {
    const { market, seen, close } = provider(
      [
        { path: /snapshot/, body: { latestQuote: { t: NOW.toISOString(), bp: 1, ap: 2 } } },
        { path: /\/bars\?/, body: { bars: [], next_page_token: null } },
      ],
      { stockFeed: "delayed_sip" },
    );
    const quote = await market.getLatestStockQuote(ACME, signal());
    expect(quote.provenance.freshness).toBe(Freshness.delayed);
    const bars = await market.getDailyBars(ACME, DateOnly.parse("2026-11-02"), DateOnly.parse("2026-11-04"), signal());
    expect(bars).toEqual([]);
    expect(seen[1]?.href).toContain("feed=sip");
    expect(seen.every((call) => call.method === "GET")).toBe(true);
    await close();
  });

  it("should follow bar pages and stop when the pages do not end", async () => {
    const paged = provider([
      {
        path: "/v2/stocks/ACME/bars?timeframe=1Day&start=2026-11-02&end=2026-11-04&adjustment=raw&feed=iex&limit=10000",
        body: {
          bars: [{ t: "2026-11-02T05:00:00Z", o: 99, h: 101, l: 98, c: 100, v: 1200, n: 40 }],
          next_page_token: "page-2",
        },
      },
      {
        path: "/v2/stocks/ACME/bars?timeframe=1Day&start=2026-11-02&end=2026-11-04&adjustment=raw&feed=iex&limit=10000&page_token=page-2",
        body: {
          bars: [
            { t: "2026-11-03T05:00:00Z", o: 100, h: 102, l: 99, c: 101, v: 1, n: 1 },
            { t: "2026-11-04T05:00:00Z", o: 101, h: 103, l: 100, c: 102, v: 1, n: 1 },
          ],
          next_page_token: null,
        },
      },
    ]);
    const bars = await paged.market.getDailyBars(
      ACME,
      DateOnly.parse("2026-11-02"),
      DateOnly.parse("2026-11-04"),
      signal(),
    );
    expect(bars.map((bar) => [bar.date.toString(), bar.close])).toEqual([
      ["2026-11-02", 100],
      ["2026-11-03", 101],
      ["2026-11-04", 102],
    ]);
    expect(bars[0]?.provenance.asOf.toISOString()).toBe("2026-11-02T21:00:00.000Z");
    await paged.close();

    const endless = provider([{ path: /\/bars/, body: { bars: [], next_page_token: "again" }, persist: true }]);
    await expect(
      endless.market.getDailyBars(ACME, DateOnly.parse("2026-11-02"), DateOnly.parse("2026-11-04"), signal()),
    ).rejects.toMatchObject({ kind: MarketDataErrorKind.invalidResponse });
    expect(endless.seen).toHaveLength(50);
    await endless.close();
  });

  it("should reject a reversed range before a request", async () => {
    const { market, seen, close } = provider([]);
    await expect(
      market.getDailyBars(ACME, DateOnly.parse("2026-11-04"), DateOnly.parse("2026-11-02"), signal()),
    ).rejects.toThrow(RangeError);
    expect(seen).toEqual([]);
    await close();
  });

  it("should merge a chain snapshot with open interest from the market-data host", async () => {
    const quoteTime = "2026-11-27T17:44:00.000Z";
    const { market, seen, close } = provider([
      {
        path: "/v1beta1/options/snapshots/ACME?feed=indicative&expiration_date=2027-01-08&limit=1000",
        body: {
          snapshots: {
            ACME270108P00095000: {
              latestQuote: { t: quoteTime, bp: 1.1, ap: 1.2 },
              latestTrade: { t: "2026-11-27T17:30:00.000Z", p: 1.15 },
              dailyBar: { t: "2026-11-27T05:00:00Z", o: 1, h: 2, l: 0.5, c: 1.15, v: 37, n: 4 },
              greeks: { delta: -0.2512 },
              impliedVolatility: 0.3141,
            },
          },
          next_page_token: null,
        },
      },
      {
        host: "trading",
        path: "/v2/options/contracts?underlying_symbols=ACME&expiration_date=2027-01-08&limit=10000",
        body: {
          option_contracts: [{ symbol: "ACME270108P00095000", open_interest: "812", open_interest_date: "2026-11-26" }],
          next_page_token: null,
        },
      },
    ]);
    const chain = await market.getOptionChain(ACME, EXPIRY, signal());
    expect(chain).toHaveLength(1);
    expect(chain[0]?.bid).toBe(1.1);
    expect(chain[0]?.ask).toBe(1.2);
    expect(chain[0]?.last).toBe(1.15);
    expect(chain[0]?.openInterest).toBe(812);
    expect(chain[0]?.openInterestDate?.toString()).toBe("2026-11-26");
    expect(chain[0]?.delta).toBe(-0.2512);
    expect(chain[0]?.impliedVolatility).toBe(0.3141);
    expect(chain[0]?.volume).toBe(37);
    expect(chain[0]?.right).toBe(OptionRight.put);
    expect(chain[0]?.provenance.freshness).toBe(Freshness.delayed);
    expect(chain[0]?.provenance.asOf.toISOString()).toBe(quoteTime);
    expect(seen.map((call) => call.href)).toEqual([
      "https://data.alpaca.invalid/v1beta1/options/snapshots/ACME?feed=indicative&expiration_date=2027-01-08&limit=1000",
      "https://paper-api.alpaca.invalid/v2/options/contracts?underlying_symbols=ACME&expiration_date=2027-01-08&limit=10000",
    ]);
    expect(seen.every((call) => call.method === "GET" && !call.href.includes("/v2/orders"))).toBe(true);
    await close();
  });

  it("should order the chain, drop a zero trade, and keep a contract that has no snapshot", async () => {
    const { market, close } = provider([
      {
        path: /snapshots/,
        body: {
          snapshots: {
            "not-an-occ-symbol": {},
            ACME270108P00095000: {
              latestQuote: { t: NOW.toISOString(), bp: 1.1, ap: 1.2 },
              latestTrade: { t: NOW.toISOString(), p: 0 },
            },
          },
        },
      },
      {
        host: "trading",
        path: /contracts/,
        body: {
          option_contracts: [
            { symbol: "ACME270108P00100000", open_interest: "1" },
            { symbol: "ACME270108C00095000", open_interest: "1" },
            { symbol: "ACME270108C00100000", open_interest: "1" },
            { symbol: "ACME270115P00100000", open_interest: "1" },
            { symbol: "ACME270108P00095000", open_interest: null, open_interest_date: "2026-11-26" },
          ],
        },
      },
    ]);
    const chain = await market.getOptionChain(ACME, EXPIRY, signal());
    expect(chain.map((entry) => entry.symbol.value)).toEqual([
      "ACME270108C00095000",
      "ACME270108P00095000",
      "ACME270108C00100000",
      "ACME270108P00100000",
    ]);
    const put = chain.find((entry) => entry.symbol.value === "ACME270108P00095000");
    expect(put?.last).toBeNull();
    expect(put?.lastTradeAt).toBeNull();
    expect(put?.bid).toBe(1.1);
    expect(put?.openInterest).toBeNull();
    expect(put?.openInterestDate).toBeNull();
    await close();
  });

  it("should list active and inactive contracts once, on the market-data host", async () => {
    const { market, seen, close } = provider([
      {
        host: "trading",
        path: "/v2/options/contracts?underlying_symbols=ACME&expiration_date_gte=2024-02-02&expiration_date_lte=2024-03-15&status=active&limit=10000",
        body: { option_contracts: [{ symbol: "ACME240315P00095000" }, { symbol: "ACME240315C00095000" }] },
      },
      {
        host: "trading",
        path: "/v2/options/contracts?underlying_symbols=ACME&expiration_date_gte=2024-02-02&expiration_date_lte=2024-03-15&status=inactive&limit=10000",
        body: {
          option_contracts: [
            { symbol: "ACME1240202P00095000" },
            { symbol: "NOT-A-SYMBOL" },
            { symbol: "ACME240202P00095000" },
            { symbol: "ACME240216P00095000" },
            { symbol: "ACME240315P00095000" },
          ],
        },
      },
    ]);
    const contracts = await market.getOptionContracts(
      ACME,
      DateOnly.parse("2024-02-02"),
      DateOnly.parse("2024-03-15"),
      signal(),
    );
    expect(contracts.map((contract) => contract.symbol.value)).toEqual([
      "ACME240202P00095000",
      "ACME240216P00095000",
      "ACME240315C00095000",
      "ACME240315P00095000",
    ]);
    expect(contracts[0]?.strike).toBe(95);
    expect(contracts[0]?.right).toBe(OptionRight.put);
    expect(contracts[0]?.provenance.freshness).toBe(Freshness.delayed);
    expect(
      seen.every(
        (call) =>
          call.method === "GET" && call.href.startsWith("https://paper-api.alpaca.invalid/v2/options/contracts"),
      ),
    ).toBe(true);
    await close();
  });

  // A spread of one answer's contracts into a call throws `RangeError: Maximum call stack size exceeded` past roughly
  // 100,000 of them; three years of a busy underlying lists more.
  it("should list every contract when one answer holds more than a call takes as arguments", async () => {
    const strikes = 150_000;
    const symbols = Array.from({ length: strikes }, (_, index) => String(index + 1).padStart(8, "0")).flatMap(
      (strike) => [`ACME240315C${strike}`, `ACME240315P${strike}`],
    );
    const { market, close } = provider([
      {
        host: "trading",
        path: /^\/v2\/options\/contracts\?.*\bstatus=active\b/,
        body: { option_contracts: symbols.map((symbol) => ({ symbol })) },
      },
      {
        host: "trading",
        path: /^\/v2\/options\/contracts\?.*\bstatus=inactive\b/,
        body: { option_contracts: [] },
      },
    ]);

    const contracts = await market.getOptionContracts(
      ACME,
      DateOnly.parse("2024-03-15"),
      DateOnly.parse("2024-03-15"),
      signal(),
    );

    expect(contracts.length).toBe(strikes * 2);
    expect(contracts[0]?.symbol.value).toBe("ACME240315C00000001");
    expect(contracts.at(-1)?.symbol.value).toBe("ACME240315P00150000");
    await close();
  });

  it("should return one contract's bars in date order", async () => {
    const contract = OptionSymbol.parse("ACME270108P00095000");
    const { market, close } = provider([
      {
        path: /options\/bars/,
        body: {
          bars: {
            ACME270108P00095000: [
              { t: "2026-11-04T05:00:00Z", o: 1, h: 3, l: 1, c: 2.5, v: 12, n: 3 },
              { t: "2026-11-02T05:00:00Z", o: 1, h: 3, l: 1, c: 2.1, v: 4, n: 1 },
            ],
          },
        },
      },
    ]);
    const bars = await market.getOptionBars(
      contract,
      DateOnly.parse("2026-11-02"),
      DateOnly.parse("2026-11-04"),
      signal(),
    );
    expect(bars.map((bar) => [bar.date.toString(), bar.close, bar.volume])).toEqual([
      ["2026-11-02", 2.1, 4],
      ["2026-11-04", 2.5, 12],
    ]);
    expect(bars.every((bar) => bar.provenance.freshness === Freshness.delayed)).toBe(true);
    await close();
  });

  it("should map dividends and both kinds of split that fall in the requested range", async () => {
    const { market, seen, close } = provider([
      {
        path: /corporate-actions/,
        body: {
          corporate_actions: {
            cash_dividends: [
              { ex_date: "2026-05-14", payable_date: "2026-05-28", rate: 0.42, special: false },
              { ex_date: "2026-02-12", payable_date: null, rate: 0.4, special: true },
              { ex_date: "2026-07-20", payable_date: "2026-08-03", rate: 0.43, special: false },
            ],
            forward_splits: [{ ex_date: "2026-03-02", old_rate: 1, new_rate: 2 }],
            reverse_splits: [{ ex_date: "2026-06-01", old_rate: 10, new_rate: 1 }],
          },
        },
      },
    ]);
    const actions = await market.getCorporateActions(
      ACME,
      DateOnly.parse("2026-01-01"),
      DateOnly.parse("2026-06-30"),
      signal(),
    );
    expect(actions.dividends.map((item) => [item.exDate.toString(), item.cashPerShare, item.special])).toEqual([
      ["2026-02-12", 0.4, true],
      ["2026-05-14", 0.42, false],
    ]);
    expect(actions.splits.map((item) => [item.exDate.toString(), item.oldRate, item.newRate])).toEqual([
      ["2026-03-02", 1, 2],
      ["2026-06-01", 10, 1],
    ]);
    expect(
      actions.dividends.every(
        (item) => item.provenance.freshness === Freshness.delayed && item.provenance.asOf.getTime() === NOW.getTime(),
      ),
    ).toBe(true);
    expect(seen[0]?.href).toContain("types=cash_dividend%2Cforward_split%2Creverse_split");
    expect(seen[0]?.href).toContain("end=2026-08-30");
    expect(seen[0]?.method).toBe("GET");
    await close();
  });

  it("should label an opra chain as live", async () => {
    const { market, seen, close } = provider(
      [
        { path: /snapshots/, body: { snapshots: { ACME270108P00100000: {} } } },
        { host: "trading", path: /contracts/, body: { option_contracts: [] } },
      ],
      { optionFeed: "opra" },
    );
    const chain = await market.getOptionChain(ACME, EXPIRY, signal());
    expect(chain[0]?.provenance.freshness).toBe(Freshness.live);
    expect(seen[0]?.href).toContain("feed=opra");
    await close();
  });
});
