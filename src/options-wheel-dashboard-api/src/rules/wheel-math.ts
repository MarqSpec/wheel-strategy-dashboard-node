import { Decimal } from "./decimal.js";

/**
 * The Wheel's money math, ported from the .NET version's `WheelMath`. Money is in dollars unless a name says
 * per share. One contract covers `sharesPerContract` shares. The arithmetic is base-10, so a result .NET
 * stores as `1.05` is that number here too. The spread stays in `Decimal` through the division; it is not
 * converted to a binary float and parsed back.
 */

const D = (value: number): Decimal => Decimal.from(value);

export const sharesPerContract = 100;

const daysPerYear = 365;

function outOfRange(name: string): RangeError {
  return new RangeError(`Specified argument was out of the range of valid values. Parameter name: ${name}.`);
}

function nonNegative(value: number, name: string): void {
  if (!Number.isFinite(value) || D(value).isNegative()) {
    throw outOfRange(name);
  }
}

function positive(value: number, name: string): void {
  if (!Number.isFinite(value) || D(value).isNegative() || D(value).isZero()) {
    throw outOfRange(name);
  }
}

function whole(value: number, name: string): void {
  if (!Number.isInteger(value)) {
    throw outOfRange(name);
  }
}

/** The cash a cash-secured put ties up: 100 × strike × contracts. */
export function collateralValue(strike: Decimal, contracts: number): Decimal {
  if (strike.isNegative()) throw outOfRange("strike");
  if (!Number.isInteger(contracts) || contracts <= 0) throw outOfRange("contracts");
  return D(sharesPerContract).multiply(strike).multiply(D(contracts));
}

export function collateral(strike: number, contracts: number): number {
  nonNegative(strike, "strike");
  whole(contracts, "contracts");
  positive(contracts, "contracts");
  return collateralValue(D(strike), contracts).toNumber();
}

/** Whether a put's collateral fits the cash available. An exact fit is included. */
export function fitsBudgetValue(strike: Decimal, contracts: number, cash: Decimal): boolean {
  if (cash.isNegative()) throw outOfRange("cash");
  return collateralValue(strike, contracts).lessThanOrEqual(cash);
}

export function fitsBudget(strike: number, contracts: number, cash: number): boolean {
  nonNegative(cash, "cash");
  nonNegative(strike, "strike");
  whole(contracts, "contracts");
  positive(contracts, "contracts");
  return fitsBudgetValue(D(strike), contracts, D(cash));
}

/** The dollars a sold option brings in. Negative when the fees exceed the premium. */
export function creditValue(premiumPerShare: Decimal, contracts: number, fees: Decimal): Decimal {
  if (premiumPerShare.isNegative()) throw outOfRange("premiumPerShare");
  if (!Number.isInteger(contracts) || contracts <= 0) throw outOfRange("contracts");
  if (fees.isNegative()) throw outOfRange("fees");
  return premiumPerShare.multiply(D(sharesPerContract)).multiply(D(contracts)).subtract(fees);
}

export function credit(premiumPerShare: number, contracts: number, fees: number): number {
  nonNegative(premiumPerShare, "premiumPerShare");
  whole(contracts, "contracts");
  positive(contracts, "contracts");
  nonNegative(fees, "fees");
  return creditValue(D(premiumPerShare), contracts, D(fees)).toNumber();
}

function absent(value: number | null | undefined): value is null | undefined {
  return value === null || value === undefined || !Number.isFinite(value);
}

/** The midpoint of bid and ask. Null when either is missing, negative, or the quote is crossed. A locked quote is its price. */
export function midValue(bid: Decimal, ask: Decimal): Decimal | null {
  if (bid.isNegative() || ask.lessThan(bid)) {
    return null;
  }
  return bid.add(ask).divide(D(2));
}

export function mid(bid: number | null, ask: number | null): number | null {
  if (absent(bid) || absent(ask)) {
    return null;
  }
  return midValue(D(bid), D(ask))?.toNumber() ?? null;
}

