import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { CutoffKind, Cutoffs } from "../rules/rule-set.js";

import { type FollowedPut, type PathDay, PathFreshness, PutOutcome, followPut } from "./put-follow-up.js";

// reference: REQUIREMENTS.md FR-12;
// Ported from wheel `PutFollowUpTests`. One synthetic put, GLBX 50 strike sold
// for 2.00 on Monday 2026-03-02 and expiring Monday 2026-04-06 (35 DTE), under the default cutoffs: the profit-take at
// a 1.00 buy-back, the roll at 21 DTE (2026-03-16), strike tested at a close of 50 or below, the stop above a 6.00
// buy-back. Each test draws a path whose answer is known.

const entered = DateOnly.of(2026, 3, 2);
const expiry = DateOnly.of(2026, 4, 6);
const d = (month: number, day: number): DateOnly => DateOnly.of(2026, month, day);
const same = (left: DateOnly, right: DateOnly): boolean => left.dayNumber === right.dayNumber;

function put(days: readonly PathDay[], cutoffs: Cutoffs = new Cutoffs()): FollowedPut {
  return {
    underlying: "GLBX",
    strike: 50,
    expiry,
    enteredOn: entered,
    deltaAtEntry: -0.25,
    premiumPerShare: 2,
    cutoffs,
    days,
    freshness: PathFreshness.simulated,
  };
}

// Every weekday from the entry date to 2026-04-24, the underlying at `close` and the put decaying from 1.90 by 0.02 a day.
function path(
  close?: (date: DateOnly) => number,
  option?: (date: DateOnly, index: number) => number | null,
): PathDay[] {
  const days: PathDay[] = [];
  let index = 0;
  for (let date = entered; date.dayNumber <= d(4, 24).dayNumber; date = date.addDays(1)) {
    if (date.dayOfWeek === 0 || date.dayOfWeek === 6) {
      continue;
    }
    const decayed = date.dayNumber <= expiry.dayNumber ? Math.max((190 - 2 * index) / 100, 1.1) : null;
    days.push({ date, close: close?.(date) ?? 55, optionClose: option === undefined ? decayed : option(date, index) });
    index += 1;
  }
  return days;
}

const kinds = (result: ReturnType<typeof followPut>): CutoffKind[] => result.firings.map((firing) => firing.kind);
const firedOn = (result: ReturnType<typeof followPut>, kind: CutoffKind): string | undefined =>
  result.firings.find((firing) => firing.kind === kind)?.firedOn.toString();

