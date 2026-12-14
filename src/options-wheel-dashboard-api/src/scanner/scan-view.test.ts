import { describe, expect, it } from "vitest";

import { type RuleRow } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { ungroupDigits } from "../test/golden.js";
import { utcInstantPattern } from "../utc-instant.js";
import { EntryOverrides, ScanFilter, scanFiltersEqual } from "./scan-filter.js";
import { stored } from "./scan-service.js";
import { DataFreshness, RunStatus, ScanTrigger, type ScanCandidateRow, type ScanRunRow } from "./scan-store.js";
import { camel, readCloses, readLiquidity, scanRunJson, worse } from "./scan-view.js";

const older = new Date("2026-12-01T15:00:00Z");
const newer = new Date("2026-12-01T15:10:00Z");

describe("worse", () => {
  it("should take the data read when nothing was read before", () => {
    expect(worse({ freshness: null, quotedAt: null }, DataFreshness.live, newer)).toEqual({
      freshness: DataFreshness.live,
      quotedAt: newer,
    });
  });

  it("should keep the less live data when live data is read after it", () => {
    const seen = { freshness: DataFreshness.delayed, quotedAt: newer };
    expect(worse(seen, DataFreshness.live, older)).toBe(seen);
  });

  it("should take the less live data when it is read after live data", () => {
    expect(worse({ freshness: DataFreshness.live, quotedAt: older }, DataFreshness.simulated, newer)).toEqual({
      freshness: DataFreshness.simulated,
      quotedAt: newer,
    });
  });

  it("should keep the older time when two reads are equally live", () => {
    const seen = { freshness: DataFreshness.delayed, quotedAt: older };
    expect(worse(seen, DataFreshness.delayed, newer)).toBe(seen);
    expect(worse({ freshness: DataFreshness.delayed, quotedAt: newer }, DataFreshness.delayed, older)).toEqual({
      freshness: DataFreshness.delayed,
      quotedAt: older,
    });
  });
});

describe("stored", () => {
  it.each([
    ["0.1234565", "0.123457"],
    [ungroupDigits("0.123_456_499_9"), "0.123456"],
    ["-0.1234565", "-0.123457"],
    ["12.5", "12.5"],
    ["0.0000004", "0.000000"],
  ])("should round %s to six places half away from zero", (value, expected) => {
    expect(stored(Decimal.parse(value)).toJson()).toBe(expected);
  });
});

describe("scanFiltersEqual", () => {
  const base = { version: 1, cash: Decimal.parse("5000") };

  it("should be equal when the numbers differ only in scale", () => {
    expect(Decimal.fromJson("5000.00").toJson()).toBe("5000.00");
    expect(scanFiltersEqual(new ScanFilter(base), new ScanFilter({ ...base, cash: Decimal.fromJson("5000.00") }))).toBe(
      true,
    );
  });

  it.each([
    ["cash", { cash: Decimal.parse("5001") }],
    ["minSharePrice", { minSharePrice: 10 }],
    ["maxSharePrice", { maxSharePrice: 10 }],
    ["ruleSetId", { ruleSetId: "2" }],
    ["entry", { entry: new EntryOverrides({}) }],
    ["entry.minDelta", { entry: new EntryOverrides({ minDelta: 0.25 }) }],
  ])("should differ when only %s differs", (_name, change) => {
    expect(scanFiltersEqual(new ScanFilter(base), new ScanFilter({ ...base, ...change }))).toBe(false);
  });

  it("should be unequal to a missing filter and equal when both are missing", () => {
    expect(scanFiltersEqual(new ScanFilter(base), null)).toBe(false);
    expect(scanFiltersEqual(null, null)).toBe(true);
  });
});

describe("camel", () => {
  it.each([
    ["OnDemand", "onDemand"],
    ["Running", "running"],
    ["Simulated", "simulated"],
  ])("should write %s as %s", (name, expected) => {
    expect(camel(name)).toBe(expected);
  });
});

