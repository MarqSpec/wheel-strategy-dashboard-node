import { isLegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { type RuleRow } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, Cutoffs, EntryRules, RuleSet } from "../rules/rule-set.js";
import { camel } from "../scanner/scan-view.js";
import { type DataFreshness, type RunStatus } from "../scanner/scan-store.js";
import { utcInstant, utcInstantOrNull } from "../utc-instant.js";
import { type BacktestDataSettings } from "./backtest-data-request.js";
import { type EquityPoint, type SimulatedLeg } from "./backtest-result.js";
import { FillModel } from "./fill-model.js";

// reference: REQUIREMENTS.md FR-14, FR-15, FR-17, FR-20;
// Ported from the .NET version: Core/Backtest/BacktestRunView.cs (the request, progress,
// statistics, summary, cycle and run records), and the JSON `BacktestService` stores its documents in and the
// backtest routes answer with: `System.Text.Json` web defaults, camelCase enums, every null written.

/** A sample under this many is thin, and is shown flagged (FR-20): `AccuracyMeasures.ThinBelow`. */
export const thinBelow = 20;

/**
 * A request to run a backtest. A value left out takes its default; every one is checked before the run starts. A
 * ticker may be null, as a JSON array can hold one; it is refused.
 */
export interface BacktestRequest {
  readonly tickers: readonly (string | null)[] | null;
  readonly from: DateOnly | null;
  readonly to: DateOnly | null;
  readonly startingCash: Decimal | null;
  /** The saved rule set to simulate, as its id's text; the default rule set when null. */
  readonly ruleSetId: string | null;
  /** The share of the spread a fill gives up (D-12); 0.25 when null. */
  readonly spreadFraction: Decimal | null;
  /** The commission on each contract sold or bought back; 0 when null. */
  readonly commissionPerContract: Decimal | null;
}

/** The fill model a request asks for, defaults filled in: `BacktestRequest.ToFillModel`. */
export function fillModelOf(request: BacktestRequest): FillModel {
  return new FillModel({
    spreadFraction: request.spreadFraction ?? FillModel.default.spreadFraction,
    commissionPerContract: request.commissionPerContract ?? FillModel.default.commissionPerContract,
  });
}

/** Which part of a run is going. */
export const BacktestStep = {
  /** Loading the tickers' history, or reading it from the cache (FR-13). */
  loading: "loading",
  /** Replaying the Wheel over it. */
  simulating: "simulating",
} as const;

export type BacktestStep = (typeof BacktestStep)[keyof typeof BacktestStep];

/** How far a running backtest has got: tickers loaded so far (every ticker while simulating) of the run's total. */
export interface BacktestProgress {
  readonly step: BacktestStep;
  readonly done: number;
  readonly total: number;
}

/** A completed run's statistics, each with its sample size (FR-15, FR-20). Ratios are fractions: 0.1 is 10%. */
export interface BacktestStatistics {
  readonly endingEquity: Decimal;
  readonly totalReturn: Decimal;
  readonly annualizedReturn: Decimal | null;
  readonly maxDrawdown: Decimal;
  readonly assignmentCount: number;
  readonly calledAwayCount: number;
  readonly cycleCount: number;
  readonly closedCycleCount: number;
  readonly tradingDays: number;
}

/** One stored run as the run list shows it, newest first. */
export interface BacktestRunSummary {
  readonly id: string;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly status: RunStatus;
  readonly stopReason: string | null;
  readonly ruleSetId: string;
  readonly ruleSetName: string;
  readonly tickers: readonly string[];
  readonly from: DateOnly;
  readonly to: DateOnly;
  readonly startingCash: Decimal;
  /** The least live of the data read (FR-17); null before any was read. */
  readonly freshness: DataFreshness | null;
  /** The results; null until it completes. */
  readonly statistics: BacktestStatistics | null;
}

/** One simulated cycle as stored. */
export interface BacktestCycleView {
  readonly underlying: string;
  readonly openedOn: DateOnly;
  readonly closedOn: DateOnly | null;
  readonly collateral: Decimal;
  readonly netPremium: Decimal;
  readonly dividends: Decimal;
  readonly realizedPnl: Decimal | null;
  readonly realizedReturn: Decimal | null;
  readonly legs: readonly SimulatedLeg[];
}

/** One stored run with everything it was run on and everything it came to (FR-14, FR-15). */
export interface BacktestRunView {
  readonly summary: BacktestRunSummary;
  readonly rules: RuleSet;
  readonly fill: FillModel;
  readonly data: BacktestDataSettings;
  readonly dataFrom: DateOnly | null;
  readonly dataTo: DateOnly | null;
  readonly assumptions: readonly string[];
  readonly thinBelow: number;
  /** How far it has got while it runs; null once it has stopped. */
  readonly progress: BacktestProgress | null;
  /** Every simulated cycle, in the order they opened; empty until it completes. */
  readonly cycles: readonly BacktestCycleView[];
  /** The equity curve, one point per session; empty until it completes. */
  readonly equity: readonly EquityPoint[];
}

