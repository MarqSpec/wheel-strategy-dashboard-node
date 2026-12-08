import { setTimeout as sleep } from "node:timers/promises";

import { type Logger } from "pino";

import { typeName } from "../scanner/scan-coordinator.js";

import { type HistorySettings } from "./history-config.js";
import { type PutPathPass } from "./put-path-reader.js";

// reference: REQUIREMENTS.md FR-12;

/** What the job drives: one pass of the put-path reader. */
export interface PutPathPasses {
  readDue(limit: number, signal: AbortSignal): Promise<PutPathPass>;
}

/** Waits `ms`, or throws when `signal` is aborted first. Tests pass their own. */
export type PutPathDelay = (ms: number, signal: AbortSignal) => Promise<void>;

const realDelay: PutPathDelay = async (ms, signal) => {
  await sleep(ms, undefined, { signal });
};

/**
 * Reads the paths of the scanned puts that have expired, one batch per pass every `ReadIntervalMinutes`, so the
 * History measures follow every put without reading the market on a request, as wheel `PutPathJob`. A pass that
 * fails is logged by its error's type, and the next one tries again. Nothing it does places an order (D-8).
 */
export class PutPathJob {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(
    private readonly reader: PutPathPasses,
    private readonly settings: HistorySettings,
    private readonly logger?: Logger,
    private readonly delay: PutPathDelay = realDelay,
  ) {}

  /** Starts the job in the background; with reading off it does nothing. */
  start(): void {
    this.loop = this.execute(this.stopping.signal);
  }

  /** Stops the job and waits for its loop to end. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async execute(signal: AbortSignal): Promise<void> {
    if (!this.settings.readEnabled) {
      return;
    }
    const interval = this.settings.readIntervalMinutes * 60_000;
    while (!signal.aborted) {
      await this.pass(signal);
      try {
        await this.delay(interval, signal);
      } catch {
        return;
      }
    }
  }

  private async pass(signal: AbortSignal): Promise<void> {
    try {
      const { read, waiting } = await this.reader.readDue(this.settings.readBatch, signal);
      if (read > 0 || waiting > 0) {
        this.logger?.info({ read, waiting }, "Put paths: paths read, and puts still waiting.");
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      // Logged by type only, so no connection string or key reaches the log (NFR-2).
      this.logger?.warn({ exception: typeName(error) }, "Put paths: a pass failed; the next pass tries again.");
    }
  }
}
