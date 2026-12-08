import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "./decimal.js";
import {
  Cutoffs,
  EntryRules,
  OpenOption,
  RuleSet,
  type CutoffKind as CutoffKindName,
  type EntryRule as EntryRuleName,
} from "./rule-set.js";
import {
  annualizedReturnValue,
  cashSecuredPutAnnualizedReturnValue,
  collateralValue,
  coveredCallAnnualizedReturnValue,
  creditValue,
  fitsBudgetValue,
  midValue,
  spreadPercentValue,
} from "./wheel-math.js";

interface NetResult {
  readonly fn: string;
  readonly args: readonly unknown[];
  readonly ok?: string | boolean | null;
  readonly err?: string;
}

interface FailClosed {
  readonly fn: "entryCheck" | "validate";
  readonly delta?: string;
  readonly openInterest?: string;
  readonly bid?: string;
  readonly ask?: string;
  readonly failed?: readonly EntryRuleName[];
  readonly minDelta?: string;
  readonly maxDelta?: string;
  readonly maxSpreadPercent?: string;
  readonly profitTakePercent?: string;
  readonly stopLossMultiple?: string;
  readonly rollAtDaysToExpiry?: number | string;
  readonly minDaysToExpiry?: number;
  readonly minOpenInterest?: number;
  readonly errors?: readonly string[];
}

const fixture = JSON.parse(readFileSync(new URL("./parity.golden.json", import.meta.url), "utf8")) as {
  cases: NetResult[];
  failClosed: FailClosed[];
};

const entryName: Record<EntryRuleName, string> = {
  daysToExpiry: "DaysToExpiry",
  delta: "Delta",
  openInterest: "OpenInterest",
  spread: "Spread",
};

const cutoffName: Record<CutoffKindName, string> = {
  profitTake: "ProfitTake",
  rollAtDaysToExpiry: "RollAtDaysToExpiry",
  strikeTested: "StrikeTested",
  stopLoss: "StopLoss",
};

function text(value: unknown): string {
  return String(value);
}

function whole(value: unknown): number {
  return Number(value);
}

function parsed(value: unknown): Decimal | null {
  if (value === null || value === undefined) return null;
  return Decimal.parse(text(value));
}

function present(value: Decimal | null): Decimal {
  if (value === null) throw new Error("missing decimal");
  return value;
}

function sameDecimal(actual: Decimal | null, expected: string | boolean | null | undefined): boolean {
  if (actual === null) return expected === null;
  if (typeof expected !== "string") return false;
  return actual.equals(Decimal.parse(expected));
}

function levelsOf(ok: string): { kind: string; level: string | null; hit: boolean | null }[] {
  return ok.split(";").map((part) => {
    const [kind, level, hit] = part.split(":");
    return {
      kind: kind ?? "",
      level: level === "null" ? null : (level ?? null),
      hit: hit === "null" ? null : hit === "true",
    };
  });
}

