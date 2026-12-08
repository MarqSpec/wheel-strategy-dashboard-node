import { describe, expect, it } from "vitest";

import { Decimal } from "../rules/decimal.js";
import {
  defaultBacktestDataOptions,
  readBacktestDataOptions,
  toSettings,
  validateBacktestDataOptions,
} from "./backtest-data-options.js";
import { BacktestDataSettings } from "./backtest-data-request.js";

// reference: REQUIREMENTS.md FR-13;
// Ports the .NET version's BacktestDataOptionsTests, and reads the settings from the environment as the host binds
// them.

describe("BacktestDataOptions", () => {
  it("ToSettings should be four percent, five percent and thirty when nothing is configured", () => {
    const settings = toSettings(defaultBacktestDataOptions);

    expect(
      settings.equals(
        new BacktestDataSettings({
          riskFreeRate: Decimal.parse("0.04"),
          spreadPercent: Decimal.parse("5"),
          strikeBandPercent: Decimal.parse("30"),
        }),
      ),
    ).toBe(true);
  });

  it("Validate should accept when every setting is at its bounds", () => {
    expect(
      validateBacktestDataOptions({
        ...defaultBacktestDataOptions,
        riskFreeRate: Decimal.parse("0"),
        spreadPercent: Decimal.parse("50"),
        strikeBandPercent: Decimal.parse("5"),
      }),
    ).toEqual([]);
  });

  it.each([
    ["-0.01", "5", "30", "RiskFreeRate"],
    ["0.21", "5", "30", "RiskFreeRate"],
    ["0.04", "-1", "30", "SpreadPercent"],
    ["0.04", "51", "30", "SpreadPercent"],
    ["0.04", "5", "4", "StrikeBandPercent"],
    ["0.04", "5", "101", "StrikeBandPercent"],
  ])("Validate should refuse the setting when it is out of range (%s, %s, %s)", (rate, spread, band, member) => {
    const errors = validateBacktestDataOptions({
      ...defaultBacktestDataOptions,
      riskFreeRate: Decimal.parse(rate),
      spreadPercent: Decimal.parse(spread),
      strikeBandPercent: Decimal.parse(band),
    });

    expect(errors).toEqual([member]);
  });

  // The environment the host reads: `Backtest__*`, as .NET binds the `Backtest` section.
  it("should read the defaults when nothing is set, and blank values as unset", () => {
    const options = readBacktestDataOptions({ Backtest__RiskFreeRate: " ", Backtest__RetentionYears: "" });

    expect(options.riskFreeRate.equals(Decimal.parse("0.04"))).toBe(true);
    expect(options.spreadPercent.equals(Decimal.parse("5"))).toBe(true);
    expect(options.strikeBandPercent.equals(Decimal.parse("30"))).toBe(true);
    expect(options.retentionYears).toBe(3);
  });

  it("should read each setting from the environment", () => {
    const options = readBacktestDataOptions({
      Backtest__RiskFreeRate: "0.045",
      Backtest__SpreadPercent: " 7.5 ",
      Backtest__StrikeBandPercent: "+.5e2",
      Backtest__RetentionYears: "10",
    });

    expect(options.riskFreeRate.toString()).toBe("0.045");
    expect(options.spreadPercent.toString()).toBe("7.5");
    expect(options.strikeBandPercent.toString()).toBe("50");
    expect(options.retentionYears).toBe(10);
  });

  it.each([
    ["Backtest__RiskFreeRate", "0.21"],
    ["Backtest__SpreadPercent", "51"],
    ["Backtest__StrikeBandPercent", "4"],
    ["Backtest__RetentionYears", "11"],
    ["Backtest__RetentionYears", "0"],
    ["Backtest__RetentionYears", "1.5"],
    ["Backtest__RiskFreeRate", "four"],
  ])("should stop the start when %s is %s", (name, value) => {
    expect(() => readBacktestDataOptions({ [name]: value })).toThrow(/backtest settings are out of range/);
    expect(() => readBacktestDataOptions({ [name]: value })).toThrow(new RegExp(name));
  });
});
