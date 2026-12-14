import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../../options-wheel-dashboard-api/src/app.js";
import { loadConfig } from "../../options-wheel-dashboard-api/src/config.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { LegKind } from "../../options-wheel-dashboard-api/src/ledger/leg-kind.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import {
  type DailyBar,
  type Freshness,
  MarketDataError,
  MarketDataErrorKind,
  type MarketDataProvider,
  type OptionBar,
  OptionRight,
  Provenance,
} from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { annualizedReturnValue } from "../../options-wheel-dashboard-api/src/rules/wheel-math.js";
import { ScanStore } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import {
  cutoffsOf,
  HistoryService,
  type HistoryView,
  readDays,
} from "../../options-wheel-dashboard-api/src/history/history-service.js";
import { followPut, PathFreshness } from "../../options-wheel-dashboard-api/src/history/put-follow-up.js";
import {
  MAX_READS,
  PutPathReader,
  SETTLE_DAYS,
} from "../../options-wheel-dashboard-api/src/history/put-path-reader.js";
import { BacktestDataSettings } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { testApiKey } from "../../options-wheel-dashboard-api/src/test/credentials.js";
import { clearTicker, loaderOver } from "./support/backtest-cache-rows.js";
import { callsOf, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md FR-12, FR-17, NFR-3;
// Ports wheel `HistoryServiceTests` and `HistoryRoutesTests` (integration), and
// `BacktestCacheRetentionTests.ReadDue_ShouldNotCallTheProvider_WhenThePathWasCached`: the put-path reader,
// alone and through the backtest data cache, and the History measures against a throwaway migrated Postgres 17 and the
// synthetic market at a fixed clock, emptied before each test. Beyond the port, tests of the reader's expiry bound, date
// filter, per-range bars and per-put cancel, and of the range's exact edges, guard rules the wheel's suite leaves open.

// Wednesday 2026-07-01, 11:30 in New York: two put expiries of May have settled, one of late June has not.
const clock = new Date("2026-07-01T15:30:00.000Z");
const quoted = new Date("2026-04-01T15:00:00.000Z");
const mayExpiry = DateOnly.of(2026, 5, 15);
const juneExpiry = DateOnly.of(2026, 6, 26);
const day = 86_400_000;
const signal = new AbortController().signal;

const market = (at: Date = clock): MarketDataProvider => new SyntheticMarketDataProvider({}, { utcNow: () => at });

async function strikeBelow(ticker: string): Promise<number> {
  const date = DateOnly.of(2026, 4, 1);
  const bars = await market().getDailyBars(Ticker.parse(ticker), date, date, signal);
  return Math.round((bars[0]?.close ?? 0) * 0.95);
}

// The synthetic market for one ticker only, so a pass of the reader leaves every other put unread; for that ticker it
// can fail every call, or answer with no bars.
function onlyMarket(
  ticker: string,
  inner: MarketDataProvider,
  mode: "read" | "fail" | "empty" = "read",
): MarketDataProvider {
  const mine = (underlying: string): boolean => {
    if (underlying !== ticker) {
      throw new MarketDataError(MarketDataErrorKind.unavailable, "Unavailable: another test's ticker.");
    }
    if (mode === "fail") {
      throw new MarketDataError(MarketDataErrorKind.unavailable, "Unavailable: synthetic failure.");
    }
    return mode === "empty";
  };
  return {
    getOptionableAssets: (s) => inner.getOptionableAssets(s),
    getLatestStockQuote: (t, s) => inner.getLatestStockQuote(t, s),
    getDailyBars: async (t, first, last, s) => (mine(t.value) ? [] : inner.getDailyBars(t, first, last, s)),
    getOptionChain: (t, e, s) => inner.getOptionChain(t, e, s),
    getOptionContracts: (t, first, last, s) => inner.getOptionContracts(t, first, last, s),
    getOptionBars: async (c, first, last, s) => (mine(c.root) ? [] : inner.getOptionBars(c, first, last, s)),
    getCorporateActions: (t, first, last, s) => inner.getCorporateActions(t, first, last, s),
  };
}

// Another market's bars with their freshness set: the underlying's to `stock`, the put's own to `option`.
function restamped(inner: MarketDataProvider, stock: Freshness, option: Freshness): MarketDataProvider {
  const stamp = <T extends DailyBar | OptionBar>(bars: readonly T[], freshness: Freshness): T[] =>
    bars.map((bar) => ({
      ...bar,
      provenance: new Provenance(bar.provenance.source, freshness, bar.provenance.asOf),
    }));
  return {
    ...onlyMarket("", inner),
    getOptionableAssets: (s) => inner.getOptionableAssets(s),
    getDailyBars: async (t, first, last, s) => stamp(await inner.getDailyBars(t, first, last, s), stock),
    getOptionBars: async (c, first, last, s) => stamp(await inner.getOptionBars(c, first, last, s), option),
  };
}

// The synthetic market for one ticker, answering a week more of the underlying's bars on each side than asked, as a
// provider may; the reader keeps only the days in the put's range.
function widened(ticker: string, inner: MarketDataProvider): MarketDataProvider {
  const only = onlyMarket(ticker, inner);
  return {
    ...only,
    getDailyBars: (t, first, last, s) => only.getDailyBars(t, first.addDays(-7), last.addDays(7), s),
  };
}

// The synthetic market for one ticker that cancels `controller` once it has answered a put's own bars, and reads
// with its own signal, so only the reader's check between puts can stop the pass.
function cancellingAfterOnePut(
  ticker: string,
  inner: MarketDataProvider,
  controller: AbortController,
): MarketDataProvider {
  const only = onlyMarket(ticker, inner);
  const own = new AbortController().signal;
  return {
    ...only,
    getDailyBars: (t, first, last) => only.getDailyBars(t, first, last, own),
    getOptionBars: async (c, first, last) => {
      const bars = await only.getOptionBars(c, first, last, own);
      controller.abort();
      return bars;
    },
  };
}

describe("History on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  interface Candidate {
    readonly underlying: string;
    readonly strike: number;
    readonly expiry: DateOnly;
    readonly quotedAt: Date;
  }

  const candidate = (underlying: string, strike: number, expiry: DateOnly, quotedAt: Date = quoted): Candidate => ({
    underlying,
    strike,
    expiry,
    quotedAt,
  });

  // One run under the default rule set; returns the rule set's id and each candidate's id, in order.
  async function saveRun(...candidates: Candidate[]): Promise<{ ruleSetId: string; ids: string[] }> {
    const scans = ScanStore.over(store());
    const rule = await scans.insertDefaultRule(new Date(quoted.getTime() - 120_000));
    const run = await scans.insertRun({
      startedAt: new Date(quoted.getTime() - 120_000),
      completedAt: quoted,
      status: "Complete",
      trigger: "OnDemand",
      cashBudget: "100000",
      filterJson: '{"version":1,"cash":100000}',
      savedRuleSetId: rule.id,
      universeSize: 0,
      tickersRead: 0,
      stopReason: null,
      startTicker: null,
      nextTicker: null,
      freshness: null,
      quotedAt: null,
    });
    const ids: string[] = [];
    for (const item of candidates) {
      const quotedDay = DateOnly.parse(item.quotedAt.toISOString().slice(0, 10));
      ids.push(
        await scans.insertCandidate(run.id, {
          underlying: item.underlying,
          underlyingPrice: Decimal.from(item.strike).divide(Decimal.from(0.95)).toNumber().toFixed(6),
          strike: String(item.strike),
          expiry: item.expiry.toString(),
          dte: item.expiry.dayNumber - quotedDay.dayNumber,
          delta: "-0.22",
          premiumPerShare: "1",
          spreadPercent: "5",
          openInterest: 800,
          collateral: String(item.strike * 100),
          projectedAnnualizedReturn: "0.2",
          freshness: "Simulated",
          quotedAt: item.quotedAt,
          closesJson: "[]",
          liquidityJson: "[]",
        }),
      );
    }
    return { ruleSetId: rule.id, ids };
  }

  async function saveClosedCycle(
    ruleSetId: string,
    scanCandidateId: string,
    linked: Candidate,
    closed: Date,
    voidedAt: Date | null = null,
  ): Promise<string> {
    const opened = new Date(closed.getTime() - 28 * day);
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "WheelCycle" (
        "Underlying", "OpenedAt", "ClosedAt", "SavedRuleSetId", "ScanCandidateId", "VoidedAt", "VoidReason"
      ) VALUES (
        ${linked.underlying}, ${opened}, ${closed}, ${ruleSetId}, ${scanCandidateId}, ${voidedAt},
        ${voidedAt === null ? null : "Entered twice (synthetic)"}
      ) RETURNING "Id"
    `.execute(store().db);
    const cycleId = inserted.rows[0]?.Id ?? "";
    const leg = {
      id: "",
      right: OptionRight.put,
      strike: String(linked.strike),
      expiry: linked.expiry.toString(),
      contracts: 1,
      fees: "1",
      underlying: linked.underlying,
      replacesLegId: null,
      voidedAt: null,
      voidReason: null,
      revisions: [],
    };
    await store().insertLeg(cycleId, {
      ...leg,
      kind: LegKind.sellCashSecuredPut,
      premiumPerShare: "1",
      buyBackPerShare: "0",
      filledAt: opened,
    });
    await store().insertLeg(cycleId, {
      ...leg,
      kind: LegKind.buyToClose,
      premiumPerShare: "0",
      buyBackPerShare: "0.4",
      filledAt: closed,
    });
    return cycleId;
  }

  async function readPaths(provider: MarketDataProvider = market(), at: Date = clock): Promise<void> {
    await new PutPathReader(store(), provider, () => at).readDue(1000, signal);
  }

  interface StoredPath {
    FirstDate: string;
    LastDate: string;
    Freshness: string;
    Reads: number;
    DayCount: number;
    DaysJson: unknown;
    ReadAt: Date;
    Expiry: string;
  }

  async function paths(ticker: string, strike: number): Promise<StoredPath[]> {
    const rows = await sql<StoredPath>`
      SELECT "FirstDate"::text AS "FirstDate", "LastDate"::text AS "LastDate", "Freshness", "Reads", "DayCount",
             "DaysJson", "ReadAt", "Expiry"::text AS "Expiry"
      FROM "PutPath" WHERE "Underlying" = ${ticker} AND "Strike" = ${strike}
      ORDER BY "Expiry"
    `.execute(store().db);
    return rows.rows;
  }

  async function path(ticker: string, strike: number): Promise<StoredPath | undefined> {
    return (await paths(ticker, strike)).find((row) => row.Expiry === mayExpiry.toString());
  }

  async function measure(ticker: string | null, from = DateOnly.of(2026, 3, 1), to = DateOnly.of(2026, 4, 30)) {
    return new HistoryService(store(), () => clock).measure({ ticker, from, to }, 10);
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

  beforeEach(async () => {
    await sql`TRUNCATE "WheelCycle", "ScanCandidate", "ScanRun", "PutPath", "SavedRuleSet" CASCADE`.execute(store().db);
  });

  afterAll(async () => {
    await cycles?.close();
    await closeDatabase?.();
  });

  it("stores the expired put's path once and leaves the one not yet settled", async () => {
    const strike = await strikeBelow("GLBX");
    await saveRun(
      candidate("GLBX", strike, mayExpiry),
      candidate("GLBX", strike, mayExpiry, new Date(quoted.getTime() + day)),
      candidate("GLBX", strike, juneExpiry),
    );

    await readPaths();
    await readPaths();

    const stored = await paths("GLBX", strike);
    expect(stored).toHaveLength(1);
    const only = stored[0];
    expect(only?.Expiry).toBe("2026-05-15");
    expect(only?.FirstDate).toBe("2026-04-01");
    expect(only?.LastDate).toBe(mayExpiry.addDays(SETTLE_DAYS).toString());
    expect(only?.Freshness).toBe("Simulated");
    const days = readDays(only?.DaysJson);
    expect(days[0]?.date.toString()).toBe("2026-04-01");
    expect(days.every((item) => item.date.toString() <= (only?.LastDate ?? ""))).toBe(true);
    expect(days.some((item) => item.optionClose !== null)).toBe(true);
    const after = days.filter((item) => item.date.dayNumber > mayExpiry.dayNumber);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((item) => item.optionClose === null)).toBe(true);
  });

  it("follows each put once, as its first scan showed it", async () => {
    const strike = await strikeBelow("INIT");
    const { ruleSetId } = await saveRun(
      candidate("INIT", strike, mayExpiry),
      candidate("INIT", strike, mayExpiry, new Date(quoted.getTime() + 2 * day)),
      candidate("INIT", strike, juneExpiry),
    );
    await readPaths();

    const view = await measure("INIT");

    expect(view.ticker).toBe("INIT");
    expect(view.freshness).toEqual([PathFreshness.simulated]);
    expect(view.picks).toMatchObject({ candidates: 3, puts: 2, notYetFollowed: 1, sampleSize: 1, thin: true });
    expect(view.picks.outcomes.reduce((sum, row) => sum + row.count, 0)).toBe(1);
    expect(view.assignment.sampleSize).toBe(1);
    expect(view.assignment.buckets.map((bucket) => bucket.from)).toEqual([0.2]);
    expect(view.cutoffs.sampleSize).toBe(1);
    expect(view.cutoffs.followingDays).toBe(10);

    // The stored path gives the same answer as following it directly.
    const stored = await path("INIT", strike);
    const rule = await store().ruleById(ruleSetId);
    if (rule === null) {
      throw new Error("the rule set was not stored");
    }
    const direct = followPut(
      {
        underlying: "INIT",
        strike,
        expiry: mayExpiry,
        enteredOn: DateOnly.of(2026, 4, 1),
        deltaAtEntry: -0.22,
        premiumPerShare: 1,
        cutoffs: cutoffsOf(rule),
        days: readDays(stored?.DaysJson),
        freshness: PathFreshness.simulated,
      },
      10,
    );
    expect(view.picks.outcomes.find((row) => row.count === 1)?.outcome).toBe(direct.outcome);
  });

  it("shows a closed linked cycle's projected and realized return and leaves out a void one", async () => {
    const kept = candidate("UMBR", 40, mayExpiry);
    const voided = candidate("UMBR", 41, mayExpiry);
    const { ruleSetId, ids } = await saveRun(kept, voided);
    const closed = new Date("2026-04-29T19:00:00.000Z");
    const cycleId = await saveClosedCycle(ruleSetId, ids[0] ?? "", kept, closed);
    await saveClosedCycle(ruleSetId, ids[1] ?? "", voided, closed, closed);

    const view = await measure("UMBR");

    // Profit: 1.00 × 100 − 1.00, less 0.40 × 100 + 1.00 = 58; on 4,000 of collateral over 28 days.
    expect(view.projectedVsRealized.cycles).toHaveLength(1);
    const row = view.projectedVsRealized.cycles[0];
    expect(row).toMatchObject({
      cycleId: Number(cycleId),
      scanCandidateId: Number(ids[0]),
      projectedAnnualizedReturn: 0.2,
      projectedPremiumPerShare: 1,
      projectedCollateral: 4000,
      projectedDte: 44,
      profit: 58,
      capital: 4000,
      daysHeld: 28,
      closedAt: "2026-04-29T19:00:00.000Z",
    });
    expect(row?.realizedAnnualizedReturn).toBe(
      annualizedReturnValue(Decimal.from(58), Decimal.from(4000), 28)?.toNumber() ?? null,
    );
    expect(view.projectedVsRealized.thin).toBe(true);
    expect(view.tickers).toContain("UMBR");
  });

  // UC-3: a cycle counts in the range its close falls in, on the New York date.
  it("keeps the cycles closed in the range", async () => {
    const before = candidate("CYRG", 40, mayExpiry);
    const inside = candidate("CYRG", 41, mayExpiry);
    const after = candidate("CYRG", 42, mayExpiry);
    const { ruleSetId, ids } = await saveRun(before, inside, after);
    // 23:30 New York on 2026-03-31 and 00:30 on 2026-05-01, each just outside April; 2026-04-15 inside it.
    await saveClosedCycle(ruleSetId, ids[0] ?? "", before, new Date("2026-04-01T03:30:00.000Z"));
    await saveClosedCycle(ruleSetId, ids[1] ?? "", inside, new Date("2026-04-15T19:00:00.000Z"));
    await saveClosedCycle(ruleSetId, ids[2] ?? "", after, new Date("2026-05-01T04:30:00.000Z"));

    const view = await measure("CYRG", DateOnly.of(2026, 4, 1), DateOnly.of(2026, 4, 30));

    expect(view.projectedVsRealized.cycles.map((row) => row.scanCandidateId)).toEqual([Number(ids[1])]);
  });

  // FR-12: a put is followed as its first scan of all showed it, and the range keeps the puts first scanned in it.
  it("keeps the puts first scanned in the range, as their first scan of all showed them", async () => {
    const march = new Date("2026-03-20T15:00:00.000Z");
    const april = new Date("2026-04-02T15:00:00.000Z");
    const may = new Date("2026-05-04T15:00:00.000Z");
    await saveRun(
      candidate("PSRG", 40, mayExpiry, march),
      candidate("PSRG", 40, mayExpiry, april),
      candidate("PSRG", 41, mayExpiry, april),
      candidate("PSRG", 42, DateOnly.of(2026, 6, 19), may),
    );

    // In April: two scans (the 40 again and the 41); only the 41 was first scanned in April.
    const inApril = await measure("PSRG", DateOnly.of(2026, 4, 1), DateOnly.of(2026, 4, 30));
    expect([inApril.picks.candidates, inApril.picks.puts]).toEqual([2, 1]);
    const inMarch = await measure("PSRG", DateOnly.of(2026, 3, 1), DateOnly.of(2026, 3, 31));
    expect([inMarch.picks.candidates, inMarch.picks.puts]).toEqual([1, 1]);
    const inMay = await measure("PSRG", DateOnly.of(2026, 5, 1), DateOnly.of(2026, 5, 31));
    expect([inMay.picks.candidates, inMay.picks.puts]).toEqual([1, 1]);
  });

  // UC-3: the range runs to the end of its last New York date, so a put first scanned that afternoon is in it.
  it("keeps a put first scanned on the last date of the range", async () => {
    await saveRun(
      candidate("LSTD", 40, mayExpiry, new Date("2026-04-30T19:00:00.000Z")),
      candidate("LSTD", 41, mayExpiry, new Date("2026-05-01T14:00:00.000Z")),
    );

    const view = await measure("LSTD", DateOnly.of(2026, 4, 1), DateOnly.of(2026, 4, 30));

    expect([view.picks.candidates, view.picks.puts]).toEqual([1, 1]);
  });

  // UC-3: `from` counts from the first instant of its New York date and `to` up to, not including, the next day's.
  it("keeps what falls on the range's first instant and leaves out what falls on the instant after it", async () => {
    // 2026-04-01 00:00 and 2026-05-01 00:00 in New York (EDT).
    const first = new Date("2026-04-01T04:00:00.000Z");
    const after = new Date("2026-05-01T04:00:00.000Z");
    const atFirst = candidate("EDGE", 40, mayExpiry, first);
    const atAfter = candidate("EDGE", 41, mayExpiry, after);
    const { ruleSetId, ids } = await saveRun(atFirst, atAfter);
    await saveClosedCycle(ruleSetId, ids[0] ?? "", atFirst, first);
    await saveClosedCycle(ruleSetId, ids[1] ?? "", atAfter, after);

    const view = await measure("EDGE", DateOnly.of(2026, 4, 1), DateOnly.of(2026, 4, 30));

    expect(view.projectedVsRealized.cycles.map((row) => row.scanCandidateId)).toEqual([Number(ids[0])]);
    expect([view.picks.candidates, view.picks.puts]).toEqual([1, 1]);
  });

  // FR-17: the freshness shown is that of the paths with days; an empty path read nothing, so it adds no label.
  it("shows no freshness for an empty path", async () => {
    // Two GLBX puts: the first read with days, the second stored empty and marked less live.
    const strike = await strikeBelow("GLBX");
    await saveRun(candidate("GLBX", strike, mayExpiry), candidate("GLBX", strike + 1, mayExpiry));
    await readPaths(onlyMarket("GLBX", market()));
    await sql`
      UPDATE "PutPath" SET "Freshness" = 'Delayed', "DayCount" = 0, "DaysJson" = '[]'::jsonb
      WHERE "Underlying" = 'GLBX' AND "Strike" = ${strike + 1}
    `.execute(store().db);

    const view = await measure("GLBX");

    expect(view.freshness).toEqual([PathFreshness.simulated]);
  });

  // FR-17: a path is as live as the least live of the underlying's bars and the put's own bars.
  it("stores the put's own bars' freshness when they are less live than the underlying's", async () => {
    const strike = await strikeBelow("STRK");
    await saveRun(candidate("STRK", strike, mayExpiry));

    await readPaths(restamped(onlyMarket("STRK", market()), "live", "delayed"));

    const stored = await path("STRK", strike);
    expect(stored?.DayCount).toBeGreaterThan(0);
    expect(stored?.Freshness).toBe("Delayed");
  });

  // NFR-3: one pass reads at most its limit of due puts, earliest first; the rest wait for the next pass.
  it("reads no more than its limit, and the rest on the next pass", async () => {
    const at = new Date("2020-05-01T15:30:00.000Z");
    const quotedAt = new Date("2020-02-10T15:00:00.000Z");
    const expiry = DateOnly.of(2020, 3, 20);
    await saveRun(...[40, 41, 42].map((strike) => candidate("WHLX", strike, expiry, quotedAt)));
    const reader = new PutPathReader(store(), onlyMarket("WHLX", market(at)), () => at);
    const stored = async (): Promise<number[]> => {
      const rows = await sql<{ Strike: string }>`
        SELECT "Strike" FROM "PutPath" WHERE "Underlying" = 'WHLX' ORDER BY "Strike"
      `.execute(store().db);
      return rows.rows.map((row) => Number(row.Strike));
    };

    expect(await reader.readDue(2, signal)).toEqual({ read: 2, waiting: 1 });
    expect(await stored()).toEqual([40, 41]);
    expect(await reader.readDue(2, signal)).toEqual({ read: 1, waiting: 0 });
    expect(await stored()).toEqual([40, 41, 42]);
  });

  // The count the job logs: a put stops waiting once its last empty read is stored.
  it("stops counting a put as waiting after its last empty read", async () => {
    const at = Date.parse("2019-05-01T15:30:00.000Z");
    await saveRun(candidate("RDGU", 40, DateOnly.of(2019, 3, 15), new Date("2019-02-11T15:00:00.000Z")));
    const pass = (days: number) =>
      new PutPathReader(store(), onlyMarket("RDGU", market(), "empty"), () => new Date(at + days * day)).readDue(
        10,
        signal,
      );

    expect(await pass(0)).toEqual({ read: 0, waiting: 1 });
    expect(await pass(1)).toEqual({ read: 0, waiting: 1 });
    expect(await pass(2)).toEqual({ read: 0, waiting: 0 });
    expect(await pass(3)).toEqual({ read: 0, waiting: 0 });
  });

  // NFR-3: a put the provider cannot read now is skipped, logged by kind, and read on the next pass.
  it("skips a put the provider cannot read and reads it on the next pass", async () => {
    const strike = await strikeBelow("TYRL");
    await saveRun(candidate("TYRL", strike, mayExpiry));

    await readPaths(onlyMarket("TYRL", market(), "fail"));
    expect(await path("TYRL", strike)).toBeUndefined();

    await readPaths(onlyMarket("TYRL", market()));
    const stored = await path("TYRL", strike);
    expect(stored?.Reads).toBe(1);
    expect(stored?.DayCount).toBeGreaterThan(0);
    expect(stored?.DayCount).toBe(readDays(stored?.DaysJson).length);
  });

  // FR-12, T-10: a read with no bars is kept empty and read again a day later, up to MAX_READS reads, then left.
  it("reads an empty path again a day later, up to its last read", async () => {
    const strike = await strikeBelow("WAYN");
    await saveRun(candidate("RDEM", 40, mayExpiry), candidate("WAYN", strike, mayExpiry));
    const empty = onlyMarket("RDEM", market(), "empty");
    const later = (ms: number) => new Date(clock.getTime() + ms);

    await readPaths(empty, clock);
    await readPaths(empty, later(23 * 3_600_000));
    expect((await path("RDEM", 40))?.Reads).toBe(1);
    await readPaths(empty, later(day));
    await readPaths(empty, later(2 * day));
    await readPaths(empty, later(3 * day));
    const left = await path("RDEM", 40);
    expect(left?.Reads).toBe(MAX_READS);
    expect(left?.DayCount).toBe(0);
    expect(left?.DaysJson).toEqual([]);

    // One empty read, then the provider has the bars: the path is filled in place.
    await readPaths(onlyMarket("WAYN", market(), "empty"), clock);
    await readPaths(onlyMarket("WAYN", market()), later(day));
    const filled = await path("WAYN", strike);
    expect(filled?.Reads).toBe(2);
    expect(filled?.DayCount).toBeGreaterThan(0);
    expect(filled?.ReadAt.toISOString()).toBe(later(day).toISOString());

    // A path with days is never read again.
    await readPaths(onlyMarket("WAYN", market()), later(3 * day));
    expect((await path("WAYN", strike))?.Reads).toBe(2);
  });

  // FR-12: a put is due once its expiry is more than SETTLE_DAYS calendar days past, not on the day it is.
  it("reads a put once its expiry is more than the settle days past, and not on the day it is", async () => {
    const strike = await strikeBelow("GLBX");
    const onTheDay = DateOnly.of(2026, 7, 1).addDays(-SETTLE_DAYS);
    const dayBefore = onTheDay.addDays(-3);
    await saveRun(candidate("GLBX", strike, onTheDay), candidate("GLBX", strike, dayBefore));

    await readPaths(onlyMarket("GLBX", market()));

    expect((await paths("GLBX", strike)).map((row) => row.Expiry)).toEqual([dayBefore.toString()]);
  });

  // FR-12: a path holds the days from the first scan to SETTLE_DAYS past expiry, whatever range the provider answers.
  it("keeps only the days in the put's range when the provider answers more", async () => {
    const strike = await strikeBelow("STRK");
    await saveRun(candidate("STRK", strike, mayExpiry));

    await readPaths(widened("STRK", market()));

    const stored = await path("STRK", strike);
    const days = readDays(stored?.DaysJson);
    expect(days.length).toBeGreaterThan(0);
    expect(days[0]?.date.toString()).toBe("2026-04-01");
    expect(days.every((item) => item.date.toString() >= "2026-04-01")).toBe(true);
    expect(days.every((item) => item.date.toString() <= (stored?.LastDate ?? ""))).toBe(true);
    expect(stored?.DayCount).toBe(days.length);
  });

  // The underlying's bars are shared within a pass only between puts with the same range.
  it("reads the underlying's bars again for a put of the same ticker with another range", async () => {
    const strike = await strikeBelow("INIT");
    const aprilExpiry = DateOnly.of(2026, 4, 17);
    await saveRun(
      candidate("INIT", strike, aprilExpiry, new Date("2026-03-02T15:00:00.000Z")),
      candidate("INIT", strike, mayExpiry),
    );

    await readPaths(onlyMarket("INIT", market()));

    const may = await path("INIT", strike);
    const days = readDays(may?.DaysJson);
    expect(may?.FirstDate).toBe("2026-04-01");
    expect(days[0]?.date.toString()).toBe("2026-04-01");
    expect(days.some((item) => item.date.dayNumber > mayExpiry.dayNumber)).toBe(true);
  });

  // NFR-3: a cancelled pass stops before the next put, leaving the puts not yet read for the next pass.
  it("stops before the next put when the pass is cancelled", async () => {
    await saveRun(candidate("CNCL", 40, mayExpiry), candidate("CNCL", 41, mayExpiry));
    const controller = new AbortController();
    const reader = new PutPathReader(store(), cancellingAfterOnePut("CNCL", market(), controller), () => clock);

    await expect(reader.readDue(10, controller.signal)).rejects.toThrow();

    const stored = await sql<{ Strike: string }>`
      SELECT "Strike" FROM "PutPath" WHERE "Underlying" = 'CNCL'
    `.execute(store().db);
    expect(stored.rows.map((row) => Number(row.Strike))).toEqual([40]);
  });

  // through the backtest data cache, a put's bars are read from the provider once and then from the cache.
  it("does not call the provider when the path was cached", async () => {
    await clearTicker(store().db, "WHLX");
    const strike = await strikeBelow("WHLX");
    await saveRun(candidate("WHLX", strike, mayExpiry));
    const feed = new BacktestDataSettings().feed;
    const throughCache = async (provider: ReturnType<typeof recordingMarket>): Promise<void> => {
      const cache = { loader: loaderOver(store(), provider, clock), feed };
      await new PutPathReader(store(), provider, () => clock, undefined, cache).readDue(10, signal);
    };

    const first = recordingMarket(clock);
    await throughCache(first);
    expect(callsOf(first, "bars").length).toBeGreaterThan(0);
    await sql`DELETE FROM "PutPath" WHERE "Underlying" = 'WHLX'`.execute(store().db);

    const second = recordingMarket(clock);
    await throughCache(second);
    expect([...callsOf(second, "bars"), ...callsOf(second, "option")]).toEqual([]);
    expect((await path("WHLX", strike))?.DayCount).toBeGreaterThan(0);
    await clearTicker(store().db, "WHLX");
  });

  describe("GET /api/history", () => {
    async function call(url: string, key: string | null = testApiKey) {
      const app = await buildApp({
        config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
        logger: silentLogger(),
        history: { history: new HistoryService(store(), () => clock), settings: { followingDays: 10 } },
      });
      try {
        const response = await app.inject({
          method: "GET",
          url,
          headers: key === null ? { host: "localhost" } : { host: "localhost", "x-api-key": key },
        });
        return { status: response.statusCode, body: response.body };
      } finally {
        await app.close();
      }
    }

    async function seeded(): Promise<void> {
      const strike = await strikeBelow("GLBX");
      await saveRun(candidate("GLBX", strike, mayExpiry), candidate("INIT", 40, mayExpiry));
      await readPaths(onlyMarket("GLBX", market()));
    }

    it("answers every measure with its sample size and thin flag", async () => {
      await seeded();
      const { status, body } = await call("/api/history");
      expect(status).toBe(200);
      const view = JSON.parse(body) as HistoryView;
      expect(view.measuredAt).toBe("2026-07-01T15:30:00.000Z");
      expect([view.ticker, view.from, view.to]).toEqual([null, null, null]);
      expect(view.thinBelow).toBe(20);
      expect(view.tickers).toEqual(["GLBX", "INIT"]);
      expect(view.picks).toMatchObject({ candidates: 2, puts: 2, notYetFollowed: 1, sampleSize: 1, thin: true });
      for (const measured of [view.projectedVsRealized, view.assignment, view.picks, view.cutoffs]) {
        expect(typeof measured.sampleSize).toBe("number");
        expect(typeof measured.thin).toBe("boolean");
      }
    });

    it("measures one ticker, sent in lower case, over one day", async () => {
      await seeded();
      const { status, body } = await call("/api/history?ticker=glbx&from=2026-04-01&to=2026-04-01");
      expect(status).toBe(200);
      const view = JSON.parse(body) as HistoryView;
      expect([view.ticker, view.from, view.to]).toEqual(["GLBX", "2026-04-01", "2026-04-01"]);
      expect(view.picks).toMatchObject({ candidates: 1, puts: 1 });
    });

    it("refuses the range by name when to is before from", async () => {
      const { status, body } = await call("/api/history?from=2026-04-02&to=2026-04-01");
      expect(status).toBe(400);
      expect((JSON.parse(body) as { errors: unknown }).errors).toEqual({ to: ["The last date is before the first."] });
    });

    it("answers 401 when no key is sent", async () => {
      expect((await call("/api/history", null)).status).toBe(401);
    });
  });
});
