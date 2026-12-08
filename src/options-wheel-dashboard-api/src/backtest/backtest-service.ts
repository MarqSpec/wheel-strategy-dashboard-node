import { type Logger } from "pino";

import { DateOnly } from "../market-data/date-only.js";
import { Ticker } from "../market-data/ticker.js";
import { MarketDataError, MarketDataErrorKind } from "../market-data/types.js";
import { type RuleRow } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { DataFreshness, RunStatus } from "../scanner/scan-store.js";
import { type BacktestDataLoader, maxDaysToExpiryLimit } from "./backtest-data-loader.js";
import { BacktestDataSettings, type BacktestHistory } from "./backtest-data-request.js";
import { backtestAssumptions, runBacktestYielding } from "./backtest-engine.js";
import { BacktestInputs } from "./backtest-inputs.js";
import { type BacktestResult } from "./backtest-result.js";
import { type BacktestCycleRow, type BacktestRunRow, type BacktestRunStore } from "./backtest-run-store.js";
import {
  assumptionsFromJson,
  type BacktestCycleView,
  type BacktestProgress,
  type BacktestRequest,
  type BacktestRunSummary,
  type BacktestRunView,
  BacktestStep,
  equityFromJson,
  equityJson,
  fillFromJson,
  fillJson,
  fillModelOf,
  legsFromJson,
  legsJson,
  rulesFromJson,
  rulesJsonOf,
  thinBelow,
} from "./backtest-run-view.js";
import { FillModel } from "./fill-model.js";
import { LoopSlice } from "./loop-slice.js";
import {
  type BacktestDividend,
  type BacktestMarket,
  type BacktestOptionBar,
  type BacktestUnderlyingBar,
} from "./market-rows.js";

// reference: REQUIREMENTS.md UC-4, FR-13, FR-14, FR-17, NFR-5;
// Ported from the .NET version: Core/Backtest/BacktestService.cs.

/** The most tickers one run may simulate. */
export const maxTickers = 10;

/** The longest range one run may cover, in days: three years. */
export const maxDays = 1096;

/** The largest cash budget a run accepts. */
export const maxStartingCash = Decimal.parse("100000000");

/** The most runs `list` returns. */
export const maxList = 100;

const defaultRuleSetName = "Default";
const zero = Decimal.from(0);
const freshnessOrder: readonly DataFreshness[] = [DataFreshness.live, DataFreshness.delayed, DataFreshness.simulated];

/** Receives a running backtest's progress as it is reported, on the run's own turn of the event loop. */
export type BacktestProgressReporter = (progress: BacktestProgress) => void;

/**
 * Stores and runs backtests: checks a request, stores the run with every input it is run on, loads the history it
 * needs through `BacktestDataLoader`, replays it with the engine and stores what it came to. It reads the market and
 * nothing else (D-8).
 */
export class BacktestService {
  constructor(
    private readonly store: BacktestRunStore,
    private readonly loader: BacktestDataLoader,
    private readonly settings: BacktestDataSettings,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
    // The simulation; tests pass one that cancels while it runs.
    private readonly simulate: (
      inputs: BacktestInputs,
      market: BacktestMarket,
      signal: AbortSignal,
    ) => Promise<BacktestResult> = runBacktestYielding,
  ) {}

