import { setTimeout as sleep } from "node:timers/promises";

import { type Logger } from "pino";

import { appendAll } from "../arrays.js";
import { type BacktestDataLoader } from "../backtest/backtest-data-loader.js";
import { DateOnly } from "../market-data/date-only.js";
import { type Ticker } from "../market-data/ticker.js";
import {
  MarketDataError,
  MarketDataErrorKind,
  OptionRight,
  type MarketDataProvider,
  type OptionChainEntry,
  type Provenance,
} from "../market-data/types.js";
import { marketDate } from "../positions/market-date.js";
import { type RuleRow } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { type EntryRules } from "../rules/rule-set.js";
import { mid } from "../rules/wheel-math.js";
import { bestPut, PutQuote, type PutChoice } from "./put-selection.js";
import {
  parseScanFilter,
  scanFiltersEqual,
  serializeScanFilter,
  validateScanFilter,
  type ScanFilter,
} from "./scan-filter.js";
import { scanOrder, sliceRead } from "./scan-order.js";
import { atNewYork } from "./scan-schedule.js";
import {
  DataFreshness,
  RunStatus,
  type LoadedScanRun,
  type NewScanCandidate,
  type ScanRunRow,
  type ScanStore,
  type ScanTrigger,
} from "./scan-store.js";
import { entryRulesOf, scanRunJson, storedFilter, worse, type ScanRunJson } from "./scan-view.js";

// reference: REQUIREMENTS.md FR-1–FR-5 (D-4, D-5, D-6), FR-7, FR-13, FR-17, D-21;
// The optional read through the backtest data cache is ported from wheel `ScanService`

/**
 * The backtest data cache a scan reads its closes and option-bar volumes through, and the feed they are cached under.
 * With it, completed sessions are read from the provider once and kept; today's session and every quote and chain
 * stay on the provider (D-21). Without it, every read goes to the provider.
 */
export interface ScanCache {
  readonly loader: Pick<BacktestDataLoader, "readDailyBars" | "readOptionBars">;
  readonly feed: string;
}

/** How a scan backs off a rate limit and how much history it stores with each candidate (`ScanOptions`). */
export interface ScanOptions {
  /** How many times one ticker is tried again after the provider reports its rate limit. */
  readonly rateLimitRetries: number;
  /** The first wait when the vendor gives no `Retry-After`; each later one doubles. */
  readonly rateLimitBackoffMs: number;
  /** The longest single wait, whatever the vendor asks. */
  readonly maxBackoffMs: number;
  /** Daily closes stored with each candidate (FR-7). */
  readonly closes: number;
  /** Calendar days of the put's liquidity stored with each candidate (FR-7). */
  readonly liquidityDays: number;
}

/** The wheel's defaults: two waits on a rate limit, 5 s then 10 s unless the vendor says, never above 60 s. */
export const defaultScanOptions: ScanOptions = {
  rateLimitRetries: 2,
  rateLimitBackoffMs: 5_000,
  maxBackoffMs: 60_000,
  closes: 90,
  liquidityDays: 30,
};

/** Waits `ms`, or throws when `signal` is aborted first. Tests pass one that does not wait. */
export type Delay = (ms: number, signal: AbortSignal) => Promise<void>;

const realDelay: Delay = async (ms, signal) => {
  await sleep(ms, undefined, { signal });
};

const defaultRuleSetName = "Default";
// A bound on how far back a merge reads, should run after run stop without reading a ticker.
const maxMergedRuns = 50;

/** The provider failure a scan stops on: one that would repeat on every ticker. */
function stopsTheRun(kind: MarketDataErrorKind): boolean {
  return (
    kind === MarketDataErrorKind.rateLimited ||
    kind === MarketDataErrorKind.unavailable ||
    kind === MarketDataErrorKind.authentication
  );
}

