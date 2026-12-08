import { z } from "zod";

import { type KeySubmit } from "./apiKey.ts";
import { ApiError, request } from "./client.ts";

// The Backtest routes (INTERFACES.md): start a run, follow it, cancel it and read the stored runs, parsed
// at the boundary. A run simulates every trade; no call here places, changes or cancels an order (D-8).

export const RunStatus = z.enum(["running", "complete", "partial", "cancelled", "failed"]);
export type RunStatus = z.infer<typeof RunStatus>;

export const Freshness = z.enum(["live", "delayed", "simulated"]);
export type Freshness = z.infer<typeof Freshness>;

export const BacktestLegKind = z.enum([
  "sellCashSecuredPut",
  "buyToClose",
  "roll",
  "expire",
  "assignment",
  "sellCoveredCall",
  "calledAway",
  "sharesSold",
]);
export type BacktestLegKind = z.infer<typeof BacktestLegKind>;

const Statistics = z.object({
  endingEquity: z.number(),
  totalReturn: z.number(),
  annualizedReturn: z.number().nullable(),
  maxDrawdown: z.number(),
  assignmentCount: z.number(),
  calledAwayCount: z.number(),
  cycleCount: z.number(),
  closedCycleCount: z.number(),
  tradingDays: z.number(),
});
export type BacktestStatistics = z.infer<typeof Statistics>;

export const BacktestRunSummary = z.object({
  id: z.number(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  status: RunStatus,
  stopReason: z.string().nullable(),
  ruleSetId: z.number(),
  ruleSetName: z.string(),
  tickers: z.array(z.string()),
  from: z.string(),
  to: z.string(),
  startingCash: z.number(),
  freshness: Freshness.nullable(),
  statistics: Statistics.nullable(),
});
export type BacktestRunSummary = z.infer<typeof BacktestRunSummary>;

const Leg = z.object({
  date: z.string(),
  kind: BacktestLegKind,
  right: z.enum(["put", "call"]),
  strike: z.number(),
  expiry: z.string(),
  contracts: z.number(),
  pricePerShare: z.number(),
  fees: z.number(),
  underlyingClose: z.number(),
  reason: z.string().nullable(),
});
export type BacktestLeg = z.infer<typeof Leg>;

const Cycle = z.object({
  underlying: z.string(),
  openedOn: z.string(),
  closedOn: z.string().nullable(),
  collateral: z.number(),
  netPremium: z.number(),
  dividends: z.number(),
  realizedPnl: z.number().nullable(),
  realizedReturn: z.number().nullable(),
  legs: z.array(Leg),
});
export type BacktestCycle = z.infer<typeof Cycle>;

export const BacktestRunView = z.object({
  summary: BacktestRunSummary,
  fill: z.object({ spreadFraction: z.number(), commissionPerContract: z.number() }),
  data: z.object({ riskFreeRate: z.number(), spreadPercent: z.number(), strikeBandPercent: z.number() }),
  dataFrom: z.string().nullable(),
  dataTo: z.string().nullable(),
  assumptions: z.array(z.string()),
  thinBelow: z.number(),
  progress: z.object({ step: z.enum(["loading", "simulating"]), done: z.number(), total: z.number() }).nullable(),
  cycles: z.array(Cycle),
  equity: z.array(z.object({ date: z.string(), equity: z.number() })),
});
export type BacktestRunView = z.infer<typeof BacktestRunView>;

/** A run to start, as POST /api/backtest/runs takes it; a field left out takes the API's default. */
export interface BacktestRequest {
  tickers: string[];
  from: string;
  to: string;
  startingCash: number;
  ruleSetId?: number;
  spreadFraction?: number;
  commissionPerContract?: number;
}

/** How many past runs the tab lists. */
export const RUN_LIST_LIMIT = 20;

/** Starts a run; the answer is the stored run, running. */
export function startBacktest(body: BacktestRequest): Promise<BacktestRunView> {
  return request("POST", "/api/backtest/runs", BacktestRunView, body);
}

/** One run, with its progress while it runs. */
export function getBacktest(runId: number, signal?: AbortSignal): Promise<BacktestRunView> {
  return request("GET", `/api/backtest/runs/${runId}`, BacktestRunView, undefined, signal);
}

/** The stored runs, newest first. */
export function listBacktests(signal?: AbortSignal, submit?: KeySubmit): Promise<BacktestRunSummary[]> {
  return request(
    "GET",
    `/api/backtest/runs?limit=${RUN_LIST_LIMIT}`,
    z.array(BacktestRunSummary),
    undefined,
    signal,
    submit,
  );
}

/** Asks the running backtest to stop; the answer is the run as it stands. */
export function cancelBacktest(runId: number): Promise<BacktestRunView> {
  return request("POST", `/api/backtest/runs/${runId}/cancel`, BacktestRunView);
}

/**
 * How the detail of a cancel's 409 begins once the run has started storing how it ended, its result or a failure
 * (INTERFACES.md §D.1): the run was not stopped and ends as stored, complete or failed.
 */
export const CANCEL_FINISHING_CONFLICT = "Conflict: that backtest is already finishing";

/** Whether a refused cancel was refused because the run was already finishing, so it goes on to its end. */
export function isFinishingConflict(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && error.category === "Conflict" && error.message.startsWith(CANCEL_FINISHING_CONFLICT)
  );
}
