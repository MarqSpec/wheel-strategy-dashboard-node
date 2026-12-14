import { type DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";

// reference: REQUIREMENTS.md FR-13, Glossary (IV, Delta);
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BarGreeks.cs.
// The .NET class has its own Black-Scholes price and normal CDF (Hart 1968), not the synthetic market's
// BlackScholes, so this file ports those too: market-data/synthetic/black-scholes.ts uses a different CDF
// (Abramowitz and Stegun, about 1e-7 off) and a dividend yield, and would solve other IVs.

/** One trading day of an option contract, with the underlying's close that day (FR-13). */
export interface OptionDay {
  /** Put or call. */
  readonly right: OptionRight;
  /** The strike per share. */
  readonly strike: Decimal;
  /** The expiration date. */
  readonly expiry: DateOnly;
  /** The session the bar describes. */
  readonly date: DateOnly;
  /** The option's closing trade price per share. */
  readonly close: Decimal;
  /** Trades in the session; a bar with none has no price to solve from. */
  readonly tradeCount: number;
  /** The underlying's close the same session. */
  readonly underlyingClose: Decimal;
}

/** A cash dividend per share, by the first session the shares trade without it. */
export interface ExDividend {
  readonly exDate: DateOnly;
  readonly cash: Decimal;
}

/**
 * A bar's implied volatility and delta; both null when the bar has none (FR-13), never zero. The volatility is
 * annualised, as a fraction (0.25 is 25%); the delta is per $1 in the underlying, negative for a put.
 */
export interface Greeks {
  readonly impliedVolatility: Decimal | null;
  readonly delta: Decimal | null;
}

/** The European Black-Scholes price and delta. */
export interface PriceAndDelta {
  readonly price: number;
  readonly delta: number;
}

/** The highest volatility the solver tries: 1,000%. A close that needs more is unknown. */
const MAX_VOLATILITY = 10.0;
/** The lowest volatility the solver tries: 0.01%. */
const MIN_VOLATILITY = 0.0001;
const MAX_ITERATIONS = 200;
const TOLERANCE = 1e-10;

/** A bar with no implied volatility, so no delta either. */
const UNKNOWN: Greeks = Object.freeze({ impliedVolatility: null, delta: null });

/**
 * A `double` as .NET's explicit `(decimal)` conversion gives it: at most 15 significant digits. The decimal text of
 * `toPrecision(15)` is the same value .NET's `VarDecFromR8` produces, bar a tie in the sixteenth digit.
 */
export function decimalFromDouble(value: number): Decimal {
  if (!Number.isFinite(value)) {
    throw new RangeError("Value was either too large or too small for a Decimal.");
  }
  return Decimal.parse(value.toPrecision(15));
}

/** `decimal.Round(value, places)`: half to even, as .NET's default `MidpointRounding.ToEven`. */
export function roundDecimal(value: Decimal, places: number): Decimal {
  if (value.scale <= places) {
    return value;
  }
  const divisor = 10n ** BigInt(value.scale - places);
  const negative = value.coefficient < 0n;
  const magnitude = negative ? -value.coefficient : value.coefficient;
  let kept = magnitude / divisor;
  const twice = (magnitude % divisor) * 2n;
  if (twice > divisor || (twice === divisor && kept % 2n === 1n)) {
    kept += 1n;
  }
  const digits = kept.toString().padStart(places + 1, "0");
  const text = places === 0 ? digits : `${digits.slice(0, digits.length - places)}.${digits.slice(-places)}`;
  return Decimal.parse(negative && kept !== 0n ? `-${text}` : text);
}

/** The standard normal CDF to double precision (Hart 1968, as given by West 2005). */
function normalCdf(x: number): number {
  const z = Math.abs(x);
  let tail: number;
  if (z > 37) {
    tail = 0;
  } else if (z < 7.071_067_811_865_47) {
    const e = Math.exp((-z * z) / 2);
    let numerator =
      ((((0.0352624965998911 * z + 0.700383064443688) * z + 6.37396220353165) * z + 33.912866078383) * z +
        112.079291497871) *
        z +
      221.213596169931;
    numerator = numerator * z + 220.206867912376;
    let denominator =
      ((((0.0883883476483184 * z + 1.75566716318264) * z + 16.064177579207) * z + 86.7807322029461) * z +
        296.564248779674) *
        z +
      637.333633378831;
    denominator = (denominator * z + 793.826512519948) * z + 440.413735824752;
    tail = (e * numerator) / denominator;
  } else {
    const e = Math.exp((-z * z) / 2);
    const fraction = z + 1 / (z + 2 / (z + 3 / (z + 4 / (z + 0.65))));
    tail = e / fraction / 2.506628274631;
  }
  return x > 0 ? 1 - tail : tail;
}

/** The European Black-Scholes price and delta with no dividend yield; `years` must be positive. */
function price(
  right: OptionRight,
  spot: number,
  strike: number,
  years: number,
  rate: number,
  volatility: number,
): PriceAndDelta {
  if (years <= 0) {
    throw new RangeError("years must be a non-negative and non-zero value. (Parameter 'years')");
  }
  if (volatility <= 0) {
    throw new RangeError("volatility must be a non-negative and non-zero value. (Parameter 'volatility')");
  }
  const sqrtT = Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (rate + (volatility * volatility) / 2) * years) / (volatility * sqrtT);
  const d2 = d1 - volatility * sqrtT;
  const discountedStrike = strike * Math.exp(-rate * years);
  if (right === OptionRight.call) {
    return { price: spot * normalCdf(d1) - discountedStrike * normalCdf(d2), delta: normalCdf(d1) };
  }
  return { price: discountedStrike * normalCdf(-d2) - spot * normalCdf(-d1), delta: normalCdf(d1) - 1 };
}

