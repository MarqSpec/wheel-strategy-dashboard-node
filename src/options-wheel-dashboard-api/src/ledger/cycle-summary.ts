import { Decimal } from "../rules/decimal.js";
import { OpenOption } from "../rules/rule-set.js";
import { annualizedReturnValue, collateralValue, sharesPerContract } from "../rules/wheel-math.js";
import { CycleLeg } from "./cycle-leg.js";
import { isLegKind, LegKind } from "./leg-kind.js";
import { parseOptionRight } from "./option-right.js";

const shares = Decimal.from(sharesPerContract);

/**
 * A Wheel cycle's numbers, read from its legs in order. Ported from the .NET version's `CycleSummary`.
 * Net premium is every premium received less every buy-back and every fee. Cost basis per share is
 * the assignment strike less that net premium spread over the shares assigned.
 */
export class CycleSummary {
  readonly netPremium: Decimal;
  readonly sharesHeld: number;
  readonly sharesAssigned: number;
  readonly openOption: OpenOption | null;
  readonly costBasis: Decimal | null;
  readonly breakeven: Decimal | null;
  readonly isClosed: boolean;
  readonly realizedProfit: Decimal | null;

  constructor(
    netPremium: Decimal,
    sharesHeld: number,
    sharesAssigned: number,
    openOption: OpenOption | null,
    costBasis: Decimal | null,
    breakeven: Decimal | null,
    isClosed: boolean,
    realizedProfit: Decimal | null,
  ) {
    this.netPremium = netPremium;
    this.sharesHeld = sharesHeld;
    this.sharesAssigned = sharesAssigned;
    this.openOption = openOption;
    this.costBasis = costBasis;
    this.breakeven = breakeven;
    this.isClosed = isClosed;
    this.realizedProfit = realizedProfit;
  }

  /** The summary, or a throw when the legs are not a sequence a Wheel cycle can have. */
  static of(legs: readonly CycleLeg[]): CycleSummary {
    const result = CycleSummary.tryOf(legs);
    if (!result.ok) {
      throw new RangeError(`${result.error} (Parameter 'legs')`);
    }
    return result.summary;
  }

  /**
   * The summary, or the sentence that says why the first refused leg cannot follow the ones before it.
   */
  static tryOf(legs: readonly CycleLeg[]): { ok: true; summary: CycleSummary } | { ok: false; error: string } {
    const state = new State();
    let first = true;
    for (const leg of legs) {
      const error = state.apply(leg, first);
      if (error !== null) {
        return { ok: false, error };
      }
      first = false;
    }
    if (first) {
      return { ok: false, error: "A cycle needs at least one leg." };
    }
    return { ok: true, summary: state.summary() };
  }
}

/**
 * A closed cycle's outcome: profit over the opening put's collateral, and that return over 365 days.
 * Null annualized when the cycle closed on the day it opened, matching `RealizedView`.
 */
export function realizedOutcome(
  summary: CycleSummary,
  capital: Decimal,
  daysHeld: number,
): { profit: Decimal; capital: Decimal; return: Decimal; annualized: Decimal | null } {
  if (summary.realizedProfit === null) {
    throw new RangeError("The cycle is open. (Parameter 'summary')");
  }
  return {
    profit: summary.realizedProfit,
    capital,
    return: summary.realizedProfit.divide(capital),
    annualized: annualizedReturnValue(summary.realizedProfit, capital, daysHeld),
  };
}

export function openingCapital(put: CycleLeg): Decimal {
  if (put.strike === null || put.contracts === null) {
    throw new RangeError("The opening leg is not a sold put. (Parameter 'put')");
  }
  return collateralValue(put.strike, put.contracts);
}

class State {
  private net = Decimal.from(0);
  private sharesHeld = 0;
  private sharesAssigned = 0;
  private assignmentCost = Decimal.from(0);
  private shareProceeds = Decimal.from(0);
  private open: OpenOption | null = null;
  private closed = false;

  apply(leg: CycleLeg, first: boolean): string | null {
    if (this.closed) {
      return "A leg follows the end of the cycle.";
    }
    if (first !== (leg.kind === LegKind.sellCashSecuredPut)) {
      return first
        ? "A cycle starts with a cash-secured put."
        : "A cycle has only one cash-secured put; roll it instead.";
    }
    const kind: string = leg.kind;
    if (!isLegKind(kind)) {
      return "The leg's kind is not one a Wheel cycle has.";
    }
    switch (kind) {
      case LegKind.sellCashSecuredPut:
        return this.sell(leg, parseOptionRight("put"));
      case LegKind.sellCoveredCall:
        return this.sellCoveredCall(leg);
      case LegKind.buyToClose:
        return this.buyToClose(leg);
      case LegKind.roll:
        return this.roll(leg);
      case LegKind.expire:
        return this.expire();
      case LegKind.assignment:
        return this.assign(leg);
      case LegKind.calledAway:
        return this.callAway(leg);
      case LegKind.sharesSold:
        return this.sellShares(leg);
      default:
        return "The leg's kind is not one a Wheel cycle has.";
    }
  }

