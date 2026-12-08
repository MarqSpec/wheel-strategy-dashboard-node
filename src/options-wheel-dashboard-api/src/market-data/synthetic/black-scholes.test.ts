import { describe, expect, it } from "vitest";

import { OptionRight } from "../types.js";
import { BlackScholes } from "./black-scholes.js";

describe("BlackScholes.price", () => {
  it.each([
    [OptionRight.call, 10.4506, 0.6368],
    [OptionRight.put, 5.5735, -0.3632],
  ] as const)("should match the textbook value for %s", (right, price, delta) => {
    const result = BlackScholes.price(right, 100, 100, 1, 0.05, 0, 0.2);

    expect(result.price).toBeCloseTo(price, 3);
    expect(result.delta).toBeCloseTo(delta, 3);
  });

  it("should reduce the call delta by the dividend discount", () => {
    const result = BlackScholes.price(OptionRight.call, 100, 100, 1, 0.05, 0.03, 0.2);

    expect(result.delta).toBeCloseTo(Math.exp(-0.03) * 0.5793, 3);
  });

  it.each([
    [OptionRight.put, 90, 10, -1],
    [OptionRight.put, 110, 0, 0],
    [OptionRight.call, 110, 10, 1],
    [OptionRight.call, 90, 0, 0],
  ] as const)("should be intrinsic when %s expires today at spot %d", (right, spot, price, delta) => {
    const result = BlackScholes.price(right, spot, 100, 0, 0.05, 0, 0.2);

    expect(result.price).toBeCloseTo(price, 8);
    expect(result.delta).toBe(delta);
  });
});
