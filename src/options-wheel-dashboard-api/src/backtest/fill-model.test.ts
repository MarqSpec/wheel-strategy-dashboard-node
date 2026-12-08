import { describe, expect, it } from "vitest";

import { Decimal } from "../rules/decimal.js";
import { FillModel } from "./fill-model.js";

// reference: REQUIREMENTS.md FR-14, D-12;
// Ported from the FillModel cases of the .NET version's
// src/tests/MarqSpec.WheelStrategyDashboard.UnitTests/Backtest/BacktestEngineTests.cs.

const d = (text: string): Decimal => Decimal.parse(text);
const fill = new FillModel({ spreadFraction: d("0.25"), commissionPerContract: d("0.65") });

describe("FillModel", () => {
  it.each([
    ["-0.01", "0.65", "The spread fraction must be from 0 to 0.5."],
    ["0.51", "0.65", "The spread fraction must be from 0 to 0.5."],
    ["0.25", "-0.01", "The commission per contract cannot be negative."],
  ])("names what is wrong (fraction %s, commission %s)", (fraction, commission, error) => {
    expect(new FillModel({ spreadFraction: d(fraction), commissionPerContract: d(commission) }).errors()).toEqual([
      error,
    ]);
  });

  it("is valid at either end of the spread fraction's range", () => {
    expect(new FillModel({ spreadFraction: d("0") }).errors()).toEqual([]);
    expect(new FillModel({ spreadFraction: d("0.5") }).errors()).toEqual([]);
  });

  it("sells below mid and buys above it, by the fraction of the spread", () => {
    expect(fill.sellPrice(d("2.00"), d("0.10")).toString()).toBe("1.975");
    expect(fill.buyPrice(d("2.00"), d("0.10")).toString()).toBe("2.025");
    expect(fill.sellPrice(d("0.01"), d("0.10")).toString()).toBe("0");
  });

  it("defaults to D-12: a 25% spread fraction and no commission", () => {
    expect(FillModel.default.equals(new FillModel({ spreadFraction: d("0.25"), commissionPerContract: d("0") }))).toBe(
      true,
    );
    expect(new FillModel().equals(FillModel.default)).toBe(true);
    expect(FillModel.default.spreadFraction.toString()).toBe("0.25");
    expect(FillModel.default.commissionPerContract.toString()).toBe("0");
  });

  it("replaces only the fields given to with", () => {
    const cheaper = fill.with({ commissionPerContract: d("0.875") });

    expect(cheaper.spreadFraction.toString()).toBe("0.25");
    expect(cheaper.commissionPerContract.toString()).toBe("0.875");
    expect(fill.commissionPerContract.toString()).toBe("0.65");
  });
});