  summary(): CycleSummary {
    const costBasis =
      this.sharesAssigned > 0 ? this.assignmentCost.subtract(this.net).divide(Decimal.from(this.sharesAssigned)) : null;
    let breakeven: Decimal | null = null;
    if (this.sharesHeld > 0) {
      breakeven = costBasis;
    } else if (this.open?.right === "put") {
      const open = this.open;
      breakeven = Decimal.from(open.strike).subtract(this.net.divide(Decimal.from(open.contracts).multiply(shares)));
    }
    const realized = this.closed ? this.net.add(this.shareProceeds).subtract(this.assignmentCost) : null;
    return new CycleSummary(
      this.net,
      this.sharesHeld,
      this.sharesAssigned,
      this.open,
      costBasis,
      breakeven,
      this.closed,
      realized,
    );
  }

  private sell(leg: CycleLeg, right: ReturnType<typeof parseOptionRight>): string | null {
    const contracts = leg.contracts ?? 0;
    const strike = leg.strike ?? Decimal.from(0);
    const expiry = leg.expiry;
    if (expiry === null) {
      return "The leg's kind is not one a Wheel cycle has.";
    }
    this.net = this.net.add(notional(leg.premiumPerShare, contracts)).subtract(leg.fees);
    this.open = new OpenOption(right, strike.toNumber(), expiry, contracts, leg.premiumPerShare.toNumber());
    return null;
  }

  private sellCoveredCall(leg: CycleLeg): string | null {
    if (this.open !== null) {
      return "A covered call is sold while another option is open.";
    }
    if ((leg.contracts ?? 0) * sharesPerContract > this.sharesHeld) {
      return "A covered call covers more shares than the cycle holds.";
    }
    return this.sell(leg, parseOptionRight("call"));
  }

  private buyToClose(leg: CycleLeg): string | null {
    const opened = this.openMatching(leg.contracts, null);
    if (typeof opened === "string") {
      return opened;
    }
    this.net = this.net.subtract(notional(leg.buyBackPerShare, opened.contracts)).subtract(leg.fees);
    this.close();
    return null;
  }

  private roll(leg: CycleLeg): string | null {
    const opened = this.openMatching(leg.contracts, null);
    if (typeof opened === "string") {
      return opened;
    }
    const strike = leg.strike;
    const expiry = leg.expiry;
    if (strike === null || expiry === null) {
      return "The leg's kind is not one a Wheel cycle has.";
    }
    this.net = this.net
      .add(notional(leg.premiumPerShare.subtract(leg.buyBackPerShare), opened.contracts))
      .subtract(leg.fees);
    this.open = new OpenOption(
      parseOptionRight(opened.right),
      strike.toNumber(),
      expiry,
      opened.contracts,
      leg.premiumPerShare.toNumber(),
    );
    return null;
  }

  private expire(): string | null {
    const opened = this.openMatching(null, null);
    if (typeof opened === "string") {
      return opened;
    }
    this.close();
    return null;
  }

  private assign(leg: CycleLeg): string | null {
    const opened = this.openMatching(null, "put");
    if (typeof opened === "string") {
      return opened;
    }
    const bought = opened.contracts * sharesPerContract;
    this.sharesHeld += bought;
    this.sharesAssigned += bought;
    this.assignmentCost = this.assignmentCost.add(Decimal.from(opened.strike).multiply(Decimal.from(bought)));
    this.net = this.net.subtract(leg.fees);
    this.close();
    return null;
  }

  private callAway(leg: CycleLeg): string | null {
    const opened = this.openMatching(null, "call");
    if (typeof opened === "string") {
      return opened;
    }
    const sold = opened.contracts * sharesPerContract;
    this.sharesHeld -= sold;
    this.shareProceeds = this.shareProceeds.add(Decimal.from(opened.strike).multiply(Decimal.from(sold)));
    this.net = this.net.subtract(leg.fees);
    this.close();
    return null;
  }

  private sellShares(leg: CycleLeg): string | null {
    if (this.sharesHeld === 0) {
      return "The cycle holds no shares to sell.";
    }
    if (this.open !== null) {
      return "The shares are sold while a covered call is open; buy it back or let it expire first.";
    }
    this.shareProceeds = this.shareProceeds.add(leg.salePricePerShare.multiply(Decimal.from(this.sharesHeld)));
    this.sharesHeld = 0;
    this.net = this.net.subtract(leg.fees);
    this.close();
    return null;
  }

  private openMatching(contracts: number | null, right: "put" | "call" | null): OpenOption | string {
    if (this.open === null) {
      return "The leg needs an open option and none is open.";
    }
    if (right !== null && this.open.right !== right) {
      return "The leg settles the wrong kind of option.";
    }
    if (contracts !== null && contracts !== this.open.contracts) {
      return "The leg's contracts do not match the open option's.";
    }
    return this.open;
  }

  private close(): void {
    this.open = null;
    this.closed = this.sharesHeld === 0;
  }
}

function notional(perShare: Decimal, contracts: number): Decimal {
  return perShare.multiply(shares).multiply(Decimal.from(contracts));
}
