import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { CutoffKind, Cutoffs, OpenOption, cutoffKindOrder } from "./rule-set.js";

const asOf = DateOnly.of(2026, 3, 2);
const put = new OpenOption(OptionRight.put, 50, asOf.addDays(35), 1, 2);

describe("Cutoffs", () => {
  const cutoffs = new Cutoffs();

  it("should place the profit-take at half the premium", () => {
    expect(cutoffs.evaluate(put, asOf, 55, 1.5).for(CutoffKind.profitTake).level).toBe(1);
  });

  it("should hit the profit-take when the buy-back price equals the level", () => {
    expect(cutoffs.evaluate(put, asOf, 55, 1).for(CutoffKind.profitTake).hit).toBe(true);
  });

  it("should not hit the profit-take when the buy-back price is one cent above the level", () => {
    expect(cutoffs.evaluate(put, asOf, 55, 1.01).for(CutoffKind.profitTake).hit).toBe(false);
  });

  it("should leave the profit-take unknown when the option price is missing", () => {
    expect(cutoffs.evaluate(put, asOf, 55, null).for(CutoffKind.profitTake).hit).toBeNull();
  });

  it("should not apply the profit-take when the premium is zero", () => {
    expect(cutoffs.evaluate(put.with({ premiumPerShare: 0 }), asOf, 55, 0).for(CutoffKind.profitTake)).toEqual({
      kind: CutoffKind.profitTake,
      level: null,
      hit: null,
    });
  });

  it("should hit the day roll when the days to expiry equal the threshold", () => {
    const rolled = put.with({ expiry: asOf.addDays(21) });
    expect(cutoffs.evaluate(rolled, asOf, 55, 1.5).for(CutoffKind.rollAtDaysToExpiry).hit).toBe(true);
  });

  it("should not hit the day roll when the days to expiry are one above the threshold", () => {
    const rolled = put.with({ expiry: asOf.addDays(22) });
    expect(cutoffs.evaluate(rolled, asOf, 55, 1.5).for(CutoffKind.rollAtDaysToExpiry).hit).toBe(false);
  });

  it("should hit a tested put when the underlying reaches the strike", () => {
    expect(cutoffs.evaluate(put, asOf, 50, 1.5).for(CutoffKind.strikeTested).hit).toBe(true);
  });

  it("should not hit a tested put when the underlying is one cent above the strike", () => {
    expect(cutoffs.evaluate(put, asOf, 50.01, 1.5).for(CutoffKind.strikeTested).hit).toBe(false);
  });

  it("should hit a tested call when the underlying reaches the strike", () => {
    const call = put.with({ right: OptionRight.call, strike: 52 });
    expect(cutoffs.evaluate(call, asOf, 52, 1.5).for(CutoffKind.strikeTested).hit).toBe(true);
  });

  it("should not hit a tested call when the underlying is one cent below the strike", () => {
    const call = put.with({ right: OptionRight.call, strike: 52 });
    expect(cutoffs.evaluate(call, asOf, 51.99, 1.5).for(CutoffKind.strikeTested).hit).toBe(false);
  });

  it("should never hit a tested strike when that cutoff is off", () => {
    const off = new Cutoffs({ rollWhenStrikeTested: false });
    expect(off.evaluate(put, asOf, 40, 1.5).for(CutoffKind.strikeTested).hit).toBe(false);
  });

  it("should leave a tested strike unknown when the underlying price is missing", () => {
    expect(cutoffs.evaluate(put, asOf, null, 1.5).for(CutoffKind.strikeTested).hit).toBeNull();
  });

  it("should place the stop at three times the premium when the multiple is two", () => {
    expect(cutoffs.evaluate(put, asOf, 55, 1.5).for(CutoffKind.stopLoss).level).toBe(6);
  });

  it("should not hit the stop when the loss equals the multiple of the premium", () => {
    expect(cutoffs.evaluate(put, asOf, 45, 6).for(CutoffKind.stopLoss).hit).toBe(false);
  });

  it("should hit the stop when the loss exceeds the multiple of the premium", () => {
    expect(cutoffs.evaluate(put, asOf, 45, 6.01).for(CutoffKind.stopLoss).hit).toBe(true);
  });

  it("should not apply the stop when the premium is zero", () => {
    expect(cutoffs.evaluate(put.with({ premiumPerShare: 0 }), asOf, 45, 6.01).for(CutoffKind.stopLoss)).toEqual({
      kind: CutoffKind.stopLoss,
      level: null,
      hit: null,
    });
  });

  it("should list the fired cutoffs in order", () => {
    const status = cutoffs.evaluate(put.with({ expiry: asOf.addDays(10) }), asOf, 44, 6.5);
    expect(status.fired).toEqual([CutoffKind.rollAtDaysToExpiry, CutoffKind.strikeTested, CutoffKind.stopLoss]);
  });

  it("should return one level per cutoff", () => {
    const status = cutoffs.evaluate(put, asOf, 55, 1.5);
    expect(status.levels.map((level) => level.kind)).toEqual([...cutoffKindOrder]);
  });

  it("should not fire the default stop on an exact three-times buy-back for every cent premium", () => {
    for (let cents = 1; cents <= 999; cents += 1) {
      const premium = cents / 100;
      const option = new OpenOption(OptionRight.put, 50, asOf.addDays(35), 1, premium);
      const stop = cutoffs.evaluate(option, asOf, 100, (cents * 3) / 100).for(CutoffKind.stopLoss);
      expect(stop.hit).toBe(false);
      const take = cutoffs.evaluate(option, asOf, 100, cents / 200).for(CutoffKind.profitTake);
      expect(take.hit).toBe(true);
    }
  });

  it("should throw when the option right is neither a put nor a call", () => {
    const unknown = put.with({ right: "strangle" as OptionRight });
    expect(() => cutoffs.evaluate(unknown, asOf, 50, 1)).toThrow(/Unknown option right/);
  });

  it("should measure the option sold in a roll", () => {
    const rolled = put.with({ strike: 48, expiry: asOf.addDays(40), premiumPerShare: 2.3 });
    expect(cutoffs.evaluate(rolled, asOf, 49, 2).for(CutoffKind.profitTake).level).toBe(1.15);
  });
});
