import { setTimeout as sleep } from "node:timers/promises";

import { type Logger } from "pino";

import { typeName } from "./scan-coordinator.js";
import { type ScanStore } from "./scan-store.js";
import { type ScanRetentionSettings } from "./scanner-config.js";

// reference: REQUIREMENTS.md FR-5 (D-6), FR-10;

/** What one purge deleted. */
export interface Purged {
  readonly candidates: number;
  readonly runs: number;
}

/**
 * Deletes stored scans older than a cutoff (D-6), as the .NET version's `IScanRetentionPurge`. One call drains
 * every eligible row in batches, and a second call with the same cutoff deletes nothing.
 */
export interface ScanRetentionPurge {
  purge(cutoff: Date, batchSize: number, signal: AbortSignal): Promise<Purged>;
}

/** The purge over the scan store: batches until a pass deletes nothing. Stops between batches when `signal` is. */
export function storePurge(store: ScanStore): ScanRetentionPurge {
  return {
    async purge(cutoff, batchSize, signal) {
      if (!Number.isInteger(batchSize) || batchSize < 1) {
        throw new RangeError("The batch must be at least 1. (Parameter 'batchSize')");
      }
      let candidates = 0;
      let runs = 0;
      for (;;) {
        const batch = await store.purgeOneBatch(cutoff, batchSize);
        candidates += batch.candidates;
        runs += batch.runs;
        if (batch.candidates === 0 && batch.runs === 0 && batch.paths === 0) {
          return { candidates, runs };
        }
        signal.throwIfAborted();
      }
    },
  };
}

/** The start time before which a scan run is expired, as of `now`: `CandidateDays` days earlier. */
export function retentionCutoff(settings: ScanRetentionSettings, now: Date): Date {
  return new Date(now.getTime() - settings.candidateDays * 86_400_000);
}

/** The wait after `failures` failed passes in a row: 1 minute, then 2, 4 and 8, then 15, and no longer. */
export function retryDelayMs(failures: number): number {
  if (!Number.isInteger(failures) || failures < 1) {
    throw new RangeError("Specified argument was out of the range of valid values. (Parameter 'consecutiveFailures')");
  }
  return Math.min(2 ** Math.min(failures - 1, 4), 15) * 60_000;
}

/** Waits `ms`, or throws when `signal` is aborted first. Tests pass their own. */
export type RetentionDelay = (ms: number, signal: AbortSignal) => Promise<void>;

const realDelay: RetentionDelay = async (ms, signal) => {
  await sleep(ms, undefined, { signal });
};

/**
 * Applies scan retention on its own schedule, as the .NET version's `ScanRetentionJob`: one pass at start-up, then
 * every `PurgeIntervalHours`. It is not part of the scan job, whose slots are market hours only and which stops when
 * no scan has run. A failed pass is logged by its error's type and tried again after `retryDelayMs`. Nothing it does
 * places an order (D-8).
 */
export class ScanRetentionJob {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly purge: ScanRetentionPurge,
    private readonly settings: ScanRetentionSettings,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
    private readonly delay: RetentionDelay = realDelay,
  ) {}

  /** Starts the job in the background; with the purge off it does nothing. */
  start(): void {
    this.loop = this.execute(this.stopping.signal);
  }

  /** Stops the job and waits for its loop to end. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  /** One pass: the configured days and the clock decide the cutoff, then the purge drains it. */
  purgeOnce(signal: AbortSignal = this.stopping.signal): Promise<Purged> {
    return this.purge.purge(retentionCutoff(this.settings, this.now()), this.settings.purgeBatch, signal);
  }

  private async execute(signal: AbortSignal): Promise<void> {
    if (!this.settings.purgeEnabled) {
      return;
    }
    const interval = this.settings.purgeIntervalHours * 3_600_000;
    let failures = 0;
    while (!signal.aborted) {
      const failed = await this.pass(signal);
      failures = failed ? failures + 1 : 0;
      try {
        await this.delay(failed ? retryDelayMs(failures) : interval, signal);
      } catch {
        return;
      }
    }
  }

  // True when the pass failed and the next wait is the short retry, not the interval.
  private async pass(signal: AbortSignal): Promise<boolean> {
    try {
      const purged = await this.purgeOnce(signal);
      this.logger?.info({ candidates: purged.candidates, runs: purged.runs }, "Scan retention: deleted old scans.");
      return false;
    } catch (error) {
      if (signal.aborted) {
        return false;
      }
      // Logged by type only, so no connection string reaches the log (NFR-2).
      this.logger?.warn(
        { exception: typeName(error) },
        "Scan retention: a pass failed; the next pass tries again soon.",
      );
      return true;
    }
  }
}
