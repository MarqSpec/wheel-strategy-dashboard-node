import { type Logger } from "pino";

import { typeName } from "../scanner/scan-coordinator.js";
import {
  type BacktestProgress,
  type BacktestRequest,
  type BacktestRunView,
  BacktestStep,
} from "./backtest-run-view.js";
import { type BacktestService } from "./backtest-service.js";

// reference: REQUIREMENTS.md FR-14, FR-15;
// Ported from the .NET version: Api/Backtest/BacktestCoordinator.cs (`BacktestCoordinator`
// and `BacktestStartup`), on the pattern of scanner/scan-coordinator.ts.

const failedReason = "The run stopped on an error in the API; the log names its type.";

/** The run going now: its id, how far it has got, what stops it, and whether it has started storing how it ended. */
interface Going {
  readonly runId: string;
  progress: BacktestProgress;
  readonly cancel: AbortController;
  finishing: boolean;
}

/** What a cancel came to: the run was asked to stop, it is not the one running, or it is already finishing. */
export const CancelOutcome = {
  /** The run was asked to stop, and is stored `cancelled` once it does. */
  accepted: "accepted",
  /** No run with that id is going in this process. */
  notRunning: "notRunning",
  /**
   * The run has started storing how it ended, its result or a failure; it is no longer stopped, and ends as that is
   * stored.
   */
  finishing: "finishing",
} as const;

export type CancelOutcome = (typeof CancelOutcome)[keyof typeof CancelOutcome];

/**
 * Runs one backtest at a time in the background of the API process, keeps its progress, and cancels it on request.
 * A second start while one runs is refused rather than queued; a run still going when the API stops is cancelled.
 */
export class BacktestCoordinator {
  private busy = false;
  private going: Going | null = null;
  private currentRun: Promise<void> = Promise.resolve();
  private readonly stopping = new AbortController();

  constructor(
    private readonly backtests: BacktestService,
    private readonly logger?: Logger,
  ) {}

  /** Whether a backtest is running now. */
  get isRunning(): boolean {
    return this.busy;
  }

  /** The run going now, or a settled promise; it never rejects. */
  get current(): Promise<void> {
    return this.currentRun;
  }

  /** How far run `runId` has got; null when it is not the one running. */
  progressOf(runId: string): BacktestProgress | null {
    return this.going?.runId === runId ? this.going.progress : null;
  }

  /** Stores a new run and starts it; null when a backtest is already running. */
  async tryStart(request: BacktestRequest): Promise<BacktestRunView | null> {
    if (this.busy) {
      return null;
    }
    this.busy = true;
    let stored: string | null = null;
    try {
      const run = await this.backtests.start(request);
      stored = run.id;
      const progress: BacktestProgress = { step: BacktestStep.loading, done: 0, total: run.tickers.length };
      const cancel = new AbortController();
      this.going = { runId: run.id, progress, cancel, finishing: false };
      const signal = AbortSignal.any([this.stopping.signal, cancel.signal]);

      // Once stored, the run starts whether or not the caller is still there.
      const view = await this.backtests.get(run.id, progress);
      if (view === null) {
        throw new Error("A stored run could not be read back.");
      }
      this.currentRun = this.execute(run.id, signal);
      return view;
    } catch (error) {
      if (stored !== null) {
        this.markFinishing(stored);
        await this.fail(stored);
      }
      this.going = null;
      this.busy = false;
      throw error;
    }
  }

  /**
   * Asks run `runId` to stop, unless it is not the one running or it is finishing. It reads and acts on the same
   * state the run sets as it starts storing how it ended, its final save or a failure, on one turn of the event loop,
   * so a cancel either lands before that, and the run is stored cancelled, or after it, and the run ends as stored.
   */
  tryCancel(runId: string): CancelOutcome {
    const going = this.going;
    if (going?.runId !== runId) {
      return CancelOutcome.notRunning;
    }
    if (going.finishing) {
      return CancelOutcome.finishing;
    }
    going.cancel.abort();
    return CancelOutcome.accepted;
  }

  /** Stops the running backtest, which is stored as cancelled, and waits for it to end: the API is stopping. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.currentRun;
  }

  private async execute(runId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.backtests.run(
        runId,
        signal,
        (progress) => {
          // Set as it is reported, so a read never sees an older step.
          if (this.going?.runId === runId) {
            this.going.progress = progress;
          }
        },
        () => {
          // Set before the run stores how it ended, so a cancel from here on is refused.
          this.markFinishing(runId);
        },
      );
    } catch (error) {
      // Set before anything is awaited, also for an error the run threw before its own catch.
      this.markFinishing(runId);
      // The run is stored as failed whatever went wrong; only the error's type is logged (NFR-2).
      this.logger?.error(
        { exception: typeName(error) },
        `Backtest: the run stopped on a ${typeName(error)}; it is stored as failed.`,
      );
      await this.fail(runId);
    } finally {
      this.going = null;
      this.busy = false;
    }
  }

  /** Marks run `runId`, if it is the one going, as finishing: a cancel from now on is refused. */
  private markFinishing(runId: string): void {
    if (this.going?.runId === runId) {
      this.going.finishing = true;
    }
  }

  private async fail(runId: string): Promise<void> {
    try {
      await this.backtests.fail(runId, failedReason);
    } catch (error) {
      // The store itself is failing; the next start closes the run (`closeInterruptedBacktests`).
      this.logger?.error(
        { exception: typeName(error) },
        `Backtest: the failed run could not be stored (${typeName(error)}); the next start marks it.`,
      );
    }
  }
}

/**
 * Closes the runs a stopped API left running, before the API takes requests: `BacktestStartup`. A store that is down
 * at start-up does not stop the API; the next start tries again.
 */
export async function closeInterruptedBacktests(backtests: BacktestService, logger?: Logger): Promise<void> {
  try {
    const closed = await backtests.cancelInterrupted();
    if (closed > 0) {
      logger?.info(
        { count: closed },
        `Backtest: ${String(closed)} run(s) left running by a stopped API marked cancelled.`,
      );
    }
  } catch (error) {
    logger?.warn(
      { exception: typeName(error) },
      `Backtest: the runs left running could not be closed (${typeName(error)}).`,
    );
  }
}