function run(item: NetResult): { ok: Decimal | boolean | string | null } | { err: true } {
  const args = item.args;
  try {
    switch (item.fn) {
      case "collateral":
        return { ok: collateralValue(present(parsed(args[0])), whole(args[1])) };
      case "fitsBudget":
        return { ok: fitsBudgetValue(present(parsed(args[0])), whole(args[1]), present(parsed(args[2]))) };
      case "credit":
        return { ok: creditValue(present(parsed(args[0])), whole(args[1]), present(parsed(args[2]))) };
      case "mid": {
        const bid = parsed(args[0]);
        const ask = parsed(args[1]);
        if (bid === null || ask === null) return { ok: null };
        return { ok: midValue(bid, ask) };
      }
      case "spreadPercent": {
        const bid = parsed(args[0]);
        const ask = parsed(args[1]);
        if (bid === null || ask === null) return { ok: null };
        return { ok: spreadPercentValue(bid, ask) };
      }
      case "annualizedReturn":
        return { ok: annualizedReturnValue(present(parsed(args[0])), present(parsed(args[1])), whole(args[2])) };
      case "cashSecuredPutAnnualizedReturn":
        return {
          ok: cashSecuredPutAnnualizedReturnValue(
            present(parsed(args[0])),
            present(parsed(args[1])),
            whole(args[2]),
            whole(args[3]),
            present(parsed(args[4])),
          ),
        };
      case "coveredCallAnnualizedReturn":
        return {
          ok: coveredCallAnnualizedReturnValue(
            present(parsed(args[0])),
            present(parsed(args[1])),
            whole(args[2]),
            whole(args[3]),
            present(parsed(args[4])),
          ),
        };
      case "dec.add":
        return { ok: present(parsed(args[0])).add(present(parsed(args[1]))) };
      case "dec.subtract":
        return { ok: present(parsed(args[0])).subtract(present(parsed(args[1]))) };
      case "dec.multiply":
        return { ok: present(parsed(args[0])).multiply(present(parsed(args[1]))) };
      case "dec.divide":
        return { ok: present(parsed(args[0])).divide(present(parsed(args[1]))) };
      case "validate": {
        const errors = new RuleSet({
          entry: new EntryRules({
            minDaysToExpiry: whole(args[0]),
            maxDaysToExpiry: whole(args[1]),
            minDelta: Number(args[2]),
            maxDelta: Number(args[3]),
            minOpenInterest: whole(args[4]),
            maxSpreadPercent: Number(args[5]),
          }),
          cutoffs: new Cutoffs({
            profitTakePercent: Number(args[6]),
            rollAtDaysToExpiry: whole(args[7]),
            stopLossMultiple: Number(args[8]),
          }),
        }).validate();
        return { ok: errors.join("|") };
      }
      case "entryCheck": {
        const failed = new EntryRules().checkDecimals(
          {
            daysToExpiry: whole(args[0]),
            delta: parsed(args[3]),
            openInterest: args[4] === null ? null : whole(args[4]),
            bid: parsed(args[5]),
            ask: parsed(args[6]),
          },
          present(parsed(args[7])),
        ).failed;
        return { ok: failed.map((rule) => entryName[rule]).join(",") };
      }
      case "cutoffs": {
        const asOf = DateOnly.of(2026, 1, 1);
        const right = args[0] === "put" ? OptionRight.put : OptionRight.call;
        const option = new OpenOption(
          right,
          Number(args[1]),
          asOf.addDays(whole(args[2])),
          whole(args[3]),
          Number(args[4]),
        );
        const status = new Cutoffs({
          profitTakePercent: Number(args[5]),
          rollAtDaysToExpiry: whole(args[6]),
          rollWhenStrikeTested: args[7] === true,
          stopLossMultiple: Number(args[8]),
        }).evaluate(
          option,
          asOf,
          args[10] === null ? null : Number(args[10]),
          args[9] === null ? null : Number(args[9]),
        );
        return {
          ok: status.levels
            .map((level) => {
              const shown = level.level === null ? "null" : String(level.level);
              const hit = level.hit === null ? "null" : String(level.hit);
              return `${cutoffName[level.kind]}:${shown}:${hit}`;
            })
            .join(";"),
        };
      }
      default:
        return { err: true };
    }
  } catch {
    return { err: true };
  }
}

function matches(item: NetResult, actual: { ok: Decimal | boolean | string | null } | { err: true }): boolean {
  if ("err" in actual) return item.err !== undefined;
  if (item.err !== undefined || item.ok === undefined) return false;
  const value = actual.ok;
  if (value instanceof Decimal || value === null) return sameDecimal(value, item.ok);
  if (typeof value === "boolean") return value === item.ok;
  if (item.fn === "validate" || item.fn === "entryCheck") return value === item.ok;
  if (item.fn === "cutoffs" && typeof item.ok === "string") {
    const expected = levelsOf(item.ok);
    const got = levelsOf(value);
    if (expected.length !== got.length) return false;
    return expected.every((level, index) => {
      const other = got[index];
      if (other === undefined || level.kind !== other.kind || level.hit !== other.hit) return false;
      if (level.level === null || other.level === null) return level.level === other.level;
      return Decimal.parse(level.level).equals(Decimal.parse(other.level));
    });
  }
  return false;
}

