import { describe, expect, it } from "vitest";

import { DataFreshness, RunStatus } from "../scanner/scan-store.js";
import { type BacktestDataLoader } from "./backtest-data-loader.js";
import { type BacktestData, BacktestDataSettings } from "./backtest-data-request.js";
import { type BacktestResult } from "./backtest-result.js";
import { type BacktestRunRow, type BacktestRunStore } from "./backtest-run-store.js";
import { BacktestStep, fillJson, rulesJsonOf } from "./backtest-run-view.js";
import { BacktestService } from "./backtest-service.js";
import { FillModel } from "./fill-model.js";

// A run says `simulating` only as its simulation starts: once every load has read its bars back and the run has looked
// at its signal. Over a faked store and loader, so only the order of the run's steps is under test. The run marks
// itself finishing only after its last look at the signal, so a cancel that lands as the simulation returns stops it
// and is never refused.

/** A stored run of one ticker in `status`, with the default rules, fill model and data settings. */
function storedRun(status: RunStatus): BacktestRunRow {
  return {
    id: "1",
    startedAt: new Date("2026-07-01T15:30:00.000Z"),
    completedAt: null,
    status,
    stopReason: null,
    savedRuleSetId: "1",
    ruleSetName: "Default",
    tickers: ["ACME"],
    fromDate: "2026-01-05",
    toDate: "2026-01-30",
    startingCash: "100000",
    rulesJson: rulesJsonOf(null),
    fillModelJson: fillJson(FillModel.default),
    dataSettingsJson: new BacktestDataSettings().toJson(),
    assumptionsJson: "[]",
    freshness: null,
    dataFromDate: null,
    dataToDate: null,
    endingEquity: null,
    totalReturn: null,
    annualizedReturn: null,
    maxDrawdown: null,
    assignmentCount: null,
    calledAwayCount: null,
    closedCycleCount: null,
    tradingDays: null,
    equityJson: null,
  };
}

describe("BacktestService.run", () => {
  it("Run should not say simulating when a cancel lands as the load returns", async () => {
    let status: RunStatus = RunStatus.running;
    const store = {
      runById: (): Promise<BacktestRunRow> => Promise.resolve(storedRun(status)),
      finish: (_runId: string, ended: RunStatus): Promise<void> => {
        status = ended;
        return Promise.resolve();
      },
    } as unknown as BacktestRunStore;
    const cancel = new AbortController();
    const loader = {
      load: (): Promise<BacktestData> => {
        // The cancel lands on the turn the load returns, after its last look at the signal.
        cancel.abort();
        return Promise.resolve({
          tickers: [],
          freshness: DataFreshness.simulated,
          assumptions: [],
          histories: [
            { ticker: "ACME", sessions: [], optionBars: [], dividends: [], freshness: DataFreshness.simulated },
          ],
        } as unknown as BacktestData);
      },
    } as unknown as BacktestDataLoader;
    let simulated = false;
    const service = new BacktestService(
      store,
      loader,
      new BacktestDataSettings(),
      () => new Date("2026-07-01T15:30:00.000Z"),
      undefined,
      () => {
        simulated = true;
        return Promise.reject(new Error("the simulation should not start"));
      },
    );
    const steps: BacktestStep[] = [];

    const run = await service.run("1", cancel.signal, (progress) => {
      steps.push(progress.step);
    });

    expect(run.status).toBe(RunStatus.cancelled);
    expect(steps, "the run says loading and stops, without saying simulating").toEqual([BacktestStep.loading]);
    expect(simulated).toBe(false);
  });

  it("Run should store a cancel landing as the simulation returns as cancelled, never marked finishing", async () => {
    let status: RunStatus = RunStatus.running;
    let saves = 0;
    const store = {
      runById: (): Promise<BacktestRunRow> => Promise.resolve(storedRun(status)),
      finish: (_runId: string, ended: RunStatus): Promise<void> => {
        status = ended;
        return Promise.resolve();
      },
      transaction: (): Promise<void> => {
        saves += 1;
        return Promise.reject(new Error("the final save should not start"));
      },
    } as unknown as BacktestRunStore;
    const loader = {
      load: (): Promise<BacktestData> =>
        Promise.resolve({
          tickers: [],
          freshness: DataFreshness.simulated,
          assumptions: [],
          histories: [
            { ticker: "ACME", sessions: [], optionBars: [], dividends: [], freshness: DataFreshness.simulated },
          ],
        } as unknown as BacktestData),
    } as unknown as BacktestDataLoader;
    const cancel = new AbortController();
    const service = new BacktestService(
      store,
      loader,
      new BacktestDataSettings(),
      () => new Date("2026-07-01T15:30:00.000Z"),
      undefined,
      () => {
        // The cancel lands on the turn the simulation returns, after its last look at the signal and before the run's.
        cancel.abort();
        return Promise.resolve({ cycles: [] } as unknown as BacktestResult);
      },
    );
    let finishing = 0;

    const run = await service.run("1", cancel.signal, undefined, () => {
      finishing += 1;
    });

    expect(run.status, "the run's last look at its signal stops it").toBe(RunStatus.cancelled);
    expect(finishing, "a run the cancel stopped is never marked finishing, so no cancel is refused").toBe(0);
    expect(saves).toBe(0);
  });
});
