/** One step of a Wheel cycle, as the maintainer trades it. */
export const LegKind = {
  sellCashSecuredPut: "sellCashSecuredPut",
  buyToClose: "buyToClose",
  roll: "roll",
  expire: "expire",
  assignment: "assignment",
  sellCoveredCall: "sellCoveredCall",
  calledAway: "calledAway",
  sharesSold: "sharesSold",
} as const;

export type LegKind = (typeof LegKind)[keyof typeof LegKind];

const kinds: ReadonlySet<string> = new Set(Object.values(LegKind));

export function isLegKind(value: string): value is LegKind {
  return kinds.has(value);
}