/** The spot less the present value of each dividend, given as (years from now, cash per share). */
function escrowedSpot(
  spot: number,
  rate: number,
  dividends: Iterable<{ readonly years: number; readonly cash: number }>,
): number {
  // Enumerable.Sum: a running total from zero, then one subtraction from the spot.
  let sum = 0;
  for (const dividend of dividends) {
    sum += dividend.cash * Math.exp(-rate * dividend.years);
  }
  return spot - sum;
}

/**
 * The bar's implied volatility and delta at `riskFreeRate` (continuous, annual, 0.04 is 4%), or `UNKNOWN` when the
 * bar had no trades, is on or after expiry, or no volatility between `MIN_VOLATILITY` and `MAX_VOLATILITY` prices it
 * at its close.
 */
function solve(bar: OptionDay, riskFreeRate: number, dividends: Iterable<ExDividend>): Greeks {
  const days = bar.expiry.dayNumber - bar.date.dayNumber;
  if (
    days <= 0 ||
    bar.tradeCount <= 0 ||
    !positive(bar.close) ||
    !positive(bar.underlyingClose) ||
    !positive(bar.strike)
  ) {
    return UNKNOWN;
  }

  const years = days / 365.0;
  const escrowed: { years: number; cash: number }[] = [];
  for (const dividend of dividends) {
    if (dividend.exDate.dayNumber > bar.date.dayNumber && dividend.exDate.dayNumber <= bar.expiry.dayNumber) {
      escrowed.push({
        years: (dividend.exDate.dayNumber - bar.date.dayNumber) / 365.0,
        cash: dividend.cash.toNumber(),
      });
    }
  }
  const spot = escrowedSpot(bar.underlyingClose.toNumber(), riskFreeRate, escrowed);
  if (spot <= 0) {
    return UNKNOWN;
  }

  const strike = bar.strike.toNumber();
  const target = bar.close.toNumber();
  const priceAt = (volatility: number): number => price(bar.right, spot, strike, years, riskFreeRate, volatility).price;

  // The price rises with volatility, so a close outside the prices at the two bounds has no solution in them.
  if (target <= priceAt(MIN_VOLATILITY) || target >= priceAt(MAX_VOLATILITY)) {
    return UNKNOWN;
  }

  let low = MIN_VOLATILITY;
  let high = MAX_VOLATILITY;
  for (let i = 0; i < MAX_ITERATIONS && high - low > TOLERANCE; i += 1) {
    const mid = (low + high) / 2;
    if (priceAt(mid) < target) {
      low = mid;
    } else {
      high = mid;
    }
  }

  const solved = (low + high) / 2;
  const delta = price(bar.right, spot, strike, years, riskFreeRate, solved).delta;
  return {
    impliedVolatility: roundDecimal(decimalFromDouble(solved), 6),
    delta: roundDecimal(decimalFromDouble(delta), 6),
  };
}

function positive(value: Decimal): boolean {
  return !value.isZero() && !value.isNegative();
}

/**
 * Solves each historical option bar's implied volatility from its close with European Black-Scholes, and its delta
 * from that volatility (D-10: Alpaca's bars carry no greeks). Discrete cash dividends are escrowed: the present value
 * of each one whose ex-date falls after the bar's session and on or before expiry comes off the spot. Time is
 * calendar days over 365. The model is European, so an American option's early-exercise premium is read as volatility.
 */
export const BarGreeks = {
  maxVolatility: MAX_VOLATILITY,
  minVolatility: MIN_VOLATILITY,
  unknown: UNKNOWN,
  solve,
  escrowedSpot,
  price,
  normalCdf,
} as const;