// --- The documents a run is stored with -------------------------------------------------------------------------

/** A JSON number's own text, so a decimal keeps its scale and a long its digits. */
class JsonNumber {
  constructor(readonly source: string) {}
}

/** Parses `text`, every number kept as its text. */
function parseDocument(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
    typeof value === "number" && context !== undefined ? new JsonNumber(context.source) : value,
  );
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`A stored backtest's ${what} is not an object.`);
  }
  return value as Record<string, unknown>;
}

function decimalOf(value: unknown, what: string): Decimal {
  if (!(value instanceof JsonNumber)) {
    throw new Error(`A stored backtest's ${what} is not a number.`);
  }
  return Decimal.fromJson(value.source);
}

function decimalOrNullOf(value: unknown, what: string): Decimal | null {
  return value === null ? null : decimalOf(value, what);
}

function integerOf(value: unknown, what: string): number {
  const number = value instanceof JsonNumber ? Number(value.source) : Number.NaN;
  if (!Number.isInteger(number)) {
    throw new Error(`A stored backtest's ${what} is not an integer.`);
  }
  return number;
}

function dateOf(value: unknown, what: string): DateOnly {
  if (typeof value !== "string") {
    throw new Error(`A stored backtest's ${what} is not a date.`);
  }
  return DateOnly.parse(value);
}

/**
 * The rule set a run stores, as `JsonSerializer.Serialize(ruleSet.Rules)` writes it: the saved row's decimals as
 * Postgres keeps them (`0.200000`), or, for the default rule set the run has just added, as `RuleSet.Default` holds
 * them.
 */
export function rulesJsonOf(rule: RuleRow | null): string {
  if (rule === null) {
    return defaultRulesJson;
  }
  return (
    `{"entry":{"minDaysToExpiry":${String(rule.minDaysToExpiry)},"maxDaysToExpiry":${String(rule.maxDaysToExpiry)},` +
    `"minDelta":${Decimal.fromJson(rule.minDelta).toJson()},"maxDelta":${Decimal.fromJson(rule.maxDelta).toJson()},` +
    `"minOpenInterest":${String(rule.minOpenInterest)},"maxSpreadPercent":${Decimal.fromJson(rule.maxSpreadPercent).toJson()}},` +
    `"cutoffs":{"profitTakePercent":${Decimal.fromJson(rule.profitTakePercent).toJson()},` +
    `"rollAtDaysToExpiry":${String(rule.rollAtDaysToExpiry)},"rollWhenStrikeTested":${String(rule.rollWhenStrikeTested)},` +
    `"stopLossMultiple":${Decimal.fromJson(rule.stopLossMultiple).toJson()}}}`
  );
}

/** `RuleSet.Default` as `System.Text.Json` writes it: the decimal literals `0.20m`, `0.30m`, `10m`, `50m` and `2m`. */
const defaultRulesJson =
  '{"entry":{"minDaysToExpiry":30,"maxDaysToExpiry":45,"minDelta":0.20,"maxDelta":0.30,"minOpenInterest":100,"maxSpreadPercent":10},' +
  '"cutoffs":{"profitTakePercent":50,"rollAtDaysToExpiry":21,"rollWhenStrikeTested":true,"stopLossMultiple":2}}';

/** The rule set a run stored. */
export function rulesFromJson(text: string): RuleSet {
  const document = record(JSON.parse(text), "rules");
  const entry = record(document["entry"], "entry rules");
  const cutoffs = record(document["cutoffs"], "cutoffs");
  const number = (source: Record<string, unknown>, name: string): number => {
    const value = source[name];
    if (typeof value !== "number") {
      throw new Error(`A stored backtest's ${name} is not a number.`);
    }
    return value;
  };
  const strikeTested = cutoffs["rollWhenStrikeTested"];
  if (typeof strikeTested !== "boolean") {
    throw new Error("A stored backtest's rollWhenStrikeTested is not a boolean.");
  }
  return new RuleSet({
    entry: new EntryRules({
      minDaysToExpiry: number(entry, "minDaysToExpiry"),
      maxDaysToExpiry: number(entry, "maxDaysToExpiry"),
      minDelta: number(entry, "minDelta"),
      maxDelta: number(entry, "maxDelta"),
      minOpenInterest: number(entry, "minOpenInterest"),
      maxSpreadPercent: number(entry, "maxSpreadPercent"),
    }),
    cutoffs: new Cutoffs({
      profitTakePercent: number(cutoffs, "profitTakePercent"),
      rollAtDaysToExpiry: number(cutoffs, "rollAtDaysToExpiry"),
      rollWhenStrikeTested: strikeTested,
      stopLossMultiple: number(cutoffs, "stopLossMultiple"),
    }),
  });
}

