import { describe, expect, it } from "vitest";

import { EntryRule, EntryRules, type EntryCandidate } from "./rule-set.js";

const passing: EntryCandidate = { daysToExpiry: 35, delta: -0.25, openInterest: 500, bid: 0.95, ask: 1.05 };

function check(overrides: Partial<EntryCandidate>, rules = new EntryRules()) {
  return rules.check({ ...passing, ...overrides });
}

describe("EntryRules", () => {
  it("should pass when every rule is met", () => {
    expect(new EntryRules().check(passing).passes).toBe(true);
  });

  it.each([30, 45])("should pass a days-to-expiry of %s", (daysToExpiry) => {
    expect(check({ daysToExpiry }).failed).not.toContain(EntryRule.daysToExpiry);
  });

  it.each([29, 46])("should fail a days-to-expiry of %s", (daysToExpiry) => {
    expect(check({ daysToExpiry }).failed).toEqual([EntryRule.daysToExpiry]);
  });

  it.each([-0.2, -0.3, 0.2, 0.3])("should pass an absolute delta of %s", (delta) => {
    expect(check({ delta }).failed).not.toContain(EntryRule.delta);
  });

  it.each([-0.19, -0.31, 0.31])("should fail an absolute delta of %s", (delta) => {
    expect(check({ delta }).failed).toEqual([EntryRule.delta]);
  });

  it("should fail when the delta is missing", () => {
    expect(check({ delta: null }).failed).toEqual([EntryRule.delta]);
  });

  it("should fail when the delta is NaN", () => {
    expect(check({ delta: Number.NaN }).failed).toEqual([EntryRule.delta]);
  });

  it("should fail the delta rule when the delta bound is NaN", () => {
    expect(check(passing, new EntryRules({ minDelta: Number.NaN })).failed).toContain(EntryRule.delta);
    expect(check(passing, new EntryRules({ maxDelta: Number.NaN })).failed).toContain(EntryRule.delta);
  });

  it("should keep the default delta when the field is omitted", () => {
    expect(new EntryRules().minDelta).toBe(0.2);
  });

  it("should fail when the delta is infinite", () => {
    expect(check({ delta: Number.POSITIVE_INFINITY }).failed).toEqual([EntryRule.delta]);
  });

  it("should fail when the delta is undefined", () => {
    expect(check({ delta: undefined }).failed).toEqual([EntryRule.delta]);
  });

  it("should pass when the open interest equals the minimum", () => {
    expect(check({ openInterest: 100 }).passes).toBe(true);
  });

  it("should fail when the open interest is below the minimum", () => {
    expect(check({ openInterest: 99 }).failed).toEqual([EntryRule.openInterest]);
  });

  it("should fail when the open interest is missing", () => {
    expect(check({ openInterest: null }).failed).toEqual([EntryRule.openInterest]);
  });

  it("should fail when the open interest is undefined", () => {
    expect(check({ openInterest: undefined }).failed).toEqual([EntryRule.openInterest]);
  });

  it("should fail when the open interest is not an integer", () => {
    expect(check({ openInterest: 100.5 }).failed).toEqual([EntryRule.openInterest]);
  });

  it("should fail when the spread is wider than the maximum", () => {
    expect(check({ bid: 1.8, ask: 2 }).failed).toEqual([EntryRule.spread]);
  });

  it("should fail when the quote is missing", () => {
    expect(check({ bid: null }).failed).toEqual([EntryRule.spread]);
  });

  it("should list every failed rule in order", () => {
    const result = new EntryRules().check({
      daysToExpiry: 10,
      delta: null,
      openInterest: 5,
      bid: 0.5,
      ask: 1.5,
    });
    expect(result.failed).toEqual([EntryRule.daysToExpiry, EntryRule.delta, EntryRule.openInterest, EntryRule.spread]);
  });

  it("should apply a changed day range", () => {
    const result = check(passing, new EntryRules({ minDaysToExpiry: 7, maxDaysToExpiry: 14 }));
    expect(result.failed).toEqual([EntryRule.daysToExpiry]);
  });
});
