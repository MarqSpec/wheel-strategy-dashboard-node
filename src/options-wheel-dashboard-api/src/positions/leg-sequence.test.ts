import { describe, expect, it } from "vitest";

import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { LegInput } from "./leg-input.js";
import { resolveLegSequence } from "./leg-sequence.js";
import { marketDate } from "./market-date.js";
import { PositionsException, PositionsFailure } from "./positions-exception.js";

const march2 = new Date(Date.UTC(2026, 2, 2, 15, 0, 0));
const march20 = DateOnly.of(2026, 3, 20);
const april17 = DateOnly.of(2026, 4, 17);

function daysAfter(days: number): Date {
  return new Date(march2.getTime() + days * 24 * 60 * 60 * 1000);
}

function put(strike = 110, premium = 2.1, fees = 0.65, contracts = 1): LegInput {
  return new LegInput(LegKind.sellCashSecuredPut, march2, fees, contracts, strike, march20, premium);
}

function money(actual: Decimal | null, expected: string): void {
  expect(actual?.equals(Decimal.parse(expected))).toBe(true);
}

/** The refusal, asserted outside the catch. */
function refusal(act: () => void): PositionsException {
  let caught: unknown;
  try {
    act();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PositionsException);
  return caught as PositionsException;
}

describe("LegSequence", () => {
  it("should give the net of each leg when a cycle runs to called away", () => {
    const sequence = resolveLegSequence(
      [
        put(),
        new LegInput(LegKind.assignment, daysAfter(18), 0),
        new LegInput(LegKind.sellCoveredCall, daysAfter(19), 0.65, 1, 115, april17, 1.8),
        new LegInput(LegKind.calledAway, daysAfter(46), 0),
      ],
      3,
    );

    expect(sequence.legs.map((leg) => leg.net.toString())).toEqual(["209.35", "-11000", "179.35", "11500"]);
    expect(sequence.summary.isClosed).toBe(true);
    money(sequence.summary.realizedProfit, "888.70");
  });

  it("should take the settled option's terms and point at the leg that opened it", () => {
    const sequence = resolveLegSequence(
      [put(110, 2.1, 0.65, 2), new LegInput(LegKind.assignment, daysAfter(18), 1)],
      1,
    );

    const assignment = sequence.legs[1];
    expect(assignment?.right).toBe(OptionRight.put);
    money(assignment?.strike ?? null, "110");
    expect(assignment?.expiry.toString()).toBe("2026-03-20");
    expect(assignment?.contracts).toBe(2);
    expect(assignment?.replacesIndex).toBe(0);
    money(assignment?.net ?? null, "-22001");
    expect(sequence.summary.sharesHeld).toBe(200);
  });

  it("should keep the right and net the buy-back when the leg is a roll", () => {
    const sequence = resolveLegSequence(
      [put(), new LegInput(LegKind.roll, daysAfter(10), 1.3, 1, 105, april17, 2.5, 3)],
      1,
    );

    const roll = sequence.legs[1];
    expect(roll?.right).toBe(OptionRight.put);
    expect(roll?.replacesIndex).toBe(0);
    money(roll?.net ?? null, "-51.30");
    expect(sequence.summary.openOption?.strike).toBe(105);
  });

  it("should refuse on the kind field when the focus leg cannot follow the legs before it", () => {
    const error = refusal(() => resolveLegSequence([put(), new LegInput(LegKind.calledAway, daysAfter(5), 0)], 1));
    expect(error.errors.kind).toEqual(["The leg settles the wrong kind of option."]);
  });

  it("should name the later leg when the focus leg makes a later leg illegal", () => {
    const legs = [
      put(),
      new LegInput(LegKind.expire, daysAfter(18), 0),
      new LegInput(LegKind.assignment, daysAfter(18), 0),
    ];
    expect(refusal(() => resolveLegSequence(legs, 1)).errors.legs).toEqual([
      "Leg 3 (assignment): A leg follows the end of the cycle.",
    ]);
  });

  it.each([
    [null, "2026-03-20", 1, 2.1, "strike", "Enter the strike."],
    [0, "2026-03-20", 1, 2.1, "strike", "The strike must be above 0."],
    [110, null, 1, 2.1, "expiry", "Enter the expiry."],
    [110, "2026-03-01", 1, 2.1, "expiry", "The expiry cannot be before the fill date."],
    [110, "2026-03-20", null, 2.1, "contracts", "Enter the contracts."],
    [110, "2026-03-20", 0, 2.1, "contracts", "The contracts must be at least 1."],
    [110, "2026-03-20", 1, null, "premiumPerShare", "Enter the premium per share."],
    [110, "2026-03-20", 1, -0.01, "premiumPerShare", "The premium per share cannot be negative."],
  ] as const)("should refuse a sold option on %s", (strike, expiry, contracts, premium, field, message) => {
    const leg = new LegInput(
      LegKind.sellCashSecuredPut,
      march2,
      0,
      contracts,
      strike,
      expiry === null ? null : DateOnly.parse(expiry),
      premium,
    );
    expect(refusal(() => resolveLegSequence([leg], 0)).errors[field]).toEqual([message]);
  });

  it("should refuse on the fees when the fees are negative", () => {
    expect(refusal(() => resolveLegSequence([put(110, 2.1, -1)], 0)).errors.fees).toEqual([
      "The fees cannot be negative.",
    ]);
  });

  it("should refuse on the fees when an expiry carries fees", () => {
    expect(
      refusal(() => resolveLegSequence([put(), new LegInput(LegKind.expire, daysAfter(18), 0.65)], 1)).errors.fees,
    ).toEqual(["An expiry has no fees."]);
  });

  it("should refuse on the buy-back when a buy to close has no price", () => {
    expect(
      refusal(() => resolveLegSequence([put(), new LegInput(LegKind.buyToClose, daysAfter(5), 0.65, 1)], 1)).errors
        .buyBackPerShare,
    ).toEqual(["Enter the buy-back price per share."]);
  });

  it("should report every field at once when several fields are wrong", () => {
    expect(
      Object.keys(
        refusal(() => resolveLegSequence([new LegInput(LegKind.sellCashSecuredPut, march2, -1)], 0)).errors,
      ).sort(),
    ).toEqual(["contracts", "expiry", "fees", "premiumPerShare", "strike"]);
  });

  it("should refuse when there are no legs", () => {
    expect(() => resolveLegSequence([], 0)).toThrow(RangeError);
    expect(() => resolveLegSequence([], 0)).toThrow("A cycle needs at least one leg. (Parameter 'legs')");
  });

  it("should store the sale price as the strike and close the cycle when the shares are sold", () => {
    const soldAt = daysAfter(30);
    const sequence = resolveLegSequence(
      [
        put(110, 2.1, 0.65, 2),
        new LegInput(LegKind.assignment, daysAfter(18), 0),
        new LegInput(LegKind.sharesSold, soldAt, 1.3, null, null, null, null, null, 108.4),
      ],
      2,
    );

    const sale = sequence.legs[2];
    expect(sale?.right).toBe(OptionRight.call);
    money(sale?.strike ?? null, "108.40");
    expect(sale?.expiry.toString()).toBe("2026-04-01");
    expect(sale?.contracts).toBe(2);
    expect(sale?.replacesIndex).toBeNull();
    money(sale?.net ?? null, "21678.70");
    expect(sequence.summary.isClosed).toBe(true);
  });

  it("should name the leg under legs when no leg is being entered and one cannot follow", () => {
    expect(
      refusal(() => resolveLegSequence([put(), new LegInput(LegKind.calledAway, daysAfter(5), 0)])).errors.legs,
    ).toEqual(["Leg 2 (called away): The leg settles the wrong kind of option."]);
  });

  it.each([
    [null, "Enter the sale price per share."],
    [0, "The sale price per share must be above 0."],
  ] as const)("should refuse a sale price of %s", (price, message) => {
    const legs = [
      put(),
      new LegInput(LegKind.assignment, daysAfter(18), 0),
      new LegInput(LegKind.sharesSold, daysAfter(30), 0, null, null, null, null, null, price),
    ];
    expect(refusal(() => resolveLegSequence(legs, 2)).errors.salePricePerShare).toEqual([message]);
  });

  it("should read a focus of negative zero as the first leg", () => {
    const sequence = resolveLegSequence([put()], -0);
    expect(sequence.legs).toHaveLength(1);
    expect(sequence.summary.openOption?.right).toBe(OptionRight.put);
  });

  it("should refuse a focus that is not an integer on the focus field", () => {
    expect(refusal(() => resolveLegSequence([put()], Number.NaN)).errors.focus).toEqual([
      "The JSON value could not be converted to System.Int32. Path: $.focus",
    ]);
    expect(refusal(() => resolveLegSequence([put()], 0.5)).errors.focus).toEqual([
      "The JSON value could not be converted to System.Int32. Path: $.focus",
    ]);
  });

  it("should refuse a null leg list", () => {
    expect(() => resolveLegSequence(null, 0)).toThrow(TypeError);
    expect(() => resolveLegSequence(null, 0)).toThrow("Value cannot be null. (Parameter 'legs')");
  });

  it("should name a missing cycle when nothing is found", () => {
    const error = PositionsException.notFound("cycle");
    expect(error.failure).toBe(PositionsFailure.notFound);
    expect(error.message).toBe("NotFound: cycle");
    expect(error.errors).toEqual({});
  });
});

describe("market date", () => {
  it("should use the previous New York date when UTC is already the next day", () => {
    expect(marketDate(new Date("2026-01-15T04:30:00.000Z")).toString()).toBe("2026-01-14");
  });
});
