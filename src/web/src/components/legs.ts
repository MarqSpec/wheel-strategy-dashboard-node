import type { CycleLeg, LegKind } from "../api/positions.ts";
import { marketDate } from "../format.ts";

// What the leg form and the tables share about a leg's kind (FR-8).

export const LEG_LABELS: Record<LegKind, string> = {
  sellCashSecuredPut: "Sell cash-secured put",
  buyToClose: "Buy to close",
  roll: "Roll",
  expire: "Expire",
  assignment: "Assignment",
  sellCoveredCall: "Sell covered call",
  calledAway: "Called away",
  sharesSold: "Shares sold",
};

/** How a leg is named on its buttons and forms: "Sell cash-secured put of 2026-10-20". */
export function legName(leg: CycleLeg): string {
  return `${LEG_LABELS[leg.kind]} of ${marketDate(leg.filledAt)}`;
}

/** The answer of the route action to a leg form. */
export interface LegFormResult {
  ok: boolean;
  message?: string;
  fieldErrors?: Record<string, readonly string[]>;
}

/** The fields a leg of kind takes, beyond its fill time. */
export function fieldsFor(kind: LegKind) {
  const sells = kind === "sellCashSecuredPut" || kind === "sellCoveredCall" || kind === "roll";
  const buysBack = kind === "buyToClose" || kind === "roll";
  return {
    strike: sells,
    expiry: sells,
    premiumPerShare: sells,
    contracts: sells || buysBack,
    buyBackPerShare: buysBack,
    salePricePerShare: kind === "sharesSold",
    fees: kind !== "expire",
  };
}
