import { describe, expect, it } from "vitest";

import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, Cutoffs, OpenOption, RuleSet } from "../rules/rule-set.js";
import { DataFreshness } from "../scanner/scan-store.js";
import { ungroupDigits } from "../test/golden.js";
import { backtestAssumptions, firedCutoffs, ratioDecimals, roundRatio, runBacktest } from "./backtest-engine.js";
import { BacktestInputs } from "./backtest-inputs.js";
import { type BacktestResult, type SimulatedCycle, type SimulatedLeg } from "./backtest-result.js";
import { FillModel } from "./fill-model.js";
import {
  type BacktestDividend,
  type BacktestMarket,
  type BacktestOptionBar,
  type BacktestUnderlyingBar,
} from "./market-rows.js";

// reference: REQUIREMENTS.md FR-14, NFR-5, D-12;
// Ported from the .NET version's src/tests/MarqSpec.WheelStrategyDashboard.UnitTests/Backtest/
// BacktestEngineTests.cs: every case, with the same synthetic data and the same hand-checked figures. The
// FillModel cases are in fill-model.test.ts. Decimals are compared by value, through their canonical text.

const ticker = "SYN";
const d = (text: string): Decimal => Decimal.parse(text);
const text = (value: Decimal | null): string | null => value?.toString() ?? null;
const fill = new FillModel({ spreadFraction: d("0.25"), commissionPerContract: d("0.65") });
const rollAt35 = new RuleSet({ cutoffs: new Cutoffs({ rollAtDaysToExpiry: 35 }) });

/** Expects `actual` to be the decimal `expected` by value, whatever its scale. */
function expectDecimal(actual: Decimal | null | undefined, expected: string): void {
  expect(text(actual ?? null)).toBe(d(expected).toString());
}

// Two cycles, every figure worked by hand. The data spread is 5% of mid and the fill takes 25% of it, so a sale
// fills at mid − 1.25% of mid and a buy-back at mid + 1.25% of mid; each trade pays 0.65.
//   Jan 2  sell the 95 put (Feb 7) at 2.00 mid: 1.975 a share, credit 197.50 − 0.65 = 196.85. The 0.40-delta
//          put beside it fails the delta rule.
//   Jan 3  it is at 0.95 mid: buy-back 0.961875 ≤ the profit-take's 0.9875, so it is bought back for
//          96.1875 + 0.65 = 96.8375. Cycle 1 made 100.0125 on 9,500 collateral.
//   Jan 6  sell the 100 put (Feb 7) at 3.00 mid: 2.9625, credit 295.60.
//   Feb 7  expiry, the shares close at 97: assigned, 100 shares for 10,000.
//   Feb 10 sell the 102 call (Mar 14) at 1.50 mid: 1.48125, credit 147.475.
//   Feb 21 the 0.50 dividend that went ex on Feb 20 is credited: 50.
//   Mar 14 expiry, the shares close at 105: called away at 102, 10,200.
//   Cycle 2 made 295.60 + 147.475 + 50 + 200 = 693.075 on 10,000.
const jan2 = DateOnly.of(2025, 1, 2);
const jan3 = DateOnly.of(2025, 1, 3);
const jan6 = DateOnly.of(2025, 1, 6);
const feb7 = DateOnly.of(2025, 2, 7);
const feb10 = DateOnly.of(2025, 2, 10);
const feb21 = DateOnly.of(2025, 2, 21);
const mar14 = DateOnly.of(2025, 3, 14);

function day(date: DateOnly, close: string, underlying = ticker): BacktestUnderlyingBar {
  return {
    underlying,
    date,
    open: d(close),
    high: d(close),
    low: d(close),
    close: d(close),
    freshness: DataFreshness.simulated,
    feed: "synthetic",
  };
}

function option(
  right: OptionRight,
  date: DateOnly,
  strike: string,
  expiry: DateOnly,
  close: string,
  delta: string,
  underlying = ticker,
  volume = 10,
): BacktestOptionBar {
  return {
    underlying,
    right,
    date,
    strike: d(strike),
    expiry,
    close: d(close),
    volume,
    tradeCount: 5,
    underlyingClose: d("100"),
    riskFreeRate: null,
    impliedVolatility: d("0.30"),
    delta: d(delta),
    freshness: DataFreshness.simulated,
    feed: "synthetic",
    noTrade: false,
  };
}

function put(
  date: DateOnly,
  strike: string,
  expiry: DateOnly,
  close: string,
  delta: string,
  underlying = ticker,
): BacktestOptionBar {
  return option(OptionRight.put, date, strike, expiry, close, delta, underlying);
}

function call(
  date: DateOnly,
  strike: string,
  expiry: DateOnly,
  close: string,
  delta: string,
  underlying = ticker,
): BacktestOptionBar {
  return option(OptionRight.call, date, strike, expiry, close, delta, underlying);
}

