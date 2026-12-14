import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";
import {
  cashSecuredPutAnnualizedReturnValue,
  collateralValue,
  fitsBudgetValue,
  midValue,
  spreadPercentValue,
} from "../rules/wheel-math.js";

const int32Max = 2_147_483_647n;
const int32Mask = 0xffffffffn;
const int32Sign = 0x80000000n;
const int32Span = 0x100000000n;

/**
 * One put of a chain as the scan reads it. A value the vendor did not give is null.
 * `quotedAt` and `volume` are kept for the quote; the ranking does not read them.
 */
export class PutQuote {
  readonly symbol: string;
  readonly strike: Decimal;
  readonly expiry: DateOnly;
  readonly bid: Decimal | null;
  readonly ask: Decimal | null;
  readonly delta: Decimal | null;
  readonly openInterest: bigint | null;
  readonly volume: bigint | null;
  readonly quotedAt: string;

  constructor(init: {
    symbol: string;
    strike: Decimal | number | string;
    expiry: DateOnly;
    bid?: Decimal | number | string | null;
    ask?: Decimal | number | string | null;
    delta?: Decimal | number | string | null;
    openInterest?: bigint | number | string | null;
    volume?: bigint | number | string | null;
    quotedAt?: string;
  }) {
    this.symbol = init.symbol;
    this.strike = asDecimal(init.strike);
    this.expiry = init.expiry;
    this.bid = asDecimalOrNull(init.bid);
    this.ask = asDecimalOrNull(init.ask);
    this.delta = asDecimalOrNull(init.delta);
    this.openInterest = asLong(init.openInterest);
    this.volume = asLong(init.volume);
    this.quotedAt = init.quotedAt ?? "";
  }
}

/** The put chosen for one ticker and every figure it was chosen on. */
export class PutChoice {
  readonly put: PutQuote;
  readonly daysToExpiry: number;
  readonly premiumPerShare: Decimal;
  readonly spreadPercent: Decimal;
  readonly collateral: Decimal;
  readonly projectedAnnualizedReturn: Decimal;

  constructor(
    put: PutQuote,
    daysToExpiry: number,
    premiumPerShare: Decimal,
    spreadPercent: Decimal,
    collateral: Decimal,
    projectedAnnualizedReturn: Decimal,
  ) {
    this.put = put;
    this.daysToExpiry = daysToExpiry;
    this.premiumPerShare = premiumPerShare;
    this.spreadPercent = spreadPercent;
    this.collateral = collateral;
    this.projectedAnnualizedReturn = projectedAnnualizedReturn;
  }
}

/**
 * The put with the highest projected annualized return among those that meet every entry rule and
 * whose collateral fits the cash (100 × strike ≤ cash, so an exact fit counts). Null when none does.
 * A tie goes to the larger open interest, then the nearer expiry, then the lower strike, then the
 * symbol, so the same chain always gives the same pick. Nothing here places an order.
 */
export function bestPut(
  puts: readonly PutQuote[] | null | undefined,
  asOf: DateOnly,
  cash: Decimal | number | string,
  rules: EntryRules | null | undefined,
): PutChoice | null {
  if (puts == null) {
    throw new TypeError("Value cannot be null. (Parameter 'puts')");
  }
  if (rules == null) {
    throw new TypeError("Value cannot be null. (Parameter 'rules')");
  }
  const budget = cash instanceof Decimal ? cash : Decimal.parse(String(cash));
  if (budget.isNegative()) {
    throw new RangeError("Specified argument was out of the range of valid values. Parameter name: cash.");
  }
  const choices: PutChoice[] = [];
  for (const put of puts) {
    const chosen = choice(put, asOf, budget, rules);
    if (chosen !== null) {
      choices.push(chosen);
    }
  }
  choices.sort(compareChoices);
  return choices[0] ?? null;
}

function choice(put: PutQuote, asOf: DateOnly, cash: Decimal, rules: EntryRules): PutChoice | null {
  if (put.strike.isNegative() || put.strike.isZero() || !fitsBudgetValue(put.strike, 1, cash)) {
    return null;
  }
  const daysToExpiry = put.expiry.dayNumber - asOf.dayNumber;
  const openInterest = openInterestForCheck(put.openInterest);
  if (
    !rules.checkDecimals({
      daysToExpiry,
      delta: put.delta,
      openInterest,
      bid: put.bid,
      ask: put.ask,
    }).passes
  ) {
    return null;
  }
  if (put.bid === null || put.ask === null) {
    return null;
  }
  const premium = midValue(put.bid, put.ask);
  const spread = spreadPercentValue(put.bid, put.ask);
  if (premium === null || spread === null) {
    return null;
  }
  const collateral = collateralValue(put.strike, 1);
  const projected = cashSecuredPutAnnualizedReturnValue(premium, put.strike, 1, daysToExpiry, Decimal.parse("0"));
  if (projected === null) {
    return null;
  }
  return new PutChoice(put, daysToExpiry, premium, spread, collateral, projected);
}

/** `(int)Math.Min(openInterest, int.MaxValue)`: the entry check sees an int, the tie-break keeps the long. */
function openInterestForCheck(openInterest: bigint | null): number | null {
  if (openInterest === null) {
    return null;
  }
  const capped = openInterest > int32Max ? int32Max : openInterest;
  const masked = capped & int32Mask;
  const signed = masked >= int32Sign ? masked - int32Span : masked;
  return Number(signed);
}

function compareChoices(left: PutChoice, right: PutChoice): number {
  if (right.projectedAnnualizedReturn.lessThan(left.projectedAnnualizedReturn)) {
    return -1;
  }
  if (left.projectedAnnualizedReturn.lessThan(right.projectedAnnualizedReturn)) {
    return 1;
  }
  const interest = compareInterest(left.put.openInterest, right.put.openInterest);
  if (interest !== 0) {
    return interest;
  }
  if (left.put.expiry.dayNumber !== right.put.expiry.dayNumber) {
    return left.put.expiry.dayNumber - right.put.expiry.dayNumber;
  }
  if (left.put.strike.lessThan(right.put.strike)) {
    return -1;
  }
  if (right.put.strike.lessThan(left.put.strike)) {
    return 1;
  }
  if (left.put.symbol < right.put.symbol) {
    return -1;
  }
  if (left.put.symbol > right.put.symbol) {
    return 1;
  }
  return 0;
}

/** Descending long, with null below every value, matching `long?` in `OrderByDescending`. */
function compareInterest(left: bigint | null, right: bigint | null): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  if (left === right) {
    return 0;
  }
  return left > right ? -1 : 1;
}

function asDecimal(value: Decimal | number | string): Decimal {
  if (value instanceof Decimal) {
    return value;
  }
  return Decimal.parse(String(value));
}

function asDecimalOrNull(value: Decimal | number | string | null | undefined): Decimal | null {
  if (value == null) {
    return null;
  }
  return asDecimal(value);
}

function asLong(value: bigint | number | string | null | undefined): bigint | null {
  if (value == null) {
    return null;
  }
  return typeof value === "bigint" ? value : BigInt(value);
}
