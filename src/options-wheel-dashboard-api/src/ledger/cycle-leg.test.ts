import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { CycleLeg } from "./cycle-leg.js";

const expiry = DateOnly.of(2026, 3, 20);

describe("CycleLeg negative zero", () => {
  it("should refuse a negative zero premium, fee, or buy-back", () => {
    expect(() => CycleLeg.sellCashSecuredPut(50, expiry, 1, -0, 0)).toThrow(RangeError);
    expect(() => CycleLeg.sellCashSecuredPut(50, expiry, 1, 1, -0)).toThrow(RangeError);
    expect(() => CycleLeg.buyToClose(1, -0, 0)).toThrow(RangeError);
    expect(() => CycleLeg.roll(1, -0, 50, expiry, 1, 0)).toThrow(RangeError);
    expect(() => CycleLeg.assignment(-0)).toThrow(RangeError);
  });

  it("should refuse a negative zero strike, sale price, or contract count", () => {
    expect(() => CycleLeg.sellCashSecuredPut(-0, expiry, 1, 1, 0)).toThrow(RangeError);
    expect(() => CycleLeg.sharesSold(-0, 0)).toThrow(RangeError);
    expect(() => CycleLeg.sellCoveredCall(50, expiry, -0, 1, 0)).toThrow(RangeError);
  });

  it("should keep a positive zero premium and fee", () => {
    const leg = CycleLeg.sellCashSecuredPut(50, expiry, 1, 0, 0);
    expect(leg.premiumPerShare.isZero()).toBe(true);
    expect(leg.fees.isZero()).toBe(true);
  });
});
