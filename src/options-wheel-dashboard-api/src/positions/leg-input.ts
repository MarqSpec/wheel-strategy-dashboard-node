import { type DateOnly } from "../market-data/date-only.js";
import { type LegKind } from "../ledger/leg-kind.js";

/**
 * A leg as it is entered: a trade already made, with each term optional so a missing one is
 * reported on its own field. Prices are per share. Fees are dollars for the whole leg.
 */
export class LegInput {
  readonly kind: LegKind;
  readonly filledAt: Date;
  readonly fees: number;
  readonly contracts: number | null;
  readonly strike: number | null;
  readonly expiry: DateOnly | null;
  readonly premiumPerShare: number | null;
  readonly buyBackPerShare: number | null;
  readonly salePricePerShare: number | null;

  constructor(
    kind: LegKind,
    filledAt: Date,
    fees: number,
    contracts: number | null = null,
    strike: number | null = null,
    expiry: DateOnly | null = null,
    premiumPerShare: number | null = null,
    buyBackPerShare: number | null = null,
    salePricePerShare: number | null = null,
  ) {
    this.kind = kind;
    this.filledAt = filledAt;
    this.fees = fees;
    this.contracts = contracts;
    this.strike = strike;
    this.expiry = expiry;
    this.premiumPerShare = premiumPerShare;
    this.buyBackPerShare = buyBackPerShare;
    this.salePricePerShare = salePricePerShare;
  }
}
