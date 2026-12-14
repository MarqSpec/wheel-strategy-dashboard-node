/**
 * Base-10 arithmetic for the values `decimal` produces. Inputs are read from their decimal text
 * (`0.95`, not the binary expansion). Division keeps 28 significant digits and rounds half to even,
 * and a coefficient outside `decimal.MaxValue` throws, as `System.Decimal` does.
 */

const SIGNIFICANT_DIGITS = 28;
const MAX_COEFFICIENT = 79228162514264337593543950335n;

const decimalText = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

export class Decimal {
  private constructor(
    readonly coefficient: bigint,
    readonly scale: number,
  ) {}

  static from(value: number): Decimal {
    if (!Number.isFinite(value)) {
      throw new RangeError("A decimal input must be finite.");
    }
    return Decimal.parse(value.toString());
  }

  /**
   * A JSON number the way `System.Text.Json` reads a `decimal`: scale is kept (including trailing
   * zeros) and the fewest digits are dropped to fit 28 places and the 96-bit coefficient. When the
   * text has more than 29 significant digits and 29 are kept, the first dropped digit rounds half up,
   * as `Utf8Parser` does; otherwise the drop rounds half to even over every dropped digit.
   * An underflow to zero keeps scale 28; a zero whose exponent is at or below -2^31 reads as `0`.
   * A value past `decimal.MaxValue` throws.
   */
  static fromJson(text: string): Decimal {
    const match = decimalText.exec(text);
    if (match?.[2] === undefined) {
      throw new RangeError("A decimal input must be finite.");
    }
    const fraction = match[3] ?? "";
    const exponent = match[4] === undefined ? 0n : BigInt(match[4]);
    const negative = match[1] === "-";
    let digits = `${match[2]}${fraction}`.replace(/^0+/, "");
    const fullScale = BigInt(fraction.length) - exponent;
    if (digits === "") {
      if (exponent <= -2_147_483_648n) {
        return new Decimal(0n, 0);
      }
      return new Decimal(0n, Number(fullScale < 0n ? 0n : fullScale > 28n ? 28n : fullScale));
    }
    const maxScale = BigInt(SIGNIFICANT_DIGITS);
    if (fullScale - maxScale > BigInt(digits.length)) {
      return new Decimal(0n, SIGNIFICANT_DIGITS);
    }
    if (BigInt(digits.length) - fullScale > maxScale + 1n) {
      throw new RangeError("Value was either too large or too small for a Decimal.");
    }
    let scale = Number(fullScale);
    if (scale < 0) {
      digits += "0".repeat(-scale);
      scale = 0;
    }
    const first = Math.max(0, scale - SIGNIFICANT_DIGITS, digits.length - (SIGNIFICANT_DIGITS + 1));
    for (let drop = first; drop <= first + 1 && drop <= digits.length && scale - drop >= 0; drop += 1) {
      const keptDigits = digits.length - drop;
      let kept = BigInt(digits.slice(0, keptDigits) || "0");
      if (drop > 0) {
        const next = digits[keptDigits] ?? "0";
        const rest = digits.slice(keptDigits + 1);
        const halfUp = keptDigits === SIGNIFICANT_DIGITS + 1 && digits.length > SIGNIFICANT_DIGITS + 1;
        const up = halfUp ? next >= "5" : next > "5" || (next === "5" && (/[1-9]/.test(rest) || kept % 2n === 1n));
        if (up) {
          kept += 1n;
        }
      }
      if (kept <= MAX_COEFFICIENT) {
        return new Decimal(negative && kept !== 0n ? -kept : kept, scale - drop);
      }
    }
    throw new RangeError("Value was either too large or too small for a Decimal.");
  }

  /** Parses an invariant decimal literal, including an exponent (`1.25E-7`). */
  static parse(text: string): Decimal {
    const match = decimalText.exec(text);
    if (match?.[2] === undefined) {
      throw new RangeError("A decimal input must be finite.");
    }
    const fraction = match[3] ?? "";
    const exponent = match[4] === undefined ? 0 : Number(match[4]);
    const digits = BigInt(`${match[1] ?? ""}${match[2]}${fraction}`);
    const scale = fraction.length - exponent;
    const raw = scale >= 0 ? new Decimal(digits, scale) : new Decimal(digits * 10n ** BigInt(-scale), 0);
    return Decimal.finish(raw.coefficient, raw.scale);
  }

  add(other: Decimal): Decimal {
    const scale = Math.max(this.scale, other.scale);
    return Decimal.finish(this.aligned(scale) + other.aligned(scale), scale);
  }

  subtract(other: Decimal): Decimal {
    return this.add(new Decimal(-other.coefficient, other.scale));
  }

  multiply(other: Decimal): Decimal {
    return Decimal.finish(this.coefficient * other.coefficient, this.scale + other.scale);
  }

  divide(other: Decimal): Decimal {
    if (other.coefficient === 0n) {
      throw new RangeError("Attempted to divide by zero.");
    }
    const negative = this.coefficient < 0n !== other.coefficient < 0n;
    const numerator = this.coefficient < 0n ? -this.coefficient : this.coefficient;
    const denominator = other.coefficient < 0n ? -other.coefficient : other.coefficient;
    if (numerator === 0n) {
      return new Decimal(0n, 0);
    }

    // System.Decimal keeps at most 28 digits after the decimal, and as many of those as fit in 96 bits.
    const exponent = other.scale - this.scale;
    let chosen: { coefficient: bigint; scale: number } | null = null;
    for (let scale = SIGNIFICANT_DIGITS; scale >= 0; scale -= 1) {
      const coefficient = Decimal.roundQuotient(numerator, denominator, exponent + scale);
      if (coefficient <= MAX_COEFFICIENT) {
        chosen = { coefficient, scale };
        break;
      }
    }
    if (chosen === null) {
      throw new RangeError("Value was either too large or too small for a Decimal.");
    }
    if (chosen.coefficient === 0n) {
      return new Decimal(0n, 0);
    }
    return Decimal.finish(negative ? -chosen.coefficient : chosen.coefficient, chosen.scale);
  }

