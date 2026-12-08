import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { OpenOption } from "../rules/rule-set.js";
import { CycleLeg } from "./cycle-leg.js";
import { LegKind } from "./leg-kind.js";
import { CycleSummary, openingCapital, realizedOutcome } from "./cycle-summary.js";
import { parseOptionRight } from "./option-right.js";

const march = DateOnly.of(2026, 3, 20);
const april = DateOnly.of(2026, 4, 17);
const may = DateOnly.of(2026, 5, 15);
const june = DateOnly.of(2026, 6, 19);

function money(value: Decimal | null): number | null {
  return value?.toNumber() ?? null;
}

describe("CycleSummary", () => {
  it("should open the put and place breakeven below the strike when only a put is sold", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0)]);
    expect(money(summary.netPremium)).toBe(100);
    expect(summary.sharesHeld).toBe(0);
    expect(summary.sharesAssigned).toBe(0);
    expect(summary.openOption).toEqual(new OpenOption(OptionRight.put, 50, march, 1, 1));
    expect(money(summary.costBasis)).toBeNull();
    expect(money(summary.breakeven)).toBe(49);
    expect(summary.isClosed).toBe(false);
    expect(money(summary.realizedProfit)).toBeNull();
  });

  it("should open the new put and keep net premium when a roll changes strike and expiry", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.roll(1, 1.8, 48, april, 2.3, 0),
    ]);
    expect(summary.openOption).toEqual(new OpenOption(OptionRight.put, 48, april, 1, 2.3));
    expect(money(summary.netPremium)).toBe(150);
    expect(money(summary.breakeven)).toBe(46.5);
  });

  it("should count the roll's credit in cost basis when the rolled put is assigned", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.roll(1, 1.8, 48, april, 2.3, 0),
      CycleLeg.assignment(0),
    ]);
    expect(summary.sharesHeld).toBe(100);
    expect(money(summary.costBasis)).toBe(46.5);
    expect(money(summary.breakeven)).toBe(46.5);
    expect(summary.openOption).toBeNull();
  });

  it("should subtract every premium from cost basis when several covered calls are sold", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.7, 0),
      CycleLeg.expire(),
      CycleLeg.sellCoveredCall(51, may, 1, 0.7, 0),
    ]);
    expect(money(summary.costBasis)).toBe(47.6);
    expect(summary.openOption).toEqual(new OpenOption(OptionRight.call, 51, may, 1, 0.7));
    expect(summary.isClosed).toBe(false);
  });

  it("should realize a loss when shares are called away below cost basis", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(46.5, april, 1, 0.5, 0),
      CycleLeg.calledAway(0),
    ]);
    expect(money(summary.costBasis)).toBe(48.5);
    expect(summary.isClosed).toBe(true);
    expect(summary.sharesHeld).toBe(0);
    expect(money(summary.realizedProfit)).toBe(-200);
    expect(money(summary.breakeven)).toBeNull();
  });

  it("should realize the call's strike gain when shares are called away above the assignment strike", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.6, 0),
      CycleLeg.calledAway(0),
    ]);
    expect(money(summary.realizedProfit)).toBe(360);
  });

  it("should make cost basis the strike when no premium and no fees", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 0, 0), CycleLeg.assignment(0)]);
    expect(money(summary.netPremium)).toBe(0);
    expect(money(summary.costBasis)).toBe(50);
  });

  it("should place breakeven at the strike when the put was sold for zero", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 0, 0)]);
    expect(money(summary.breakeven)).toBe(50);
  });

  it("should raise cost basis above the strike when fees exceed a zero premium", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 0, 0.65), CycleLeg.assignment(0)]);
    expect(money(summary.costBasis)).toBe(50.0065);
  });

  it("should net every leg's fees when each leg pays fees", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0.65),
      CycleLeg.roll(1, 0.5, 50, april, 1, 1.3),
      CycleLeg.assignment(5),
      CycleLeg.sellCoveredCall(52, may, 1, 0.8, 0.65),
      CycleLeg.buyToClose(1, 0.2, 0.65),
    ]);
    expect(money(summary.netPremium)).toBe(201.75);
    expect(money(summary.costBasis)).toBe(47.9825);
  });

  it("should close the cycle and realize the premium when the put expires unassigned", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0.65), CycleLeg.expire()]);
    expect(summary.isClosed).toBe(true);
    expect(money(summary.realizedProfit)).toBe(99.35);
    expect(money(summary.costBasis)).toBeNull();
    expect(money(summary.breakeven)).toBeNull();
  });

  it("should close the cycle when the put is bought back at the profit take", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 2, 0), CycleLeg.buyToClose(1, 1, 0)]);
    expect(summary.isClosed).toBe(true);
    expect(money(summary.realizedProfit)).toBe(100);
  });

  it("should spread net premium over every share when two contracts are assigned", () => {
    const summary = CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 2, 1, 0), CycleLeg.assignment(0)]);
    expect(summary.sharesAssigned).toBe(200);
    expect(money(summary.costBasis)).toBe(49);
  });

  it("should keep the cycle open when only some shares are called away", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 2, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.5, 0),
      CycleLeg.calledAway(0),
    ]);
    expect(summary.sharesHeld).toBe(100);
    expect(summary.isClosed).toBe(false);
    expect(money(summary.realizedProfit)).toBeNull();
  });

  it("should keep the shares held when a covered call expires", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.5, 0),
      CycleLeg.expire(),
    ]);
    expect(summary.sharesHeld).toBe(100);
    expect(summary.isClosed).toBe(false);
    expect(summary.openOption).toBeNull();
  });

  it("should throw when there are no legs", () => {
    expect(() => CycleSummary.of([])).toThrow(/legs/);
  });

  it("should throw when the first leg is not a cash-secured put", () => {
    expect(() => CycleSummary.of([CycleLeg.sellCoveredCall(52, april, 1, 0.5, 0)])).toThrow(/legs/);
  });

  it("should throw when a leg follows the end of the cycle", () => {
    expect(() =>
      CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0), CycleLeg.expire(), CycleLeg.expire()]),
    ).toThrow(/legs/);
  });

  it("should throw when a covered call covers more shares than are held", () => {
    expect(() =>
      CycleSummary.of([
        CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
        CycleLeg.assignment(0),
        CycleLeg.sellCoveredCall(52, april, 2, 0.5, 0),
      ]),
    ).toThrow(/legs/);
  });

  it("should throw when a covered call is sold while the put is open", () => {
    expect(() =>
      CycleSummary.of([
        CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
        CycleLeg.sellCoveredCall(52, april, 1, 0.5, 0),
      ]),
    ).toThrow(/legs/);
  });

  it("should throw when a buy-back does not match the open contracts", () => {
    expect(() =>
      CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 2, 1, 0), CycleLeg.buyToClose(1, 0.5, 0)]),
    ).toThrow(/legs/);
  });

  it("should throw when shares are called away while a put is open", () => {
    expect(() => CycleSummary.of([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0), CycleLeg.calledAway(0)])).toThrow(
      /legs/,
    );
  });

  it("should throw when a second cash-secured put is sold", () => {
    expect(() =>
      CycleSummary.of([
        CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
        CycleLeg.sellCashSecuredPut(48, june, 1, 1, 0),
      ]),
    ).toThrow(/legs/);
  });

  it("should throw when an assignment follows with nothing open", () => {
    expect(() =>
      CycleSummary.of([
        CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
        CycleLeg.assignment(0),
        CycleLeg.assignment(0),
      ]),
    ).toThrow(/legs/);
  });

  it("should return the sentence of the refusal when a covered call covers more shares than are held", () => {
    const result = CycleSummary.tryOf([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(55, april, 2, 1, 0),
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("A covered call covers more shares than the cycle holds.");
    }
  });

  it("should return the summary when the legs are legal", () => {
    const result = CycleSummary.tryOf([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0)]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(money(result.summary.breakeven)).toBe(49);
    }
  });

  it("should refuse when there are no legs", () => {
    const result = CycleSummary.tryOf([]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("A cycle needs at least one leg.");
    }
  });

  it("should throw when the premium is negative", () => {
    expect(() => CycleLeg.sellCashSecuredPut(50, march, 1, -0.01, 0)).toThrow(/premiumPerShare/);
  });

  it("should close and realize the sale price when the shares held are sold", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.6, 0),
      CycleLeg.expire(),
      CycleLeg.sharesSold(47.25, 1),
    ]);
    expect(summary.isClosed).toBe(true);
    expect(summary.sharesHeld).toBe(0);
    expect(summary.openOption).toBeNull();
    expect(money(summary.realizedProfit)).toBe(-116);
    expect(money(summary.breakeven)).toBeNull();
  });

  it("should sell every share held when two contracts were assigned", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 2, 1, 0.65),
      CycleLeg.assignment(0),
      CycleLeg.sharesSold(48.4, 1.3),
    ]);
    expect(summary.isClosed).toBe(true);
    expect(summary.sharesHeld).toBe(0);
    expect(money(summary.realizedProfit)).toBe(-121.95);
  });

  it("should sell the shares left when some were called away first", () => {
    const summary = CycleSummary.of([
      CycleLeg.sellCashSecuredPut(50, march, 2, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.5, 0),
      CycleLeg.calledAway(0),
      CycleLeg.sharesSold(51, 0),
    ]);
    expect(summary.isClosed).toBe(true);
    expect(money(summary.realizedProfit)).toBe(550);
  });

  it("should refuse the sale when a covered call is open", () => {
    const result = CycleSummary.tryOf([
      CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0),
      CycleLeg.assignment(0),
      CycleLeg.sellCoveredCall(52, april, 1, 0.6, 0),
      CycleLeg.sharesSold(51, 0),
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe(
        "The shares are sold while a covered call is open; buy it back or let it expire first.",
      );
    }
  });

  it("should refuse the sale when no shares are held", () => {
    const result = CycleSummary.tryOf([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0), CycleLeg.sharesSold(51, 0)]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("The cycle holds no shares to sell.");
    }
  });

  it("should throw when the option right is neither a put nor a call", () => {
    expect(() => parseOptionRight("strangle")).toThrow(/Unknown option right/);
  });

  it("should refuse a leg kind a wheel cycle does not have", () => {
    const unknown = CycleLeg.expire();
    (unknown as { kind: string }).kind = "strangle";
    const result = CycleSummary.tryOf([CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0), unknown]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("The leg's kind is not one a Wheel cycle has.");
    }
  });

  it("should annualize a closed cycle's return over the days it was held", () => {
    const put = CycleLeg.sellCashSecuredPut(50, march, 1, 1, 0);
    const summary = CycleSummary.of([put, CycleLeg.expire()]);
    const outcome = realizedOutcome(summary, openingCapital(put), 365);
    expect(outcome.profit.toNumber()).toBe(100);
    expect(outcome.capital.toNumber()).toBe(5000);
    expect(outcome.return.toNumber()).toBe(0.02);
    expect(outcome.annualized?.toNumber()).toBe(0.02);
    expect(realizedOutcome(summary, openingCapital(put), 0).annualized).toBeNull();
  });
});

describe("LegKind", () => {
  it("should name the eight steps of a wheel cycle", () => {
    expect(Object.values(LegKind)).toEqual([
      "sellCashSecuredPut",
      "buyToClose",
      "roll",
      "expire",
      "assignment",
      "sellCoveredCall",
      "calledAway",
      "sharesSold",
    ]);
  });
});
