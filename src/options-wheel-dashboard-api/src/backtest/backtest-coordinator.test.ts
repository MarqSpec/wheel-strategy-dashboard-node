import { describe, expect, it } from "vitest";

import { silentLogger } from "../app.js";
import { BacktestCoordinator, CancelOutcome, closeInterruptedBacktests } from "./backtest-coordinator.js";
import { type BacktestRunRow } from "./backtest-run-store.js";
import {
  type BacktestProgress,
  type BacktestRequest,
  type BacktestRunView,
  BacktestStep,
} from "./backtest-run-view.js";
import { type BacktestProgressReporter, type BacktestService } from "./backtest-service.js";

// The coordinator over a faked service, as the wheel's `BacktestCoordinator` behaves: one run at a time,
// its progress kept while it runs, a cancel that reaches only the run going, and a run that throws stored as failed.

const request: BacktestRequest = {
  tickers: ["ACME", "GLBX"],
  from: null,
  to: null,
  startingCash: null,
  ruleSetId: null,
  spreadFraction: null,
  commissionPerContract: null,
};

interface Gate {
  readonly promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

class FakeService {
  started = 0;
  readonly failed: { runId: string; reason: string }[] = [];
  readonly signals: AbortSignal[] = [];
  readonly asked: { runId: string; progress: BacktestProgress | null }[] = [];
  readonly release = gate();
  runError: Error | undefined;
  getError: Error | undefined;
  failError: Error | undefined;
  reporter: BacktestProgressReporter | undefined;
  finishing: (() => void) | undefined;
  // Called as a failure is stored, while the run is still the one going.
  onFail: (() => void) | undefined;

  start(): Promise<BacktestRunRow> {
    this.started += 1;
    return Promise.resolve({ id: String(this.started), tickers: ["ACME", "GLBX"] } as unknown as BacktestRunRow);
  }

  get(runId: string, progress: BacktestProgress | null): Promise<BacktestRunView | null> {
    this.asked.push({ runId, progress });
    if (this.getError !== undefined) {
      return Promise.reject(this.getError);
    }
    return Promise.resolve({ summary: { id: runId }, progress } as unknown as BacktestRunView);
  }

  async run(
    runId: string,
    signal: AbortSignal,
    progress?: BacktestProgressReporter,
    finishing?: () => void,
  ): Promise<BacktestRunRow> {
    this.signals.push(signal);
    this.reporter = progress;
    this.finishing = finishing;
    await this.release.promise;
    if (this.runError !== undefined) {
      throw this.runError;
    }
    return { id: runId } as unknown as BacktestRunRow;
  }

  fail(runId: string, reason: string): Promise<void> {
    this.failed.push({ runId, reason });
    this.onFail?.();
    return this.failError === undefined ? Promise.resolve() : Promise.reject(this.failError);
  }

  cancelInterrupted(): Promise<number> {
    return this.failError === undefined ? Promise.resolve(2) : Promise.reject(this.failError);
  }
}

function coordinatorOver(fake: FakeService): BacktestCoordinator {
  return new BacktestCoordinator(fake as unknown as BacktestService, silentLogger());
}

describe("BacktestCoordinator", () => {
  it("should start a run with its loading progress and refuse a second while it runs", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);

    const view = await coordinator.tryStart(request);

    expect(view?.progress).toEqual({ step: BacktestStep.loading, done: 0, total: 2 });
    expect(coordinator.isRunning).toBe(true);
    expect(coordinator.progressOf("1")).toEqual({ step: "loading", done: 0, total: 2 });
    expect(coordinator.progressOf("2")).toBeNull();
    expect(await coordinator.tryStart(request)).toBeNull();
    expect(fake.started).toBe(1);

    fake.release.open();
    await coordinator.current;
    expect(coordinator.isRunning).toBe(false);
    expect(coordinator.progressOf("1")).toBeNull();
    expect(await coordinator.tryStart(request)).not.toBeNull();
    await coordinator.stop();
  });