/** The fill model a run stores. */
export function fillJson(fill: FillModel): string {
  return `{"spreadFraction":${fill.spreadFraction.toJson()},"commissionPerContract":${fill.commissionPerContract.toJson()}}`;
}

/** The fill model a run stored. */
export function fillFromJson(text: string): FillModel {
  const document = record(parseDocument(text), "fill model");
  return new FillModel({
    spreadFraction: decimalOf(document["spreadFraction"], "spread fraction"),
    commissionPerContract: decimalOf(document["commissionPerContract"], "commission per contract"),
  });
}

/** The assumptions a run stored. */
export function assumptionsFromJson(text: string): string[] {
  const document: unknown = JSON.parse(text);
  if (!Array.isArray(document) || !document.every((item) => typeof item === "string")) {
    throw new Error("A stored backtest's assumptions are not a list of sentences.");
  }
  return document;
}

/** The equity curve a completed run stores. */
export function equityJson(points: readonly EquityPoint[]): string {
  return `[${points.map((point) => `{"date":"${point.date.toString()}","equity":${point.equity.toJson()}}`).join(",")}]`;
}

/** The equity curve a completed run stored. */
export function equityFromJson(text: string): EquityPoint[] {
  const document = parseDocument(text);
  if (!Array.isArray(document)) {
    throw new Error("A stored backtest's equity curve is not a list.");
  }
  return document.map((item) => {
    const point = record(item, "equity point");
    return { date: dateOf(point["date"], "equity date"), equity: decimalOf(point["equity"], "equity") };
  });
}

/** One cycle's legs as a run stores them: every field of `SimulatedLeg`, its enums camelCase. */
export function legsJson(legs: readonly SimulatedLeg[]): string {
  const decimal = (value: Decimal | null): string => (value === null ? "null" : value.toJson());
  const text = (value: string | null): string => (value === null ? "null" : JSON.stringify(value));
  return `[${legs
    .map(
      (leg) =>
        `{"date":"${leg.date.toString()}","kind":${text(leg.kind)},"right":${text(leg.right)},` +
        `"strike":${leg.strike.toJson()},"expiry":"${leg.expiry.toString()}","contracts":${String(leg.contracts)},` +
        `"pricePerShare":${leg.pricePerShare.toJson()},"fees":${leg.fees.toJson()},` +
        `"underlyingClose":${leg.underlyingClose.toJson()},"reason":${text(leg.reason)},` +
        `"buyBackPerShare":${decimal(leg.buyBackPerShare)},"rolledFromStrike":${decimal(leg.rolledFromStrike)},` +
        `"rolledFromExpiry":${text(leg.rolledFromExpiry?.toString() ?? null)}}`,
    )
    .join(",")}]`;
}

const cutoffKinds: ReadonlySet<string> = new Set(Object.values(CutoffKind));

/** One cycle's legs as a run stored them. */
export function legsFromJson(text: string): SimulatedLeg[] {
  const document = parseDocument(text);
  if (!Array.isArray(document)) {
    throw new Error("A stored backtest's legs are not a list.");
  }
  return document.map((item) => {
    const leg = record(item, "leg");
    const kind = leg["kind"];
    const right = leg["right"];
    const reason = leg["reason"];
    if (typeof kind !== "string" || !isLegKind(kind)) {
      throw new Error("A stored backtest's leg kind is not one.");
    }
    if (right !== OptionRight.put && right !== OptionRight.call) {
      throw new Error("A stored backtest's option right is not one.");
    }
    if (reason !== null && (typeof reason !== "string" || !cutoffKinds.has(reason))) {
      throw new Error("A stored backtest's cutoff is not one.");
    }
    const rolledFromExpiry = leg["rolledFromExpiry"];
    return {
      date: dateOf(leg["date"], "leg date"),
      kind,
      right,
      strike: decimalOf(leg["strike"], "strike"),
      expiry: dateOf(leg["expiry"], "expiry"),
      contracts: integerOf(leg["contracts"], "contracts"),
      pricePerShare: decimalOf(leg["pricePerShare"], "price per share"),
      fees: decimalOf(leg["fees"], "fees"),
      underlyingClose: decimalOf(leg["underlyingClose"], "underlying close"),
      reason: reason as CutoffKind | null,
      buyBackPerShare: decimalOrNullOf(leg["buyBackPerShare"], "buy-back"),
      rolledFromStrike: decimalOrNullOf(leg["rolledFromStrike"], "rolled-from strike"),
      rolledFromExpiry: rolledFromExpiry === null ? null : dateOf(rolledFromExpiry, "rolled-from expiry"),
    };
  });
}