  lessThan(other: Decimal): boolean {
    const scale = Math.max(this.scale, other.scale);
    return this.aligned(scale) < other.aligned(scale);
  }

  lessThanOrEqual(other: Decimal): boolean {
    const scale = Math.max(this.scale, other.scale);
    return this.aligned(scale) <= other.aligned(scale);
  }

  equals(other: Decimal): boolean {
    const scale = Math.max(this.scale, other.scale);
    return this.aligned(scale) === other.aligned(scale);
  }

  isZero(): boolean {
    return this.coefficient === 0n;
  }

  isNegative(): boolean {
    return this.coefficient < 0n;
  }

  toNumber(): number {
    return Number(this.toString());
  }

  toString(): string {
    const trimmed = this.trimmed();
    return trimmed.toJson();
  }

  /**
   * The JSON text `System.Text.Json` writes for a `decimal`, keeping the scale.
   * `1.10` stays `1.10`, and a value that rounded to zero below 1e-28 stays 28 places.
   */
  toJson(): string {
    const negative = this.coefficient < 0n;
    const digits = (negative ? -this.coefficient : this.coefficient).toString();
    if (this.scale === 0) {
      return `${negative ? "-" : ""}${digits}`;
    }
    const padded = digits.padStart(this.scale + 1, "0");
    const whole = padded.slice(0, padded.length - this.scale);
    const fraction = padded.slice(padded.length - this.scale);
    return `${negative ? "-" : ""}${whole}.${fraction}`;
  }

  private aligned(scale: number): bigint {
    return this.coefficient * 10n ** BigInt(scale - this.scale);
  }

  private trimmed(): Decimal {
    let coefficient = this.coefficient;
    let scale = this.scale;
    while (scale > 0 && coefficient % 10n === 0n) {
      coefficient /= 10n;
      scale -= 1;
    }
    return new Decimal(coefficient, scale);
  }

  /** Rounds `numerator / denominator * 10^power` half to even. */
  private static roundQuotient(numerator: bigint, denominator: bigint, power: number): bigint {
    let num = numerator;
    let den = denominator;
    if (power >= 0) {
      num *= 10n ** BigInt(power);
    } else {
      den *= 10n ** BigInt(-power);
    }
    const quotient = num / den;
    const remainder = num % den;
    const twice = remainder * 2n;
    if (twice > den || (twice === den && quotient % 2n === 1n)) {
      return quotient + 1n;
    }
    return quotient;
  }

  /** Normalizes a coefficient the way `System.Decimal` fits a 96-bit significand. */
  private static finish(coefficient: bigint, scale: number): Decimal {
    let next = coefficient;
    let nextScale = scale;
    if (nextScale < 0) {
      const factor = 10n ** BigInt(-nextScale);
      const abs = next < 0n ? -next : next;
      if (abs !== 0n && abs > MAX_COEFFICIENT / factor) {
        throw new RangeError("Value was either too large or too small for a Decimal.");
      }
      next *= factor;
      nextScale = 0;
    }
    while (nextScale > 0 && next % 10n === 0n) {
      next /= 10n;
      nextScale -= 1;
    }
    if ((next > MAX_COEFFICIENT || next < -MAX_COEFFICIENT) && nextScale > 0) {
      const negative = next < 0n;
      const magnitude = negative ? -next : next;
      let drop = 0;
      let trial = magnitude;
      while (trial > MAX_COEFFICIENT) {
        trial /= 10n;
        drop += 1;
      }
      if (drop > nextScale) {
        throw new RangeError("Value was either too large or too small for a Decimal.");
      }
      const divisor = 10n ** BigInt(drop);
      let kept = magnitude / divisor;
      const remainder = magnitude % divisor;
      const half = divisor / 2n;
      if (remainder > half || (remainder === half && kept % 2n === 1n)) {
        kept += 1n;
      }
      if (kept > MAX_COEFFICIENT) {
        if (drop === nextScale) {
          throw new RangeError("Value was either too large or too small for a Decimal.");
        }
        kept /= 10n;
        drop += 1;
      }
      next = negative ? -kept : kept;
      nextScale -= drop;
    }
    const abs = next < 0n ? -next : next;
    if (abs > MAX_COEFFICIENT) {
      throw new RangeError("Value was either too large or too small for a Decimal.");
    }
    if (nextScale > SIGNIFICANT_DIGITS && abs !== 0n) {
      const drop = nextScale - SIGNIFICANT_DIGITS;
      const divisor = 10n ** BigInt(drop);
      const kept = next / divisor;
      const discarded = abs % divisor;
      const half = divisor / 2n;
      const roundAway = discarded > half || (discarded === half && (kept < 0n ? -kept : kept) % 2n === 1n);
      const rounded = kept + (roundAway ? (next < 0n ? -1n : 1n) : 0n);
      if (rounded === 0n) {
        return new Decimal(0n, 0);
      }
      return Decimal.finish(rounded, SIGNIFICANT_DIGITS);
    }
    return new Decimal(next, nextScale);
  }
}
