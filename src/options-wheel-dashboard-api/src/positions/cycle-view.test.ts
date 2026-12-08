import { describe, expect, it } from "vitest";

import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { utcInstantPattern } from "../utc-instant.js";
import { type CycleRow, type LegRow, type RuleRow } from "./cycle-store.js";
import { buildCycleView, legRevisionJson, revisionJson } from "./cycle-view.js";

// reference: REQUIREMENTS.md NFR-4; ARCHITECTURE.md *Instants on the wire*

const rule: RuleRow = {
  id: "1",
  name: "Default",
  createdAt: new Date("2026-03-01T00:00:00Z"),
  profitTakePercent: "50",
  rollAtDaysToExpiry: 21,
  rollWhenStrikeTested: true,
  stopLossMultiple: "2",
  maxDaysToExpiry: 45,
  maxDelta: "0.3",
  maxSpreadPercent: "10",
  minDaysToExpiry: 30,
  minDelta: "0.2",
  minOpenInterest: 100,
};

function leg(overrides: Partial<LegRow> = {}): LegRow {
  return {
    id: "10",
    kind: LegKind.sellCashSecuredPut,
    right: "put",
    strike: "110",
    expiry: "2026-03-20",
    contracts: 1,
    premiumPerShare: "2.1",
    buyBackPerShare: "0",
    fees: "0.65",
    // A fill read with a New York offset is the same instant, written in UTC.
    filledAt: new Date("2026-03-02T10:00:00-05:00"),
    underlying: "ACME",
    replacesLegId: null,
    voidedAt: null,
    voidReason: null,
    revisions: [],
    ...overrides,
  };
}

const cycle: CycleRow = {
  id: "7",
  underlying: "ACME",
  openedAt: new Date("2026-03-02T10:00:00-05:00"),
  closedAt: null,
  voidedAt: null,
  voidReason: null,
  savedRuleSetId: "1",
  scanCandidateId: "4",
  ruleSet: rule,
  scanCandidate: {
    id: "4",
    underlying: "ACME",
    quotedAt: new Date("2026-03-02T14:30:00.125Z"),
    underlyingPrice: "112",
    freshness: "Simulated",
  },
  legs: [
    leg(),
    leg({
      id: "11",
      filledAt: new Date("2026-03-02T15:30:00Z"),
      voidedAt: new Date("2026-03-03T09:00:00-05:00"),
      voidReason: "entered twice",
    }),
  ],
  revisions: [{ id: "1", change: "restored", changedAt: new Date("2026-03-04T12:00:00Z"), reason: null }],
};

const prices = {
  underlying: { value: 111, freshness: "simulated", asOf: "2026-03-10T15:00:00.000Z" },
  optionBuyBack: null,
  entry: null,
};

describe("buildCycleView instants", () => {
  it("should write every instant as ISO 8601 UTC with a Z and every calendar date as YYYY-MM-DD", () => {
    const view = buildCycleView(cycle, prices, DateOnly.of(2026, 3, 10));
    expect(view["openedAt"]).toBe("2026-03-02T15:00:00.000Z");
    expect(view["closedAt"]).toBeNull();
    expect(view["voidedAt"]).toBeNull();
    const fields = instantFields(view);
    expect(fields.map(([path]) => path)).toEqual([
      "$.openedAt",
      "$.scanCandidate.quotedAt",
      "$.prices.underlying.asOf",
      "$.prices.entry.asOf",
      "$.legs[0].filledAt",
      "$.legs[1].filledAt",
      "$.legs[1].voidedAt",
    ]);
    expect(fields.every(([, value]) => typeof value === "string" && utcInstantPattern.test(value))).toBe(true);
    const legs = view["legs"] as Record<string, unknown>[];
    expect(legs[1]?.["voidedAt"]).toBe("2026-03-03T14:00:00.000Z");
    expect(legs[0]?.["expiry"]).toBe("2026-03-20");
    expect((view["openOption"] as Record<string, unknown>)["expiry"]).toBe("2026-03-20");
  });

  it("should write a void cycle's instants in UTC", () => {
    const voided = { ...cycle, voidedAt: new Date("2026-03-05T08:00:00-05:00"), voidReason: "test" };
    const view = buildCycleView(voided, prices, DateOnly.of(2026, 3, 10));
    expect(view["voidedAt"]).toBe("2026-03-05T13:00:00.000Z");
  });

  it("should write the revisions' instants in UTC", () => {
    expect(
      revisionJson({ id: "1", change: "voided", changedAt: new Date("2026-03-04T07:00:00-05:00"), reason: null })[
        "changedAt"
      ],
    ).toBe("2026-03-04T12:00:00.000Z");
    const row = legRevisionJson({
      id: "2",
      change: "edited",
      changedAt: new Date("2026-03-04T12:00:00.5Z"),
      reason: null,
      kind: LegKind.sellCashSecuredPut,
      filledAt: new Date("2026-03-02T10:00:00-05:00"),
      right: "put",
      strike: "110",
      expiry: "2026-03-20",
      contracts: 1,
      premiumPerShare: "2.1",
      buyBackPerShare: "0",
      fees: "0.65",
    });
    expect(row["changedAt"]).toBe("2026-03-04T12:00:00.500Z");
    expect(row["filledAt"]).toBe("2026-03-02T15:00:00.000Z");
    expect(row["expiry"]).toBe("2026-03-20");
  });
});

/** Every field named like an instant (`…At`, `asOf`) that is not null, with its JSON path. */
function instantFields(value: unknown, path = "$"): [string, unknown][] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => instantFields(item, `${path}[${String(index)}]`));
  }
  if (value === null || typeof value !== "object") {
    return [];
  }
  return Object.entries(value).flatMap(([key, item]): [string, unknown][] => {
    const here = `${path}.${key}`;
    return (key.endsWith("At") || key === "asOf") && item !== null ? [[here, item]] : instantFields(item, here);
  });
}
