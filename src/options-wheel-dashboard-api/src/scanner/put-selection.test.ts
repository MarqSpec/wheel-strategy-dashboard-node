import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";
import { bestPut, PutQuote, type PutChoice } from "./put-selection.js";

const asOf = DateOnly.parse("2026-03-02");
const wide = new EntryRules({
  minDaysToExpiry: 1,
  maxDaysToExpiry: 400,
  minDelta: 0.1,
  maxDelta: 0.5,
  minOpenInterest: 0,
  maxSpreadPercent: 100,
});

function put(overrides: Partial<ConstructorParameters<typeof PutQuote>[0]> & { symbol: string }): PutQuote {
  return new PutQuote({
    strike: "100",
    expiry: DateOnly.parse("2027-03-02"),
    bid: "2",
    ask: "2",
    delta: "-0.25",
    openInterest: "100",
    volume: "1",
    quotedAt: "2026-03-02T15:00:00Z",
    ...overrides,
  });
}

function chosen(puts: PutQuote[], cash = "100000", rules: EntryRules = wide): PutChoice {
  const choice = bestPut(puts, asOf, cash, rules);
  if (choice === null) {
    throw new Error("expected a put");
  }
  return choice;
}

describe("PutSelection", () => {
  it("should project the return from the mid, with no fees, on one contract", () => {
    const choice = chosen([put({ symbol: "SPY" })]);
    expect(choice.put.symbol).toBe("SPY");
    expect(choice.daysToExpiry).toBe(365);
    expect(choice.premiumPerShare.equals(Decimal.parse("2"))).toBe(true);
    expect(choice.spreadPercent.isZero()).toBe(true);
    expect(choice.collateral.equals(Decimal.parse("10000"))).toBe(true);
    expect(choice.projectedAnnualizedReturn.equals(Decimal.parse("0.02"))).toBe(true);
  });

  it("should return null when the chain is empty or nothing qualifies", () => {
    expect(bestPut([], asOf, "100000", wide)).toBeNull();
    expect(bestPut([put({ symbol: "LOW", strike: "100" })], asOf, "9999", wide)).toBeNull();
    expect(
      bestPut([put({ symbol: "ZERO", strike: "0" }), put({ symbol: "NEG", strike: "-1" })], asOf, "100000", wide),
    ).toBeNull();
    expect(bestPut([put({ symbol: "CROSSED", bid: "2", ask: "1" })], asOf, "100000", wide)).toBeNull();
    expect(bestPut([put({ symbol: "NODELTA", delta: null })], asOf, "100000", wide)).toBeNull();
  });

  it("should include an exact fit and prefer the higher return over a larger open interest", () => {
    const fit = chosen([put({ symbol: "FIT", strike: "100" })], "10000");
    expect(fit.put.symbol).toBe("FIT");
    const best = chosen([
      put({ symbol: "QUIET", bid: "1", ask: "1", openInterest: "100000" }),
      put({ symbol: "RICH", bid: "3", ask: "3", openInterest: "1" }),
    ]);
    expect(best.put.symbol).toBe("RICH");
  });

  it("should break ties by open interest, then expiry, then strike, then symbol", () => {
    expect(
      chosen([put({ symbol: "SMALL", openInterest: "10" }), put({ symbol: "LARGE", openInterest: "50" })]).put.symbol,
    ).toBe("LARGE");
    expect(
      chosen([
        put({ symbol: "LATER", expiry: DateOnly.parse("2027-06-01"), openInterest: "10" }),
        put({ symbol: "SOONER", expiry: DateOnly.parse("2027-04-01"), openInterest: "10" }),
      ]).put.symbol,
    ).toBe("SOONER");
    expect(
      chosen([
        put({ symbol: "HIGH", strike: "120", openInterest: "10" }),
        put({ symbol: "LOW", strike: "80", openInterest: "10" }),
      ]).put.symbol,
    ).toBe("LOW");
    expect(
      chosen([put({ symbol: "a", openInterest: "10" }), put({ symbol: "B", openInterest: "10" })]).put.symbol,
    ).toBe("B");
  });

  it("should judge open interest as an int and rank it as a long", () => {
    const huge = chosen([
      put({ symbol: "INT", openInterest: "100" }),
      put({ symbol: "LONG", openInterest: String(3_000_000_000) }),
    ]);
    expect(huge.put.symbol).toBe("LONG");
    expect(bestPut([put({ symbol: "MISSING", openInterest: null })], asOf, "100000", wide)).toBeNull();
    const floor = new EntryRules({
      minDaysToExpiry: 1,
      maxDaysToExpiry: 400,
      minDelta: 0.1,
      maxDelta: 0.5,
      minOpenInterest: 0,
      maxSpreadPercent: 100,
    });
    expect(
      chosen(
        [put({ symbol: "TINY", openInterest: "-9223372036854775808" }), put({ symbol: "ZERO", openInterest: "0" })],
        "100000",
        floor,
      ).put.symbol,
    ).toBe("ZERO");
  });

  it("should refuse a null chain, a null rule set, and a negative cash", () => {
    expect(() => bestPut(null, asOf, "1", wide)).toThrow(/Parameter 'puts'/);
    expect(() => bestPut([], asOf, "1", null)).toThrow(/Parameter 'rules'/);
    expect(() => bestPut([], asOf, "-1", wide)).toThrow(/Parameter name: cash/);
  });

  it("should keep the first put when every sort key matches", () => {
    const first = put({ symbol: "SAME" });
    const second = put({ symbol: "SAME" });
    expect(chosen([first, second]).put).toBe(first);
  });
});
