import { describe, expect, it } from "vitest";

import { Cutoffs, EntryRules, RuleSet } from "./rule-set.js";

describe("RuleSet", () => {
  it("should hold the PRD entry rules by default", () => {
    expect(RuleSet.default.entry).toMatchObject({
      minDaysToExpiry: 30,
      maxDaysToExpiry: 45,
      minDelta: 0.2,
      maxDelta: 0.3,
      minOpenInterest: 100,
      maxSpreadPercent: 10,
    });
  });

  it("should hold the PRD cutoffs by default", () => {
    expect(RuleSet.default.cutoffs).toMatchObject({
      profitTakePercent: 50,
      rollAtDaysToExpiry: 21,
      rollWhenStrikeTested: true,
      stopLossMultiple: 2,
    });
  });

  it("should accept the default rule set", () => {
    expect(RuleSet.default.validate()).toEqual([]);
  });

  it("should report the day range when the minimum exceeds the maximum", () => {
    const errors = new RuleSet({ entry: new EntryRules({ minDaysToExpiry: 46 }) }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("days to expiry");
  });

  it("should report the delta range when the minimum exceeds the maximum", () => {
    const errors = new RuleSet({ entry: new EntryRules({ minDelta: 0.35 }) }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("delta");
  });

  it("should report the delta range when the maximum is above one", () => {
    const errors = new RuleSet({ entry: new EntryRules({ maxDelta: 1.01 }) }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("delta");
  });

  it.each(["0", "100.01"])("should report a profit-take of %s", (percent) => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ profitTakePercent: Number(percent) }) }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("profit-take");
  });

  it("should accept a profit-take of 100 percent", () => {
    expect(new RuleSet({ cutoffs: new Cutoffs({ profitTakePercent: 100 }) }).validate()).toEqual([]);
  });

  it("should report a stop-loss multiple of zero", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ stopLossMultiple: 0 }) }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("stop-loss");
  });

  it("should report every error when the entry rules and the cutoffs are both invalid", () => {
    const errors = new RuleSet({
      entry: new EntryRules({ minOpenInterest: -1 }),
      cutoffs: new Cutoffs({ rollAtDaysToExpiry: -1 }),
    }).validate();
    expect(errors).toHaveLength(2);
  });

  it("should report a NaN delta with the delta range message", () => {
    const errors = new RuleSet({ entry: new EntryRules({ minDelta: Number.NaN }) }).validate();
    expect(errors).toContain("The delta range must lie above 0 and at most 1.");
  });

  it("should report an infinite spread with the spread message", () => {
    const errors = new RuleSet({ entry: new EntryRules({ maxSpreadPercent: Number.POSITIVE_INFINITY }) }).validate();
    expect(errors).toContain("The maximum spread cannot be negative.");
  });

  it("should report a NaN stop-loss multiple", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ stopLossMultiple: Number.NaN }) }).validate();
    expect(errors).toContain("The stop-loss multiple must be above 0.");
  });

  it("should report a NaN profit-take", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ profitTakePercent: Number.NaN }) }).validate();
    expect(errors[0]).toContain("profit-take");
  });

  it("should report a non-integer roll day", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ rollAtDaysToExpiry: 21.5 }) }).validate();
    expect(errors).toContain("The roll days to expiry must be an integer.");
  });

  it("should report a NaN roll day", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ rollAtDaysToExpiry: Number.NaN }) }).validate();
    expect(errors).toContain("The roll days to expiry must be an integer.");
  });

  it("should report an infinite roll day", () => {
    const errors = new RuleSet({ cutoffs: new Cutoffs({ rollAtDaysToExpiry: Number.POSITIVE_INFINITY }) }).validate();
    expect(errors).toContain("The roll days to expiry must be an integer.");
  });

  it("should report missing parts when the cutoffs are null", () => {
    const errors = new RuleSet({ cutoffs: null }).validate();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("entry rules and its cutoffs");
  });
});