  /** Checks a request; returns the refusals keyed by field, empty when it can run. */
  async validate(request: BacktestRequest): Promise<Record<string, string[]>> {
    const errors: Record<string, string[]> = {};
    const tickers = request.tickers;
    if (tickers === null || tickers.length === 0 || tickers.length > maxTickers) {
      errors["tickers"] = [`Enter 1 to ${String(maxTickers)} tickers.`];
    } else if (tickers.some((ticker) => Ticker.tryParse(ticker?.trim().toUpperCase()) === undefined)) {
      errors["tickers"] = ["Enter tickers such as SPY."];
    }

    const today = utcDate(this.now());
    if (request.from === null) {
      errors["from"] = ["Enter the first date."];
    }

    const to = request.to;
    if (to === null) {
      errors["to"] = ["Enter the last date."];
    } else if (to.dayNumber > today.dayNumber) {
      errors["to"] = ["The last date cannot be after today."];
    } else if (request.from !== null && request.from.dayNumber > to.dayNumber) {
      errors["to"] = ["The last date cannot be before the first."];
    } else if (request.from !== null && to.dayNumber - request.from.dayNumber >= maxDays) {
      errors["to"] = [`A run covers at most ${String(maxDays)} days.`];
    }

    const cash = request.startingCash;
    if (cash === null || cash.lessThanOrEqual(zero) || maxStartingCash.lessThan(cash)) {
      errors["startingCash"] = ["Enter cash above 0 and at most 100,000,000."];
    }

    const fill = fillModelOf(request);
    if (fill.spreadFraction.lessThan(zero) || FillModel.maxSpreadFraction.lessThan(fill.spreadFraction)) {
      errors["spreadFraction"] = ["The spread fraction must be from 0 to 0.5."];
    }

    if (fill.commissionPerContract.lessThan(zero)) {
      errors["commissionPerContract"] = ["The commission per contract cannot be negative."];
    }

    if (request.ruleSetId !== null) {
      const saved = await this.store.ruleById(request.ruleSetId);
      if (saved === null) {
        errors["ruleSetId"] = ["No saved rule set has that id."];
      } else if (saved.maxDaysToExpiry > maxDaysToExpiryLimit) {
        errors["ruleSetId"] = [`The rule set's longest days to expiry is over ${String(maxDaysToExpiryLimit)}.`];
      }
    }

    return errors;
  }

  /** Stores a new run, running, with every input and assumption; the request must have passed `validate`. */
  async start(request: BacktestRequest): Promise<BacktestRunRow> {
    const tickers = request.tickers;
    const from = request.from;
    const to = request.to;
    const cash = request.startingCash;
    if (tickers === null || from === null || to === null || cash === null) {
      throw new RangeError("Validation: the request has not passed validation. (Parameter 'request')");
    }
    const fill = fillModelOf(request);
    const normalized = [
      ...new Set(tickers.map((ticker) => Ticker.parse((ticker ?? "").trim().toUpperCase()).value)),
    ].sort(ordinal);
    const startedAt = this.now();
    const id = await this.store.transaction(async (store) => {
      let rule: RuleRow | null;
      let rulesJson: string;
      if (request.ruleSetId !== null) {
        rule = await store.ruleById(request.ruleSetId);
        if (rule === null) {
          throw new Error("Sequence contains no elements: no saved rule set has that id.");
        }
        rulesJson = rulesJsonOf(rule);
      } else {
        const existing = await store.ruleByName(defaultRuleSetName);
        rule = existing ?? (await store.insertDefaultRule(startedAt));
        // A default rule set added with the run is written as `RuleSet.Default` holds it, as .NET serializes it.
        rulesJson = rulesJsonOf(existing);
      }
      return store.insertRun({
        startedAt,
        savedRuleSetId: rule.id,
        tickers: normalized,
        fromDate: from.toString(),
        toDate: to.toString(),
        startingCash: cash.toJson(),
        rulesJson,
        fillModelJson: fillJson(fill),
        dataSettingsJson: this.settings.toJson(),
        assumptionsJson: JSON.stringify([
          ...this.settings.assumptions(rule.maxDaysToExpiry),
          ...backtestAssumptions(fill),
        ]),
      });
    });
    const run = await this.store.runById(id);
    if (run === null) {
      throw new Error("A stored run could not be read back.");
    }
    this.logger?.info(
      { runId: Number(run.id), tickers: run.tickers.length },
      `Backtest: run ${run.id} started on ${String(run.tickers.length)} ticker(s).`,
    );
    return run;
  }