// --- The wire ----------------------------------------------------------------------------------------------------

/** A run or summary as the routes answer it: camelCase, every null written. */
export type BacktestJson = Record<string, unknown>;

function money(value: Decimal): number {
  return value.toNumber();
}

function moneyOrNull(value: Decimal | null): number | null {
  return value === null ? null : value.toNumber();
}

/** The run as the run list shows it. */
export function backtestSummaryJson(summary: BacktestRunSummary): BacktestJson {
  const statistics = summary.statistics;
  return {
    id: Number(summary.id),
    startedAt: utcInstant(summary.startedAt),
    completedAt: utcInstantOrNull(summary.completedAt),
    status: camel(summary.status),
    stopReason: summary.stopReason,
    ruleSetId: Number(summary.ruleSetId),
    ruleSetName: summary.ruleSetName,
    tickers: [...summary.tickers],
    from: summary.from.toString(),
    to: summary.to.toString(),
    startingCash: money(summary.startingCash),
    freshness: summary.freshness === null ? null : camel(summary.freshness),
    statistics:
      statistics === null
        ? null
        : {
            endingEquity: money(statistics.endingEquity),
            totalReturn: money(statistics.totalReturn),
            annualizedReturn: moneyOrNull(statistics.annualizedReturn),
            maxDrawdown: money(statistics.maxDrawdown),
            assignmentCount: statistics.assignmentCount,
            calledAwayCount: statistics.calledAwayCount,
            cycleCount: statistics.cycleCount,
            closedCycleCount: statistics.closedCycleCount,
            tradingDays: statistics.tradingDays,
          },
  };
}

function legJson(leg: SimulatedLeg): BacktestJson {
  return {
    date: leg.date.toString(),
    kind: leg.kind,
    right: leg.right,
    strike: money(leg.strike),
    expiry: leg.expiry.toString(),
    contracts: leg.contracts,
    pricePerShare: money(leg.pricePerShare),
    fees: money(leg.fees),
    underlyingClose: money(leg.underlyingClose),
    reason: leg.reason,
    buyBackPerShare: moneyOrNull(leg.buyBackPerShare),
    rolledFromStrike: moneyOrNull(leg.rolledFromStrike),
    rolledFromExpiry: leg.rolledFromExpiry?.toString() ?? null,
  };
}

/** One stored run with everything it was run on and came to, as `GET /api/backtest/runs/{id}` answers it. */
export function backtestRunJson(view: BacktestRunView): BacktestJson {
  const entry = view.rules.entry;
  const cutoffs = view.rules.cutoffs;
  return {
    summary: backtestSummaryJson(view.summary),
    rules: {
      entry:
        entry === null
          ? null
          : {
              minDaysToExpiry: entry.minDaysToExpiry,
              maxDaysToExpiry: entry.maxDaysToExpiry,
              minDelta: entry.minDelta,
              maxDelta: entry.maxDelta,
              minOpenInterest: entry.minOpenInterest,
              maxSpreadPercent: entry.maxSpreadPercent,
            },
      cutoffs:
        cutoffs === null
          ? null
          : {
              profitTakePercent: cutoffs.profitTakePercent,
              rollAtDaysToExpiry: cutoffs.rollAtDaysToExpiry,
              rollWhenStrikeTested: cutoffs.rollWhenStrikeTested,
              stopLossMultiple: cutoffs.stopLossMultiple,
            },
    },
    fill: {
      spreadFraction: money(view.fill.spreadFraction),
      commissionPerContract: money(view.fill.commissionPerContract),
    },
    data: {
      riskFreeRate: money(view.data.riskFreeRate),
      spreadPercent: money(view.data.spreadPercent),
      strikeBandPercent: money(view.data.strikeBandPercent),
      feed: view.data.feed,
    },
    dataFrom: view.dataFrom?.toString() ?? null,
    dataTo: view.dataTo?.toString() ?? null,
    assumptions: [...view.assumptions],
    thinBelow: view.thinBelow,
    progress: view.progress === null ? null : { ...view.progress },
    cycles: view.cycles.map((cycle) => ({
      underlying: cycle.underlying,
      openedOn: cycle.openedOn.toString(),
      closedOn: cycle.closedOn?.toString() ?? null,
      collateral: money(cycle.collateral),
      netPremium: money(cycle.netPremium),
      dividends: money(cycle.dividends),
      realizedPnl: moneyOrNull(cycle.realizedPnl),
      realizedReturn: moneyOrNull(cycle.realizedReturn),
      legs: cycle.legs.map(legJson),
    })),
    equity: view.equity.map((point) => ({ date: point.date.toString(), equity: money(point.equity) })),
  };
}
