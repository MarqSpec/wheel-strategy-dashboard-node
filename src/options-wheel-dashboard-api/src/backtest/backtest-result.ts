import { type LegKind } from "../ledger/leg-kind.js";
import { type DateOnly } from "../market-data/date-only.js";
import { type OptionRight } from "../market-data/types.js";
import { type Decimal } from "../rules/decimal.js";
import { type CutoffKind } from "../rules/rule-set.js";

// reference: REQUIREMENTS.md FR-14, FR-15, FR-20;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestResult.cs.
// The run view the web client reads (src/web/src/api/backtest.ts) is built from these: its `cycleCount` is
// `cycles.length`.

/** What one backtest came to. Ratios are fractions: 0.1 is 10%. Every statistic comes with its sample size. */
export interface BacktestResult {
  /** Every simulated cycle, in the order they opened. */
  readonly cycles: readonly SimulatedCycle[];
  /** The account's value at each session's close. */
  readonly equity: readonly EquityPoint[];
  /** The account's value at the last session's close; the starting cash when there was none. */
  readonly endingEquity: Decimal;
  /** Ending equity over starting cash, less one. */
  readonly totalReturn: Decimal;
  /** The total return compounded to a 365-day year; null when the data spans under a day or the account was wiped out. */
  readonly annualizedReturn: Decimal | null;
  /** The largest fall from a peak, the starting cash included, as a fraction of that peak. */
  readonly maxDrawdown: Decimal;
  /** How many puts were assigned. */
  readonly assignmentCount: number;
  /** How many covered calls were assigned, selling the shares. */
  readonly calledAwayCount: number;
  /** How many cycles closed before the run ended: the sample the realized returns are over. */
  readonly closedCycleCount: number;
  /** How many sessions the run covered: the equity curve's sample size. */
  readonly tradingDays: number;
  /** The first session with data; null when there was none. */
  readonly dataFrom: DateOnly | null;
  /** The last session with data; null when there was none. */
  readonly dataTo: DateOnly | null;
  /** Every assumption the simulation applied, in plain words (FR-14). */
  readonly assumptions: readonly string[];
}

/** The account's value at one session's close: cash, plus shares at the close, less open options at their last close. */
export interface EquityPoint {
  readonly date: DateOnly;
  readonly equity: Decimal;
}

/** One simulated Wheel cycle: a put sold, through any assignment and calls, until it closes or the run ends. */
export interface SimulatedCycle {
  /** The ticker. */
  readonly underlying: string;
  /** The session the first put was sold. */
  readonly openedOn: DateOnly;
  /** The session it closed; null when it was still open at the end of the run. */
  readonly closedOn: DateOnly | null;
  /** The most cash the cycle's puts secured at once: 100 × strike. */
  readonly collateral: Decimal;
  /** Every premium received less every buy-back and commission, in dollars. */
  readonly netPremium: Decimal;
  /** The dividends credited on the cycle's shares, in dollars. */
  readonly dividends: Decimal;
  /** Net premium, dividends and the shares' gain or loss, in dollars; null while the cycle is open. */
  readonly realizedPnl: Decimal | null;
  /** The realized P&L over the collateral; null while the cycle is open. */
  readonly realizedReturn: Decimal | null;
  /** The cycle's trades, in order. */
  readonly legs: readonly SimulatedLeg[];
}

/** One simulated trade of a cycle. Prices are per share; one contract each. */
export interface SimulatedLeg {
  /** The session it happened at the close of. */
  readonly date: DateOnly;
  /** What happened. */
  readonly kind: LegKind;
  /** The option's right. */
  readonly right: OptionRight;
  /** The option's strike; after a roll, the new option's. */
  readonly strike: Decimal;
  /** The option's expiry; after a roll, the new option's. */
  readonly expiry: DateOnly;
  /** The contracts traded. */
  readonly contracts: number;
  /** The fill: a sale's price or a buy-back's; 0 for an expiry, assignment or called away. */
  readonly pricePerShare: Decimal;
  /** The commission paid, in dollars. */
  readonly fees: Decimal;
  /** The underlying's close that session. */
  readonly underlyingClose: Decimal;
  /** The cutoff that fired, for a buy-back or roll; null otherwise. */
  readonly reason: CutoffKind | null;
  /** For a roll, what the old option was bought back at; null otherwise. */
  readonly buyBackPerShare: Decimal | null;
  /** For a roll, the old option's strike; null otherwise. */
  readonly rolledFromStrike: Decimal | null;
  /** For a roll, the old option's expiry; null otherwise. */
  readonly rolledFromExpiry: DateOnly | null;
}
