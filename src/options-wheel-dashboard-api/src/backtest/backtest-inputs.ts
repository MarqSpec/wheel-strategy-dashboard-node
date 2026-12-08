import { type DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { type RuleSet } from "../rules/rule-set.js";
import { type FillModel } from "./fill-model.js";

// reference: REQUIREMENTS.md FR-14, NFR-5;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestInputs.cs.
// The .NET file also declares `BacktestMarket`; here that lives in `market-rows.ts`.

const zero = Decimal.from(0);

// The characters .NET's `string.IsNullOrWhiteSpace` counts: JavaScript's `\s` less U+FEFF, plus U+0085.
const blank = /^(?:(?!\uFEFF)[\s\u0085])*$/u;

/** The fields of one backtest's inputs, as the `BacktestInputs` constructor takes them. */
export interface BacktestInputsInit {
  /** The underlyings to run the Wheel on. */
  readonly tickers: readonly string[] | null;
  /** The first session of the run. */
  readonly from: DateOnly;
  /** The last session of the run. */
  readonly to: DateOnly;
  /** The cash budget, in dollars: every put's collateral comes out of it. */
  readonly startingCash: Decimal;
  /** The rule set simulated: the same one Positions and History read (D-11). */
  readonly rules: RuleSet | null;
  /** The fill model (D-12). */
  readonly fill: FillModel | null;
  /** The spread applied around each bar's close, in percent of the close (D-10). */
  readonly spreadPercent: Decimal;
}

/**
 * Everything one backtest is run on besides its market data; the same inputs give the same result (NFR-5). The
 * tickers, rules and fill may be null, as a request body can leave them, and `errors()` names each.
 */
export class BacktestInputs implements BacktestInputsInit {
  readonly tickers: readonly string[] | null;
  readonly from: DateOnly;
  readonly to: DateOnly;
  readonly startingCash: Decimal;
  readonly rules: RuleSet | null;
  readonly fill: FillModel | null;
  readonly spreadPercent: Decimal;

  constructor(init: BacktestInputsInit) {
    this.tickers = init.tickers;
    this.from = init.from;
    this.to = init.to;
    this.startingCash = init.startingCash;
    this.rules = init.rules;
    this.fill = init.fill;
    this.spreadPercent = init.spreadPercent;
  }

  /** A copy with the fields given replaced, as the .NET record's `with` makes. */
  with(overrides: Partial<BacktestInputsInit>): BacktestInputs {
    const fields: BacktestInputsInit = {
      tickers: this.tickers,
      from: this.from,
      to: this.to,
      startingCash: this.startingCash,
      rules: this.rules,
      fill: this.fill,
      spreadPercent: this.spreadPercent,
    };
    return new BacktestInputs({ ...fields, ...overrides });
  }

  /** Every way the inputs are not valid, as a sentence each; empty when they are valid. */
  errors(): string[] {
    const errors: string[] = [];
    if (this.tickers === null || this.tickers.length === 0 || this.tickers.some((ticker) => blank.test(ticker))) {
      errors.push("A run needs at least one ticker, and none may be blank.");
    }
    if (this.from.dayNumber > this.to.dayNumber) {
      errors.push("The first date is after the last.");
    }
    if (this.startingCash.lessThanOrEqual(zero)) {
      errors.push("The starting cash must be above 0.");
    }
    if (this.spreadPercent.lessThan(zero)) {
      errors.push("The data spread cannot be negative.");
    }
    errors.push(...(this.rules?.validate() ?? ["A run needs a rule set."]));
    errors.push(...(this.fill?.errors() ?? ["A run needs a fill model."]));
    return errors;
  }
}
