import { describe, expect, it } from "vitest";

import { Decimal } from "./decimal.js";
import { mid } from "./wheel-math.js";

describe("Decimal", () => {
  it("should round a halfway quotient to even", () => {
    expect(Decimal.parse("5E-28").divide(Decimal.from(2)).toString()).toBe("0.0000000000000000000000000002");
    expect(Decimal.parse("3E-28").divide(Decimal.from(2)).toString()).toBe("0.0000000000000000000000000002");
  });

  it("should round a repeating division half away from zero at 28 digits", () => {
    expect(Decimal.from(1).divide(Decimal.from(6)).toString()).toBe("0.1666666666666666666666666667");
    expect(Decimal.from(2).divide(Decimal.from(3)).toString()).toBe("0.6666666666666666666666666667");
  });

  it("should not round a repeating division that sits below the midpoint", () => {
    expect(Decimal.from(1).divide(Decimal.from(3)).toString()).toBe("0.3333333333333333333333333333");
  });

  it("should keep a product's scale as the sum of the scales", () => {
    expect(Decimal.from(1.25).multiply(Decimal.from(0.2)).toString()).toBe("0.25");
  });

  it("should apply an exponent when reading a number", () => {
    expect(Decimal.from(1.25e-7).toString()).toBe("0.000000125");
    expect(Decimal.parse("1.25E-7").equals(Decimal.from(1.25e-7))).toBe(true);
  });

  it("should keep a locked quote instead of treating it as crossed", () => {
    expect(mid(1.25, 1.25)).toBe(1.25);
  });

  it("should throw when the coefficient exceeds decimal.MaxValue", () => {
    expect(() => Decimal.parse("79228162514264337593543950336").add(Decimal.from(0))).toThrow(/too large or too small/);
  });
});