function numberOrMissing(value: string | undefined, fallback: number | null): number | null | undefined {
  if (value === undefined) return fallback;
  if (value === "undefined") return undefined;
  if (value === "NaN") return Number.NaN;
  if (value === "Infinity") return Number.POSITIVE_INFINITY;
  return Number(value);
}

describe("the .NET rules parity fixture", () => {
  it("should match every generated case numerically", () => {
    const counts = new Map<string, number>();
    const mismatches: string[] = [];
    for (const item of fixture.cases) {
      counts.set(item.fn, (counts.get(item.fn) ?? 0) + 1);
      const actual = run(item);
      if (!matches(item, actual)) {
        if (mismatches.length < 8) {
          const shown = "err" in actual ? "threw" : String(actual.ok);
          const netText =
            item.err ?? (typeof item.ok === "string" || typeof item.ok === "boolean" ? String(item.ok) : "null");
          mismatches.push(`${item.fn} ${JSON.stringify(item.args).slice(0, 120)} node ${shown} net ${netText}`);
        } else if (mismatches.length === 8) {
          mismatches.push("...");
        }
      }
    }
    const matched = fixture.cases.length - mismatches.filter((line) => line !== "...").length;
    expect(mismatches, `${String(matched)} matched before the first mismatches`).toEqual([]);
    expect(counts.get("collateral")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("fitsBudget")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("credit")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("mid")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("spreadPercent")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("annualizedReturn")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("cashSecuredPutAnnualizedReturn")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("coveredCallAnnualizedReturn")).toBeGreaterThanOrEqual(1000);
    expect(counts.get("dec.divide")).toBeGreaterThanOrEqual(250);
    expect(counts.get("validate")).toBeGreaterThanOrEqual(500);
    expect(counts.get("entryCheck")).toBeGreaterThanOrEqual(500);
    expect(counts.get("cutoffs")).toBeGreaterThanOrEqual(1999);
  });

  it("should fail closed on NaN, Infinity and undefined", () => {
    expect(fixture.failClosed.length).toBeGreaterThanOrEqual(12);
    for (const row of fixture.failClosed) {
      if (row.fn === "entryCheck") {
        const failed = new EntryRules().check({
          daysToExpiry: 35,
          delta: numberOrMissing(row.delta, -0.25),
          openInterest: numberOrMissing(row.openInterest, 500),
          bid: numberOrMissing(row.bid, 0.95),
          ask: numberOrMissing(row.ask, 1.05),
        }).failed;
        expect(failed).toEqual(row.failed);
      } else {
        const errors = new RuleSet({
          entry: new EntryRules({
            minDaysToExpiry: row.minDaysToExpiry,
            minDelta: row.minDelta === undefined ? undefined : Number(row.minDelta),
            maxDelta: row.maxDelta === undefined ? undefined : Number(row.maxDelta),
            minOpenInterest: row.minOpenInterest,
            maxSpreadPercent: row.maxSpreadPercent === undefined ? undefined : Number(row.maxSpreadPercent),
          }),
          cutoffs: new Cutoffs({
            profitTakePercent: row.profitTakePercent === undefined ? undefined : Number(row.profitTakePercent),
            stopLossMultiple: row.stopLossMultiple === undefined ? undefined : Number(row.stopLossMultiple),
            rollAtDaysToExpiry:
              row.rollAtDaysToExpiry === undefined
                ? undefined
                : row.rollAtDaysToExpiry === "NaN"
                  ? Number.NaN
                  : row.rollAtDaysToExpiry === "Infinity"
                    ? Number.POSITIVE_INFINITY
                    : Number(row.rollAtDaysToExpiry),
          }),
        }).validate();
        expect(errors).toEqual(row.errors);
      }
    }
  });
});
