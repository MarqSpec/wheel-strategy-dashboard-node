import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appendAll } from "../../options-wheel-dashboard-api/src/arrays.js";
import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestDataLoader } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import { maxDaysToExpiryLimit } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import { BacktestDataSettings } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import {
  backtestAssumptions,
  roundRatio,
  runBacktest,
  runBacktestYielding,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-engine.js";
import { BacktestInputs } from "../../options-wheel-dashboard-api/src/backtest/backtest-inputs.js";
import {
  type BacktestResult,
  type EquityPoint,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-result.js";
import { BacktestRunStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-run-store.js";
import {
  type BacktestProgress,
  type BacktestRequest,
  type BacktestRunView,
  BacktestStep,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-run-view.js";
import { BacktestService, maxList } from "../../options-wheel-dashboard-api/src/backtest/backtest-service.js";
import { FillModel } from "../../options-wheel-dashboard-api/src/backtest/fill-model.js";
import { type BacktestMarket } from "../../options-wheel-dashboard-api/src/backtest/market-rows.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { type MarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { Cutoffs, EntryRules, RuleSet } from "../../options-wheel-dashboard-api/src/rules/rule-set.js";
import { DataFreshness, RunStatus } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { clearTicker, loadRows, optionRows, sessionRows } from "./support/backtest-cache-rows.js";
import { type RecordingMarket, recordingMarket } from "./support/recording-market.js";

// reference: REQUIREMENTS.md UC-4, FR-13, FR-14, FR-17;
// Ports the .NET version's BacktestServiceTests: the backtest service against a real, migrated Postgres 17 and the
// synthetic market at a fixed clock. A request is checked, stored with every input, loaded, replayed and stored with
// what it came to; the same request gives the same result; a cancelled or failed run keeps no partial result. The
// synthetic market prices only its own universe, so the tests run on a database of their own, away from the loader's
// tests on the same tickers.

const now = new Date("2026-07-01T15:30:00.000Z");
const from = DateOnly.of(2026, 1, 5);
const to = DateOnly.of(2026, 4, 30);
const sorted = ["ACME", "GLBX"];
const settings = new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10") });
const million = Decimal.parse("1000000");
const never = new AbortController().signal;

function market(): RecordingMarket {
  return recordingMarket(now);
}

function request(tickers: string[], changes: Partial<BacktestRequest> = {}): BacktestRequest {
  return {
    tickers,
    from,
    to,
    startingCash: million,
    ruleSetId: null,
    spreadFraction: null,
    commissionPerContract: null,
    ...changes,
  };
}

function day(text: string): DateOnly {
  return DateOnly.parse(text);
}

function sameEquity(left: readonly EquityPoint[], right: readonly EquityPoint[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (point, index) =>
        point.date.dayNumber === right[index]?.date.dayNumber && point.equity.equals(right[index].equity),
    )
  );
}

describe("BacktestService on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  function service(provider: MarketDataProvider = market()): BacktestService {
    const loader = new BacktestDataLoader(BacktestCacheStore.over(store()), provider, () => now);
    return new BacktestService(BacktestRunStore.over(store()), loader, settings, () => now);
  }

  async function view(runId: string): Promise<BacktestRunView> {
    const read = await service().get(runId, null);
    if (read === null) {
      throw new Error(`Run ${runId} is not stored.`);
    }
    return read;
  }

  async function marketOf(
    tickers: readonly string[],
    last: DateOnly,
    maxDaysToExpiry: number,
  ): Promise<BacktestMarket> {
    const loader = new BacktestDataLoader(BacktestCacheStore.over(store()), market(), () => now);
    const read: BacktestMarket = { underlying: [], options: [], dividends: [] };
    for (const ticker of tickers) {
      const history = await loader.read(ticker, from, last, maxDaysToExpiry, settings);
      appendAll(read.underlying as unknown[], history.sessions);
      appendAll(read.options as unknown[], history.optionBars);
      appendAll(read.dividends as unknown[], history.dividends);
    }
    return read;
  }

  /** Saves a rule set under a name of its own, as the .NET tests add a `SavedRuleSet`; returns its id. */
  async function saveRules(name: string, rules: RuleSet): Promise<string> {
    const entry = rules.entry ?? new EntryRules();
    const cutoffs = rules.cutoffs ?? new Cutoffs();
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "SavedRuleSet" (
        "Name", "CreatedAt", "ProfitTakePercent", "RollAtDaysToExpiry", "RollWhenStrikeTested", "StopLossMultiple",
        "MaxDaysToExpiry", "MaxDelta", "MaxSpreadPercent", "MinDaysToExpiry", "MinDelta", "MinOpenInterest"
      ) VALUES (
        ${name}, ${now}, ${cutoffs.profitTakePercent}, ${cutoffs.rollAtDaysToExpiry}, ${cutoffs.rollWhenStrikeTested},
        ${cutoffs.stopLossMultiple}, ${entry.maxDaysToExpiry}, ${entry.maxDelta}, ${entry.maxSpreadPercent},
        ${entry.minDaysToExpiry}, ${entry.minDelta}, ${entry.minOpenInterest}
      ) RETURNING "Id"
    `.execute(store().db);
    return inserted.rows[0]?.Id ?? "";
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

  it("Run should store the cycles, equity and statistics when the run completes", async () => {
    const started = await service().start(request(["glbx", "ACME", "ACME"]));
    const steps: BacktestProgress[] = [];

    const ended = await service().run(started.id, never, (step) => steps.push(step));

    expect(ended.status).toBe(RunStatus.complete);
    expect(steps).toEqual([
      { step: BacktestStep.loading, done: 0, total: 2 },
      { step: BacktestStep.loading, done: 1, total: 2 },
      { step: BacktestStep.simulating, done: 2, total: 2 },
    ]);
    const read = await view(started.id);
    expect(read.summary.status).toBe(RunStatus.complete);
    expect(read.summary.completedAt?.getTime()).toBe(now.getTime());
    expect(read.summary.stopReason).toBeNull();
    expect(read.summary.freshness).toBe(DataFreshness.simulated);
    expect(read.summary.ruleSetName).toBe("Default");
    expect(read.summary.tickers).toEqual(sorted);
    expect(read.summary.from).toEqual(from);
    expect(read.summary.to).toEqual(to);
    expect(read.summary.startingCash.equals(million)).toBe(true);
    expect(read.rules).toEqual(RuleSet.default);
    expect(read.fill.equals(FillModel.default)).toBe(true);
    expect(read.data.equals(settings)).toBe(true);
    expect(read.progress, "a run that has ended has no progress").toBeNull();
    expect(read.assumptions).toEqual(expect.arrayContaining(backtestAssumptions(FillModel.default)));
    expect(read.assumptions).toEqual(
      expect.arrayContaining([...settings.assumptions(RuleSet.default.entry?.maxDaysToExpiry ?? 0)]),
    );

    expect(read.cycles.length).toBeGreaterThan(0);
    for (const cycle of read.cycles) {
      expect(cycle.legs.length).toBeGreaterThan(0);
      expect(sorted).toContain(cycle.underlying);
    }
    const opened = read.cycles.map((cycle) => cycle.openedOn.dayNumber);
    expect(opened).toEqual([...opened].sort((a, b) => a - b));
    expect(read.equity.length).toBeGreaterThan(0);
    const days = read.equity.map((point) => point.date.dayNumber);
    expect(days).toEqual([...days].sort((a, b) => a - b));
    for (const point of read.equity) {
      expect(point.date.dayNumber).toBeGreaterThanOrEqual(from.dayNumber);
      expect(point.date.dayNumber).toBeLessThanOrEqual(to.dayNumber);
    }
    expect(read.dataFrom).toEqual(read.equity[0]?.date);
    expect(read.dataTo).toEqual(read.equity.at(-1)?.date);

    const statistics = read.summary.statistics;
    expect(statistics).not.toBeNull();
    if (statistics === null) {
      return;
    }
    expect(statistics.endingEquity.equals(read.equity.at(-1)?.equity ?? Decimal.from(-1))).toBe(true);
    expect(statistics.totalReturn.equals(roundRatio(statistics.endingEquity.subtract(million).divide(million)))).toBe(
      true,
    );
    expect(statistics.tradingDays).toBe(read.equity.length);
    expect(statistics.cycleCount).toBe(read.cycles.length);
    expect(statistics.closedCycleCount).toBe(read.cycles.filter((cycle) => cycle.closedOn !== null).length);
    expect(statistics.maxDrawdown.isNegative()).toBe(false);
    expect(statistics.maxDrawdown.lessThanOrEqual(Decimal.from(1))).toBe(true);

    const listed = (await service().list(maxList)).find((summary) => summary.id === started.id);
    expect(listed).toEqual(read.summary);
  });

  it("Run should give the same result when the same request runs again from the cache", async () => {
    const first = await service().start(request(["INIT"]));
    await service().run(first.id, never);
    const recorded = market();
    const second = await service().start(request(["INIT"]));

    await service(recorded).run(second.id, never);

    expect(recorded.calls, "the second run reads the history the first one cached").toEqual([]);
    const [one, two] = [await view(first.id), await view(second.id)];
    expect(two.cycles).toEqual(one.cycles);
    expect(sameEquity(two.equity, one.equity)).toBe(true);
    expect(two.summary.statistics).toEqual(one.summary.statistics);
  });

  // A run loads its tickers one by one and then simulates. If a load at another rate, in another process, rewrites a
  // ticker the run has already loaded, the run still simulates on what it loaded, and its result is that of the same
  // run with nothing else running (as in the .NET version).
  it("Run should simulate on what it loaded when a load at another rate rewrites a ticker it has loaded", async () => {
    const clear = async (): Promise<void> => {
      for (const ticker of sorted) {
        await clearTicker(store().db, ticker);
      }
    };
    await clear();
    const started = await service().start(request(sorted));
    const recorded = market();
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    recorded.beforeDailyBars = () => {
      if (!recorded.calls.some((call) => call.startsWith("bars GLBX "))) {
        return Promise.resolve();
      }
      reach();
      return released;
    };

    const run = service(recorded).run(started.id, never);
    await reached;
    const maxDaysToExpiry = RuleSet.default.entry?.maxDaysToExpiry ?? 0;
    await new BacktestDataLoader(BacktestCacheStore.over(store()), market(), () => now).load(
      ["ACME"],
      from,
      to,
      maxDaysToExpiry,
      new BacktestDataSettings({ strikeBandPercent: Decimal.parse("10"), riskFreeRate: Decimal.parse("0.09") }),
      never,
    );
    release();
    expect((await run).status).toBe(RunStatus.complete);

    await clear();
    const straight = await service().start(request(sorted));
    await service().run(straight.id, never);
    const [raced, alone] = [await view(started.id), await view(straight.id)];
    expect(raced.cycles.some((cycle) => cycle.underlying === "ACME")).toBe(true);
    expect(raced.cycles).toEqual(alone.cycles);
    expect(sameEquity(raced.equity, alone.equity)).toBe(true);
    expect(raced.summary.statistics).toEqual(alone.summary.statistics);
  });

  it("Run should replay and store the run's own rules and fill", async () => {
    const rules = new RuleSet({
      entry: new EntryRules({ minDelta: 0.15, maxDelta: 0.35 }),
      // No rolls and a wide stop, so puts reach expiry and some are assigned over an ex-date.
      cutoffs: new Cutoffs({
        profitTakePercent: 70,
        rollAtDaysToExpiry: 0,
        rollWhenStrikeTested: false,
        stopLossMultiple: 4,
      }),
    });
    const fill = new FillModel({ spreadFraction: Decimal.parse("0.4"), commissionPerContract: Decimal.parse("1.25") });
    const ruleSetId = await saveRules(`Own ${randomUUID().replaceAll("-", "")}`, rules);
    const tickers = ["ACME", "GLBX", "INIT", "UMBR", "WAYN", "WHLX"];
    const last = DateOnly.of(2026, 6, 30);
    const started = await service().start(
      request(tickers, {
        to: last,
        ruleSetId,
        spreadFraction: fill.spreadFraction,
        commissionPerContract: fill.commissionPerContract,
      }),
    );

    await service().run(started.id, never);

    // The engine replayed on the history the run read: under its own rules and fill, and under the defaults.
    const history = await marketOf(tickers, last, rules.entry?.maxDaysToExpiry ?? 0);
    const replay = (r: RuleSet, f: FillModel): BacktestResult =>
      runBacktest(
        new BacktestInputs({
          tickers,
          from,
          to: last,
          startingCash: million,
          rules: r,
          fill: f,
          spreadPercent: settings.spreadPercent,
        }),
        history,
      );
    const own = replay(rules, fill);
    expect(sameEquity(replay(RuleSet.default, fill).equity, own.equity), "the run's rules change what it trades").toBe(
      false,
    );
    expect(
      sameEquity(replay(rules, FillModel.default).equity, own.equity),
      "the run's fill changes what it is paid",
    ).toBe(false);
    expect(own.maxDrawdown.isNegative() || own.maxDrawdown.isZero()).toBe(false);
    expect(
      own.cycles.some((cycle) => !cycle.dividends.isZero() && !cycle.dividends.isNegative()),
      "a dividend counted as premium would show",
    ).toBe(true);

    const read = await view(started.id);
    expect(sameEquity(read.equity, own.equity)).toBe(true);
    const statistics = read.summary.statistics;
    expect(statistics?.endingEquity.equals(own.endingEquity)).toBe(true);
    expect(statistics?.totalReturn.equals(own.totalReturn)).toBe(true);
    expect(
      statistics?.annualizedReturn === null
        ? own.annualizedReturn === null
        : own.annualizedReturn !== null && statistics?.annualizedReturn.equals(own.annualizedReturn),
    ).toBe(true);
    expect(statistics?.maxDrawdown.equals(own.maxDrawdown)).toBe(true);
    expect([
      statistics?.assignmentCount,
      statistics?.calledAwayCount,
      statistics?.cycleCount,
      statistics?.closedCycleCount,
      statistics?.tradingDays,
    ]).toEqual([own.assignmentCount, own.calledAwayCount, own.cycles.length, own.closedCycleCount, own.tradingDays]);
    const text = (value: Decimal | null): string | null => value?.toString() ?? null;
    expect(
      read.cycles.map((cycle) => [
        cycle.underlying,
        cycle.openedOn.toString(),
        cycle.closedOn?.toString() ?? null,
        text(cycle.collateral),
        text(cycle.netPremium),
        text(cycle.dividends),
        text(cycle.realizedPnl),
        text(cycle.realizedReturn),
      ]),
    ).toEqual(
      own.cycles.map((cycle) => [
        cycle.underlying,
        cycle.openedOn.toString(),
        cycle.closedOn?.toString() ?? null,
        text(cycle.collateral),
        text(cycle.netPremium),
        text(cycle.dividends),
        text(cycle.realizedPnl),
        text(cycle.realizedReturn),
      ]),
    );
  });

  it("Run should store the run as cancelled with no partial result when it is cancelled part way through the load", async () => {
    const started = await service().start(request(["STRK"]));
    const cancel = new AbortController();
    const recorded = market();
    recorded.beforeOptionBars = (asked) => {
      if (asked === 5) {
        cancel.abort();
      }
    };

    const ended = await service(recorded).run(started.id, cancel.signal);

    expect(ended.status).toBe(RunStatus.cancelled);
    const read = await view(started.id);
    expect(read.summary.status).toBe(RunStatus.cancelled);
    expect(read.summary.stopReason).not.toBeNull();
    expect(read.summary.completedAt).not.toBeNull();
    expect(read.summary.statistics).toBeNull();
    expect(read.cycles).toEqual([]);
    expect(read.equity).toEqual([]);
    expect(await sessionRows(store().db, "STRK"), "the load it stopped is not kept").toEqual([]);
    expect(await optionRows(store().db, "STRK")).toEqual([]);
    expect(await loadRows(store().db, "STRK")).toEqual([]);
  });

  // Not in the wheel's suite. The run simulates on what each load read, not on a second read of the cache (wheel PR
  // 110), so a cancel that lands once every ticker is loaded stops the run before the simulation, with no
  // result.
  it("Run should stop before the simulation when it is cancelled once the load has ended", async () => {
    const started = await service().start(request(sorted));
    const cancel = new AbortController();
    const recorded = market();

    const ended = await service(recorded).run(started.id, cancel.signal, (progress) => {
      if (progress.step === BacktestStep.simulating) {
        cancel.abort();
      }
    });

    expect(ended.status).toBe(RunStatus.cancelled);
    const read = await view(started.id);
    expect(read.summary.stopReason).toBe("The run was cancelled before it finished.");
    expect(read.summary.statistics).toBeNull();
    expect(read.cycles).toEqual([]);
    expect(read.equity).toEqual([]);
  });

  // A cancel that lands while the simulation runs stops it at its next slice, without waiting for it to finish, and
  // the run keeps no partial result.
  it("Run should store the run as cancelled with no partial result when it is cancelled while it simulates", async () => {
    const started = await service().start(request(sorted));
    const cancel = new AbortController();
    let sessions = 0;
    let stopped = false;
    const loader = new BacktestDataLoader(BacktestCacheStore.over(store()), market(), () => now);
    const cancelling = new BacktestService(
      BacktestRunStore.over(store()),
      loader,
      settings,
      () => now,
      undefined,
      async (inputs, data, signal) => {
        sessions = new Set(data.underlying.map((bar) => bar.date.dayNumber)).size;
        setImmediate(() => {
          cancel.abort();
        });
        try {
          return await runBacktestYielding(inputs, data, signal, 0);
        } catch (error) {
          stopped = true;
          throw error;
        }
      },
    );

    const ended = await cancelling.run(started.id, cancel.signal);

    expect(sessions, "the simulation has sessions left to run after the cancel").toBeGreaterThan(2);
    expect(stopped, "the simulation stopped at the cancel, not at its end").toBe(true);
    expect(ended.status).toBe(RunStatus.cancelled);
    const read = await view(started.id);
    expect(read.summary.stopReason).toBe("The run was cancelled before it finished.");
    expect(read.summary.statistics).toBeNull();
    expect(read.cycles).toEqual([]);
    expect(read.equity).toEqual([]);
  });

  it("Run should store the run as failed with the reason when the provider fails", async () => {
    const started = await service().start(request(["TYRL"]));
    const recorded = market();
    recorded.failOptionBarsAfter = 2;

    const ended = await service(recorded).run(started.id, never);

    expect(ended.status).toBe(RunStatus.failed);
    const read = await view(started.id);
    expect(read.summary.stopReason).toBe("The provider could not be reached; the run stopped before it finished.");
    expect(read.summary.statistics).toBeNull();
    expect(read.cycles).toEqual([]);
  });

  // A spread of that many bars into one call throws `RangeError: Maximum call stack size exceeded` (from roughly
  // 100,000 on), and the run was stored failed. The cache is seeded with one synthetic ticker's sessions, one load that
  // covers the run and over 276,000 solved option bars, so the run reads them all and calls no provider.
  it("Run should complete when one ticker's market holds more than 276,000 option bars", async () => {
    const ticker = "BULK";
    const first = day("2022-01-03");
    const last = day("2024-12-31");
    const maxDaysToExpiry = RuleSet.default.entry?.maxDaysToExpiry ?? 0;
    await clearTicker(store().db, ticker);
    await sql`
      INSERT INTO "BacktestUnderlyingBar" ("Underlying", "Date", "Open", "High", "Low", "Close", "Freshness", "Feed")
      SELECT ${ticker}, d::date, 100, 101, 99, 100, 'Simulated', ${settings.feed}
      FROM generate_series(${first.toString()}::date, ${last.toString()}::date, interval '1 day') AS d
      WHERE extract(isodow FROM d) < 6
    `.execute(store().db);
    // Every Friday's expiry, 30 strikes within the band of the 100 close, both rights, on each weekday of its last
    // `maxDaysToExpiry` days.
    await sql`
      INSERT INTO "BacktestOptionBar"
        ("Underlying", "Expiry", "Right", "Strike", "Date", "Close", "Volume", "TradeCount",
         "UnderlyingClose", "RiskFreeRate", "ImpliedVolatility", "Delta", "Freshness", "Feed", "NoTrade")
      SELECT ${ticker}, e::date, r, 92.5 + s * 0.5, d::date, 1.25, 500, 20, 100,
        ${settings.riskFreeRate.toString()}::numeric, 0.3, CASE r WHEN 'Put' THEN -0.25 ELSE 0.25 END, 'Simulated',
        ${settings.feed}, false
      FROM generate_series(${first.addDays(4).toString()}::date, ${last.toString()}::date, interval '7 days') AS e,
        generate_series(0, 29) AS s,
        unnest(ARRAY['Put', 'Call']) AS r,
        generate_series(e - make_interval(days => ${maxDaysToExpiry}), e, interval '1 day') AS d
      WHERE extract(isodow FROM d) < 6 AND d >= ${first.toString()}::date AND d <= ${last.toString()}::date
    `.execute(store().db);
    await sql`
      INSERT INTO "BacktestDataLoad" (
        "Underlying", "FirstDate", "LastDate", "MaxDaysToExpiry", "StrikeBandPercent", "RiskFreeRate", "Feed",
        "LoadedAt", "Freshness", "ContractCount", "OptionBarCount", "UnknownCount"
      ) VALUES (
        ${ticker}, ${first.toString()}::date, ${last.toString()}::date, ${maxDaysToExpiry},
        ${settings.strikeBandPercent.toString()}::numeric, ${settings.riskFreeRate.toString()}::numeric,
        ${settings.feed}, ${now}, 'Simulated', 0, 0, 0
      )
    `.execute(store().db);
    const started = await service().start(request([ticker], { from: first, to: last }));
    const recorded = market();
    let simulated = 0;
    const counting = new BacktestService(
      BacktestRunStore.over(store()),
      new BacktestDataLoader(BacktestCacheStore.over(store()), recorded, () => now),
      settings,
      () => now,
      undefined,
      (inputs, data, signal) => {
        simulated = data.options.length;
        return runBacktestYielding(inputs, data, signal);
      },
    );

    const ended = await counting.run(started.id, never);

    expect(recorded.calls, "the seeded load covers the run").toEqual([]);
    expect(simulated, "the simulation got every option bar the load read").toBeGreaterThan(276_000);
    expect(ended.status).toBe(RunStatus.complete);
    const read = await view(started.id);
    expect(read.summary.stopReason).toBeNull();
    expect(read.summary.statistics).not.toBeNull();
    expect(read.equity.length).toBeGreaterThan(0);
  });

  it("Start should store the saved rule set and fill model as they stand when the request names them", async () => {
    const rules = new RuleSet({ cutoffs: new Cutoffs({ profitTakePercent: 70 }) });
    const ruleSetId = await saveRules(`Backtest ${randomUUID().replaceAll("-", "")}`, rules);

    const started = await service().start(
      request(["UMBR"], {
        ruleSetId,
        spreadFraction: Decimal.parse("0.4"),
        commissionPerContract: Decimal.parse("0"),
      }),
    );

    await sql`
      UPDATE "SavedRuleSet" SET "ProfitTakePercent" = 50 WHERE "Id" = ${ruleSetId}
    `.execute(store().db);
    const read = await view(started.id);
    const fill = new FillModel({ spreadFraction: Decimal.parse("0.4"), commissionPerContract: Decimal.parse("0") });
    expect(read.summary.status).toBe(RunStatus.running);
    expect(read.summary.ruleSetId).toBe(ruleSetId);
    expect(read.rules, "the run keeps the rule set as it stood when it started").toEqual(rules);
    expect(read.fill.equals(fill)).toBe(true);
    expect(read.assumptions).toEqual(expect.arrayContaining(backtestAssumptions(fill)));
  });

  it.each([
    ["tickers", null, "2026-01-05", "2026-04-30", "1000", null, null],
    ["tickers", "A,B,C,D,E,F,G,H,I,J,K", "2026-01-05", "2026-04-30", "1000", null, null],
    ["tickers", "SPY,not a ticker", "2026-01-05", "2026-04-30", "1000", null, null],
    ["from", "SPY", null, "2026-04-30", "1000", null, null],
    ["to", "SPY", "2026-01-05", null, "1000", null, null],
    ["to", "SPY", "2026-01-05", "2026-07-02", "1000", null, null],
    ["to", "SPY", "2026-04-30", "2026-01-05", "1000", null, null],
    ["to", "SPY", "2023-07-01", "2026-07-01", "1000", null, null],
    ["startingCash", "SPY", "2026-01-05", "2026-04-30", "0", null, null],
    ["startingCash", "SPY", "2026-01-05", "2026-04-30", "100000001", null, null],
    ["spreadFraction", "SPY", "2026-01-05", "2026-04-30", "1000", "0.51", null],
    ["spreadFraction", "SPY", "2026-01-05", "2026-04-30", "1000", "-0.01", null],
    ["commissionPerContract", "SPY", "2026-01-05", "2026-04-30", "1000", null, "-0.01"],
  ])(
    "Validate should refuse the one field %s by name when it is out of range",
    async (field, tickers, first, last, cash, spreadFraction, commission) => {
      const refusals = await service().validate({
        tickers: tickers?.split(",") ?? null,
        from: first === null ? null : day(first),
        to: last === null ? null : day(last),
        startingCash: Decimal.parse(cash),
        ruleSetId: null,
        spreadFraction: spreadFraction === null ? null : Decimal.parse(spreadFraction),
        commissionPerContract: commission === null ? null : Decimal.parse(commission),
      });

      expect(Object.keys(refusals)).toEqual([field]);
    },
  );

  it.each([
    ["2026-01-05", "2026-07-01"],
    ["2023-07-02", "2026-07-01"],
  ])("Validate should accept the range %s to %s when it ends today within the longest span", async (first, last) => {
    const refusals = await service().validate({
      tickers: ["SPY", "qqq "],
      from: day(first),
      to: day(last),
      startingCash: Decimal.parse("100000000"),
      ruleSetId: null,
      spreadFraction: Decimal.parse("0.5"),
      commissionPerContract: Decimal.parse("0"),
    });

    expect(refusals).toEqual({});
  });

  it("Validate should refuse the rule set when none has the id or its expiry is beyond the loader's reach", async () => {
    const longRuleSetId = await saveRules(
      `Long ${randomUUID().replaceAll("-", "")}`,
      new RuleSet({ entry: new EntryRules({ maxDaysToExpiry: maxDaysToExpiryLimit + 1 }) }),
    );

    expect(Object.keys(await service().validate(request(["SPY"], { ruleSetId: "987654321" })))).toEqual(["ruleSetId"]);
    expect(Object.keys(await service().validate(request(["SPY"], { ruleSetId: longRuleSetId })))).toEqual([
      "ruleSetId",
    ]);
  });

  it("CancelInterrupted should close every run left running and leave ended runs as they are", async () => {
    const interrupted = await service().start(request(["WAYN"]));
    const failed = await service().start(request(["WHLX"]));
    await service().fail(failed.id, "Stopped for the test.");

    expect(await service().cancelInterrupted()).toBeGreaterThanOrEqual(1);

    const closed = (await view(interrupted.id)).summary;
    expect([closed.status, closed.stopReason]).toEqual([RunStatus.cancelled, "The API stopped during the run."]);
    const kept = (await view(failed.id)).summary;
    expect([kept.status, kept.stopReason]).toEqual([RunStatus.failed, "Stopped for the test."]);
  });

  it("Fail should leave the run as it is when it has already ended", async () => {
    const started = await service().start(request(["ACME"]));
    await service().run(started.id, never);

    await service().fail(started.id, "Too late.");

    const read = (await view(started.id)).summary;
    expect([read.status, read.stopReason]).toEqual([RunStatus.complete, null]);
  });

  it("Get should return null when no run has the id", async () => {
    expect(await service().get("987654321", null)).toBeNull();
  });
});
