import { setTimeout as sleep } from "node:timers/promises";

import { type Logger } from "pino";

import { type ScanCoordinator, typeName } from "./scan-coordinator.js";
import { ScanSchedule } from "./scan-schedule.js";
import { type ScanService } from "./scan-service.js";
import { ScanTrigger } from "./scan-store.js";
import { type ScannerSettings } from "./scanner-config.js";

// reference: REQUIREMENTS.md FR-4 (D-5);

/** Waits `ms`, or throws when `signal` is aborted first. Tests pass their own. */
export type JobDelay = (ms: number, signal: AbortSignal) => Promise<void>;

const realDelay: JobDelay = async (ms, signal) => {
  await sleep(ms, undefined, { signal });
};

/** When the next scheduled scan runs: null when the schedule is off or no scan has run yet. */
export function nextScheduledRun(settings: ScannerSettings, hasFilter: boolean, now: Date): Date | null {
  return settings.scheduleEnabled && hasFilter ? ScanSchedule.next(now, settings.intervalMinutes * 60_000) : null;
}

/**
 * The scheduled scan, as the .NET version's `ScanJob`: on each slot of the schedule in market hours it scans again
 * with the filter of the newest run, so the list stays current with what the user last asked for. Before the first
 * run there is no filter, and nothing is scheduled. At start-up it marks any run a stopped process left running.
 */
export class ScanJob {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly coordinator: ScanCoordinator,
    private readonly scans: ScanService,
    private readonly settings: ScannerSettings,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
    private readonly delay: JobDelay = realDelay,
  ) {}

  /** Starts the job in the background. */
  start(): void {
    this.loop = this.execute(this.stopping.signal);
  }

  /** Stops the job and waits for its loop to end. A scan it started is the coordinator's to stop. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async execute(signal: AbortSignal): Promise<void> {
    await this.guarded(async () => {
      const marked = await this.scans.failInterrupted();
      if (marked > 0) {
        this.logger?.warn({ count: marked }, "Scan job: runs left running by a stopped process were marked.");
      }
    });
    if (!this.settings.scheduleEnabled) {
      return;
    }
    const interval = this.settings.intervalMinutes * 60_000;
    while (!signal.aborted) {
      // A second past now, so a scan that ends inside its own slot never starts that slot again.
      const next = ScanSchedule.next(new Date(this.now().getTime() + 1_000), interval);
      try {
        await this.delay(Math.max(0, next.getTime() - this.now().getTime()), signal);
      } catch {
        return;
      }
      await this.guarded(() => this.runScheduled());
    }
  }

  private async runScheduled(): Promise<void> {
    const filter = await this.scans.lastFilter();
    if (filter === null) {
      this.logger?.info("Scan job: no scan has run yet, so there is no filter to repeat.");
      return;
    }
    if ((await this.coordinator.tryStart(filter, ScanTrigger.scheduled)) === null) {
      this.logger?.info("Scan job: a scan was already running; this slot is skipped.");
      return;
    }
    await this.coordinator.current;
  }

  // The job never stops the API: a store or provider that is down is logged, and the next slot tries again.
  private async guarded(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.logger?.warn({ exception: typeName(error) }, "Scan job: a step failed; the next slot tries again.");
    }
  }
}
