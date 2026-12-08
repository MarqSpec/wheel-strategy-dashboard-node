import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";
import { bestPut, PutQuote } from "./put-selection.js";

interface QuoteRow {
  readonly symbol: string;
  readonly strike: string;
  readonly expiry: string;
  readonly bid: string | null;
  readonly ask: string | null;
  readonly delta: string | null;
  readonly openInterest: string | null;
  readonly volume: string | null;
  readonly quotedAt: string | null;
}

interface RulesRow {
  readonly default?: boolean;
  readonly minDaysToExpiry?: number;
  readonly maxDaysToExpiry?: number;
  readonly minDelta?: string;
  readonly maxDelta?: string;
  readonly minOpenInterest?: number;
  readonly maxSpreadPercent?: string;
}

interface Row {
  readonly id: string;
  readonly asOf: string;
  readonly cash: string;
  readonly rules: RulesRow | null;
  readonly puts: QuoteRow[] | null;
  readonly error: string | null;
  readonly symbol: string | null;
  readonly daysToExpiry: number | null;
  readonly premiumPerShare: string | null;
  readonly spreadPercent: string | null;
  readonly collateral: string | null;
  readonly projectedAnnualizedReturn: string | null;
  readonly openInterest: string | null;
}

const rows = JSON.parse(readFileSync(new URL("./put-selection.golden.json", import.meta.url), "utf8")) as Row[];

function rulesOf(rules: RulesRow | null): EntryRules | null {
  if (rules === null) {
    return null;
  }
  if (rules.default === true) {
    return new EntryRules();
  }
  return new EntryRules({
    minDaysToExpiry: rules.minDaysToExpiry,
    maxDaysToExpiry: rules.maxDaysToExpiry,
    minDelta: rules.minDelta === undefined ? undefined : Number(rules.minDelta),
    maxDelta: rules.maxDelta === undefined ? undefined : Number(rules.maxDelta),
    minOpenInterest: rules.minOpenInterest,
    maxSpreadPercent: rules.maxSpreadPercent === undefined ? undefined : Number(rules.maxSpreadPercent),
  });
}

function same(left: Decimal, text: string): boolean {
  return left.equals(Decimal.parse(text));
}

describe("the .NET PutSelection fixture", () => {
  it("should match PutSelection.Best on every generated chain", () => {
    const mismatches: string[] = [];
    for (const row of rows) {
      const quotes =
        row.puts === null
          ? null
          : row.puts.map(
              (quote) =>
                new PutQuote({
                  symbol: quote.symbol,
                  strike: quote.strike,
                  expiry: DateOnly.parse(quote.expiry),
                  bid: quote.bid,
                  ask: quote.ask,
                  delta: quote.delta,
                  openInterest: quote.openInterest,
                  volume: quote.volume,
                  quotedAt: quote.quotedAt ?? "",
                }),
            );
      try {
        const choice = bestPut(quotes, DateOnly.parse(row.asOf), row.cash, rulesOf(row.rules));
        if (row.error !== null) {
          mismatches.push(`${row.id} node accepted, wheel error ${row.error}`);
          continue;
        }
        if (choice === null) {
          if (row.symbol !== null) {
            mismatches.push(`${row.id} node refused, wheel chose ${row.symbol}`);
          }
          continue;
        }
        if (row.symbol === null) {
          mismatches.push(`${row.id} node chose ${choice.put.symbol}, wheel refused`);
          continue;
        }
        const problems: string[] = [];
        if (choice.put.symbol !== row.symbol) problems.push(`symbol ${choice.put.symbol} != ${row.symbol}`);
        if (choice.daysToExpiry !== row.daysToExpiry) problems.push(`dte ${String(choice.daysToExpiry)}`);
        if (row.premiumPerShare !== null && !same(choice.premiumPerShare, row.premiumPerShare)) {
          problems.push(`premium ${choice.premiumPerShare.toString()} != ${row.premiumPerShare}`);
        }
        if (row.spreadPercent !== null && !same(choice.spreadPercent, row.spreadPercent)) {
          problems.push(`spread ${choice.spreadPercent.toString()} != ${row.spreadPercent}`);
        }
        if (row.collateral !== null && !same(choice.collateral, row.collateral)) {
          problems.push(`collateral ${choice.collateral.toString()} != ${row.collateral}`);
        }
        if (
          row.projectedAnnualizedReturn !== null &&
          !same(choice.projectedAnnualizedReturn, row.projectedAnnualizedReturn)
        ) {
          problems.push(`rate ${choice.projectedAnnualizedReturn.toString()} != ${row.projectedAnnualizedReturn}`);
        }
        const interest = choice.put.openInterest === null ? null : choice.put.openInterest.toString();
        if (interest !== row.openInterest) problems.push(`oi ${String(interest)} != ${String(row.openInterest)}`);
        if (problems.length > 0) {
          mismatches.push(`${row.id} ${problems.join("; ")}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (row.error === null || !message.includes(row.error)) {
          mismatches.push(`${row.id} threw ${message}, wheel ${String(row.error)}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});