  /**
   * Runs a stored run to its end and stores the result: complete, or cancelled when `signal` stops it, or failed when
   * the provider fails, each with its reason. A stopped run keeps no partial result. `finishing` is called as the run
   * starts storing how it ended, before anything is awaited: as the final save starts, on the same turn as the run's
   * last look at `signal`, and as a provider failure is stored or an unexpected error is thrown. An abort after it no
   * longer stops the run.
   */
  async run(
    runId: string,
    signal: AbortSignal,
    progress?: BacktestProgressReporter,
    finishing?: () => void,
  ): Promise<BacktestRunRow> {
    const run = await this.runById(runId);
    const rules = rulesFromJson(run.rulesJson);
    const fill = fillFromJson(run.fillModelJson);
    const data = BacktestDataSettings.fromJson(run.dataSettingsJson);
    const maxDaysToExpiry = rules.entry?.maxDaysToExpiry ?? 0;
    const from = DateOnly.parse(run.fromDate);
    const to = DateOnly.parse(run.toDate);
    try {
      const freshness: DataFreshness[] = [];
      const histories: BacktestHistory[] = [];
      for (let i = 0; i < run.tickers.length; i += 1) {
        progress?.({ step: BacktestStep.loading, done: i, total: run.tickers.length });
        const loaded = await this.loader.load([run.tickers[i] ?? ""], from, to, maxDaysToExpiry, data, signal);
        freshness.push(loaded.freshness);
        histories.push(...loaded.histories);
      }

      const market = await marketOf(histories, signal);
      // A cancel that landed once the load ended stops the run here, before the simulation.
      signal.throwIfAborted();
      // Simulating is said only once every load has read its bars, as the simulation starts.
      progress?.({ step: BacktestStep.simulating, done: run.tickers.length, total: run.tickers.length });
      // It gives the event loop back between slices of work, setup included, so the API answers while it runs, and stops
      // at a cancel without finishing.
      const result = await this.simulate(
        new BacktestInputs({
          tickers: run.tickers,
          from,
          to,
          startingCash: Decimal.fromJson(run.startingCash),
          rules,
          fill,
          spreadPercent: data.spreadPercent,
        }),
        market,
        signal,
      );
      signal.throwIfAborted();
      // No await between the check and the mark, so a cancel lands wholly before the save or is refused.
      finishing?.();
      // The result, its cycles and the run's end are one save, as the wheel's single `SaveChangesAsync`.
      const completedAt = this.now();
      await this.store.transaction(async (store) => {
        await store.storeResult(runId, resultColumns(result, leastLive(freshness)), cycleRows(result));
        await store.finish(runId, RunStatus.complete, null, completedAt);
      });
      this.logFinished(runId, RunStatus.complete, result.cycles.length);
      return await this.runById(runId);
    } catch (error) {
      // A failure is marked finishing before its first await, as the save is, so a cancel from here on is refused and
      // the run is stored failed.
      if (error instanceof MarketDataError) {
        finishing?.();
        return this.stop(runId, RunStatus.failed, `${describe(error.kind)}; the run stopped before it finished.`);
      }
      if (signal.aborted && isCancellation(error, signal)) {
        return this.stop(runId, RunStatus.cancelled, "The run was cancelled before it finished.");
      }
      finishing?.();
      throw error;
    }
  }

  /** One stored run with its inputs and results; null when none has that id. */
  async get(runId: string, progress: BacktestProgress | null): Promise<BacktestRunView | null> {
    const run = await this.store.runById(runId);
    if (run === null) {
      return null;
    }
    const cycles = (await this.store.cycles(runId)).sort(
      (left, right) =>
        DateOnly.parse(left.openedOn).dayNumber - DateOnly.parse(right.openedOn).dayNumber ||
        ordinal(left.underlying, right.underlying) ||
        compareIds(left.id, right.id),
    );
    return {
      summary: summary(run, cycles.length),
      rules: rulesFromJson(run.rulesJson),
      fill: fillFromJson(run.fillModelJson),
      data: BacktestDataSettings.fromJson(run.dataSettingsJson),
      dataFrom: dateOrNull(run.dataFromDate),
      dataTo: dateOrNull(run.dataToDate),
      assumptions: assumptionsFromJson(run.assumptionsJson),
      thinBelow,
      progress: run.status === RunStatus.running ? progress : null,
      cycles: cycles.map(cycleView),
      equity: run.equityJson === null ? [] : equityFromJson(run.equityJson),
    };
  }