/**
 * The bid-ask spread as a percentage of mid. Null when mid is unknown or zero.
 * Bid, ask and mid stay in `Decimal` for the whole calculation.
 */
export function spreadPercentValue(bid: Decimal, ask: Decimal): Decimal | null {
  const quote = midValue(bid, ask);
  if (quote === null || quote.isNegative() || quote.isZero()) {
    return null;
  }
  return ask.subtract(bid).divide(quote).multiply(D(100));
}

export function spreadPercent(bid: number | null, ask: number | null): number | null {
  if (absent(bid) || absent(ask)) {
    return null;
  }
  return spreadPercentValue(D(bid), D(ask))?.toNumber() ?? null;
}

/**
 * Annualized return on capital as a fraction (0.12 is 12% a year): premium ÷ capital × 365 ÷ DTE.
 * Null when capital or DTE is not positive.
 */
export function annualizedReturnValue(premium: Decimal, capital: Decimal, daysToExpiry: number): Decimal | null {
  if (!Number.isInteger(daysToExpiry)) throw outOfRange("daysToExpiry");
  if (capital.isNegative() || capital.isZero() || daysToExpiry <= 0) {
    return null;
  }
  return premium.divide(capital).multiply(D(daysPerYear)).divide(D(daysToExpiry));
}

export function annualizedReturn(premium: number, capital: number, daysToExpiry: number): number | null {
  whole(daysToExpiry, "daysToExpiry");
  if (!Number.isFinite(premium) || !Number.isFinite(capital)) {
    throw new RangeError("A decimal input must be finite.");
  }
  return annualizedReturnValue(D(premium), D(capital), daysToExpiry)?.toNumber() ?? null;
}

/** A cash-secured put's annualized return: its credit net of fees over its collateral. */
export function cashSecuredPutAnnualizedReturn(
  premiumPerShare: number,
  strike: number,
  contracts: number,
  daysToExpiry: number,
  fees: number,
): number | null {
  if (!Number.isFinite(premiumPerShare) || !Number.isFinite(strike) || !Number.isFinite(fees)) {
    throw new RangeError("A decimal input must be finite.");
  }
  return (
    cashSecuredPutAnnualizedReturnValue(D(premiumPerShare), D(strike), contracts, daysToExpiry, D(fees))?.toNumber() ??
    null
  );
}

export function cashSecuredPutAnnualizedReturnValue(
  premiumPerShare: Decimal,
  strike: Decimal,
  contracts: number,
  daysToExpiry: number,
  fees: Decimal,
): Decimal | null {
  return annualizedReturnValue(
    creditValue(premiumPerShare, contracts, fees),
    collateralValue(strike, contracts),
    daysToExpiry,
  );
}

/**
 * A covered call's annualized return over the capital the shares tied up when they were assigned,
 * so a cycle's put and calls are measured on one capital.
 */
export function coveredCallAnnualizedReturn(
  premiumPerShare: number,
  assignmentStrike: number,
  contracts: number,
  daysToExpiry: number,
  fees: number,
): number | null {
  if (!Number.isFinite(premiumPerShare) || !Number.isFinite(assignmentStrike) || !Number.isFinite(fees)) {
    throw new RangeError("A decimal input must be finite.");
  }
  return (
    coveredCallAnnualizedReturnValue(
      D(premiumPerShare),
      D(assignmentStrike),
      contracts,
      daysToExpiry,
      D(fees),
    )?.toNumber() ?? null
  );
}

export function coveredCallAnnualizedReturnValue(
  premiumPerShare: Decimal,
  assignmentStrike: Decimal,
  contracts: number,
  daysToExpiry: number,
  fees: Decimal,
): Decimal | null {
  return annualizedReturnValue(
    creditValue(premiumPerShare, contracts, fees),
    collateralValue(assignmentStrike, contracts),
    daysToExpiry,
  );
}
