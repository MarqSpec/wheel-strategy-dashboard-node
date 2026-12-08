import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { RuleSet } from "../rules/rule-set.js";
import { BacktestInputs } from "./backtest-inputs.js";
import { FillModel } from "./fill-model.js";

// reference: REQUIREMENTS.md FR-14, NFR-5;
// The .NET suite checks BacktestInputs.Errors() only through BacktestEngine.Run; these cases pin each of its sentences
// in the port of the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestInputs.cs.

const d = (text: string): Decimal => Decimal.parse(text);

const valid = new BacktestInputs({
  tickers: ["SYN"],
  from: DateOnly.of(2025, 1, 2),
  to: DateOnly.of(2025, 3, 14),
  startingCash: d("20000"),
  rules: RuleSet.default,
  fill: FillModel.default,
  spreadPercent: d("5"),
});

describe("BacktestInputs", () => {
  it("has no errors when every field is valid, a one-day run and a zero spread among them", () => {
    expect(valid.errors()).toEqual([]);
    expect(valid.with({ to: valid.from, spreadPercent: d("0") }).errors()).toEqual([]);
  });

  it.each([
    ["no tickers", { tickers: [] }, "A run needs at least one ticker, and none may be blank."],
    ["a null ticker list", { tickers: null }, "A run needs at least one ticker, and none may be blank."],
    ["a blank ticker", { tickers: ["SYN", " \t"] }, "A run needs at least one ticker, and none may be blank."],
    ["the dates reversed", { from: DateOnly.of(2025, 3, 15) }, "The first date is after the last."],
    ["no starting cash", { startingCash: d("0") }, "The starting cash must be above 0."],
    ["a negative data spread", { spreadPercent: d("-0.01") }, "The data spread cannot be negative."],
    ["no rule set", { rules: null }, "A run needs a rule set."],
    [
      "a rule set missing its cutoffs",
      { rules: new RuleSet({ cutoffs: null }) },
      "A rule set needs both its entry rules and its cutoffs.",
    ],
    ["no fill model", { fill: null }, "A run needs a fill model."],
    [
      "a fill model that is not valid",
      { fill: new FillModel({ spreadFraction: d("0.75") }) },
      "The spread fraction must be from 0 to 0.5.",
    ],
  ] as const)("names %s", (_name, overrides, error) => {
    expect(valid.with(overrides).errors()).toEqual([error]);
  });

  it("counts a ticker of a byte-order mark as not blank, as .NET's IsNullOrWhiteSpace does", () => {
    expect(valid.with({ tickers: ["\uFEFF"] }).errors()).toEqual([]);
    expect(valid.with({ tickers: ["\u0085"] }).errors()).toEqual([
      "A run needs at least one ticker, and none may be blank.",
    ]);
  });

  it("names every fault, in order", () => {
    const broken = valid.with({ tickers: [], startingCash: d("-1"), rules: null, fill: null });

    expect(broken.errors()).toEqual([
      "A run needs at least one ticker, and none may be blank.",
      "The starting cash must be above 0.",
      "A run needs a rule set.",
      "A run needs a fill model.",
    ]);
  });
});