describe("followPut", () => {
  it("is expired worthless with only the roll when the price never reaches a level", () => {
    const result = followPut(put(path()), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.expiredWorthless);
    expect(result.outcome).toBe(PutOutcome.expiredWorthless);
    expect(result.firstCutoff).toBeNull();
    expect(result.firings).toHaveLength(1);
    expect(result.firings[0]?.kind).toBe(CutoffKind.rollAtDaysToExpiry);
    expect(result.firings[0]?.firedOn.toString()).toBe("2026-03-16");
    expect(result.firings[0]?.priceChangeAfter).toBe(0);
  });

  it("is assigned when the close at expiry is below the strike and strike tested is off", () => {
    const days = path(
      (date) => (date.dayNumber >= d(3, 30).dayNumber ? 48 : 55),
      () => 3,
    );
    const result = followPut(put(days, new Cutoffs({ rollWhenStrikeTested: false })), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.assigned);
    expect(result.outcome).toBe(PutOutcome.assigned);
    expect(kinds(result)).toEqual([CutoffKind.rollAtDaysToExpiry]);
  });

  it("is expired worthless when the close at expiry equals the strike", () => {
    const days = path((date) => (same(date, expiry) ? 50 : 55));
    expect(followPut(put(days), 10).heldToExpiry).toBe(PutOutcome.expiredWorthless);
  });

  it("is assigned with no cutoff first when the strike is only crossed on expiry day", () => {
    const result = followPut(put(path((date) => (same(date, expiry) ? 49 : 55))), 10);
    expect(result.outcome).toBe(PutOutcome.assigned);
    expect(kinds(result)).not.toContain(CutoffKind.strikeTested);
  });

  it("puts the profit-take first and measures the price after when the buy-back falls to the level", () => {
    // The put closes at 1.00 on Friday 2026-03-06; the underlying is 55 then and 56.10 three trading days later.
    const days = path(
      (date) => (date.dayNumber >= d(3, 11).dayNumber ? 56.1 : 55),
      (date) => (date.dayNumber >= d(3, 6).dayNumber ? 1 : 1.5),
    );
    const result = followPut(put(days), 3);
    expect(result.outcome).toBe(PutOutcome.cutoffFirst);
    expect(result.firstCutoff).toBe(CutoffKind.profitTake);
    expect(result.heldToExpiry).toBe(PutOutcome.expiredWorthless);
    const firing = result.firings.find((item) => item.kind === CutoffKind.profitTake);
    expect(firing?.firedOn.toString()).toBe("2026-03-06");
    expect(firing?.priceChangeAfter).toBe(0.02);
  });

  it("ignores the entry day when the buy-back is at the level that day", () => {
    const days = path(undefined, (date) => (same(date, entered) ? 0.9 : 1.5));
    expect(kinds(followPut(put(days), 10))).not.toContain(CutoffKind.profitTake);
  });

  it("puts strike tested before the stop when both fire the same day", () => {
    const hit = d(3, 10);
    const days = path(
      (date) => (date.dayNumber >= hit.dayNumber ? 49 : 55),
      (date) => (date.dayNumber >= hit.dayNumber ? 6.5 : 2),
    );
    const result = followPut(put(days), 10);
    expect(result.firstCutoff).toBe(CutoffKind.strikeTested);
    expect(firedOn(result, CutoffKind.strikeTested)).toBe("2026-03-10");
    expect(firedOn(result, CutoffKind.stopLoss)).toBe("2026-03-10");
  });

  it("puts strike tested first when it fires before a profit-take on a later day", () => {
    // The underlying closes at the strike on Wednesday 2026-03-04 only; the put closes at the 1.00 buy-back from
    // Monday 2026-03-09. Strike tested fired first, though the profit-take comes first in kind order.
    const tested = d(3, 4);
    const taken = d(3, 9);
    const days = path(
      (date) => (same(date, tested) ? 50 : 55),
      (date) => (date.dayNumber >= taken.dayNumber ? 1 : 1.5),
    );
    const result = followPut(put(days), 10);
    expect(result.outcome).toBe(PutOutcome.cutoffFirst);
    expect(result.firstCutoff).toBe(CutoffKind.strikeTested);
    expect(
      result.firings
        .filter((firing) => firing.kind === CutoffKind.profitTake || firing.kind === CutoffKind.strikeTested)
        .map((firing) => [firing.kind, firing.firedOn.toString()]),
    ).toEqual([
      [CutoffKind.profitTake, "2026-03-09"],
      [CutoffKind.strikeTested, "2026-03-04"],
    ]);
  });

  it("leaves the profit-take unknown on a day the put did not trade", () => {
    const days = path(undefined, (date) =>
      same(date, d(3, 6)) ? null : date.dayNumber >= d(3, 9).dayNumber ? 1 : 1.5,
    );
    expect(firedOn(followPut(put(days), 10), CutoffKind.profitTake)).toBe("2026-03-09");
  });

  it("reads the close before expiry when expiry day has no bar", () => {
    const days = path((date) => (same(date, d(4, 3)) ? 48 : 55)).filter((day) => !same(day.date, expiry));
    const result = followPut(put(days, new Cutoffs({ rollWhenStrikeTested: false })), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.assigned);
  });

  it("is unknown when the path stops well before expiry", () => {
    const days = path().filter((day) => day.date.dayNumber <= d(3, 27).dayNumber);
    const result = followPut(put(days), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.unknown);
    expect(result.outcome).toBe(PutOutcome.unknown);
  });

  it("leaves the price change null when the path does not reach that far after the firing", () => {
    const days = path().filter((day) => day.date.dayNumber <= d(3, 20).dayNumber);
    const roll = followPut(put(days), 10).firings.find((firing) => firing.kind === CutoffKind.rollAtDaysToExpiry);
    expect(roll?.priceChangeAfter).toBeNull();
  });

  it("leaves the price change null when the close on the firing day is zero", () => {
    // A zero close would divide by zero; the change after it is unknown, not infinite.
    const days = path((date) => (same(date, d(3, 16)) ? 0 : 55));
    const result = followPut(put(days), 10);
    const onTheDay = result.firings.filter((firing) => same(firing.firedOn, d(3, 16)));
    expect(onTheDay.map((firing) => firing.kind)).toContain(CutoffKind.rollAtDaysToExpiry);
    expect(onTheDay.every((firing) => firing.priceChangeAfter === null)).toBe(true);
  });

  it("follows nothing when the path is empty", () => {
    expect(followPut(put([]), 10)).toEqual({
      heldToExpiry: PutOutcome.unknown,
      outcome: PutOutcome.unknown,
      firstCutoff: null,
      firings: [],
      measured: [],
    });
  });

  it("measures every cutoff when the path reaches expiry with the put's closes", () => {
    expect(followPut(put(path()), 10).measured).toEqual([
      CutoffKind.profitTake,
      CutoffKind.rollAtDaysToExpiry,
      CutoffKind.strikeTested,
      CutoffKind.stopLoss,
    ]);
  });

  it("does not measure the profit-take or the stop when the put never traded", () => {
    const result = followPut(put(path(undefined, () => null)), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.expiredWorthless);
    expect(result.measured).toEqual([CutoffKind.rollAtDaysToExpiry, CutoffKind.strikeTested]);
  });

  it("does not measure strike tested when the rule set does not use it", () => {
    expect(followPut(put(path(), new Cutoffs({ rollWhenStrikeTested: false })), 10).measured).toEqual([
      CutoffKind.profitTake,
      CutoffKind.rollAtDaysToExpiry,
      CutoffKind.stopLoss,
    ]);
  });

  it("measures nothing when the path ends before expiry", () => {
    // The roll fired on 2026-03-16; the path stops on 2026-03-20, so the others could still have fired after it.
    // Counting only what fired would add to a hit rate's numerator and base together, pushing it toward 100%.
    const days = path().filter((day) => day.date.dayNumber <= d(3, 20).dayNumber);
    const result = followPut(put(days), 10);
    expect(result.heldToExpiry).toBe(PutOutcome.unknown);
    expect(kinds(result)).toContain(CutoffKind.rollAtDaysToExpiry);
    expect(result.measured).toEqual([]);
  });

  it("refuses a following window that is not a positive whole number", () => {
    expect(() => followPut(put([]), 0)).toThrow(RangeError);
    expect(() => followPut(put([]), 1.5)).toThrow(RangeError);
  });
});
