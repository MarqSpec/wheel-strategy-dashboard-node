import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { type OpenOption } from "../rules/rule-set.js";
import { CycleLeg } from "./cycle-leg.js";
import { CycleSummary, openingCapital, realizedOutcome } from "./cycle-summary.js";

interface LegArg {
  readonly kind: string;
  readonly strike?: string;
  readonly expiry?: string;
  readonly contracts?: number;
  readonly premium?: string;
  readonly fees?: string;
  readonly buyBack?: string;
  readonly sale?: string;
}

interface OkResult {
  readonly ok: true;
  readonly netPremium: string;
  readonly sharesHeld: number;
  readonly sharesAssigned: number;
  readonly costBasis: string | null;
  readonly breakeven: string | null;
  readonly isClosed: boolean;
  readonly realized: string | null;
  readonly return: string | null;
  readonly annualized: string | null;
  readonly openOption: OpenFixture | null;
}

interface OpenFixture {
  readonly right: string;
  readonly strike: string;
  readonly expiry: string;
  readonly contracts: number;
  readonly premiumPerShare: string;
}

interface NoResult {
  readonly ok: false;
  readonly error: string;
}

interface FixtureCase {
  readonly fn: string;
  readonly args: [LegArg[], number];
  readonly ok?: boolean;
  readonly error?: string;
  readonly netPremium?: string;
  readonly sharesHeld?: number;
  readonly sharesAssigned?: number;
  readonly costBasis?: string | null;
  readonly breakeven?: string | null;
  readonly isClosed?: boolean;
  readonly realized?: string | null;
  readonly return?: string | null;
  readonly annualized?: string | null;
  readonly openOption?: OpenFixture | null;
}

const fixture = JSON.parse(readFileSync(new URL("./parity.golden.json", import.meta.url), "utf8")) as {
  cases: FixtureCase[];
};

function num(text: string | undefined): number {
  return text === undefined ? 0 : Number(text);
}

function leg(arg: LegArg): CycleLeg {
  const fees = num(arg.fees);
  const expiry = arg.expiry === undefined ? DateOnly.of(2026, 1, 1) : DateOnly.parse(arg.expiry);
  switch (arg.kind) {
    case "sellCashSecuredPut":
      return CycleLeg.sellCashSecuredPut(num(arg.strike), expiry, arg.contracts ?? 0, num(arg.premium), fees);
    case "sellCoveredCall":
      return CycleLeg.sellCoveredCall(num(arg.strike), expiry, arg.contracts ?? 0, num(arg.premium), fees);
    case "buyToClose":
      return CycleLeg.buyToClose(arg.contracts ?? 0, num(arg.buyBack), fees);
    case "roll":
      return CycleLeg.roll(arg.contracts ?? 0, num(arg.buyBack), num(arg.strike), expiry, num(arg.premium), fees);
    case "expire":
      return CycleLeg.expire();
    case "assignment":
      return CycleLeg.assignment(fees);
    case "calledAway":
      return CycleLeg.calledAway(fees);
    case "sharesSold":
      return CycleLeg.sharesSold(num(arg.sale), fees);
    default:
      throw new Error(arg.kind);
  }
}

function sameOption(actual: OpenOption | null, expected: OpenFixture | null | undefined): boolean {
  if (actual === null || expected === null || expected === undefined) {
    return actual === null && (expected === null || expected === undefined);
  }
  return (
    actual.right === expected.right &&
    actual.expiry.toString() === expected.expiry &&
    actual.contracts === expected.contracts &&
    Decimal.from(actual.strike).equals(Decimal.parse(expected.strike)) &&
    Decimal.from(actual.premiumPerShare).equals(Decimal.parse(expected.premiumPerShare))
  );
}

function same(actual: Decimal | null, expected: string | null | undefined): boolean {
  if (actual === null || expected === null || expected === undefined) {
    return actual === null && (expected === null || expected === undefined);
  }
  return actual.equals(Decimal.parse(expected));
}

describe("the .NET ledger parity fixture", () => {
  it("should match every generated summary", () => {
    const mismatches: string[] = [];
    let closed = 0;
    let refused = 0;
    let openPuts = 0;
    let openCalls = 0;
    let openRolls = 0;
    for (const item of fixture.cases) {
      const legs = item.args[0].map(leg);
      const days = item.args[1];
      const result = CycleSummary.tryOf(legs);
      if (item.ok === false) {
        refused += 1;
        if (result.ok || result.error !== item.error) {
          mismatches.push(`refuse ${item.error ?? ""} got ${result.ok ? "summary" : result.error}`);
        }
        continue;
      }
      if (!result.ok) {
        mismatches.push(`expected summary, got ${result.error}`);
        continue;
      }
      const summary = result.summary;
      const expected = item as OkResult | NoResult;
      if (!("netPremium" in expected)) {
        mismatches.push("missing net premium");
        continue;
      }
      if (
        !same(summary.netPremium, expected.netPremium) ||
        summary.sharesHeld !== expected.sharesHeld ||
        summary.sharesAssigned !== expected.sharesAssigned ||
        !same(summary.costBasis, expected.costBasis) ||
        !same(summary.breakeven, expected.breakeven) ||
        summary.isClosed !== expected.isClosed ||
        !same(summary.realizedProfit, expected.realized) ||
        !("openOption" in expected) ||
        !sameOption(summary.openOption, expected.openOption)
      ) {
        mismatches.push(`money ${expected.netPremium} held ${String(summary.sharesHeld)}`);
        continue;
      }
      if (expected.openOption !== null) {
        if (expected.openOption.right === "put") {
          openPuts += 1;
        }
        if (expected.openOption.right === "call") {
          openCalls += 1;
        }
        if (item.args[0].some((leg) => leg.kind === "roll")) {
          openRolls += 1;
        }
      }
      if (summary.realizedProfit !== null && legs[0] !== undefined) {
        closed += 1;
        const outcome = realizedOutcome(summary, openingCapital(legs[0]), days);
        if (!same(outcome.return, expected.return) || !same(outcome.annualized, expected.annualized)) {
          mismatches.push(`return ${outcome.return.toString()} vs ${expected.return ?? "null"}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(700);
    expect(closed).toBeGreaterThan(200);
    expect(refused).toBeGreaterThanOrEqual(11);
    expect(openPuts).toBeGreaterThanOrEqual(2);
    expect(openCalls).toBeGreaterThanOrEqual(1);
    expect(openRolls).toBeGreaterThanOrEqual(2);
  });
});