  /** The newest `limit` runs, newest first, without their cycles or equity curves. */
  async list(limit: number): Promise<BacktestRunSummary[]> {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(`Validation: the limit must be above 0. (Parameter 'limit')`);
    }
    const runs = await this.store.newestRuns(Math.min(limit, maxList));
    const counts = await this.store.cycleCounts(runs.map((run) => run.id));
    return runs.map((run) => summary(run, counts.get(run.id) ?? 0));
  }

  /**
   * Closes every run still running as cancelled: called when the API starts, since a run lives only in the process
   * that ran it. Returns how many were closed.
   */
  cancelInterrupted(): Promise<number> {
    return this.store.closeRunning(RunStatus.cancelled, "The API stopped during the run.", this.now());
  }

  /** Stores a run as failed with `reason`, unless it has already ended. */
  async fail(runId: string, reason: string): Promise<void> {
    const run = await this.runById(runId);
    if (run.status === RunStatus.running) {
      await this.store.finish(runId, RunStatus.failed, reason, this.now());
    }
  }

  // A load stopped part way left nothing it had not saved; only the run's end is stored, even when the caller has
  // cancelled, so it is never left running.
  private async stop(runId: string, status: RunStatus, reason: string): Promise<BacktestRunRow> {
    await this.store.finish(runId, status, reason, this.now());
    this.logFinished(runId, status, 0);
    return this.runById(runId);
  }

  private async runById(runId: string): Promise<BacktestRunRow> {
    const run = await this.store.runById(runId);
    if (run === null) {
      throw new Error("Sequence contains no elements: no backtest run has that id.");
    }
    return run;
  }

  private logFinished(runId: string, status: RunStatus, cycles: number): void {
    this.logger?.info(
      { runId: Number(runId), status, cycles },
      `Backtest: run ${runId} ended ${status} with ${String(cycles)} cycle(s).`,
    );
  }
}

/** The UTC calendar date of `at`: `DateOnly.FromDateTime(clock.GetUtcNow().UtcDateTime)`. */
function utcDate(at: Date): DateOnly {
  return DateOnly.of(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate());
}

function ordinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareIds(left: string, right: string): number {
  const difference = BigInt(left) - BigInt(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function dateOrNull(text: string | null): DateOnly | null {
  return text === null ? null : DateOnly.parse(text);
}

/** The least live of the data read (FR-17); simulated when there was none. */
function leastLive(values: readonly DataFreshness[]): DataFreshness {
  let least: DataFreshness = DataFreshness.simulated;
  let seen = false;
  for (const value of values) {
    if (!seen || freshnessOrder.indexOf(value) > freshnessOrder.indexOf(least)) {
      least = value;
      seen = true;
    }
  }
  return least;
}

/** Whether `error` is the run being stopped: the signal's own reason, or an abort raised on it. */
function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return error === signal.reason || (error instanceof Error && error.name === "AbortError");
}

function describe(kind: MarketDataErrorKind): string {
  switch (kind) {
    case MarketDataErrorKind.rateLimited:
      return "The provider's rate limit stopped the data load";
    case MarketDataErrorKind.authentication:
      return "The provider refused the configured credentials";
    case MarketDataErrorKind.notEntitled:
      return "The provider's subscription does not cover the data";
    case MarketDataErrorKind.unavailable:
      return "The provider could not be reached";
    default:
      return "The provider failed";
  }
}

function resultColumns(result: BacktestResult, freshness: DataFreshness) {
  return {
    freshness,
    dataFromDate: result.dataFrom?.toString() ?? null,
    dataToDate: result.dataTo?.toString() ?? null,
    endingEquity: result.endingEquity.toJson(),
    totalReturn: result.totalReturn.toJson(),
    annualizedReturn: result.annualizedReturn?.toJson() ?? null,
    maxDrawdown: result.maxDrawdown.toJson(),
    assignmentCount: result.assignmentCount,
    calledAwayCount: result.calledAwayCount,
    closedCycleCount: result.closedCycleCount,
    tradingDays: result.tradingDays,
    equityJson: equityJson(result.equity),
  };
}

function cycleRows(result: BacktestResult) {
  return result.cycles.map((cycle) => ({
    underlying: cycle.underlying,
    openedOn: cycle.openedOn.toString(),
    closedOn: cycle.closedOn?.toString() ?? null,
    collateral: cycle.collateral.toJson(),
    premiumCollected: cycle.netPremium.toJson(),
    dividends: cycle.dividends.toJson(),
    realizedPnl: cycle.realizedPnl?.toJson() ?? null,
    realizedReturn: cycle.realizedReturn?.toJson() ?? null,
    legsJson: legsJson(cycle.legs),
  }));
}

function cycleView(cycle: BacktestCycleRow): BacktestCycleView {
  return {
    underlying: cycle.underlying,
    openedOn: DateOnly.parse(cycle.openedOn),
    closedOn: dateOrNull(cycle.closedOn),
    collateral: Decimal.fromJson(cycle.collateral),
    netPremium: Decimal.fromJson(cycle.premiumCollected),
    dividends: Decimal.fromJson(cycle.dividends),
    realizedPnl: cycle.realizedPnl === null ? null : Decimal.fromJson(cycle.realizedPnl),
    realizedReturn: cycle.realizedReturn === null ? null : Decimal.fromJson(cycle.realizedReturn),
    legs: legsFromJson(cycle.legsJson),
  };
}

/** The run as the list shows it; its statistics only once it is complete with every one stored. */
function summary(run: BacktestRunRow, cycleCount: number): BacktestRunSummary {
  const complete =
    run.status === RunStatus.complete &&
    run.endingEquity !== null &&
    run.totalReturn !== null &&
    run.maxDrawdown !== null &&
    run.assignmentCount !== null &&
    run.calledAwayCount !== null &&
    run.closedCycleCount !== null &&
    run.tradingDays !== null;
  return {
    id: run.id,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    status: run.status,
    stopReason: run.stopReason,
    ruleSetId: run.savedRuleSetId,
    ruleSetName: run.ruleSetName,
    tickers: run.tickers,
    from: DateOnly.parse(run.fromDate),
    to: DateOnly.parse(run.toDate),
    startingCash: Decimal.fromJson(run.startingCash),
    freshness: run.freshness,
    statistics: complete
      ? {
          endingEquity: Decimal.fromJson(run.endingEquity),
          totalReturn: Decimal.fromJson(run.totalReturn),
          annualizedReturn: run.annualizedReturn === null ? null : Decimal.fromJson(run.annualizedReturn),
          maxDrawdown: Decimal.fromJson(run.maxDrawdown),
          assignmentCount: run.assignmentCount,
          calledAwayCount: run.calledAwayCount,
          cycleCount,
          closedCycleCount: run.closedCycleCount,
          tradingDays: run.tradingDays,
        }
      : null,
  };
}

// What each load read while it held its ticker, decided by the run's request alone, not a second read of the cache: a
// load of the same ticker at another rate, in another process, could have rewritten its bars since (as in the .NET
// version).
// The bars are gathered a row at a time, giving the event loop back as the load did: copying a few hundred thousand
// bars in one step held it for several milliseconds.
async function marketOf(histories: readonly BacktestHistory[], signal: AbortSignal): Promise<BacktestMarket> {
  const slice = new LoopSlice(signal);
  const underlying: BacktestUnderlyingBar[] = [];
  const options: BacktestOptionBar[] = [];
  const dividends: BacktestDividend[] = [];
  for (const history of histories) {
    await appendSliced(underlying, history.sessions, slice);
    await appendSliced(options, history.optionBars, slice);
    await appendSliced(dividends, history.dividends, slice);
  }
  return { underlying, options, dividends };
}

// `appendAll`, giving the event loop back whenever the slice is up.
async function appendSliced<T>(target: T[], source: readonly T[], slice: LoopSlice): Promise<void> {
  for (const item of source) {
    target.push(item);
    if (slice.due()) {
      await slice.yield();
    }
  }
}
