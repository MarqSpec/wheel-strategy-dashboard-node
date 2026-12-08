import { setTimeout as sleep } from "node:timers/promises";

import { type Logger } from "pino";
import { z } from "zod";

import { type DateOnly } from "../market-data/date-only.js";
import { marketDate } from "../positions/market-date.js";
import { typeName } from "../scanner/scan-coordinator.js";
import {
  type BacktestDataOptions,
  configBoolean,
  configInteger,
  refuseBacktestSettings,
  retentionCutoff,
} from "./backtest-data-options.js";

// reference: REQUIREMENTS.md FR-13, D-21;
// Ported from the .NET version:
// src/MarqSpec.WheelStrategyDashboard.Core/Backtest/IBacktestCachePurge.cs,
// src/MarqSpec.WheelStrategyDashboard.Api/Backtest/BacktestCachePurgeJob.cs and BacktestCacheJobOptions.cs, on the
// pattern of scanner/scan-retention.ts.

/**
 * Deletes cached backtest data dated before a cutoff and trims the coverage with it. A second call with the same
 * cutoff deletes nothing. `BacktestDataLoader` is the implementation.
 */
export interface BacktestCachePurge {
  /**
   * Deletes cached bars, option bars and dividends dated before `cutoff`, and trims each load so it no longer claims
   * those dates. Returns how many tickers were visited.
   */
  purgeOlderThan(cutoff: DateOnly, signal: AbortSignal): Promise<number>;
}

/**
 * When the backtest-cache purge runs, read from the `Backtest` section beside `BacktestDataOptions`
 * (`Backtest__PurgeEnabled`, `Backtest__PurgeIntervalHours`). A value out of range stops the host at start-up.
 */
export interface BacktestCacheJobOptions {
  /** Whether the daily purge runs. On by default, so the retention window is applied. */
  readonly purgeEnabled: boolean;
  /** Hours between passes. Default 24, once a day; 1 to 168. */
  readonly purgeIntervalHours: number;
}

export const defaultBacktestCacheJobOptions: BacktestCacheJobOptions = Object.freeze({
  purgeEnabled: true,
  purgeIntervalHours: 24,
});

/** The members out of range, by their .NET names; empty when every setting is in range. */
export function validateBacktestCacheJobOptions(options: BacktestCacheJobOptions): readonly string[] {
  return !Number.isInteger(options.purgeIntervalHours) ||
    options.purgeIntervalHours < 1 ||
    options.purgeIntervalHours > 168
    ? ["PurgeIntervalHours"]
    : [];
}

const jobSchema = z.object({
  Backtest__PurgeEnabled: configBoolean(defaultBacktestCacheJobOptions.purgeEnabled),
  Backtest__PurgeIntervalHours: configInteger(defaultBacktestCacheJobOptions.purgeIntervalHours),
});

/**
 * Reads the purge schedule from `Backtest__PurgeEnabled` and `Backtest__PurgeIntervalHours`. A blank value keeps the
 * default; a value out of range stops the start.
 */
export function readBacktestCacheJobOptions(env: NodeJS.ProcessEnv = process.env): BacktestCacheJobOptions {
  const parsed = jobSchema.safeParse(env);
  if (!parsed.success) {
    refuseBacktestSettings(parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`));
  }
  const options: BacktestCacheJobOptions = {
    purgeEnabled: parsed.data.Backtest__PurgeEnabled,
    purgeIntervalHours: parsed.data.Backtest__PurgeIntervalHours,
  };
  const errors = validateBacktestCacheJobOptions(options);
  if (errors.length > 0) {
    refuseBacktestSettings(errors.map((member) => `Backtest__${member} is out of range`));
  }
  return options;
}

/** Waits `ms`, or throws when `signal` is aborted first. Tests pass their own. */
export type PurgeDelay = (ms: number, signal: AbortSignal) => Promise<void>;

const realDelay: PurgeDelay = async (ms, signal) => {
  await sleep(ms, undefined, { signal });
};

/** The wait after a failed pass: one minute, then the next pass tries again. */
export const purgeRetryMs = 60_000;

/**
 * Purges cached backtest rows older than `RetentionYears`, once at start-up and then every `PurgeIntervalHours`. A
 * pass that fails is logged by its error's type and tried again after a minute. Nothing it does places an order (D-8).
 */
export class BacktestCachePurgeJob {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly purge: BacktestCachePurge,
    private readonly retention: BacktestDataOptions,
    private readonly schedule: BacktestCacheJobOptions,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
    private readonly delay: PurgeDelay = realDelay,
  ) {}

  /**
   * The first session kept: today's New York date, read from `now`, minus `RetentionYears`. A row dated before it is
   * purged.
   */
  static cutoff(retention: BacktestDataOptions, now: Date): DateOnly {
    return retentionCutoff(retention, marketDate(now));
  }

  /** Starts the job in the background; with the purge off it does nothing. */
  start(): void {
    this.loop = this.execute(this.stopping.signal);
  }

  /** Stops the job and waits for its loop to end. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  /** The background loop; settles once the job has stopped, or at once when it is off. */
  get running(): Promise<void> {
    return this.loop;
  }

  /** One pass: the clock and the configured years decide the cutoff, then the purge applies it. */
  async purgeOnce(signal: AbortSignal = this.stopping.signal): Promise<{ cutoff: DateOnly; tickers: number }> {
    const cutoff = BacktestCachePurgeJob.cutoff(this.retention, this.now());
    const tickers = await this.purge.purgeOlderThan(cutoff, signal);
    return { cutoff, tickers };
  }

  private async execute(signal: AbortSignal): Promise<void> {
    if (!this.schedule.purgeEnabled) {
      return;
    }
    const interval = this.schedule.purgeIntervalHours * 3_600_000;
    while (!signal.aborted) {
      const failed = await this.pass(signal);
      try {
        await this.delay(failed ? purgeRetryMs : interval, signal);
      } catch {
        return;
      }
    }
  }

  // True when the pass failed and the next wait is the minute's retry, not the interval.
  private async pass(signal: AbortSignal): Promise<boolean> {
    try {
      const { cutoff, tickers } = await this.purgeOnce(signal);
      if (tickers > 0) {
        this.logger?.info(
          { cutoff: cutoff.toString(), tickers },
          `Backtest cache: purged rows before ${cutoff.toString()} for ${String(tickers)} tickers.`,
        );
      }
      return false;
    } catch (error) {
      if (signal.aborted) {
        return false;
      }
      // Logged by type only, so no connection string reaches the log (NFR-2).
      const exception = typeName(error);
      this.logger?.warn({ exception }, `Backtest cache: a purge failed with ${exception}; the next pass tries again.`);
      return true;
    }
  }
}
