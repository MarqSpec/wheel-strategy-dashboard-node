import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { type Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import {
  MarketDataError,
  MarketDataErrorKind,
  Provenance,
  type Freshness,
  type MarketDataProvider,
} from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { ScanFilter } from "../../options-wheel-dashboard-api/src/scanner/scan-filter.js";
import { ScanService } from "../../options-wheel-dashboard-api/src/scanner/scan-service.js";
import { ScanStore, ScanTrigger, type ScanRunRow } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";

import { loaderOver } from "./support/backtest-cache-rows.js";
import { callsOf, recordingMarket, type RecordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-1–FR-5, FR-17;
// Ports the .NET version's ScanServiceTests: the scan service against a real, migrated Postgres 17 and the synthetic
// market at a fixed clock. Like the wheel's, the tests share one database, so each scans with its own cash amount and
// no earlier run's resume point moves where it begins. The scans through the backtest data cache port
// Run_ShouldReadCachedClosesWithoutTheProvider_AndStillQuoteLive from the wheel's BacktestCacheRetentionTests
// (REQUIREMENTS.md FR-13, D-21).

// Tuesday 2026-12-01, 10:30 in New York: in market hours.
const now = new Date("2026-12-01T15:30:00.000Z");
const clock = (): Date => now;
const noWait = { rateLimitBackoffMs: 0, maxBackoffMs: 0 };
const noDelay = (): Promise<void> => Promise.resolve();

type View = Record<string, unknown> & {
  id: number;
  status: string;
  universeSize: number;
  tickersRead: number;
  stopReason: string | null;
  startTicker: string | null;
  freshness: string | null;
  quotedAt: string | null;
  ruleSetName: string;
  entryRules: { minDaysToExpiry: number; maxDaysToExpiry: number };
  completedAt: string | null;
  slices: { runId: number; startTicker: string | null; nextTicker: string | null; tickersRead: number }[];
  candidates: Candidate[];
};

interface Candidate {
  id: number;
  runId: number;
  underlying: string;
  underlyingPrice: number;
  strike: number;
  expiry: string;
  dte: number;
  collateral: number;
  projectedAnnualizedReturn: number;
  openInterest: number | null;
  spreadPercent: number;
  freshness: string;
  closes: { date: string; close: number }[];
  liquidity: { date: string; volume: number | null; openInterest: number | null; spreadPercent: number | null }[];
}

function market(): SyntheticMarketDataProvider {
  return new SyntheticMarketDataProvider({}, { utcNow: clock });
}

function filter(cash: number, minSharePrice?: number, maxSharePrice?: number): ScanFilter {
  return new ScanFilter({
    version: 1,
    cash,
    minSharePrice: minSharePrice ?? null,
    maxSharePrice: maxSharePrice ?? null,
  });
}

/** Forwards every call, except that one ticker's quote fails with `kind`. */
function refusing(
  inner: MarketDataProvider,
  ticker: string,
  kind: MarketDataErrorKind,
): MarketDataProvider & { refusals: number } {
  const wrapped = {
    refusals: 0,
    getOptionableAssets: (signal: AbortSignal) => inner.getOptionableAssets(signal),
    getLatestStockQuote: (asked: Ticker, signal: AbortSignal) => {
      if (asked.value !== ticker) {
        return inner.getLatestStockQuote(asked, signal);
      }
      wrapped.refusals += 1;
      return Promise.reject(
        new MarketDataError(kind, "Synthetic refusal.", kind === MarketDataErrorKind.rateLimited ? 0 : undefined),
      );
    },
    getDailyBars: inner.getDailyBars.bind(inner),
    getOptionChain: inner.getOptionChain.bind(inner),
    getOptionContracts: inner.getOptionContracts.bind(inner),
    getOptionBars: inner.getOptionBars.bind(inner),
    getCorporateActions: inner.getCorporateActions.bind(inner),
  };
  return wrapped;
}

function rateLimited(inner: MarketDataProvider, ticker: string): MarketDataProvider & { refusals: number } {
  return refusing(inner, ticker, MarketDataErrorKind.rateLimited);
}

function shortList(inner: MarketDataProvider, leftOff: string): MarketDataProvider {
  return {
    ...forward(inner),
    getOptionableAssets: async (signal) =>
      (await inner.getOptionableAssets(signal)).filter((asset) => asset.ticker.value !== leftOff),
  };
}

function noPuts(inner: MarketDataProvider, ticker: string): MarketDataProvider {
  return {
    ...forward(inner),
    getOptionChain: async (underlying, expiry, signal) =>
      underlying.value === ticker ? [] : inner.getOptionChain(underlying, expiry, signal),
  };
}

function noUniverse(inner: MarketDataProvider): MarketDataProvider {
  return {
    ...forward(inner),
    getOptionableAssets: () =>
      Promise.reject(new MarketDataError(MarketDataErrorKind.unavailable, "Synthetic outage.")),
  };
}

function recording(inner: MarketDataProvider): MarketDataProvider & { quoted: string[] } {
  const quoted: string[] = [];
  return {
    ...forward(inner),
    quoted,
    getLatestStockQuote: (ticker, signal) => {
      quoted.push(ticker.value);
      return inner.getLatestStockQuote(ticker, signal);
    },
  };
}

function cancelling(inner: MarketDataProvider, ticker: string, stop: AbortController): MarketDataProvider {
  return {
    ...forward(inner),
    getLatestStockQuote: async (asked, signal) => {
      const quote = await inner.getLatestStockQuote(asked, signal);
      if (asked.value === ticker) {
        stop.abort();
      }
      return quote;
    },
  };
}

/** Marks every quote live except the tickers named, whose quote and chain (each when asked) carry what is given. */
function relabelling(
  inner: MarketDataProvider,
  marked: Record<string, { freshness: Freshness; asOf: Date }>,
  quote = true,
  chain = true,
): MarketDataProvider {
  const relabel = (ticker: string, seen: Provenance, mark: boolean): Provenance => {
    const label = mark ? marked[ticker] : undefined;
    return label === undefined
      ? new Provenance(seen.source, "live", seen.asOf)
      : new Provenance(seen.source, label.freshness, label.asOf);
  };
  return {
    ...forward(inner),
    getLatestStockQuote: async (ticker, signal) => {
      const read = await inner.getLatestStockQuote(ticker, signal);
      return { ...read, provenance: relabel(ticker.value, read.provenance, quote) };
    },
    getOptionChain: async (underlying, expiry, signal) =>
      (await inner.getOptionChain(underlying, expiry, signal)).map((entry) => ({
        ...entry,
        provenance: relabel(underlying.value, entry.provenance, chain),
      })),
  };
}

function forward(inner: MarketDataProvider): MarketDataProvider {
  return {
    getOptionableAssets: inner.getOptionableAssets.bind(inner),
    getLatestStockQuote: inner.getLatestStockQuote.bind(inner),
    getDailyBars: inner.getDailyBars.bind(inner),
    getOptionChain: inner.getOptionChain.bind(inner),
    getOptionContracts: inner.getOptionContracts.bind(inner),
    getOptionBars: inner.getOptionBars.bind(inner),
    getCorporateActions: inner.getCorporateActions.bind(inner),
  };
}

describe("ScanService on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): ScanStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return ScanStore.over(cycles);
  }

  function service(provider: MarketDataProvider = market()): ScanService {
    return new ScanService(store(), provider, clock, noWait, undefined, noDelay);
  }

  async function scan(document: ScanFilter, provider: MarketDataProvider = market()): Promise<View> {
    const run = await service(provider).start(document, ScanTrigger.onDemand);
    await service(provider).run(run.id, new AbortController().signal);
    return (await service().get(run.id)) as View;
  }

  async function runUntil(
    document: ScanFilter,
    provider: MarketDataProvider,
    signal: AbortSignal,
  ): Promise<ScanRunRow> {
    const run = await service(provider).start(document, ScanTrigger.onDemand);
    await service(provider).run(run.id, signal);
    const read = await store().runById(run.id);
    if (read === null) {
      throw new Error("the run was not stored");
    }
    return read;
  }

  // A scan whose closes and option-bar volumes are read through the backtest data cache, as compose.ts builds it.
  async function cachedScan(document: ScanFilter, provider: RecordingMarket): Promise<View> {
    const cycleStore = cycles;
    if (cycleStore === undefined) {
      throw new Error("the database did not start");
    }
    const cache = { loader: loaderOver(cycleStore, provider, now), feed: "synthetic" };
    const scans = new ScanService(store(), provider, clock, noWait, undefined, noDelay, cache);
    const run = await scans.start(document, ScanTrigger.onDemand);
    await scans.run(run.id, new AbortController().signal);
    return (await service().get(run.id)) as View;
  }

  async function merged(runId: number): Promise<View> {
    return (await service().merged(String(runId))) as View;
  }

  async function nextTicker(runId: number): Promise<string | null> {
    return (await store().runById(String(runId)))?.nextTicker ?? null;
  }

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    cycles = CycleStore.open(database.connectionString);
  });

  afterAll(async () => {
    await cycles?.close();
    await closeDatabase?.();
  });

  it("should read every optionable ticker and store each candidate when the cash covers them", async () => {
    const run = await scan(filter(1_000_000));

    expect(run.status).toBe("complete");
    expect(run.universeSize).toBe(8);
    expect(run.tickersRead).toBe(8);
    expect(run.stopReason).toBeNull();
    expect(run.completedAt).toBe(now.toISOString());
    expect(run.ruleSetName).toBe("Default");
    expect(run.candidates.length).toBeGreaterThan(0);
    for (const candidate of run.candidates) {
      expect(candidate.collateral).toBe(candidate.strike * 100);
      expect(candidate.freshness).toBe("simulated");
      expect(candidate.dte).toBeGreaterThanOrEqual(run.entryRules.minDaysToExpiry);
      expect(candidate.dte).toBeLessThanOrEqual(run.entryRules.maxDaysToExpiry);
    }
    const underlyings = run.candidates.map((candidate) => candidate.underlying);
    expect(new Set(underlyings).size).toBe(underlyings.length);
    const returns = run.candidates.map((candidate) => candidate.projectedAnnualizedReturn);
    expect(returns).toEqual([...returns].sort((a, b) => b - a));
  });

  // FR-1: the scan considers only what the provider marks optionable, though the provider still quotes the other.
  it("should list only tickers the provider marks optionable when the provider still quotes another", async () => {
    const all = await market().getOptionableAssets(new AbortController().signal);
    const leftOff = all[0]?.ticker.value ?? "";

    const run = await scan(filter(1_000_000), shortList(market(), leftOff));

    expect(run.universeSize).toBe(all.length - 1);
    expect(run.tickersRead).toBe(all.length - 1);
    expect(run.candidates.length).toBeGreaterThan(0);
    expect(run.candidates.map((candidate) => candidate.underlying)).not.toContain(leftOff);
  });

  it("should store the closes and liquidity the sparklines need when a candidate is found", async () => {
    const run = await scan(filter(1_000_000));

    const candidate = run.candidates[0];
    expect(candidate?.closes).toHaveLength(90);
    const dates = candidate?.closes.map((point) => point.date) ?? [];
    expect(dates).toEqual([...dates].sort());
    expect((dates.at(-1) ?? "") <= "2026-12-01").toBe(true);
    expect(candidate?.liquidity.length).toBeGreaterThan(0);
    expect(candidate?.liquidity.at(-1)?.openInterest).toBe(candidate?.openInterest);
    expect(candidate?.liquidity.at(-1)?.spreadPercent).toBe(candidate?.spreadPercent);
  });

  // FR-7: open interest and spread come from earlier scans of the same put, one point per New York trading day.
  it("should take earlier open interest and spread by New York day when earlier scans showed the put", async () => {
    const first = (await scan(filter(444_000))).candidates[0];
    if (first === undefined || cycles === undefined) {
      throw new Error("the first scan listed nothing");
    }
    const db = cycles.db;
    const rule = await store().ruleByName("Default");
    const earlier = await store().insertRun({
      startedAt: new Date("2026-11-20T15:00:00Z"),
      completedAt: new Date("2026-11-20T15:05:00Z"),
      status: "Complete",
      trigger: ScanTrigger.onDemand,
      cashBudget: "444000",
      filterJson: '{"version":1,"cash":444000}',
      savedRuleSetId: rule?.id ?? "",
      universeSize: 0,
      tickersRead: 0,
      stopReason: null,
      startTicker: null,
      nextTicker: null,
      freshness: null,
      quotedAt: null,
    });
    const shown = async (at: string, openInterest: number, spread: string): Promise<void> => {
      await sql`
        INSERT INTO "ScanCandidate" (
          "ScanRunId", "Underlying", "UnderlyingPrice", "Strike", "Expiry", "Dte", "PremiumPerShare", "SpreadPercent",
          "OpenInterest", "Collateral", "ProjectedAnnualizedReturn", "Freshness", "QuotedAt"
        ) VALUES (
          ${earlier.id}, ${first.underlying}, ${first.underlyingPrice}, ${first.strike}, ${first.expiry}::date, 0, 0,
          ${spread}, ${openInterest}, ${first.collateral}, 0, 'Simulated', ${new Date(at)}
        )
      `.execute(db);
    };
    // 02:00 UTC on Nov 27 is 21:00 on Nov 26 in New York; 15:00 UTC on Nov 27 is 10:00 on Nov 27.
    await shown("2026-11-27T02:00:00Z", 111, "1.1");
    await shown("2026-11-27T15:00:00Z", 222, "2.2");
    // Two scans on Nov 25 in New York: the later one stands for the day.
    await shown("2026-11-25T14:00:00Z", 300, "3.0");
    await shown("2026-11-25T20:00:00Z", 333, "3.3");

    const again = (await scan(filter(444_000))).candidates.find((c) => c.underlying === first.underlying);

    expect(again?.strike).toBe(first.strike);
    expect(again?.expiry).toBe(first.expiry);
    const byDay = new Map(again?.liquidity.map((point) => [point.date, point]));
    expect(byDay.get("2026-11-26")?.openInterest).toBe(111);
    expect(byDay.get("2026-11-26")?.spreadPercent).toBe(1.1);
    expect(byDay.get("2026-11-27")?.openInterest).toBe(222);
    expect(byDay.get("2026-11-27")?.spreadPercent).toBe(2.2);
    expect(byDay.get("2026-11-25")?.openInterest).toBe(333);
    const dates = again?.liquidity.map((point) => point.date) ?? [];
    expect(dates).toEqual([...dates].sort());
    expect(dates.at(-1)).toBe("2026-12-01");
  });

  // FR-4: a scan the API stops is stored as cancelled with how far it got, never left running.
  it("should be stored as cancelled with how far it got when it is stopped midway", async () => {
    const stop = new AbortController();
    const stored = await runUntil(filter(333_000), cancelling(market(), "INIT", stop), stop.signal);

    expect(stored.status).toBe("Cancelled");
    expect(stored.tickersRead).toBe(2);
    expect(stored.stopReason).toBe("The scan was stopped after 2 of 8 tickers.");
    expect(stored.nextTicker).toBe("INIT");
    expect(stored.completedAt).toEqual(now);
  });

  it("should be stored as cancelled when it is stopped before reading the universe", async () => {
    const stop = new AbortController();
    stop.abort();

    const stored = await runUntil(filter(333_001), market(), stop.signal);

    expect(stored.status).toBe("Cancelled");
    expect(stored.tickersRead).toBe(0);
    expect(stored.stopReason).toBe("The scan was stopped before it read any ticker.");
  });

  // FR-2 at its edge: a put whose collateral is exactly the cash fits, and a cent less drops it.
  it("should list a put whose collateral equals the cash and drop it for a cent less", async () => {
    const best = (await scan(filter(1_000_000))).candidates[0];
    if (best === undefined) {
      throw new Error("the wide scan listed nothing");
    }
    const price = best.underlyingPrice;

    const exact = await scan(filter(best.collateral, price, price));
    expect(exact.candidates).toHaveLength(1);
    expect(exact.candidates[0]).toMatchObject({
      underlying: best.underlying,
      strike: best.strike,
      expiry: best.expiry,
      collateral: best.collateral,
    });

    const short = await scan(filter(best.collateral - 0.01, price, price));
    expect(short.candidates.some((c) => c.strike === best.strike && c.expiry === best.expiry)).toBe(false);
    expect(short.candidates.every((c) => c.collateral <= best.collateral - 0.01)).toBe(true);
  });

  it("should end complete with no candidates when no put fits the cash", async () => {
    const run = await scan(filter(100));

    expect(run.status).toBe("complete");
    expect(run.tickersRead).toBe(8);
    expect(run.candidates).toEqual([]);
  });

  // FR-17: a scan that lists nothing still says how fresh the data it read was.
  it("should say how fresh the data it read was when it lists nothing", async () => {
    const run = await scan(filter(100));

    expect(run.candidates).toEqual([]);
    expect(run.freshness).toBe("simulated");
    expect(run.quotedAt).toBe(now.toISOString());
  });

  it("should take the least live data it read at its oldest time", async () => {
    const older = new Date(now.getTime() - 20 * 60_000);
    const newer = new Date(now.getTime() - 15 * 60_000);
    const provider = relabelling(market(), {
      ACME: { freshness: "delayed", asOf: older },
      STRK: { freshness: "delayed", asOf: newer },
    });

    const run = await scan(filter(101), provider);

    expect(run.freshness).toBe("delayed");
    expect(run.quotedAt).toBe(older.toISOString());
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    "should count the quote (%s) and the chain (%s) each on its own when only one is not live",
    async (quote, chain) => {
      const at = new Date(now.getTime() - 15 * 60_000);
      const provider = relabelling(market(), { GLBX: { freshness: "delayed", asOf: at } }, quote, chain);

      const run = await scan(filter(quote ? 102 : 103), provider);

      expect(run.freshness).toBe("delayed");
      expect(run.quotedAt).toBe(at.toISOString());
    },
  );

  it("should say no freshness when it read nothing", async () => {
    const run = await scan(filter(100), noUniverse(market()));

    expect(run.freshness).toBeNull();
    expect(run.quotedAt).toBeNull();
  });

  // FR-4: a rate limit is retried, then stops the run, which is stored partial with what it found before.
  it("should end partial with its reason and keep its candidates when the rate limit outlasts the retries", async () => {
    const limited = rateLimited(market(), "STRK");

    const run = await scan(filter(999_000), limited);

    expect(run.status).toBe("partial");
    expect(run.tickersRead).toBe(3);
    expect(run.universeSize).toBe(8);
    expect(run.stopReason).toBe("The provider's rate limit stopped the scan after 3 of 8 tickers.");
    expect(run.candidates.length).toBeGreaterThan(0);
    for (const candidate of run.candidates) {
      expect(["ACME", "GLBX", "INIT"]).toContain(candidate.underlying);
    }
    expect(limited.refusals).toBe(3);
  });

  // FR-4, D-5: the next run with the same filter begins where a cut-short run stopped and wraps round to the top.
  it("should begin where the last run with the same filter stopped and wrap round to the top", async () => {
    const first = await scan(filter(777_000), rateLimited(market(), "STRK"));
    const recorded = recording(market());
    const second = await scan(filter(777_000), recorded);

    expect(first.status).toBe("partial");
    expect(first.startTicker).toBeNull();
    expect(await nextTicker(first.id)).toBe("STRK");
    expect(await nextTicker(second.id)).toBeNull();
    expect(second.status).toBe("complete");
    expect(second.startTicker).toBe("STRK");
    expect(second.tickersRead).toBe(8);
    expect(recorded.quoted).toEqual(["STRK", "TYRL", "UMBR", "WAYN", "WHLX", "ACME", "GLBX", "INIT"]);
  });

  // FR-4 (the maintainer's ruling of 2026-12-01): one list for a pass a rate limit split over several runs.
  it("should list the runs it resumed from when a rate limit split the pass over several runs", async () => {
    const document = filter(888_000);
    const first = await scan(document, rateLimited(market(), "STRK"));
    const second = await scan(document, rateLimited(market(), "ACME"));

    const view = await merged(second.id);

    expect(view.id).toBe(second.id);
    expect(view.slices.map((s) => [s.runId, s.startTicker, s.nextTicker])).toEqual([
      [second.id, "STRK", "ACME"],
      [first.id, null, "STRK"],
    ]);
    expect(view.slices.map((s) => s.tickersRead)).toEqual([5, 3]);
    expect(view.candidates.map((c) => c.underlying).sort()).toEqual(
      [...first.candidates, ...second.candidates].map((c) => c.underlying).sort(),
    );
    for (const candidate of view.candidates) {
      expect(candidate.runId).toBe(candidate.underlying < "STRK" ? first.id : second.id);
    }
    const returns = view.candidates.map((c) => c.projectedAnnualizedReturn);
    expect(returns).toEqual([...returns].sort((a, b) => b - a));
  });

  // FR-17: a merged list is badged by the least live data any of its runs read, at the oldest time read at it.
  it("should take the least live data of every run at its oldest time", async () => {
    const document = filter(888_500.5);
    const at = new Date(now.getTime() - 25 * 60_000);
    const first = await scan(
      document,
      relabelling(rateLimited(market(), "STRK"), { ACME: { freshness: "delayed", asOf: at } }, true, false),
    );
    const second = await scan(document, relabelling(rateLimited(market(), "ACME"), {}));

    const view = await merged(second.id);

    expect(first.freshness).toBe("delayed");
    expect(second.freshness).toBe("live");
    expect(view.slices).toHaveLength(2);
    expect(view.freshness).toBe("delayed");
    expect(view.quotedAt).toBe(at.toISOString());
  });

  it("should take the least live data when it is in the newer run", async () => {
    const document = filter(888_550);
    const at = new Date(now.getTime() - 25 * 60_000);
    const first = await scan(document, relabelling(rateLimited(market(), "STRK"), {}));
    const second = await scan(
      document,
      relabelling(rateLimited(market(), "ACME"), { STRK: { freshness: "delayed", asOf: at } }, true, false),
    );

    const view = await merged(second.id);

    expect(first.freshness).toBe("live");
    expect(second.freshness).toBe("delayed");
    expect(view.slices).toHaveLength(2);
    expect(view.freshness).toBe("delayed");
    expect(view.quotedAt).toBe(at.toISOString());
  });

  it("should still list the run it resumed from when the ticker it stopped at has left the list", async () => {
    const document = filter(888_050);
    const first = await scan(document, rateLimited(market(), "STRK"));
    const second = await scan(document, rateLimited(shortList(market(), "STRK"), "ACME"));

    const view = await merged(second.id);

    expect(view.slices.map((s) => [s.runId, s.startTicker, s.nextTicker])).toEqual([
      [second.id, "STRK", "ACME"],
      [first.id, null, "STRK"],
    ]);
    expect(view.candidates.some((c) => c.runId === first.id && c.underlying === "GLBX")).toBe(true);
    expect(view.candidates.some((c) => c.underlying === "STRK")).toBe(false);
  });

  it("should show the run alone when it went through its whole list", async () => {
    const document = filter(888_100);
    await scan(document, rateLimited(market(), "STRK"));
    const second = await scan(document);

    const view = await merged(second.id);

    expect(view.slices.map((s) => s.runId)).toEqual([second.id]);
    expect(view.candidates.every((c) => c.runId === second.id)).toBe(true);
  });

  it("should leave out an earlier run's ticker when a newer run read it again and did not list it", async () => {
    const document = filter(888_200);
    const first = await scan(document, rateLimited(market(), "STRK"));
    const second = await scan(document, rateLimited(noPuts(market(), "GLBX"), "INIT"));

    const view = await merged(second.id);

    expect(first.candidates.some((c) => c.underlying === "GLBX")).toBe(true);
    expect(view.slices).toHaveLength(2);
    expect(view.candidates.some((c) => c.underlying === "GLBX")).toBe(false);
    expect(view.candidates.some((c) => c.underlying === "ACME" && c.runId === second.id)).toBe(true);
  });

  it("should stop going back when the runs added have come round to where the newest stopped", async () => {
    const document = filter(888_400);
    const first = await scan(document, rateLimited(market(), "STRK"));
    const second = await scan(document, rateLimited(market(), "GLBX"));
    const third = await scan(document, rateLimited(market(), "TYRL"));

    const view = await merged(third.id);

    expect(view.slices.map((s) => s.runId)).toEqual([third.id, second.id]);
    expect(view.candidates.some((c) => c.runId === first.id)).toBe(false);
  });

  it("should show the run alone when the run before it used another filter", async () => {
    await scan(filter(888_300), rateLimited(market(), "STRK"));
    const other = await scan(filter(888_301), rateLimited(market(), "STRK"));

    const view = await merged(other.id);

    expect(view.slices).toHaveLength(1);
    expect(view.slices[0]?.startTicker).toBeNull();
  });

  // The filter is the same document by value: 888500 and 888500.00 are one filter, as .NET record equality has it.
  it("should be the merged list when the newest run resumed from another", async () => {
    const first = await scan(filter(888_500), rateLimited(market(), "STRK"));
    const second = await scan(
      new ScanFilter({ version: 1, cash: Decimal.fromJson("888500.00") }),
      rateLimited(market(), "ACME"),
    );

    expect((await store().runById(String(second.id)))?.filterJson).toBe('{"cash": 888500.00, "version": 1}');
    const latest = (await service().latest()) as View;

    expect(latest.id).toBe(second.id);
    expect(latest.slices.map((s) => s.runId)).toEqual([second.id, first.id]);
    expect(latest.candidates.some((c) => c.runId === first.id)).toBe(true);
    expect(latest.candidates.some((c) => c.runId === second.id)).toBe(true);
  });

  // Two runs can overlap: the run stored just before the newest did not lead into it unless it stopped where the
  // newest began with the same filter.
  it("should show the run alone when the run before it stopped somewhere else", async () => {
    const document = filter(888_600);
    await scan(document, rateLimited(market(), "STRK"));
    const overlapping = await service().start(document, ScanTrigger.onDemand);
    const newest = await service().start(document, ScanTrigger.onDemand);

    await service(rateLimited(market(), "ACME")).run(newest.id, new AbortController().signal);
    await service(rateLimited(market(), "TYRL")).run(overlapping.id, new AbortController().signal);

    const view = await merged(Number(newest.id));

    expect(view.slices).toHaveLength(1);
    expect(view.slices[0]?.startTicker).toBe("STRK");
    expect(view.candidates.every((c) => c.runId === Number(newest.id))).toBe(true);
  });

  it("should show the run alone when the run before it stopped where it began with another filter", async () => {
    const document = filter(888_700);
    await scan(document, rateLimited(market(), "STRK"));
    const overlapping = await service().start(filter(888_701), ScanTrigger.onDemand);
    const newest = await service().start(document, ScanTrigger.onDemand);

    await service(rateLimited(market(), "ACME")).run(newest.id, new AbortController().signal);
    await service(rateLimited(market(), "STRK")).run(overlapping.id, new AbortController().signal);

    const view = await merged(Number(newest.id));

    expect(view.slices).toHaveLength(1);
    expect(view.slices[0]?.startTicker).toBe("STRK");
    expect(view.candidates.every((c) => c.runId === Number(newest.id))).toBe(true);
  });

  it("should begin at the top when the run cut short used another filter", async () => {
    await scan(filter(555_000), rateLimited(market(), "STRK"));
    const recorded = recording(market());

    const run = await scan(filter(555_001), recorded);

    expect(run.startTicker).toBeNull();
    expect(recorded.quoted).toEqual(["ACME", "GLBX", "INIT", "STRK", "TYRL", "UMBR", "WAYN", "WHLX"]);
  });

  // FR-4: a run the API stopped mid-way leaves where it was, and the next run with its filter begins there.
  it("should begin where an interrupted run stopped when the API starts again", async () => {
    const interrupted = await service().start(filter(666_000), ScanTrigger.scheduled);
    await store().updateRun({ ...interrupted, universeSize: 8, tickersRead: 2, nextTicker: "INIT" });
    await service().failInterrupted();

    const next = await scan(filter(666_000));

    expect(next.startTicker).toBe("INIT");
    expect(next.status).toBe("complete");
  });

  it("should skip the ticker and end partial when the provider will not serve one", async () => {
    const run = await scan(filter(1_000_000), refusing(market(), "INIT", MarketDataErrorKind.notEntitled));

    expect(run.status).toBe("partial");
    expect(run.tickersRead).toBe(7);
    expect(run.stopReason).toBe("The provider would not serve 1 of 8 tickers.");
    expect(run.candidates.some((c) => c.underlying === "INIT")).toBe(false);
  });

  it("should move the resume point past a skipped ticker when the rate limit stops the run on the next one", async () => {
    const provider = refusing(rateLimited(market(), "STRK"), "INIT", MarketDataErrorKind.notEntitled);

    const run = await scan(filter(333_000.5), provider);

    expect(run.status).toBe("partial");
    expect(run.tickersRead).toBe(2);
    expect(await nextTicker(run.id)).toBe("STRK");
  });

  it("should fail when the universe cannot be read", async () => {
    const run = await scan(filter(1_000_000), noUniverse(market()));

    expect(run.status).toBe("failed");
    expect(run.universeSize).toBe(0);
    expect(run.stopReason).toBe("The provider could not be reached before the list of optionable tickers was read.");
  });

  it("should end a run left running when the API starts", async () => {
    const run = await service().start(filter(5_000), ScanTrigger.scheduled);

    expect(await service().failInterrupted()).toBeGreaterThanOrEqual(1);

    const stored = await store().runById(run.id);
    expect(stored?.status).toBe("Failed");
    expect(stored?.stopReason).toBe("The API stopped during the scan, after 0 of 0 tickers.");
    expect(stored?.completedAt).toEqual(now);
  });

  it("should keep a run partial with its candidates when it had read a ticker", async () => {
    const run = await service().start(filter(5_000), ScanTrigger.scheduled);
    await store().updateRun({ ...run, universeSize: 10, tickersRead: 3 });
    await store().insertCandidate(run.id, {
      underlying: "SYNA",
      underlyingPrice: "40",
      strike: "38",
      expiry: "2026-12-18",
      dte: 0,
      delta: null,
      premiumPerShare: "0",
      spreadPercent: "0",
      openInterest: null,
      collateral: "3800",
      projectedAnnualizedReturn: "0",
      freshness: "Simulated",
      quotedAt: now,
      closesJson: "[]",
      liquidityJson: "[]",
    });

    expect(await service().failInterrupted()).toBeGreaterThanOrEqual(1);

    const stored = await store().load(run.id);
    expect(stored?.run.status).toBe("Partial");
    expect(stored?.run.stopReason).toBe("The API stopped during the scan, after 3 of 10 tickers.");
    expect(stored?.run.completedAt).toEqual(now);
    expect(stored?.candidates.map((c) => c.underlying)).toEqual(["SYNA"]);
  });

  // FR-5: the run and each candidate round-trip with the inputs they were shown with, and a value the vendor did
  // not give stays null (FR-17).
  it("should read back the stored filter, rule set and every input of a candidate when a run is stored", async () => {
    const document = new ScanFilter({ version: 1, cash: 250_000, minSharePrice: 10 });
    const run = await scan(document);

    const stored = await store().load(String(run.id));
    expect(stored?.run.filterJson).toBe('{"cash": 250000, "version": 1, "minSharePrice": 10}');
    expect(stored?.run.cashBudget).toBe("250000.000000");
    expect(stored?.run.trigger).toBe("OnDemand");
    const view = run as Record<string, unknown>;
    expect(view["filter"]).toEqual({
      version: 1,
      cash: 250000,
      minSharePrice: 10,
      maxSharePrice: null,
      ruleSetId: null,
      entry: null,
    });
    expect(view["trigger"]).toBe("onDemand");
    const candidate = run.candidates[0] as unknown as Record<string, unknown>;
    expect(Object.keys(candidate)).toEqual([
      "id",
      "runId",
      "underlying",
      "underlyingPrice",
      "strike",
      "expiry",
      "dte",
      "delta",
      "premiumPerShare",
      "collateral",
      "projectedAnnualizedReturn",
      "openInterest",
      "spreadPercent",
      "freshness",
      "quotedAt",
      "closes",
      "liquidity",
    ]);
  });
  // NFR-3: a rate limit is waited out, 5 s then 10 s unless the vendor says, never above the longest wait.
  it.each([
    [{}, undefined, [5_000, 10_000], 321_001],
    [{ maxBackoffMs: 7_000 }, undefined, [5_000, 7_000], 321_002],
    [{}, 2_500, [2_500, 2_500], 321_003],
    [{ maxBackoffMs: 1_000 }, 2_500, [1_000, 1_000], 321_004],
  ])("should wait between tries as configured (%o, Retry-After %s)", async (options, retryAfterMs, expected, cash) => {
    const waits: number[] = [];
    const provider: MarketDataProvider = {
      ...forward(market()),
      getLatestStockQuote: (ticker, signal) =>
        ticker.value === "STRK"
          ? Promise.reject(new MarketDataError(MarketDataErrorKind.rateLimited, "Synthetic refusal.", retryAfterMs))
          : market().getLatestStockQuote(ticker, signal),
    };
    const scans = new ScanService(store(), provider, clock, options, undefined, (ms) => {
      waits.push(ms);
      return Promise.resolve();
    });
    const run = await scans.start(filter(cash), ScanTrigger.onDemand);

    const ended = await scans.run(run.id, new AbortController().signal);

    expect(waits).toEqual(expected);
    expect(ended.status).toBe("Partial");
  });

  it("Run should read cached closes without the provider, and still quote live", async () => {
    const today = "2026-12-01";
    const document = filter(1_234_000);
    const first = recordingMarket(now);
    expect((await cachedScan(document, first)).status).toBe("complete");
    // The first scan fills the cache through yesterday, and reads today alone from the provider.
    expect(callsOf(first, "bars").some((call) => call.endsWith(" 2026-11-30"))).toBe(true);

    const second = recordingMarket(now);
    expect((await cachedScan(document, second)).status).toBe("complete");

    const todayOnly = (call: string): boolean => call.endsWith(`${today} ${today}`);
    expect(callsOf(second, "bars").length).toBeGreaterThan(0);
    expect(callsOf(second, "bars").every(todayOnly)).toBe(true);
    expect(callsOf(second, "option").length).toBeGreaterThan(0);
    expect(callsOf(second, "option").every(todayOnly)).toBe(true);
    expect(callsOf(second, "quote").length).toBeGreaterThan(0);
    expect(callsOf(second, "chain").length).toBeGreaterThan(0);
  });

  it("Run should store the same closes and liquidity through the cache as from the provider", async () => {
    const document = filter(1_234_001);
    await cachedScan(document, recordingMarket(now));
    const cached = await cachedScan(document, recordingMarket(now));
    const direct = await scan(filter(1_234_002), recordingMarket(now));

    const series = (run: View): unknown[] =>
      [...run.candidates]
        .sort((left, right) => left.underlying.localeCompare(right.underlying))
        .map((candidate) => [candidate.underlying, candidate.closes, candidate.liquidity]);
    expect(cached.candidates.length).toBeGreaterThan(0);
    expect(cached.candidates.length).toBe(direct.candidates.length);
    expect(series(cached)).toEqual(series(direct));
    // Today's close is the provider's, read live: the cache stops at yesterday.
    expect(cached.candidates.every((candidate) => candidate.closes.at(-1)?.date === "2026-12-01")).toBe(true);
    expect(cached.candidates.every((candidate) => candidate.closes.length === 90)).toBe(true);
  });
});