describe("readCloses and readLiquidity", () => {
  it("should read the series back in the wheel's field order with a missing value as null", () => {
    expect(readCloses('[{"close": 112.4, "date": "2026-11-30"}]')).toEqual([{ date: "2026-11-30", close: 112.4 }]);
    const liquidity = readLiquidity('[{"date": "2026-11-30", "volume": null, "openInterest": 860}]');
    expect(liquidity).toEqual([{ date: "2026-11-30", volume: null, openInterest: 860, spreadPercent: null }]);
    expect(Object.keys(liquidity[0] ?? {})).toEqual(["date", "volume", "openInterest", "spreadPercent"]);
  });

  it("should read an empty series when the stored JSON is not an array", () => {
    expect(readCloses("{}")).toEqual([]);
  });
});

describe("scanRunJson instants", () => {
  const rule: RuleRow = {
    id: "1",
    name: "Default",
    createdAt: older,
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
  const run: ScanRunRow = {
    id: "9",
    // Read with an offset, as Postgres may hand back a timestamptz: written in UTC all the same.
    startedAt: new Date("2026-12-01T10:00:00-05:00"),
    completedAt: new Date("2026-12-01T15:05:00.250Z"),
    status: RunStatus.complete,
    trigger: ScanTrigger.onDemand,
    cashBudget: "5000",
    filterJson: '{"version":1,"cash":5000}',
    savedRuleSetId: "1",
    universeSize: 1,
    tickersRead: 1,
    stopReason: null,
    startTicker: null,
    nextTicker: null,
    freshness: DataFreshness.simulated,
    quotedAt: newer,
  };
  const candidate: ScanCandidateRow = {
    id: "3",
    scanRunId: "9",
    underlying: "ACME",
    underlyingPrice: "112.4",
    strike: "110",
    expiry: "2027-01-08",
    dte: 38,
    delta: "-0.25",
    premiumPerShare: "1.2",
    spreadPercent: "4",
    openInterest: 860,
    collateral: "11000",
    projectedAnnualizedReturn: "0.1",
    freshness: DataFreshness.simulated,
    quotedAt: newer,
    closesJson: '[{"date": "2026-11-30", "close": 112.4}]',
    liquidityJson: '[{"date": "2026-11-30", "volume": 10, "openInterest": 860, "spreadPercent": 4}]',
  };

  it("should write every instant as ISO 8601 UTC with a Z and every calendar date as YYYY-MM-DD", () => {
    const loaded = { run, ruleSet: rule, candidates: [candidate] };
    const json = scanRunJson(loaded, [loaded]);
    expect(json["startedAt"]).toBe("2026-12-01T15:00:00.000Z");
    expect(json["completedAt"]).toBe("2026-12-01T15:05:00.250Z");
    expect(json["quotedAt"]).toBe("2026-12-01T15:10:00.000Z");
    const fields = instantFields(json);
    expect(fields.map(([path]) => path)).toEqual([
      "$.startedAt",
      "$.completedAt",
      "$.quotedAt",
      "$.slices[0].startedAt",
      "$.candidates[0].quotedAt",
    ]);
    expect(fields.every(([, value]) => typeof value === "string" && utcInstantPattern.test(value))).toBe(true);
    const candidates = json["candidates"] as Record<string, unknown>[];
    expect(candidates[0]?.["expiry"]).toBe("2027-01-08");
    expect(candidates[0]?.["closes"]).toEqual([{ date: "2026-11-30", close: 112.4 }]);
  });

  it("should write null for a run that has not ended or read nothing", () => {
    const open = { ...run, completedAt: null, freshness: null, quotedAt: null };
    const loaded = { run: open, ruleSet: rule, candidates: [] };
    const json = scanRunJson(loaded, [loaded]);
    expect(json["completedAt"]).toBeNull();
    expect(json["quotedAt"]).toBeNull();
  });
});

/** Every field named like an instant (`…At`, `asOf`), with its JSON path. */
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
