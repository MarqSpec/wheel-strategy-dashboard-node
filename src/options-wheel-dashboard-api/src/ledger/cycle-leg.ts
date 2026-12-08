import { type DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { LegKind } from "./leg-kind.js";
import { parseOptionRight } from "./option-right.js";

/**
 * One leg of a Wheel cycle, ported from the .NET version's `CycleLeg`. Built only through the
 * factories, so each kind carries the fields it needs. Prices are per share. Fees are dollars
 * for the whole leg.
 */
export class CycleLeg {
  readonly kind: LegKind;
  readonly contracts: number | null;
  readonly strike: Decimal | null;
  readonly expiry: DateOnly | null;
  readonly premiumPerShare: Decimal;
  readonly buyBackPerShare: Decimal;
  readonly salePricePerShare: Decimal;
  readonly fees: Decimal;

  private constructor(
    kind: LegKind,
    contracts: number | null,
    strike: Decimal | null,
    expiry: DateOnly | null,
    premiumPerShare: Decimal,
    buyBackPerShare: Decimal,
    salePricePerShare: Decimal,
    fees: Decimal,
  ) {
    this.kind = kind;
    this.contracts = contracts;
    this.strike = strike;
    this.expiry = expiry;
    this.premiumPerShare = premiumPerShare;
    this.buyBackPerShare = buyBackPerShare;
    this.salePricePerShare = salePricePerShare;
    this.fees = fees;
  }

  static sellCashSecuredPut(
    strike: number,
    expiry: DateOnly,
    contracts: number,
    premiumPerShare: number,
    fees: number,
  ): CycleLeg {
    return CycleLeg.sell(LegKind.sellCashSecuredPut, strike, expiry, contracts, premiumPerShare, fees, OptionRight.put);
  }

  static sellCoveredCall(
    strike: number,
    expiry: DateOnly,
    contracts: number,
    premiumPerShare: number,
    fees: number,
  ): CycleLeg {
    return CycleLeg.sell(LegKind.sellCoveredCall, strike, expiry, contracts, premiumPerShare, fees, OptionRight.call);
  }

  static buyToClose(contracts: number, pricePerShare: number, fees: number): CycleLeg {
    wholePositive(contracts, "contracts");
    nonNegative(pricePerShare, "pricePerShare");
    nonNegative(fees, "fees");
    return new CycleLeg(
      LegKind.buyToClose,
      contracts,
      null,
      null,
      Decimal.from(0),
      Decimal.from(pricePerShare),
      Decimal.from(0),
      Decimal.from(fees),
    );
  }

  static roll(
    contracts: number,
    buyBackPerShare: number,
    newStrike: number,
    newExpiry: DateOnly,
    newPremiumPerShare: number,
    fees: number,
  ): CycleLeg {
    nonNegative(buyBackPerShare, "buyBackPerShare");
    const sold = CycleLeg.sell(
      LegKind.roll,
      newStrike,
      newExpiry,
      contracts,
      newPremiumPerShare,
      fees,
      OptionRight.put,
    );
    return new CycleLeg(
      sold.kind,
      sold.contracts,
      sold.strike,
      sold.expiry,
      sold.premiumPerShare,
      Decimal.from(buyBackPerShare),
      sold.salePricePerShare,
      sold.fees,
    );
  }

  static expire(): CycleLeg {
    return CycleLeg.settle(LegKind.expire, 0);
  }

  static assignment(fees: number): CycleLeg {
    return CycleLeg.settle(LegKind.assignment, fees);
  }

  static calledAway(fees: number): CycleLeg {
    return CycleLeg.settle(LegKind.calledAway, fees);
  }

  static sharesSold(pricePerShare: number, fees: number): CycleLeg {
    positive(pricePerShare, "pricePerShare");
    return new CycleLeg(
      LegKind.sharesSold,
      null,
      null,
      null,
      Decimal.from(0),
      Decimal.from(0),
      Decimal.from(pricePerShare),
      CycleLeg.settle(LegKind.sharesSold, fees).fees,
    );
  }

  private static sell(
    kind: LegKind,
    strike: number,
    expiry: DateOnly,
    contracts: number,
    premiumPerShare: number,
    fees: number,
    right: OptionRight,
  ): CycleLeg {
    parseOptionRight(right);
    positive(strike, "strike");
    wholePositive(contracts, "contracts");
    nonNegative(premiumPerShare, "premiumPerShare");
    nonNegative(fees, "fees");
    return new CycleLeg(
      kind,
      contracts,
      Decimal.from(strike),
      expiry,
      Decimal.from(premiumPerShare),
      Decimal.from(0),
      Decimal.from(0),
      Decimal.from(fees),
    );
  }

  private static settle(kind: LegKind, fees: number): CycleLeg {
    nonNegative(fees, "fees");
    return new CycleLeg(kind, null, null, null, Decimal.from(0), Decimal.from(0), Decimal.from(0), Decimal.from(fees));
  }
}

function outOfRange(name: string): RangeError {
  return new RangeError(`Specified argument was out of the range of valid values. Parameter name: ${name}.`);
}

function nonNegative(value: number, name: string): void {
  // Number -0 stringifies to "0", so Decimal loses the sign .NET keeps on a negative-zero decimal.
  if (!Number.isFinite(value) || Object.is(value, -0) || Decimal.from(value).isNegative()) {
    throw outOfRange(name);
  }
}

function positive(value: number, name: string): void {
  if (!Number.isFinite(value) || Decimal.from(value).isNegative() || Decimal.from(value).isZero()) {
    throw outOfRange(name);
  }
}

function wholePositive(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw outOfRange(name);
  }
}
