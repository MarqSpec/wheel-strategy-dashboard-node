import type { Cycle, CycleLeg } from "../api/positions.ts";

// Synthetic cycles for the component tests, shaped as the Positions routes answer. Every ticker and figure is made up.

const rules = {
  id: 1,
  name: "Default",
  rules: {
    entry: { minDaysToExpiry: 30, maxDaysToExpiry: 45, minDelta: 0.2, maxDelta: 0.3 },
    cutoffs: { profitTakePercent: 50, rollAtDaysToExpiry: 21, rollWhenStrikeTested: true, stopLossMultiple: 2 },
  },
};

const asOf = "2026-12-08T15:15:00Z";

function leg(id: number, partial: Partial<CycleLeg> & Pick<CycleLeg, "kind" | "filledAt" | "net">): CycleLeg {
  return {
    id,
    right: "put",
    strike: 110,
    expiry: "2026-11-20",
    contracts: 1,
    premiumPerShare: 0,
    buyBackPerShare: 0,
    fees: 0,
    replacesLegId: null,
    voidedAt: null,
    voidReason: null,
    ...partial,
  };
}

const csp = leg(1, {
  kind: "sellCashSecuredPut",
  filledAt: "2026-10-20T14:00:00Z",
  premiumPerShare: 2.8,
  fees: 0.65,
  net: 279.35,
});
const assignment = leg(2, { kind: "assignment", filledAt: "2026-11-20T21:00:00Z", net: -11000 });
const coveredCall = leg(3, {
  kind: "sellCoveredCall",
  filledAt: "2026-11-24T15:00:00Z",
  right: "call",
  strike: 115,
  expiry: "2027-01-08",
  premiumPerShare: 1.9,
  fees: 0.65,
  net: 189.35,
});
const calledAway = leg(4, {
  kind: "calledAway",
  filledAt: "2027-01-08T21:00:00Z",
  right: "call",
  strike: 115,
  expiry: "2027-01-08",
  net: 11500,
});
const sharesSold = leg(5, {
  kind: "sharesSold",
  filledAt: "2026-12-21T15:00:00Z",
  right: "call",
  strike: 108.4,
  expiry: "2026-12-21",
  fees: 1.3,
  net: 10838.7,
});

const base = {
  id: 7,
  underlying: "GLBX",
  openedAt: csp.filledAt,
  ruleSet: rules,
  scanCandidate: null,
  realized: null,
  closedAt: null,
  voidedAt: null,
  voidReason: null,
} as const;

const price = (value: number) => ({ value, freshness: "delayed" as const, asOf });

const notHit = (kind: Cycle["cutoffs"][number]["kind"], level: number, current: number | null) => ({
  kind,
  enabled: true,
  level,
  current,
  hit: current === null ? null : false,
  firesOn: null,
});

/** After the cash-secured put: a put open, nothing hit. */
export const putOpen: Cycle = {
  ...base,
  state: "open",
  netPremium: 279.35,
  sharesHeld: 0,
  costBasis: null,
  breakeven: 107.21,
  putStrike: 110,
  openOption: { right: "put", strike: 110, expiry: "2026-11-20", contracts: 1, premiumPerShare: 2.8, daysToExpiry: 31 },
  prices: { underlying: price(113.5), optionBuyBack: price(2.1), entry: price(113.5) },
  cutoffs: [
    notHit("profitTake", 1.4, 2.1),
    { ...notHit("rollAtDaysToExpiry", 21, 31), firesOn: "2026-10-30" },
    notHit("strikeTested", 110, 113.5),
    notHit("stopLoss", 5.6, 2.1),
  ],
  legs: [csp],
};

/** After assignment: 100 shares held, no option open. */
export const assigned: Cycle = {
  ...putOpen,
  netPremium: 279.35,
  sharesHeld: 100,
  costBasis: 107.21,
  breakeven: 107.21,
  openOption: null,
  cutoffs: [],
  legs: [csp, assignment],
};

/** After the covered call: the profit-take has been hit. */
export const callOpen: Cycle = {
  ...assigned,
  netPremium: 468.7,
  costBasis: 105.31,
  breakeven: 105.31,
  openOption: {
    right: "call",
    strike: 115,
    expiry: "2027-01-08",
    contracts: 1,
    premiumPerShare: 1.9,
    daysToExpiry: 31,
  },
  prices: { underlying: price(112.4), optionBuyBack: price(0.88), entry: price(113.5) },
  cutoffs: [
    { ...notHit("profitTake", 0.95, 0.88), hit: true },
    { ...notHit("rollAtDaysToExpiry", 21, 31), firesOn: "2026-12-18" },
    notHit("strikeTested", 115, 112.4),
    notHit("stopLoss", 3.8, 0.88),
  ],
  legs: [csp, assignment, coveredCall],
};

/** After the shares were called away: closed with its realized return. */
export const closed: Cycle = {
  ...callOpen,
  state: "closed",
  closedAt: calledAway.filledAt,
  sharesHeld: 0,
  costBasis: 105.31,
  breakeven: null,
  openOption: null,
  prices: { underlying: null, optionBuyBack: null, entry: price(113.5) },
  cutoffs: [],
  legs: [csp, assignment, coveredCall, calledAway],
  realized: {
    profit: 968.7,
    capital: 11000,
    return: 0.08806,
    annualizedReturn: 0.4018,
    daysHeld: 80,
    closedBy: "calledAway",
  },
};

/** After the shares were sold outright: closed at the sale price. */
export const soldClosed: Cycle = {
  ...closed,
  closedAt: sharesSold.filledAt,
  legs: [csp, assignment, sharesSold],
  realized: {
    profit: 118.05,
    capital: 11000,
    return: 0.01073,
    annualizedReturn: 0.1306,
    daysHeld: 62,
    closedBy: "sharesSold",
  },
};

/** The put cycle with a mistaken expiry recorded and then voided: still a put open, the expiry listed as void. */
export const putWithVoidExpiry: Cycle = {
  ...putOpen,
  legs: [
    csp,
    leg(6, {
      kind: "expire",
      filledAt: "2026-10-21T21:00:00Z",
      net: 0,
      voidedAt: "2026-10-22T14:00:00Z",
      voidReason: "Entered on the wrong cycle",
    }),
  ],
};

/** The put cycle marked void as a whole: no prices, no cutoffs. */
export const voidCycle: Cycle = {
  ...putOpen,
  state: "void",
  prices: { underlying: null, optionBuyBack: null, entry: null },
  cutoffs: [],
  voidedAt: "2026-10-22T14:00:00Z",
  voidReason: "Never traded",
};

/** The called-away cycle marked void as a whole: kept with its legs, no realized return. */
export const voidClosed: Cycle = {
  ...closed,
  state: "void",
  realized: null,
  voidedAt: "2027-01-11T15:00:00Z",
  voidReason: "Duplicate of another cycle",
};

/** The called-away cycle with a mistaken expiry recorded before the assignment and then voided. */
export const closedWithVoidLeg: Cycle = {
  ...closed,
  legs: [
    csp,
    leg(6, {
      kind: "expire",
      filledAt: "2026-10-21T21:00:00Z",
      net: 0,
      voidedAt: "2026-10-22T14:00:00Z",
      voidReason: "Entered on the wrong cycle",
    }),
    assignment,
    coveredCall,
    calledAway,
  ],
};

/** A list page of cycles, as GET /api/positions/cycles answers. */
export function page(items: Cycle[]) {
  return { items, nextCursor: null };
}
