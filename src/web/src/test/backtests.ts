import type { BacktestRunSummary, BacktestRunView } from "../api/backtest.ts";

// Synthetic backtests for the component tests, shaped as the Backtest routes answer. Every ticker and figure is made
// up.

const assumptions = [
  "No historical option quotes: each bar's close is taken as mid, with a spread of 5% of mid applied.",
  "A sale fills at mid − 25% of the spread and a buy-back at mid + 25% of the spread, each with a commission of 0.00 per contract; an expiry, an assignment and a call-away carry none.",
  "Assignment happens only at expiry, when the option closes in the money at the underlying's close that session; early assignment is not modelled.",
];

/** A run's list entry; complete, over ACME and GLBX, unless told otherwise. */
export function backtestSummary(partial: Partial<BacktestRunSummary> = {}): BacktestRunSummary {
  return {
    id: 7,
    startedAt: "2026-12-08T14:52:00Z",
    completedAt: "2026-12-08T14:53:10Z",
    status: "complete",
    stopReason: null,
    ruleSetId: 1,
    ruleSetName: "Default",
    tickers: ["ACME", "GLBX"],
    from: "2026-03-02",
    to: "2026-06-30",
    startingCash: 25000,
    freshness: "delayed",
    statistics: {
      endingEquity: 26459.66,
      totalReturn: 0.058386,
      annualizedReturn: 0.188392,
      maxDrawdown: 0.015098,
      assignmentCount: 2,
      calledAwayCount: 1,
      cycleCount: 18,
      closedCycleCount: 16,
      tradingDays: 87,
    },
    ...partial,
  };
}

/** A completed run with three cycles: one profit-taken, one called away, one open at the end. */
export function backtestRun(
  partial: Partial<BacktestRunView> = {},
  summary: Partial<BacktestRunSummary> = {},
): BacktestRunView {
  return {
    summary: backtestSummary(summary),
    fill: { spreadFraction: 0.25, commissionPerContract: 0 },
    data: { riskFreeRate: 0.04, spreadPercent: 5, strikeBandPercent: 30 },
    dataFrom: "2026-03-02",
    dataTo: "2026-06-30",
    assumptions,
    thinBelow: 20,
    progress: null,
    cycles: [
      {
        underlying: "ACME",
        openedOn: "2026-03-02",
        closedOn: "2026-03-10",
        collateral: 3800,
        netPremium: 63.91,
        dividends: 0,
        realizedPnl: 63.91,
        realizedReturn: 0.016819,
        legs: [
          leg({ date: "2026-03-02", kind: "sellCashSecuredPut", pricePerShare: 1.04 }),
          leg({ date: "2026-03-10", kind: "buyToClose", pricePerShare: 0.38, reason: "profitTake" }),
        ],
      },
      {
        underlying: "GLBX",
        openedOn: "2026-03-02",
        closedOn: "2026-05-15",
        collateral: 6000,
        netPremium: 310.4,
        dividends: 12,
        realizedPnl: 402.75,
        realizedReturn: 0.067125,
        legs: [
          leg({ date: "2026-03-02", kind: "sellCashSecuredPut", strike: 60 }),
          leg({ date: "2026-04-03", kind: "assignment", strike: 60, pricePerShare: 0 }),
          leg({ date: "2026-04-06", kind: "sellCoveredCall", right: "call", strike: 62, expiry: "2026-05-15" }),
          leg({
            date: "2026-05-15",
            kind: "calledAway",
            right: "call",
            strike: 62,
            expiry: "2026-05-15",
            pricePerShare: 0,
          }),
        ],
      },
      {
        underlying: "ACME",
        openedOn: "2026-06-01",
        closedOn: null,
        collateral: 3900,
        netPremium: 98.1,
        dividends: 0,
        realizedPnl: null,
        realizedReturn: null,
        legs: [leg({ date: "2026-06-01", kind: "sellCashSecuredPut", strike: 39, expiry: "2026-07-10" })],
      },
    ],
    equity: [
      { date: "2026-03-02", equity: 24998.04 },
      { date: "2026-04-15", equity: 25480.1 },
      { date: "2026-06-30", equity: 26459.66 },
    ],
    ...partial,
  };
}

/** A run still loading its history: one of two tickers loaded. */
export function runningRun(id = 8): BacktestRunView {
  return backtestRun(
    { progress: { step: "loading", done: 1, total: 2 }, cycles: [], equity: [], dataFrom: null, dataTo: null },
    { id, status: "running", completedAt: null, freshness: null, statistics: null },
  );
}

function leg(partial: Partial<BacktestRunView["cycles"][number]["legs"][number]>) {
  return {
    date: "2026-03-02",
    kind: "sellCashSecuredPut" as const,
    right: "put" as const,
    strike: 38,
    expiry: "2026-04-03",
    contracts: 1,
    pricePerShare: 1.2,
    fees: 0,
    underlyingClose: 41.2,
    reason: null,
    ...partial,
  };
}