function market(
  underlying: BacktestUnderlyingBar[],
  options: BacktestOptionBar[],
  dividends: BacktestDividend[] = [],
): BacktestMarket {
  return { underlying, options, dividends };
}

function inputs(cash: string, ...tickers: string[]): BacktestInputs {
  return new BacktestInputs({
    tickers: tickers.length > 0 ? tickers : [ticker],
    from: jan2,
    to: mar14,
    startingCash: d(cash),
    rules: RuleSet.default,
    fill,
    spreadPercent: d("5"),
  });
}

function inputsWithCommission(cash: string, commission: string): BacktestInputs {
  return inputs(cash).with({ fill: fill.with({ commissionPerContract: d(commission) }) });
}

function twoCycles(): BacktestMarket {
  return market(
    [
      day(jan2, "100"),
      day(jan3, "100"),
      day(jan6, "101"),
      day(feb7, "97"),
      day(feb10, "99"),
      day(feb21, "101"),
      day(mar14, "105"),
    ],
    [
      put(jan2, "95", feb7, "2.00", "-0.25"),
      put(jan2, "98", feb7, "3.40", "-0.40"),
      put(jan3, "95", feb7, "0.95", "-0.15"),
      put(jan6, "100", feb7, "3.00", "-0.28"),
      call(feb10, "102", mar14, "1.50", "0.25"),
    ],
    [{ underlying: ticker, exDate: DateOnly.of(2025, 2, 20), cash: d("0.50"), feed: "synthetic" }],
  );
}

function strikeTestedRoll(rollStrike: string, rollMid = "2.40"): BacktestMarket {
  return market(
    [day(jan2, "100"), day(jan3, "95")],
    [
      put(jan2, "95", feb7, "2.00", "-0.25"),
      put(jan3, "95", feb7, "3.00", "-0.45"),
      put(jan3, rollStrike, DateOnly.of(2025, 2, 14), rollMid, "-0.27"),
    ],
  );
}

function single<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0] as T;
}

function last<T>(items: readonly T[]): T {
  const item = items.at(-1);
  if (item === undefined) {
    throw new Error("expected at least one item");
  }
  return item;
}

function cycleOf(result: BacktestResult, underlying: string): SimulatedCycle {
  return single(result.cycles.filter((cycle) => cycle.underlying === underlying));
}

function equityOn(result: BacktestResult, date: DateOnly): Decimal {
  return single(result.equity.filter((point) => point.date.dayNumber === date.dayNumber)).equity;
}

function kinds(legs: readonly SimulatedLeg[]): LegKind[] {
  return legs.map((leg) => leg.kind);
}

