import { describe, expect, it } from "vitest";

import {
  annualizedReturn,
  cashSecuredPutAnnualizedReturn,
  collateral,
  coveredCallAnnualizedReturn,
  credit,
  fitsBudget,
  mid,
  spreadPercent,
} from "./wheel-math.js";

describe("WheelMath", () => {
  it("should be a hundred times the strike times the contracts", () => {
    expect(collateral(47.5, 2)).toBe(9500);
  });

  it("should annualize a cash-secured put without rounding the credit through a binary float", () => {
    const premium = 0.123456789;
    const strike = 0.185;
    const contracts = 1234;
    const days = 7;
    const fees = 12.345678901234;
    const throughFloat = annualizedReturn(credit(premium, contracts, fees), collateral(strike, contracts), days);
    expect(cashSecuredPutAnnualizedReturn(premium, strike, contracts, days, fees)).toBe(34.76850284756888);
    expect(cashSecuredPutAnnualizedReturn(premium, strike, contracts, days, fees)).not.toBe(throughFloat);
    expect(coveredCallAnnualizedReturn(premium, strike, contracts, days, fees)).toBe(34.76850284756888);
    expect(coveredCallAnnualizedReturn(premium, strike, contracts, days, fees)).not.toBe(throughFloat);
  });

  it("should throw when the contract count is not an integer", () => {
    expect(() => collateral(50, 1.5)).toThrow(/contracts/);
  });

  it("should return the price of a locked quote", () => {
    expect(mid(1.25, 1.25)).toBe(1.25);
  });

  it("should throw when the days to expiry are not an integer", () => {
    expect(() => annualizedReturn(1, 3, 1.5)).toThrow(/daysToExpiry/);
  });

  it("should throw when the contract count is zero", () => {
    expect(() => collateral(50, 0)).toThrow(/contracts/);
  });

  it("should throw when the strike is negative", () => {
    expect(() => collateral(-1, 1)).toThrow(/strike/);
  });

  it("should fit an exact cash amount", () => {
    expect(fitsBudget(50, 1, 5000)).toBe(true);
  });

  it("should fit when the collateral is below the cash", () => {
    expect(fitsBudget(49.99, 1, 5000)).toBe(true);
  });

  it("should not fit when the collateral exceeds the cash by one dollar", () => {
    expect(fitsBudget(50.01, 1, 5000)).toBe(false);
  });

  it("should throw when the cash is negative", () => {
    expect(() => fitsBudget(50, 1, -0.01)).toThrow(/cash/);
  });

  it("should subtract the fees from the premium", () => {
    expect(credit(1.25, 2, 1.3)).toBe(248.7);
  });

  it("should be negative when the premium is zero and fees are paid", () => {
    expect(credit(0, 1, 0.65)).toBe(-0.65);
  });

  it("should throw when the fees are negative", () => {
    expect(() => credit(1, 1, -0.01)).toThrow(/fees/);
  });

  it("should average the bid and the ask", () => {
    expect(mid(0.95, 1.15)).toBe(1.05);
  });

  it("should have no mid when the bid is missing", () => {
    expect(mid(null, 1.15)).toBeNull();
  });

  it("should have no mid when the ask is below the bid", () => {
    expect(mid(1.15, 0.95)).toBeNull();
  });

  it("should be the spread over the mid times a hundred", () => {
    expect(spreadPercent(0.95, 1.05)).toBe(10);
  });

  it("should have no spread when the mid is zero", () => {
    expect(spreadPercent(0, 0)).toBeNull();
  });

  it("should have no spread when the ask is missing", () => {
    expect(spreadPercent(0.95, null)).toBeNull();
  });

  it("should annualize premium over capital times 365 over the days to expiry", () => {
    expect(annualizedReturn(100, 5000, 73)).toBe(0.1);
  });

  it("should annualize to zero when the premium is zero", () => {
    expect(annualizedReturn(0, 5000, 30)).toBe(0);
  });

  it("should have no annualized return when the days to expiry are zero", () => {
    expect(annualizedReturn(100, 5000, 0)).toBeNull();
  });

  it("should have no annualized return when the capital is zero", () => {
    expect(annualizedReturn(100, 0, 30)).toBeNull();
  });

  it("should use the collateral as the capital of a cash-secured put", () => {
    expect(cashSecuredPutAnnualizedReturn(1, 50, 1, 73, 0)).toBe(0.1);
  });

  it("should take the fees out of a cash-secured put's return", () => {
    expect(cashSecuredPutAnnualizedReturn(1, 50, 1, 73, 0.65)).toBe(0.09935);
  });

  it("should use the assignment strike as a covered call's capital", () => {
    expect(coveredCallAnnualizedReturn(0.5, 50, 1, 73, 0)).toBe(0.05);
  });

  it("should take the fees out of a covered call's return", () => {
    expect(coveredCallAnnualizedReturn(0.5, 50, 1, 73, 0.65)).toBe(0.04935);
  });
});
