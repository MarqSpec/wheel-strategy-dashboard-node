import { type Logger } from "pino";

import { type ScanFilter } from "./scan-filter.js";
import { type ScanService } from "./scan-service.js";
import { type ScanTrigger } from "./scan-store.js";
import { type ScanRunJson } from "./scan-view.js";

// reference: REQUIREMENTS.md FR-4;

/**
 * Runs one scan at a time, scheduled or on demand, in the background of the API process, as the .NET version's
 * `ScanCoordinator`. A second start while a scan runs is refused rather than queued; a scan still running when the
 * API stops is stored as cancelled.
 */
export class ScanCoordinator {
  private running = false;
  private currentScan: Promise<void> = Promise.resolve();
  private readonly stopping = new AbortController();

  constructor(
    private readonly scans: ScanService,
    private readonly logger?: Logger,
  ) {}

  /** Whether a scan is running now. */
  get isRunning(): boolean {
    return this.running;
  }

  /** The scan running now, or a settled promise; it never rejects. */
  get current(): Promise<void> {
    return this.currentScan;
  }

  /** Stores a new run and starts it; null when a scan is already running. */
  async tryStart(filter: ScanFilter, trigger: ScanTrigger): Promise<ScanRunJson | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const run = await this.scans.start(filter, trigger);
      const view = await this.scans.get(run.id);
      if (view === null) {
        throw new Error("A stored run could not be read back.");
      }
      this.currentScan = this.execute(run.id);
      return view;
    } catch (error) {
      this.running = false;
      throw error;
    }
  }

  /** Stops the running scan, which is stored as cancelled, and waits for it to end. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.currentScan;
  }

  private async execute(runId: string): Promise<void> {
    try {
      await this.scans.run(runId, this.stopping.signal);
    } catch (error) {
      // The run is stored as failed whatever went wrong; only the error's type is logged (NFR-2).
      this.logger?.error({ exception: typeName(error) }, "Scan: the run stopped on an error; it is stored as failed.");
      try {
        await this.scans.fail(runId, "The scan stopped on an error in the API; the log names its type.");
      } catch (stored) {
        // The store itself is failing; the next start closes the run (`failInterrupted`).
        this.logger?.error({ exception: typeName(stored) }, "Scan: the failed run could not be stored.");
      }
    } finally {
      this.running = false;
    }
  }
}

/** An error's type name, never its message, which may carry a connection string (NFR-2). */
export function typeName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
