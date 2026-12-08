import { DateOnly } from "./date-only.js";
import { OptionRight } from "./types.js";
import { type Ticker } from "./ticker.js";

const PATTERN = /^([A-Z]{1,6}[0-9]?)([0-9]{6})([CP])([0-9]{8})$/;
const STRIKE_SCALE = 1000;
const MAX_ENCODED_STRIKE = 99_999_999;

/**
 * An OCC option symbol: root, expiry `yyMMdd`, `C` or `P`, and the strike × 1000 in eight digits.
 * `ACME261218P00042500` is the 42.50 put expiring 2026-12-18.
 */
export class OptionSymbol {
  readonly value: string;
  readonly root: string;
  readonly expiry: DateOnly;
  readonly right: OptionRight;
  readonly strike: number;

  private constructor(value: string, root: string, expiry: DateOnly, right: OptionRight, strike: number) {
    this.value = value;
    this.root = root;
    this.expiry = expiry;
    this.right = right;
    this.strike = strike;
  }

  static parse(raw: string): OptionSymbol {
    const match = PATTERN.exec(raw);
    const expiryText = match?.[2];
    const root = match?.[1];
    const rightText = match?.[3];
    const strikeText = match?.[4];
    const expiry = expiryText === undefined ? undefined : parseYearMonthDay(expiryText);
    if (
      match === null ||
      root === undefined ||
      expiry === undefined ||
      rightText === undefined ||
      strikeText === undefined
    ) {
      throw new Error("Validation: not a valid OCC option symbol.");
    }
    const right = rightText === "C" ? OptionRight.call : OptionRight.put;
    const strike = Number(strikeText) / STRIKE_SCALE;
    return new OptionSymbol(raw, root, expiry, right, strike);
  }

  static create(root: Ticker, expiry: DateOnly, right: OptionRight, strike: number): OptionSymbol {
    const encoded = strike * STRIKE_SCALE;
    if (strike <= 0 || encoded > MAX_ENCODED_STRIKE || encoded !== Math.trunc(encoded)) {
      throw new RangeError("A strike is positive, below 100,000 and in tenths of a cent.");
    }
    const year = String(expiry.year % 100).padStart(2, "0");
    const month = String(expiry.month).padStart(2, "0");
    const day = String(expiry.day).padStart(2, "0");
    const letter = right === OptionRight.call ? "C" : "P";
    const value = `${root.value}${year}${month}${day}${letter}${String(encoded).padStart(8, "0")}`;
    return OptionSymbol.parse(value);
  }

  toString(): string {
    return this.value;
  }
}

function parseYearMonthDay(text: string): DateOnly | undefined {
  const year = 2000 + Number(text.slice(0, 2));
  const month = Number(text.slice(2, 4));
  const day = Number(text.slice(4, 6));
  try {
    return DateOnly.of(year, month, day);
  } catch {
    return undefined;
  }
}
