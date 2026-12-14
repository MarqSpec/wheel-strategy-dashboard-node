import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { ungroupDigits } from "../test/golden.js";
import { BarGreeks, decimalFromDouble, type ExDividend, type OptionDay, roundDecimal } from "./bar-greeks.js";

// Ports the .NET version's BarGreeksTests. The IV and delta each cached option bar carries (FR-13): Black-Scholes
// values from Hull's textbook, a round trip from a price back to the volatility that made it, and the bars whose IV is
// unknown.

const day = DateOnly.of(2026, 1, 2);

function dec(text: string): Decimal {
  return Decimal.parse(text);
}

// `Math.Round((decimal)price, 4)`.
function closeOf(price: number): Decimal {
  return roundDecimal(decimalFromDouble(price), 4);
}

function bar(
  right: OptionRight,
  strike: Decimal,
  expiry: DateOnly,
  close: Decimal,
  underlyingClose: Decimal,
): OptionDay {
  return { right, strike, expiry, date: day, close, tradeCount: 12, underlyingClose };
}

function dividend(exDate: DateOnly, cash: string): ExDividend {
  return { exDate, cash: dec(cash) };
}

function expectNear(actual: number, expected: number, precision: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(precision);
}

describe("BarGreeks", () => {
  it.each([
    [0, 0.5],
    [1, 0.841344746068543],
    [-1, 0.158655253931457],
    [1.96, 0.97500210485178],
    [-3.5, 0.000232629079035525],
  ])("NormalCdf should match the tabulated value at %d", (x, expected) => {
    expectNear(BarGreeks.normalCdf(x), expected, 1e-12);
  });

  it.each([
    [OptionRight.call, 10.4506, 0.6368],
    [OptionRight.put, 5.5735, -0.3632],
  ])("Price should match the textbook value when the %s is at the money", (right, price, delta) => {
    const result = BarGreeks.price(right, 100, 100, 1, 0.05, 0.2);

    expectNear(result.price, price, 0.0001);
    expectNear(result.delta, delta, 0.0001);
  });

  it("EscrowedSpot should subtract each dividend discounted when dividends fall before expiry", () => {
    // Hull, Example 15.12: S=40, dividends of 0.50 in 2 and 5 months, r=9%; the call at K=40, sigma=30%, T=0.5 is 3.67.
    const spot = BarGreeks.escrowedSpot(40, 0.09, [
      { years: 2.0 / 12, cash: 0.5 },
      { years: 5.0 / 12, cash: 0.5 },
    ]);
    const call = BarGreeks.price(OptionRight.call, spot, 40, 0.5, 0.09, 0.3);

    expectNear(spot, 39.0259, 0.0001);
    expectNear(call.price, 3.67, 0.005);
  });

  it.each([
    [OptionRight.put, 95, 0.25],
    [OptionRight.put, 110, 0.4],
    [OptionRight.call, 105, 0.18],
  ])(
    "Solve should recover the volatility that priced the %s bar at %d when the close is a Black-Scholes price",
    (right, strike, volatility) => {
      const expiry = day.addDays(35);
      const years = 35 / 365.0;
      const { price, delta } = BarGreeks.price(right, 100, strike, years, 0.04, volatility);

      const result = BarGreeks.solve(
        bar(right, decimalFromDouble(strike), expiry, closeOf(price), dec("100")),
        0.04,
        [],
      );

      expect(result.impliedVolatility).not.toBeNull();
      expectNear(result.impliedVolatility?.toNumber() ?? Number.NaN, volatility, 0.0005);
      expectNear(result.delta?.toNumber() ?? Number.NaN, delta, 0.0005);
    },
  );

  it("Solve should take the dividends off the spot when an ex-date falls before expiry", () => {
    const expiry = day.addDays(91);
    const years = 91 / 365.0;
    const dividends = [dividend(day.addDays(30), "2.00"), dividend(day.addDays(120), "2.00")];
    const spot = BarGreeks.escrowedSpot(100, 0.04, [{ years: 30 / 365.0, cash: 2.0 }]);
    const { price, delta } = BarGreeks.price(OptionRight.put, spot, 95, years, 0.04, 0.3);

    const result = BarGreeks.solve(
      bar(OptionRight.put, dec("95"), expiry, closeOf(price), dec("100")),
      0.04,
      dividends,
    );

    expectNear(result.impliedVolatility?.toNumber() ?? Number.NaN, 0.3, 0.0005);
    expectNear(result.delta?.toNumber() ?? Number.NaN, delta, 0.0005);
  });

  it("Solve should ignore a dividend whose ex-date is the bar's own day when the close is already ex-dividend", () => {
    const expiry = day.addDays(35);
    const { price } = BarGreeks.price(OptionRight.put, 100, 95, 35 / 365.0, 0.04, 0.25);

    const result = BarGreeks.solve(bar(OptionRight.put, dec("95"), expiry, closeOf(price), dec("100")), 0.04, [
      dividend(day, "5.00"),
    ]);

    expectNear(result.impliedVolatility?.toNumber() ?? Number.NaN, 0.25, 0.0005);
  });

  it.each([
    [OptionRight.put, "80", "15.00"], // below the put's intrinsic value of about 19.95
    [OptionRight.call, "100", "101.00"], // above the spot, which no call can be worth
    [OptionRight.put, "100", "99.00"], // would need a volatility past the solver's ceiling of 1,000%
    [OptionRight.put, "100", "0"], // a close of zero
  ])("Solve should be unknown when no volatility gives the close (%s, spot %s, close %s)", (right, spot, close) => {
    const result = BarGreeks.solve(bar(right, dec("100"), day.addDays(35), dec(close), dec(spot)), 0.04, []);

    expect(result).toEqual(BarGreeks.unknown);
    expect(result.impliedVolatility).toBeNull();
    expect(result.delta).toBeNull();
  });

  it("Solve should count a dividend when its ex-date is the expiry day", () => {
    // Shares bought on expiry day trade without it, so an option held to expiry is priced without it too.
    const expiry = day.addDays(35);
    const spot = BarGreeks.escrowedSpot(100, 0.04, [{ years: 35 / 365.0, cash: 3.0 }]);
    const { price } = BarGreeks.price(OptionRight.put, spot, 95, 35 / 365.0, 0.04, 0.25);

    const result = BarGreeks.solve(bar(OptionRight.put, dec("95"), expiry, closeOf(price), dec("100")), 0.04, [
      dividend(expiry, "3.00"),
      dividend(expiry.addDays(1), "50.00"),
    ]);

    expectNear(result.impliedVolatility?.toNumber() ?? Number.NaN, 0.25, 0.0005);
  });

  // By design, a put closing at exactly intrinsic keeps the IV and delta solved from it.
  // With a positive rate a European put's floor is the discounted strike less the spot, under intrinsic, so a
  // volatility prices it and the bar is solved like any other.
  it("Solve should solve the put when it closes at exactly intrinsic", () => {
    const result = BarGreeks.solve(
      bar(OptionRight.put, dec("100"), day.addDays(30), dec("10.00"), dec("90")),
      0.04,
      [],
    );

    expect(result.impliedVolatility).not.toBeNull();
    expect(result.impliedVolatility?.toNumber()).toBeGreaterThan(0);
    expect(result.delta).not.toBeNull();
    expect(result.delta?.lessThan(dec("-0.5"))).toBe(true);
  });

  it("Solve should be unknown when the bar had no trades", () => {
    const result = BarGreeks.solve(
      { ...bar(OptionRight.put, dec("95"), day.addDays(35), dec("1.20"), dec("100")), tradeCount: 0 },
      0.04,
      [],
    );

    expect(result).toEqual(BarGreeks.unknown);
  });

  it("Solve should be unknown when the bar is on expiry day", () => {
    const result = BarGreeks.solve(bar(OptionRight.put, dec("95"), day, dec("0.05"), dec("100")), 0.04, []);

    expect(result).toEqual(BarGreeks.unknown);
  });

  it("Solve should be unknown when the dividends exceed the spot", () => {
    const result = BarGreeks.solve(bar(OptionRight.put, dec("5"), day.addDays(35), dec("0.50"), dec("3")), 0.04, [
      dividend(day.addDays(10), "4.00"),
    ]);

    expect(result).toEqual(BarGreeks.unknown);
  });

  // Not in the .NET suite: the two conversions the port adds for .NET's `(decimal)double` and `decimal.Round`.
  it("should convert a double as .NET does: fifteen significant digits, then half to even", () => {
    expect(decimalFromDouble(0.1 + 0.2).toString()).toBe("0.3");
    expect(decimalFromDouble(2 / 3).toString()).toBe(ungroupDigits("0.666_666_666_666_667"));
    expect(roundDecimal(dec("0.000025"), 5).toString()).toBe("0.00002");
    expect(roundDecimal(dec("0.000015"), 5).toString()).toBe("0.00002");
    expect(roundDecimal(dec("-1.2345675"), 6).toString()).toBe("-1.234568");
  });
});
