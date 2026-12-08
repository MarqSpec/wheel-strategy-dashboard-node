import { Decimal } from "../rules/decimal.js";

// reference: REQUIREMENTS.md FR-14, D-12;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/FillModel.cs.

const zero = Decimal.from(0);

/**
 * How the backtest fills a trade (D-12): a sale at mid less a fraction of the spread, a buy-back at mid plus the same
 * fraction, and a commission on every contract sold or bought back. Fills at mid would overstate returns on wide
 * spreads, and fills at bid and ask understate them.
 *
 * `spreadFraction` is the share of the spread a fill gives up, as a fraction: 0.25 is 25%. `commissionPerContract`
 * is the commission paid on each contract sold or bought back, in dollars. A field left out takes D-12's default.
 */
export class FillModel {
  /** The largest spread fraction: half the spread puts the fill at the bid or the ask. */
  static readonly maxSpreadFraction = Decimal.parse("0.5");

  /** D-12's defaults: 25% of the spread and no commission. */
  static readonly default = new FillModel();

  readonly spreadFraction: Decimal;
  readonly commissionPerContract: Decimal;

  constructor(init: { spreadFraction?: Decimal; commissionPerContract?: Decimal } = {}) {
    this.spreadFraction = init.spreadFraction ?? Decimal.parse("0.25");
    this.commissionPerContract = init.commissionPerContract ?? zero;
  }

  /** What a sale fills at, per share: mid − fraction × spread, never below zero. */
  sellPrice(mid: Decimal, spread: Decimal): Decimal {
    const price = mid.subtract(this.spreadFraction.multiply(spread));
    return price.lessThan(zero) ? zero : price;
  }

  /** What a buy-back fills at, per share: mid + fraction × spread. */
  buyPrice(mid: Decimal, spread: Decimal): Decimal {
    return mid.add(this.spreadFraction.multiply(spread));
  }

  /** Every way the fill model is not valid, as a sentence each; empty when it is valid. */
  errors(): string[] {
    const errors: string[] = [];
    if (this.spreadFraction.lessThan(zero) || FillModel.maxSpreadFraction.lessThan(this.spreadFraction)) {
      errors.push("The spread fraction must be from 0 to 0.5.");
    }
    if (this.commissionPerContract.lessThan(zero)) {
      errors.push("The commission per contract cannot be negative.");
    }
    return errors;
  }

  /** A copy with the fields given replaced, as the .NET record's `with` makes. */
  with(overrides: { spreadFraction?: Decimal; commissionPerContract?: Decimal }): FillModel {
    return new FillModel({
      spreadFraction: overrides.spreadFraction ?? this.spreadFraction,
      commissionPerContract: overrides.commissionPerContract ?? this.commissionPerContract,
    });
  }

  /** Value equality, as the .NET record compares: equal decimals are equal whatever their scale. */
  equals(other: FillModel): boolean {
    return (
      this.spreadFraction.equals(other.spreadFraction) && this.commissionPerContract.equals(other.commissionPerContract)
    );
  }
}