describe("BacktestEngine", () => {
  it("matches the hand-checked two-cycle scenario", () => {
    const result = runBacktest(inputs("20000"), twoCycles());

    expect(result.cycles).toHaveLength(2);
    const [first, second] = result.cycles as [SimulatedCycle, SimulatedCycle];
    expect(first.openedOn).toEqual(jan2);
    expect(first.closedOn).toEqual(jan3);
    expectDecimal(first.collateral, "9500");
    expectDecimal(first.netPremium, "100.0125");
    expectDecimal(first.realizedPnl, "100.0125");
    // Returns are rounded to the places they are stored at: 100.0125 / 9,500 = 0.0105276…
    expectDecimal(first.realizedReturn, "0.010528");
    expect(
      first.legs.map((leg) => [
        leg.date,
        leg.kind,
        text(leg.strike),
        text(leg.pricePerShare),
        text(leg.fees),
        leg.reason,
      ]),
    ).toEqual([
      [jan2, LegKind.sellCashSecuredPut, "95", "1.975", "0.65", null],
      [jan3, LegKind.buyToClose, "95", "0.961875", "0.65", CutoffKind.profitTake],
    ]);

    expect(second.openedOn).toEqual(jan6);
    expect(second.closedOn).toEqual(mar14);
    expectDecimal(second.collateral, "10000");
    expectDecimal(second.netPremium, "443.075");
    expectDecimal(second.dividends, "50");
    expectDecimal(second.realizedPnl, "693.075");
    // 693.075 / 10,000 = 0.0693075, rounded to the 6 places it is stored at.
    expectDecimal(second.realizedReturn, "0.069308");
    expect(
      second.legs.map((leg) => [leg.date, leg.kind, leg.right, text(leg.strike), text(leg.pricePerShare)]),
    ).toEqual([
      [jan6, LegKind.sellCashSecuredPut, OptionRight.put, "100", "2.9625"],
      [feb7, LegKind.assignment, OptionRight.put, "100", "0"],
      [feb10, LegKind.sellCoveredCall, OptionRight.call, "102", "1.48125"],
      [mar14, LegKind.calledAway, OptionRight.call, "102", "0"],
    ]);

    expectDecimal(result.endingEquity, "20793.0875");
    // 793.0875 / 20,000 = 0.039654375.
    expectDecimal(result.totalReturn, "0.039654");
    const annualized = Math.pow(1 + 793.0875 / 20_000, 365 / 71) - 1;
    expect(Math.abs(Number(text(result.annualizedReturn)) - annualized)).toBeLessThanOrEqual(0.000001);
    // 4.4 / 20,100.0125 = 0.0002189…
    expectDecimal(result.maxDrawdown, "0.000219");
    expect(result.assignmentCount).toBe(1);
    expect(result.calledAwayCount).toBe(1);
    expect(result.closedCycleCount).toBe(2);
    expect(result.tradingDays).toBe(7);
    expect(result.dataFrom).toEqual(jan2);
    expect(result.dataTo).toEqual(mar14);
    expect(result.equity.map((point) => [point.date, text(point.equity)])).toEqual([
      [jan2, "19996.85"],
      [jan3, "20100.0125"],
      [jan6, "20095.6125"],
      [feb7, "20095.6125"],
      [feb10, "20293.0875"],
      [feb21, "20543.0875"],
      [mar14, "20793.0875"],
    ]);
  });

  it("gives the same result for the same inputs in any order", () => {
    const data = twoCycles();
    const shuffled = market([...data.underlying].reverse(), [...data.options].reverse(), [...data.dividends].reverse());

    const first = runBacktest(inputs("20000"), data);
    const again = runBacktest(inputs("20000"), data);
    const reordered = runBacktest(inputs("20000"), shuffled);

    expect(again).toEqual(first);
    expect(reordered).toEqual(first);
  });

  it("states every assumption, early assignment among them", () => {
    const result = runBacktest(inputs("20000"), twoCycles());

    expect(result.assumptions.some((a) => a.includes("early assignment is not modelled"))).toBe(true);
    expect(result.assumptions.some((a) => a.includes("25% of the spread") && a.includes("0.65"))).toBe(true);
    expect(result.assumptions.some((a) => a.includes("open interest"))).toBe(true);
    expect(result.assumptions.some((a) => a.includes("the cash its puts do not secure"))).toBe(true);
  });

  it("sells nothing when the collateral does not fit the cash", () => {
    const result = runBacktest(inputs("9499"), twoCycles());

    expect(result.cycles).toEqual([]);
    expectDecimal(result.endingEquity, "9499");
    expectDecimal(result.totalReturn, "0");
  });

  it("sells nothing when the data spread is wider than the rule allows", () => {
    const result = runBacktest(inputs("20000").with({ spreadPercent: d("11") }), twoCycles());

    expect(result.cycles).toEqual([]);
  });

  it("buys back and closes the cycle when the stop fires", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "90")],
      [put(jan2, "95", feb7, "2.00", "-0.25"), put(jan3, "95", feb7, "6.00", "-0.60")],
    );

    const result = runBacktest(inputs("20000"), data);

    // The stop fires above 1.975 × 3 = 5.925; the buy-back is 6.075. The strike is tested too, but the stop wins.
    const cycle = single(result.cycles);
    expect(cycle.closedOn).toEqual(jan3);
    const closing = last(cycle.legs);
    expect(closing.kind).toBe(LegKind.buyToClose);
    expect(closing.reason).toBe(CutoffKind.stopLoss);
    expectDecimal(closing.pricePerShare, "6.075");
    expectDecimal(cycle.realizedPnl, "-411.30");
    // The peak is the starting cash, not the first close (19,996.85): the drawdown is measured from 20,000.
    expectDecimal(last(result.equity).equity, "19588.70");
    // 411.30 / 20,000.
    expectDecimal(result.maxDrawdown, "0.020565");
  });

  it("rolls to another put when the strike is tested", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "95")],
      [
        put(jan2, "95", feb7, "2.00", "-0.25"),
        put(jan3, "95", feb7, "3.00", "-0.45"),
        put(jan3, "90", DateOnly.of(2025, 2, 14), "2.40", "-0.27"),
      ],
    );

    const result = runBacktest(inputs("20000"), data);

    const cycle = single(result.cycles);
    expect(cycle.closedOn).toBeNull();
    expect(cycle.realizedPnl).toBeNull();
    expect(cycle.realizedReturn).toBeNull();
    const roll = last(cycle.legs);
    expect(roll.kind).toBe(LegKind.roll);
    expect(roll.reason).toBe(CutoffKind.strikeTested);
    expectDecimal(roll.strike, "90");
    expect(roll.expiry).toEqual(DateOnly.of(2025, 2, 14));
    expectDecimal(roll.pricePerShare, "2.37");
    expectDecimal(roll.buyBackPerShare, "3.0375");
    expectDecimal(roll.rolledFromStrike, "95");
    expect(roll.rolledFromExpiry).toEqual(feb7);
    expectDecimal(roll.fees, "1.30");
    // 196.85 + 237 − 303.75 − 1.30.
    expectDecimal(cycle.netPremium, "128.80");
    // A cycle's collateral is the most its puts secured at once.
    expectDecimal(cycle.collateral, "9500");
  });

  it("buys back and closes when a roll finds no option that meets the rules", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "100")],
      [put(jan2, "95", feb7, "2.00", "-0.25"), put(jan3, "95", feb7, "1.80", "-0.24")],
    );

    const result = runBacktest(inputs("20000").with({ rules: rollAt35 }), data);

    const cycle = single(result.cycles);
    expect(cycle.closedOn).toEqual(jan3);
    expect(last(cycle.legs)).toMatchObject({ kind: LegKind.buyToClose, reason: CutoffKind.rollAtDaysToExpiry });
  });

  it("lets the put expire when it is out of the money at expiry", () => {
    const data = market([day(jan2, "100"), day(feb7, "95")], [put(jan2, "95", feb7, "2.00", "-0.25")]);

    const result = runBacktest(inputs("20000"), data);

    // Exactly at the strike is not in the money, so it is not assigned.
    const cycle = single(result.cycles);
    expect(last(cycle.legs).kind).toBe(LegKind.expire);
    expect(cycle.closedOn).toEqual(feb7);
    expectDecimal(cycle.realizedPnl, "196.85");
    expect(result.assignmentCount).toBe(0);
    expectDecimal(result.endingEquity, "20196.85");
  });

  it("keeps the shares when a covered call is stopped", () => {
    const data = market(
      [day(jan2, "100"), day(feb7, "97"), day(feb10, "99"), day(feb21, "110")],
      [
        put(jan2, "100", feb7, "3.00", "-0.28"),
        call(feb10, "102", mar14, "1.50", "0.25"),
        call(feb21, "102", mar14, "9.00", "0.85"),
      ],
    );

    const result = runBacktest(inputs("20000"), data);

    const cycle = single(result.cycles);
    expect(cycle.closedOn).toBeNull();
    expect(kinds(cycle.legs)).toEqual([
      LegKind.sellCashSecuredPut,
      LegKind.assignment,
      LegKind.sellCoveredCall,
      LegKind.buyToClose,
    ]);
    expect(last(cycle.legs).reason).toBe(CutoffKind.stopLoss);
    // 20,000 + 295.60 + 147.475 − 911.25 − 0.65 + 1,000.
    expectDecimal(last(result.equity).equity, "20531.175");
  });

  // The cases below are not in the wheel's suite: each guards a rule whose break no ported case caught.

  it("rolls the covered call to another call when its strike is tested", () => {
    // Feb 21 the shares close at 103, through the 102 call's strike; its 2.025 buy-back is under the stop, so the
    // call is rolled to the 108 call to Mar 28 (35 days), and the shares are kept.
    const mar28 = DateOnly.of(2025, 3, 28);
    const data = market(
      [day(jan2, "100"), day(feb7, "97"), day(feb10, "99"), day(feb21, "103")],
      [
        put(jan2, "100", feb7, "3.00", "-0.28"),
        call(feb10, "102", mar14, "1.50", "0.25"),
        call(feb21, "102", mar14, "2.00", "0.55"),
        call(feb21, "108", mar28, "1.50", "0.25"),
      ],
    );

    const result = runBacktest(inputs("20000"), data);

    const cycle = single(result.cycles);
    expect(cycle.closedOn).toBeNull();
    expect(kinds(cycle.legs)).toEqual([
      LegKind.sellCashSecuredPut,
      LegKind.assignment,
      LegKind.sellCoveredCall,
      LegKind.roll,
    ]);
    const roll = last(cycle.legs);
    expect(roll.reason).toBe(CutoffKind.strikeTested);
    expectDecimal(roll.strike, "108");
    expect(roll.expiry).toEqual(mar28);
    expectDecimal(roll.rolledFromStrike, "102");
  });

  it("offers cash to the tickers in ordinal order, whatever order they are given in", () => {
    // 10,000 secures AAA's 100 put or BBB's 95 put, not both: AAA comes first in ordinal order, so it takes the cash.
    const data = market(
      [day(jan2, "100", "AAA"), day(jan2, "100", "BBB")],
      [put(jan2, "100", feb7, "3.00", "-0.28", "AAA"), put(jan2, "95", feb7, "2.00", "-0.25", "BBB")],
    );

    const result = runBacktest(inputs("10000", "BBB", "AAA"), data);

    expect(single(result.cycles).underlying).toBe("AAA");
  });

  it("runs a ticker given twice once", () => {
    const data = market(
      [day(jan2, "100", "AAA"), day(jan2, "100", "BBB")],
      [put(jan2, "100", feb7, "3.00", "-0.28", "AAA"), put(jan2, "95", feb7, "2.00", "-0.25", "BBB")],
    );

    const result = runBacktest(inputs("50000", "BBB", "AAA", "BBB"), data);

    expect(result.cycles.map((cycle) => cycle.underlying).sort()).toEqual(["AAA", "BBB"]);
  });

  it("reads only the sessions and bars from the run's first date to its last", () => {
    // A session and a put on each side of Jan 2 to Mar 14 would open a cycle if they were read.
    const dec31 = DateOnly.of(2024, 12, 31);
    const mar17 = DateOnly.of(2025, 3, 17);
    const data = market(
      [day(dec31, "100"), day(jan2, "100"), day(mar14, "100"), day(mar17, "100")],
      [put(dec31, "95", feb7, "2.00", "-0.25"), put(mar17, "95", DateOnly.of(2025, 4, 18), "2.00", "-0.25")],
    );

    const result = runBacktest(inputs("20000"), data);

    expect(result.cycles).toEqual([]);
    expect(result.equity.map((point) => point.date)).toEqual([jan2, mar14]);
  });

  it("refuses inputs that are not valid", () => {
    const act = (): BacktestResult =>
      runBacktest(
        inputs("20000").with({ fill: new FillModel({ spreadFraction: d("0.75"), commissionPerContract: d("-1") }) }),
        twoCycles(),
      );

    expect(act).toThrow(RangeError);
    expect(act).toThrow(/spread fraction/);
  });

  it("rounds ratios half to even", () => {
    // A commission of 0.875 makes the credit 197.50 − 0.875 = 196.625, so the cycle's return is 196.625 / 10,000 =
    // 0.0196625: half to even keeps 0.019662, where half away from zero would give 0.019663.
    const data = market([day(jan2, "102"), day(feb7, "101")], [put(jan2, "100", feb7, "2.00", "-0.25")]);

    const result = runBacktest(inputs("20000").with({ fill: fill.with({ commissionPerContract: d("0.875") }) }), data);

    const cycle = single(result.cycles);
    expectDecimal(cycle.realizedPnl, "196.625");
    expectDecimal(cycle.realizedReturn, "0.019662");
  });

  it("sells the option with the highest annualized return, then the nearer expiry, then the lower strike", () => {
    const feb16 = DateOnly.of(2025, 2, 16);
    const highest = market(
      [day(jan2, "100")],
      [
        put(jan2, "90", feb7, "1.00", "-0.22"),
        put(jan2, "95", feb7, "2.00", "-0.25"),
        put(jan2, "92", feb7, "1.20", "-0.23"),
      ],
    );
    const tied = market(
      [day(jan2, "100")],
      [
        put(jan2, "80", feb16, "2.00", "-0.26"),
        put(jan2, "100", feb7, "2.00", "-0.29"),
        put(jan2, "50", feb7, "1.00", "-0.21"),
      ],
    );

    expectDecimal(single(runBacktest(inputs("20000"), highest).cycles).legs[0]?.strike, "95");
    // 2.00 on 100 and 1.00 on 50 over 36 days, and 2.00 on 80 over 45, all annualize to 73/360: the Feb 7 expiry is
    // nearer, and of its two the 50 strike is lower.
    expectDecimal(single(runBacktest(inputs("20000"), tied).cycles).legs[0]?.strike, "50");
  });

  it("takes the profit when the roll at N days to expiry fires the same session", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "103")],
      [
        put(jan2, "95", feb7, "2.00", "-0.25"),
        put(jan3, "95", feb7, "0.90", "-0.14"),
        put(jan3, "97", DateOnly.of(2025, 2, 14), "2.40", "-0.25"),
      ],
    );

    const result = runBacktest(inputs("20000").with({ rules: rollAt35 }), data);

    // 35 days to expiry fires the roll, and the 0.91125 buy-back is under the 0.9875 profit-take: the profit wins.
    expect(last(result.cycles[0]?.legs ?? [])).toMatchObject({
      kind: LegKind.buyToClose,
      reason: CutoffKind.profitTake,
    });
  });

  it("rolls for the tested strike when the roll at N days to expiry fires the same session", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "95")],
      [
        put(jan2, "95", feb7, "2.00", "-0.25"),
        put(jan3, "95", feb7, "3.00", "-0.45"),
        put(jan3, "90", DateOnly.of(2025, 2, 14), "2.40", "-0.27"),
      ],
    );

    const result = runBacktest(inputs("20000").with({ rules: rollAt35 }), data);

    expect(last(result.cycles[0]?.legs ?? [])).toMatchObject({ kind: LegKind.roll, reason: CutoffKind.strikeTested });
  });

  it("raises the cycle's collateral when it rolls to a higher strike", () => {
    const data = market(
      [day(jan2, "100"), day(jan3, "103")],
      [
        put(jan2, "95", feb7, "2.00", "-0.25"),
        put(jan3, "95", feb7, "1.80", "-0.22"),
        put(jan3, "98", DateOnly.of(2025, 2, 14), "2.40", "-0.25"),
      ],
    );

    const result = runBacktest(inputs("20000").with({ rules: rollAt35 }), data);

    const cycle = single(result.cycles);
    const roll = last(cycle.legs);
    expect(roll.kind).toBe(LegKind.roll);
    expectDecimal(roll.strike, "98");
    expectDecimal(cycle.collateral, "9800");
  });

  it("counts the held put's collateral in the cash a roll may use", () => {
    // 10,000 cash secures the 95 put and leaves 696.85 free. Buying it back (304.40) frees its 9,500, leaving
    // 9,892.45 for the 90 put's 9,000.
    const result = runBacktest(inputs("10000"), strikeTestedRoll("90"));

    const roll = last(single(result.cycles).legs);
    expect(roll.kind).toBe(LegKind.roll);
    expectDecimal(roll.strike, "90");
  });

  it("buys back and does not roll when the cash left after the buy-back does not secure the new put", () => {
    // 9,500 cash leaves 196.85 free; after the 304.40 buy-back frees the 9,500, 9,392.45 is left, under the 94 put's
    // 9,400. The new put's premium is not counted toward its collateral, as for any new put.
    const result = runBacktest(inputs("9500"), strikeTestedRoll("94"));

    const cycle = single(result.cycles);
    expect(cycle.closedOn).toEqual(jan3);
    expect(last(cycle.legs)).toMatchObject({ kind: LegKind.buyToClose, reason: CutoffKind.strikeTested });
  });

  it("leaves cash securing another ticker's put untouched", () => {
    // AAA's 100 put secures 10,000 of the 15,000; BBB's 95 put needs 9,500 and only 5,295.60 is free.
    const data = market(
      [day(jan2, "100", "AAA"), day(jan2, "100", "BBB")],
      [put(jan2, "100", feb7, "3.00", "-0.28", "AAA"), put(jan2, "95", feb7, "2.00", "-0.25", "BBB")],
    );

    const result = runBacktest(inputs("15000", "AAA", "BBB"), data);

    expect(single(result.cycles).underlying).toBe("AAA");
  });

  it("holds the option when the cash its puts do not secure cannot pay for the buy-back", () => {
    // 20,000 cash. Jan 2: AAA sells its 100 put (credit 295.60) and BBB its 95 put to Feb 14 (196.85); 19,500 is
    // secured. Feb 7: AAA is assigned for 10,000. Feb 10: AAA sells its 102 call (147.475); 1,139.925 is free.
    // Feb 12: the call's stop fires, but its 2,025.65 buy-back is more than is free, so the call is held. Feb 14:
    // BBB is assigned for the 9,500 its put secured. Mar 14: AAA is called away at 102. Cash never goes below 0.
    const feb12 = DateOnly.of(2025, 2, 12);
    const feb14 = DateOnly.of(2025, 2, 14);
    const data = market(
      [
        day(jan2, "104", "AAA"),
        day(feb7, "97", "AAA"),
        day(feb10, "99", "AAA"),
        day(feb12, "120", "AAA"),
        day(mar14, "120", "AAA"),
        day(jan2, "100", "BBB"),
        day(feb14, "90", "BBB"),
      ],
      [
        put(jan2, "100", feb7, "3.00", "-0.28", "AAA"),
        call(feb10, "102", mar14, "1.50", "0.25", "AAA"),
        call(feb12, "102", mar14, "20.00", "0.95", "AAA"),
        put(jan2, "95", feb14, "2.00", "-0.25", "BBB"),
      ],
    );

    const result = runBacktest(inputs("20000", "AAA", "BBB"), data);

    expect(cycleOf(result, "AAA").legs.map((leg) => [leg.date, leg.kind])).toEqual([
      [jan2, LegKind.sellCashSecuredPut],
      [feb7, LegKind.assignment],
      [feb10, LegKind.sellCoveredCall],
      [mar14, LegKind.calledAway],
    ]);
    expect(last(cycleOf(result, "BBB").legs).kind).toBe(LegKind.assignment);
    // Feb 14: 1,139.925 cash, AAA's shares at 120 less the call at its 20.00 mark, and BBB's shares at 90.
    expectDecimal(equityOn(result, feb14), "20139.925");
    // 1,139.925 + 10,200 + 9,000.
    expectDecimal(result.endingEquity, "20339.925");
  });

  it.each([
    ["10", false],
    ["4.9375", false],
    ["4.93", true],
  ] as const)("sells a put only when its premium is more than its commission (commission %s)", (commission, sold) => {
    // The 0.05 put fills at 0.049375, 4.9375 a contract. At a 10 commission it would bring in −5.0625, and its
    // assignment would take the 10,000 cash to −5.0625; at 4.9375 it brings in nothing.
    const data = market([day(jan2, "100"), day(feb7, "97")], [put(jan2, "100", feb7, "0.05", "-0.25")]);

    const result = runBacktest(inputsWithCommission("10000", commission), data);

    if (sold) {
      expect(last(single(result.cycles).legs).kind).toBe(LegKind.assignment);
      // 0.0075 + 9,700.
      expectDecimal(result.endingEquity, "9700.0075");
    } else {
      expect(result.cycles).toEqual([]);
      expectDecimal(result.endingEquity, "10000");
    }
  });

  it("does not sell a covered call whose commission takes all of its premium", () => {
    // The put brings in 296.25 − 10; the 0.05 call would bring in 4.9375 − 10, so the shares are held uncovered.
    const data = market(
      [day(jan2, "100"), day(feb7, "97"), day(feb10, "99"), day(mar14, "98")],
      [put(jan2, "100", feb7, "3.00", "-0.28"), call(feb10, "102", mar14, "0.05", "0.25")],
    );

    const result = runBacktest(inputsWithCommission("10000", "10"), data);

    expect(kinds(single(result.cycles).legs)).toEqual([LegKind.sellCashSecuredPut, LegKind.assignment]);
    // 286.25 + 9,800.
    expectDecimal(result.endingEquity, "10086.25");
  });

  it("buys back and does not roll when the new put's commission takes all of its premium", () => {
    const result = runBacktest(inputsWithCommission("20000", "10"), strikeTestedRoll("90", "0.05"));

    expect(last(single(result.cycles).legs)).toMatchObject({
      kind: LegKind.buyToClose,
      reason: CutoffKind.strikeTested,
    });
  });

  it.each([
    ["4.36", true],
    ["4.365", false],
  ] as const)(
    "pays the buy-back's commission from free cash, buying back only when both fit (mid %s)",
    (mid, boughtBack) => {
      // 10,000 cash and 0.975 a contract. The put brings in 296.25 − 0.975, is assigned for 10,000, and the call
      // brings in 148.125 − 0.975: 442.425 is free. Feb 12 the shares close at 103 and the 102 call's strike is tested.
      //   At 4.36 mid the buy-back is 441.45 + 0.975 = 442.425, exactly the free cash, so it is bought back.
      //   At 4.365 it is 441.95625 + 0.975 = 442.93125: the price fits but not with its commission, so it is held.
      const feb12 = DateOnly.of(2025, 2, 12);
      const data = market(
        [day(jan2, "100"), day(feb7, "97"), day(feb10, "99"), day(feb12, "103"), day(mar14, "103")],
        [
          put(jan2, "100", feb7, "3.00", "-0.28"),
          call(feb10, "102", mar14, "1.50", "0.25"),
          call(feb12, "102", mar14, mid, "0.60"),
        ],
      );

      const result = runBacktest(inputsWithCommission("10000", "0.975"), data);

      const legs = single(result.cycles).legs;
      if (boughtBack) {
        expect(last(legs)).toMatchObject({ kind: LegKind.buyToClose, date: feb12, reason: CutoffKind.strikeTested });
        // The buy-back spent every free dollar.
        expectDecimal(equityOn(result, feb12), "10300");
      } else {
        expect(legs.some((leg) => leg.kind === LegKind.buyToClose)).toBe(false);
        expect(last(legs).kind).toBe(LegKind.calledAway);
      }
    },
  );

  it("settles a missed expiry on the last close at or before it", () => {
    // No session on Feb 7: the put settles on Feb 10 against Feb 6's 97, under the strike, so it is assigned.
    const feb6 = DateOnly.of(2025, 2, 6);
    const data = market(
      [day(jan2, "100"), day(feb6, "97"), day(feb10, "101")],
      [put(jan2, "100", feb7, "3.00", "-0.28")],
    );

    const result = runBacktest(inputs("20000"), data);

    const settled = last(single(result.cycles).legs);
    expect(settled).toMatchObject({ kind: LegKind.assignment, date: feb10 });
    expectDecimal(settled.underlyingClose, "97");
    expect(result.assignmentCount).toBe(1);
  });

  it("credits a dividend on its ex-date", () => {
    const data: BacktestMarket = {
      ...twoCycles(),
      dividends: [{ underlying: ticker, exDate: feb21, cash: d("0.50"), feed: "synthetic" }],
    };

    const result = runBacktest(inputs("20000"), data);

    expectDecimal(equityOn(result, feb21), "20543.0875");
    expectDecimal(result.cycles[1]?.dividends, "50");
  });

  it("keeps the shares when the call closes exactly at its strike at expiry", () => {
    const data = market(
      [day(jan2, "100"), day(feb7, "97"), day(feb10, "99"), day(mar14, "102")],
      [put(jan2, "100", feb7, "3.00", "-0.28"), call(feb10, "102", mar14, "1.50", "0.25")],
    );

    const result = runBacktest(inputs("20000"), data);

    const cycle = single(result.cycles);
    // The shares are still held.
    expect(cycle.closedOn).toBeNull();
    expect(last(cycle.legs).kind).toBe(LegKind.expire);
    expect(result.calledAwayCount).toBe(0);
  });

  it("reads the same bar when the market holds two for one key, in either order", () => {
    // Two bars for the Jan 2 95 put and two closes for Jan 2: the higher-volume bar and the lower close are read,
    // whichever comes first.
    const quiet = option(OptionRight.put, jan2, "95", feb7, "1.60", "-0.25", ticker, 1);
    const busy = put(jan2, "95", feb7, "2.00", "-0.25");
    const data = market([day(jan2, "101"), day(jan2, "100")], [quiet, busy]);
    const reversed = market([...data.underlying].reverse(), [...data.options].reverse());

    const first = runBacktest(inputs("20000"), data);
    const second = runBacktest(inputs("20000"), reversed);

    const sold = single(first.cycles).legs[0];
    expectDecimal(sold?.pricePerShare, "1.975");
    expectDecimal(sold?.underlyingClose, "100");
    expect(second).toEqual(first);
  });

  it("reads the lower close when two bars for one option have the same volume", () => {
    const high = put(jan2, "95", feb7, "2.40", "-0.25");
    const low = put(jan2, "95", feb7, "2.00", "-0.25");

    const first = runBacktest(inputs("20000"), market([day(jan2, "100")], [high, low]));
    const second = runBacktest(inputs("20000"), market([day(jan2, "100")], [low, high]));

    expectDecimal(single(first.cycles).legs[0]?.pricePerShare, "1.975");
    expect(second).toEqual(first);
  });
});