function describe(kind: MarketDataErrorKind): string {
  switch (kind) {
    case MarketDataErrorKind.rateLimited:
      return "The provider's rate limit stopped the scan";
    case MarketDataErrorKind.authentication:
      return "The provider refused the configured credentials";
    case MarketDataErrorKind.notEntitled:
      return "The provider's subscription does not cover the data";
    case MarketDataErrorKind.unavailable:
      return "The provider could not be reached";
    case MarketDataErrorKind.invalidResponse:
    case MarketDataErrorKind.invalidRequest:
      return "The provider failed";
    default: {
      const never: never = kind;
      return String(never);
    }
  }
}

function storedFreshness(provenance: Provenance): DataFreshness {
  return provenance.freshness === "live"
    ? DataFreshness.live
    : provenance.freshness === "delayed"
      ? DataFreshness.delayed
      : DataFreshness.simulated;
}

/**
 * Every decimal column keeps six places: round here, half away from zero as `Math.Round(value, 6,
 * MidpointRounding.AwayFromZero)` does, so the run returned, the stored candidate and its liquidity series agree.
 */
export function stored(value: Decimal): Decimal {
  if (value.scale <= 6) {
    return value;
  }
  const drop = 10n ** BigInt(value.scale - 6);
  const negative = value.coefficient < 0n;
  const magnitude = negative ? -value.coefficient : value.coefficient;
  let kept = magnitude / drop;
  if ((magnitude % drop) * 2n >= drop) {
    kept += 1n;
  }
  const digits = kept.toString().padStart(7, "0");
  const text = `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  return Decimal.fromJson(negative && kept !== 0n ? `-${text}` : text);
}

function decimalOf(value: number): Decimal {
  return Decimal.from(value);
}

/**
 * Runs one scan, as the .NET version's `ScanService`: reads every optionable ticker the provider lists (FR-1),
 * keeps the ones whose best put under the entry rules fits the cash (FR-2, FR-3), and stores the run and each
 * candidate as it is found, with the closes and liquidity the sparklines need (FR-5, FR-7). A rate limit is waited
 * out a few times and then stops the run, which is stored as partial with its reason, never dropped (FR-4, NFR-3).
 * It only reads the market (D-8).
 */
export class ScanService {
  private readonly options: ScanOptions;

  constructor(
    private readonly store: ScanStore,
    private readonly market: MarketDataProvider,
    private readonly now: () => Date = () => new Date(),
    options: Partial<ScanOptions> = {},
    private readonly logger?: Logger,
    private readonly delay: Delay = realDelay,
    private readonly cache?: ScanCache,
  ) {
    this.options = { ...defaultScanOptions, ...options };
  }

  /**
   * Checks a filter against the rule set it names: the rule set must exist and the overrides must leave it
   * consistent. Returns the refusals keyed by field, empty when the filter can run.
   */
  async validate(filter: ScanFilter): Promise<Record<string, string[]>> {
    const rule =
      filter.ruleSetId === null
        ? await this.store.ruleByName(defaultRuleSetName)
        : await this.store.ruleById(filter.ruleSetId);
    return validateScanFilter(filter, rule === null ? null : entryRulesOf(rule));
  }

  /** Stores a new run, running, for `filter`; `run` does the scan. */
  async start(filter: ScanFilter, trigger: ScanTrigger): Promise<ScanRunRow> {
    const ruleSet = await this.ruleSetFor(filter);
    return this.store.insertRun({
      startedAt: this.now(),
      completedAt: null,
      status: RunStatus.running,
      trigger,
      cashBudget: filter.cash.toJson(),
      filterJson: serializeScanFilter(filter),
      savedRuleSetId: ruleSet.id,
      universeSize: 0,
      tickersRead: 0,
      stopReason: null,
      startTicker: null,
      nextTicker: null,
      freshness: null,
      quotedAt: null,
    });
  }

  /**
   * Scans for a run `start` stored, and stores how it ended: complete, partial with its reason, failed when the
   * universe could not be read, or cancelled when `signal` is aborted.
   */
  async run(runId: string, signal: AbortSignal): Promise<ScanRunRow> {
    const loaded = await this.store.load(runId);
    if (loaded === null) {
      throw new Error("No stored run has that id.");
    }
    const run = { ...loaded.run };
    const filter = storedFilter(run);
    const stored = entryRulesOf(loaded.ruleSet);
    const rules = filter.entry?.applyTo(stored) ?? stored;
    const asOf = marketDate(this.now());
    let listed = 0;

    let universe;
    try {
      universe = await this.withBackoff((s) => this.market.getOptionableAssets(s), signal);
    } catch (error) {
      if (error instanceof MarketDataError) {
        return this.finish(
          run,
          RunStatus.failed,
          `${describe(error.kind)} before the list of optionable tickers was read.`,
          listed,
        );
      }
      if (signal.aborted) {
        return this.finish(run, RunStatus.cancelled, "The scan was stopped before it read any ticker.", listed);
      }
      throw error;
    }

    let skipped = 0;
    try {
      // A run the last one with this filter cut short begins where that one stopped, so a rate limit does not leave
      // the end of the alphabet unread run after run (FR-4, D-5).
      const resumeAt = await this.resumePoint(run, filter);
      const order = scanOrder(universe, resumeAt);
      run.universeSize = order.length;
      // The resume point itself, not the first ticker read: when the ticker the last run stopped at has left the
      // list, the run still begins where that run stopped, and `merged` can tell (FR-4).
      run.startTicker = order.length === 0 ? null : resumeAt;
      run.nextTicker = order[0]?.ticker.value ?? null;
      await this.store.updateRun(run);
      for (let index = 0; index < order.length; index += 1) {
        signal.throwIfAborted();
        const asset = order[index];
        if (asset === undefined) {
          break;
        }
        const next = order[index + 1]?.ticker.value ?? null;
        try {
          const candidate = await this.withBackoff(
            (s) => this.candidate(run, asset.ticker, filter, rules, asOf, s),
            signal,
          );
          run.tickersRead += 1;
          run.nextTicker = next;
          await this.store.transaction(async (store) => {
            if (candidate !== null) {
              await store.insertCandidate(run.id, candidate);
            }
            await store.updateRun(run);
          });
          if (candidate !== null) {
            listed += 1;
          }
        } catch (error) {
          if (!(error instanceof MarketDataError) || stopsTheRun(error.kind) || signal.aborted) {
            throw error;
          }
          // One ticker the vendor would not serve: the rest are still read, and the run ends partial.
          skipped += 1;
          run.nextTicker = next;
          this.logger?.warn({ kind: error.kind }, "Scan: a ticker was skipped after a provider failure.");
        }
      }
    } catch (error) {
      if (signal.aborted) {
        return this.finish(
          run,
          RunStatus.cancelled,
          `The scan was stopped after ${String(run.tickersRead)} of ${String(run.universeSize)} tickers.`,
          listed,
        );
      }
      if (error instanceof MarketDataError) {
        return this.finish(
          run,
          RunStatus.partial,
          `${describe(error.kind)} after ${String(run.tickersRead)} of ${String(run.universeSize)} tickers.`,
          listed,
        );
      }
      throw error;
    }

    return skipped === 0
      ? this.finish(run, RunStatus.complete, null, listed)
      : this.finish(
          run,
          RunStatus.partial,
          `The provider would not serve ${String(skipped)} of ${String(run.universeSize)} tickers.`,
          listed,
        );
  }

  /** The newest run that is no longer running, merged with the runs it resumed from; null before one ends. */
  async latest(): Promise<ScanRunJson | null> {
    const id = await this.store.latestEndedId();
    return id === null ? null : this.merged(id);
  }

  /** One run, running or not, on its own; null when none has that id. */
  async get(runId: string): Promise<ScanRunJson | null> {
    const loaded = await this.store.load(runId);
    return loaded === null ? null : scanRunJson(loaded, [loaded]);
  }

  /**
   * One run with the runs it resumed from: while a run began where the run before it, with the same filter,
   * stopped short, that run is added, back to the run that began at the top or until the runs added have come
   * round to where the newest stopped. Each ticker is shown from the newest run that read it (FR-4).
   */
  async merged(runId: string): Promise<ScanRunJson | null> {
    const newest = await this.store.load(runId);
    if (newest === null) {
      return null;
    }
    const runs: LoadedScanRun[] = [newest];
    const filter = parseScanFilter(newest.run.filterJson).filter;
    let current = newest;
    const stoppedAt = newest.run.nextTicker;
    while (stoppedAt !== null && current.run.startTicker !== null && runs.length < maxMergedRuns) {
      const start = current.run.startTicker;
      // The run this one resumed from is the newest earlier one that read the universe (`resumePoint`).
      const previousRow = await this.store.previousRead(current.run.id);
      const previous = previousRow === null ? null : await this.store.load(previousRow.id);
      if (
        previous === null ||
        previous.run.nextTicker !== start ||
        !scanFiltersEqual(parseScanFilter(previous.run.filterJson).filter, filter)
      ) {
        break;
      }
      runs.push(previous);
      if (sliceRead(previous.run.startTicker, previous.run.nextTicker, stoppedAt)) {
        break; // the runs added have come round to where the newest one stopped: the alphabet is covered.
      }
      current = previous;
    }
    return scanRunJson(newest, runs);
  }

  /** The filter of the newest run, which the scheduled scan reuses; null before any run. */
  async lastFilter(): Promise<ScanFilter | null> {
    const json = await this.store.newestFilterJson();
    return json === null ? null : parseScanFilter(json).filter;
  }

  /**
   * Closes every run still running: called when the API starts, since a run survives only in the process that ran
   * it. A run that had read a ticker is partial and keeps its candidates; one that had read none failed. Either way
   * its stop reason says how far it got. Returns how many were closed.
   */
  async failInterrupted(): Promise<number> {
    const interrupted = await this.store.runningRuns();
    for (const run of interrupted) {
      run.status = run.tickersRead > 0 ? RunStatus.partial : RunStatus.failed;
      run.completedAt = this.now();
      run.stopReason = `The API stopped during the scan, after ${String(run.tickersRead)} of ${String(run.universeSize)} tickers.`;
      await this.store.updateRun(run);
    }
    return interrupted.length;
  }

  /** Stores a run as failed with `reason`, unless it has already ended. */
  async fail(runId: string, reason: string): Promise<void> {
    const run = await this.store.runById(runId);
    if (run?.status === RunStatus.running) {
      run.status = RunStatus.failed;
      run.stopReason = reason;
      run.completedAt = this.now();
      await this.store.updateRun(run);
    }
  }

  private async ruleSetFor(filter: ScanFilter): Promise<RuleRow> {
    if (filter.ruleSetId !== null) {
      const rule = await this.store.ruleById(filter.ruleSetId);
      if (rule === null) {
        throw new Error("No saved rule set has that id.");
      }
      return rule;
    }
    return (await this.store.ruleByName(defaultRuleSetName)) ?? (await this.store.insertDefaultRule(this.now()));
  }

  /**
   * Where `run` begins: the ticker the newest earlier run that read the universe had not reached when it stopped,
   * when that run used the same filter; null to begin at the top.
   */
  private async resumePoint(run: ScanRunRow, filter: ScanFilter): Promise<string | null> {
    const previous = await this.store.previousRead(run.id);
    return previous?.nextTicker != null && scanFiltersEqual(parseScanFilter(previous.filterJson).filter, filter)
      ? previous.nextTicker
      : null;
  }

  private async finish(run: ScanRunRow, status: RunStatus, reason: string | null, listed: number): Promise<ScanRunRow> {
    run.status = status;
    run.stopReason = reason;
    run.completedAt = this.now();
    // The run's end is stored even when the caller has cancelled, so it is never left running (FR-4).
    await this.store.updateRun(run);
    this.logger?.info(
      { status, read: run.tickersRead, universe: run.universeSize, candidates: listed },
      "Scan finished.",
    );
    return run;
  }

  private async withBackoff<T>(read: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await read(signal);
      } catch (error) {
        if (
          !(error instanceof MarketDataError) ||
          error.kind !== MarketDataErrorKind.rateLimited ||
          attempt >= this.options.rateLimitRetries
        ) {
          throw error;
        }
        const asked = error.retryAfterMs ?? this.options.rateLimitBackoffMs * 2 ** attempt;
        const wait = Math.min(asked, this.options.maxBackoffMs);
        this.logger?.warn(
          { seconds: wait / 1000, attempt: attempt + 1 },
          "Scan: the provider's rate limit was reached.",
        );
        await this.delay(wait, signal);
      }
    }
  }

  // Keeps on the run the least live data read so far, at the oldest time read at that freshness (FR-17).
  private observe(run: ScanRunRow, provenance: Provenance): void {
    const next = worse(
      { freshness: run.freshness, quotedAt: run.quotedAt },
      storedFreshness(provenance),
      provenance.asOf,
    );
    run.freshness = next.freshness;
    run.quotedAt = next.quotedAt;
  }

  private async candidate(
    run: ScanRunRow,
    ticker: Ticker,
    filter: ScanFilter,
    rules: EntryRules,
    asOf: DateOnly,
    signal: AbortSignal,
  ): Promise<NewScanCandidate | null> {
    const quote = await this.market.getLatestStockQuote(ticker, signal);
    this.observe(run, quote.provenance);
    const shown = quote.last ?? mid(quote.bid, quote.ask);
    if (shown === null) {
      return null;
    }
    const price = decimalOf(shown);
    if (!filter.allowsSharePrice(price)) {
      return null;
    }

    const chain: OptionChainEntry[] = [];
    const last = asOf.addDays(rules.maxDaysToExpiry);
    for (
      let expiry = asOf.addDays(rules.minDaysToExpiry);
      expiry.dayNumber <= last.dayNumber;
      expiry = expiry.addDays(1)
    ) {
      if (expiry.dayOfWeek === 0 || expiry.dayOfWeek === 6) {
        continue;
      }
      const entries = await this.market.getOptionChain(ticker, expiry, signal);
      appendAll(
        chain,
        entries.filter((entry) => entry.right === OptionRight.put),
      );
    }
    for (const put of chain) {
      this.observe(run, put.provenance);
    }

    const puts = chain.map(
      (entry) =>
        new PutQuote({
          symbol: entry.symbol.value,
          strike: decimalOf(entry.strike),
          expiry: entry.expiry,
          bid: entry.bid === null ? null : decimalOf(entry.bid),
          ask: entry.ask === null ? null : decimalOf(entry.ask),
          delta: entry.delta === null ? null : decimalOf(entry.delta),
          openInterest: entry.openInterest,
          volume: entry.volume,
          quotedAt: entry.provenance.asOf.toISOString(),
        }),
    );
    const best = bestPut(puts, asOf, filter.cash, rules);
    if (best === null) {
      return null;
    }
    const contract = chain.find((entry) => entry.symbol.value === best.put.symbol);
    if (contract === undefined) {
      throw new Error("The chosen put is not in the chain it was chosen from.");
    }
    const closes = await this.closes(ticker, asOf, signal);
    const liquidity = await this.liquidity(contract, best, asOf, signal);
    const openInterest = best.put.openInterest;
    return {
      underlying: ticker.value,
      underlyingPrice: price.toJson(),
      strike: best.put.strike.toJson(),
      expiry: best.put.expiry.toString(),
      dte: best.daysToExpiry,
      delta: best.put.delta === null ? null : stored(best.put.delta).toJson(),
      premiumPerShare: stored(best.premiumPerShare).toJson(),
      spreadPercent: stored(best.spreadPercent).toJson(),
      openInterest:
        openInterest === null ? null : Number(openInterest > 2_147_483_647n ? 2_147_483_647n : openInterest),
      collateral: best.collateral.toJson(),
      projectedAnnualizedReturn: stored(best.projectedAnnualizedReturn).toJson(),
      freshness: storedFreshness(contract.provenance),
      quotedAt: contract.provenance.asOf,
      closesJson: `[${closes.map((point) => `{"date":"${point.date}","close":${point.close}}`).join(",")}]`,
      liquidityJson: `[${liquidity
        .map(
          (point) =>
            `{"date":"${point.date}","volume":${point.volume ?? "null"},"openInterest":${point.openInterest ?? "null"},"spreadPercent":${point.spreadPercent ?? "null"}}`,
        )
        .join(",")}]`,
    };
  }

  private async closes(
    ticker: Ticker,
    asOf: DateOnly,
    signal: AbortSignal,
  ): Promise<{ date: string; close: string }[]> {
    // 90 sessions fit in about 130 calendar days; take two weeks more for holidays. Completed sessions come from the
    // backtest cache; today's bar stays on the provider (D-21).
    const first = asOf.addDays(-(Math.trunc((this.options.closes * 7) / 5) + 14));
    const bars =
      this.cache === undefined
        ? await this.market.getDailyBars(ticker, first, asOf, signal)
        : await this.cache.loader.readDailyBars(ticker, first, asOf, this.cache.feed, signal);
    return bars
      .slice(Math.max(0, bars.length - this.options.closes))
      .map((bar) => ({ date: bar.date.toString(), close: decimalOf(bar.close).toJson() }));
  }

  private async liquidity(
    contract: OptionChainEntry,
    best: PutChoice,
    asOf: DateOnly,
    signal: AbortSignal,
  ): Promise<{ date: string; volume: string | null; openInterest: string | null; spreadPercent: string | null }[]> {
    const first = asOf.addDays(-this.options.liquidityDays);
    const volumes = new Map<string, number>();
    const optionBars =
      this.cache === undefined
        ? await this.market.getOptionBars(contract.symbol, first, asOf, signal)
        : await this.cache.loader.readOptionBars(contract.symbol, first, asOf, this.cache.feed, signal);
    for (const bar of optionBars) {
      volumes.set(bar.date.toString(), bar.volume);
    }

    // Open interest and spread have no history at the vendor: the scans that showed this put kept them.
    const since = atNewYork(first, 0);
    const shown = await this.store.shownSince(
      contract.underlying.value,
      decimalOf(contract.strike).toJson(),
      contract.expiry.toString(),
      since,
    );
    const byDay = new Map<string, (typeof shown)[number]>();
    for (const showing of shown) {
      const day = marketDate(showing.quotedAt).toString();
      const kept = byDay.get(day);
      if (kept === undefined || kept.quotedAt.getTime() < showing.quotedAt.getTime()) {
        byDay.set(day, showing);
      }
    }

    const today = asOf.toString();
    const days = [...new Set([...volumes.keys(), ...byDay.keys()])]
      .filter((day) => DateOnly.parse(day).dayNumber < asOf.dayNumber)
      .sort();
    const points: { date: string; volume: string | null; openInterest: string | null; spreadPercent: string | null }[] =
      days.map((day) => {
        const volume = volumes.get(day);
        const showing = byDay.get(day);
        return {
          date: day,
          volume: volume === undefined ? null : String(volume),
          openInterest: showing?.openInterest == null ? null : String(showing.openInterest),
          spreadPercent: showing === undefined ? null : Decimal.parse(showing.spreadPercent).toJson(),
        };
      });
    const volumeToday = contract.volume ?? volumes.get(today) ?? null;
    points.push({
      date: today,
      volume: volumeToday === null ? null : String(volumeToday),
      openInterest: contract.openInterest === null ? null : String(contract.openInterest),
      spreadPercent: stored(best.spreadPercent).toJson(),
    });
    return points;
  }
}