  it("should keep the progress the run reports", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();

    fake.reporter?.({ step: BacktestStep.simulating, done: 2, total: 2 });

    expect(coordinator.progressOf("1")).toEqual({ step: "simulating", done: 2, total: 2 });
    fake.release.open();
    await coordinator.current;
  });

  it("should cancel only the run going, through its signal", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();

    expect(coordinator.tryCancel("2")).toBe(CancelOutcome.notRunning);
    expect(fake.signals[0]?.aborted).toBe(false);
    expect(coordinator.tryCancel("1")).toBe(CancelOutcome.accepted);
    expect(fake.signals[0]?.aborted).toBe(true);

    fake.release.open();
    await coordinator.current;
    expect(coordinator.tryCancel("1")).toBe(CancelOutcome.notRunning);
  });

  it("should refuse a cancel once the run's final save has started, without aborting it", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();

    fake.finishing?.();

    expect(coordinator.tryCancel("1")).toBe(CancelOutcome.finishing);
    expect(fake.signals[0]?.aborted, "the save goes on to store the run").toBe(false);
    expect(coordinator.tryCancel("2")).toBe(CancelOutcome.notRunning);
    fake.release.open();
    await coordinator.current;
    expect(coordinator.tryCancel("1")).toBe(CancelOutcome.notRunning);
  });

  it("should refuse a cancel while it stores a run that threw as failed, without aborting it", async () => {
    const fake = new FakeService();
    fake.runError = new TypeError("synthetic");
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();
    const answers: string[] = [];
    fake.onFail = () => answers.push(coordinator.tryCancel("1"));

    fake.release.open();
    await coordinator.current;

    expect(answers).toEqual([CancelOutcome.finishing]);
    expect(fake.signals[0]?.aborted, "the run is stored failed, not cancelled").toBe(false);
    expect(fake.failed.map((failed) => failed.runId)).toEqual(["1"]);
  });

  it("should refuse a cancel while it stores as failed a run it could not read back", async () => {
    const fake = new FakeService();
    fake.getError = new Error("read");
    const coordinator = coordinatorOver(fake);
    const answers: string[] = [];
    fake.onFail = () => answers.push(coordinator.tryCancel("1"));

    await expect(coordinator.tryStart(request)).rejects.toThrow("read");

    expect(answers).toEqual([CancelOutcome.finishing]);
  });

  it("should keep accepting a cancel it already accepted, though the run was going to save", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();

    expect(coordinator.tryCancel("1")).toBe(CancelOutcome.accepted);
    expect(fake.signals[0]?.aborted).toBe(true);
    expect(coordinator.tryCancel("1"), "the run is stopping, not finishing").toBe(CancelOutcome.accepted);
    fake.release.open();
    await coordinator.current;
  });

  it("should abort the run going when the API stops, and wait for it to end", async () => {
    const fake = new FakeService();
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);
    await Promise.resolve();

    const stopped = coordinator.stop();
    expect(fake.signals[0]?.aborted).toBe(true);
    fake.release.open();
    await stopped;
    expect(coordinator.isRunning).toBe(false);
  });

  it("should store the run as failed when it throws, and free the gate", async () => {
    const fake = new FakeService();
    fake.runError = new TypeError("connection string postgres://secret");
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);

    fake.release.open();
    await coordinator.current;

    expect(fake.failed).toEqual([
      { runId: "1", reason: "The run stopped on an error in the API; the log names its type." },
    ]);
    expect(coordinator.isRunning).toBe(false);
  });

  it("should not reject when the failed run cannot be stored either", async () => {
    const fake = new FakeService();
    fake.runError = new Error("run");
    fake.failError = new Error("store");
    const coordinator = coordinatorOver(fake);
    await coordinator.tryStart(request);

    fake.release.open();
    await expect(coordinator.current).resolves.toBeUndefined();
    expect(coordinator.isRunning).toBe(false);
  });

  it("should store a stored run as failed, free the gate and rethrow when it cannot be read back", async () => {
    const fake = new FakeService();
    fake.getError = new Error("read");
    const coordinator = coordinatorOver(fake);

    await expect(coordinator.tryStart(request)).rejects.toThrow("read");

    expect(fake.failed.map((failed) => failed.runId)).toEqual(["1"]);
    expect(coordinator.isRunning).toBe(false);
    expect(coordinator.progressOf("1")).toBeNull();
  });
});

describe("closeInterruptedBacktests", () => {
  it("should close the runs a stopped API left running", async () => {
    const fake = new FakeService();
    let closed = 0;
    const counting = {
      cancelInterrupted: async () => {
        closed = await fake.cancelInterrupted();
        return closed;
      },
    } as unknown as BacktestService;

    await closeInterruptedBacktests(counting, silentLogger());

    expect(closed).toBe(2);
  });

  it("should not stop the start when the store is down", async () => {
    const fake = new FakeService();
    fake.failError = new Error("down");

    await expect(
      closeInterruptedBacktests(fake as unknown as BacktestService, silentLogger()),
    ).resolves.toBeUndefined();
  });
});