// Node-only checks of what the port adds around the .NET engine: they pin the helpers that stand in for .NET's
// decimal rounding, number formats and Cutoffs.Evaluate.
describe("BacktestEngine port", () => {
  it("rounds a ratio half to even at the six places it is stored at", () => {
    expect(ratioDecimals).toBe(6);
    expect(roundRatio(d("0.0196625")).toString()).toBe("0.019662");
    expect(roundRatio(d("0.0196635")).toString()).toBe("0.019664");
    expect(roundRatio(d("-0.0196625")).toString()).toBe("-0.019662");
    expect(roundRatio(d(ungroupDigits("0.019_662_500_01"))).toString()).toBe("0.019663");
    expect(roundRatio(d("0.5")).toString()).toBe("0.5");
  });

  it.each([
    ["0.25", "0", "25%", "0.00 per contract"],
    ["0.25", "0.65", "25%", "0.65 per contract"],
    ["0.123456", "0.875", "12.35%", "0.875 per contract"],
    ["0.12345", "0.12345", "12.35%", "0.1235 per contract"],
    ["0.5", "1", "50%", "1.00 per contract"],
  ] as const)(
    "words the fill as .NET's 0.## and 0.00## formats do (fraction %s, commission %s)",
    (fraction, commission, percent, perContract) => {
      const sentence = backtestAssumptions(
        new FillModel({ spreadFraction: d(fraction), commissionPerContract: d(commission) }),
      )[1];

      expect(sentence).toBe(
        `A sale fills at mid − ${percent} of the spread and a buy-back at mid + ${percent} of the spread, each with a commission of ${perContract}; an expiry, an assignment and a call-away carry none.`,
      );
    },
  );

  it("fires the same cutoffs as Cutoffs.evaluate for the prices it can carry exactly", () => {
    const expiry = DateOnly.of(2025, 2, 7);
    const rules = [new Cutoffs(), new Cutoffs({ rollAtDaysToExpiry: 35, rollWhenStrikeTested: false })];
    const cases: [OptionRight, string, string, string, string, DateOnly][] = [
      [OptionRight.put, "95", "1.975", "100", "0.961875", jan3],
      [OptionRight.put, "95", "1.975", "90", "6.075", jan3],
      [OptionRight.put, "95", "1.975", "95", "0.9875", jan3],
      [OptionRight.put, "95", "1.975", "95.01", "5.925", DateOnly.of(2025, 1, 17)],
      [OptionRight.call, "102", "1.48125", "102", "2.0", DateOnly.of(2025, 1, 20)],
      [OptionRight.call, "102", "1.48125", "101.99", "4.44375", jan3],
    ];
    for (const cutoffs of rules) {
      for (const [right, strike, premium, close, price, asOf] of cases) {
        const fired = firedCutoffs(
          cutoffs,
          { right, strike: d(strike), expiry, premium: d(premium) },
          asOf,
          d(close),
          d(price),
        );
        const evaluated = cutoffs.evaluate(
          new OpenOption(right, Number(strike), expiry, 1, Number(premium)),
          asOf,
          Number(close),
          Number(price),
        ).fired;

        expect(fired).toEqual(evaluated);
      }
    }
  });
});
