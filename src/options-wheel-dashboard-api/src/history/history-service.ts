import { type SqlBool } from "kysely";

import { DateOnly } from "../market-data/date-only.js";
import { buildCycleView, emptyPrices } from "../positions/cycle-view.js";
import { type CycleStore, type RuleRow, sql } from "../positions/cycle-store.js";
import { marketDate } from "../positions/market-date.js";
import { Cutoffs } from "../rules/rule-set.js";
import { atNewYork } from "../scanner/scan-schedule.js";
import { utcInstant } from "../utc-instant.js";

import {
  assignmentCalibration,
  type AssignmentCalibrationView,
  cutoffHitRate,
  type CutoffHitRateView,
  type LinkedCycleResult,
  picks,
  type PicksView,
  projectedVsRealized,
  type ProjectedVsRealizedView,
  THIN_BELOW,
} from "./accuracy-measures.js";
import {
  type FollowedPut,
  followPut,
  type PathDay,
  PathFreshness,
  pathFreshnessOrder,
  type PutFollowUpResult,
} from "./put-follow-up.js";

// reference: REQUIREMENTS.md UC-3, FR-10, FR-12, FR-20;
// Ported from wheel `HistoryService`.

/** What to measure: one ticker or all, over New York dates, both inclusive; null for no bound. */
export interface HistoryQuery {
  readonly ticker: string | null;
  readonly from: DateOnly | null;
  readonly to: DateOnly | null;
}

/** The accuracy measures for one query, in the shape the History route answers. */
export interface HistoryView {
  readonly measuredAt: string;
  readonly ticker: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly thinBelow: number;
  readonly freshness: readonly PathFreshness[];
  readonly tickers: readonly string[];
  readonly projectedVsRealized: ProjectedVsRealizedView;
  readonly assignment: AssignmentCalibrationView;
  readonly picks: PicksView;
  readonly cutoffs: CutoffHitRateView;
}

/** The trading days the price change after a cutoff is measured over by default. */
export const DEFAULT_FOLLOWING_DAYS = 10;

/** A path's day as the `PutPath.DaysJson` column stores it: the wheel's camelCase `PathDay`. */
interface PathDayJson {
  readonly date: string;
  readonly close: number;
  readonly optionClose: number | null;
}

/** The path a `PutPath.DaysJson` column holds. */
export function readDays(json: unknown): PathDay[] {
  const rows = (typeof json === "string" ? JSON.parse(json) : json) as PathDayJson[] | null;
  return (rows ?? []).map((row) => ({
    date: DateOnly.parse(row.date),
    close: row.close,
    optionClose: row.optionClose,
  }));
}

/** The `PutPath.DaysJson` column for a path. */
export function writeDays(days: readonly PathDay[]): string {
  return JSON.stringify(
    days.map((day) => ({ date: day.date.toString(), close: day.close, optionClose: day.optionClose })),
  );
}

/** `DataFreshness` as stored (`Live`, `Delayed`, `Simulated`) to the route's camelCase. */
export function pathFreshness(stored: string): PathFreshness {
  const value = stored.toLowerCase();
  return value === PathFreshness.live || value === PathFreshness.delayed ? value : PathFreshness.simulated;
}

/** The key one put is known by: underlying, expiry and strike. */
export function putKey(underlying: string, expiry: string, strike: number | string): string {
  return `${underlying}|${expiry}|${String(Number(strike))}`;
}

/**
 * Reads what the measures need from the store and computes them. A put is counted once however many scans showed
 * it, as the first scan of all showed it: its delta, premium and rule set then; a date range keeps the puts whose
 * first scan falls in it. It reads no market data: each put's path is read once it has expired, by the put-path
 * reader. Nothing here places an order (D-8).
 */
export class HistoryService {
  constructor(
    private readonly store: CycleStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async measure(query: HistoryQuery, followingDays: number): Promise<HistoryView> {
    const now = this.now();
    const today = marketDate(now);
    const since = query.from === null ? null : atNewYork(query.from, 0);
    const before = query.to === null ? null : atNewYork(query.to.addDays(1), 0);

    const cycles = await this.linkedCycles(query.ticker, since, before, today);
    const { candidates, puts } = await this.puts(query, since, before);
    const paths = await this.paths(puts);

    const followed: { put: FollowedPut; result: PutFollowUpResult }[] = [];
    for (const put of puts) {
      const path = paths.get(putKey(put.underlying, put.expiry.toString(), put.strike));
      if (path !== undefined) {
        const withPath: FollowedPut = { ...put, days: path.days, freshness: path.freshness };
        followed.push({ put: withPath, result: followPut(withPath, followingDays) });
      }
    }

    const results = followed.map((item) => item.result);
    const freshness = pathFreshnessOrder.filter((value) =>
      followed.some((item) => item.put.days.length > 0 && item.put.freshness === value),
    );
    return {
      measuredAt: utcInstant(now),
      ticker: query.ticker,
      from: query.from?.toString() ?? null,
      to: query.to?.toString() ?? null,
      thinBelow: THIN_BELOW,
      freshness,
      tickers: await this.tickers(),
      projectedVsRealized: projectedVsRealized(cycles),
      assignment: assignmentCalibration(followed),
      picks: picks(candidates, puts.length, results),
      cutoffs: cutoffHitRate(results, followingDays),
    };
  }

  private async linkedCycles(
    ticker: string | null,
    since: Date | null,
    before: Date | null,
    today: DateOnly,
  ): Promise<LinkedCycleResult[]> {
    const byTicker = ticker === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`w."Underlying" = ${ticker}`;
    const fromBound = since === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`w."ClosedAt" >= ${since}`;
    const toBound = before === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`w."ClosedAt" < ${before}`;
    const rows = await sql<{
      Id: string;
      ScanCandidateId: string;
      QuotedAt: Date;
      ProjectedAnnualizedReturn: string;
      PremiumPerShare: string;
      Collateral: string;
      Dte: number;
    }>`
      SELECT w."Id", w."ScanCandidateId", c."QuotedAt", c."ProjectedAnnualizedReturn", c."PremiumPerShare",
             c."Collateral", c."Dte"
      FROM "WheelCycle" w JOIN "ScanCandidate" c ON c."Id" = w."ScanCandidateId"
      WHERE w."ClosedAt" IS NOT NULL AND w."VoidedAt" IS NULL AND ${byTicker} AND ${fromBound} AND ${toBound}
      ORDER BY w."Id"
    `.execute(this.store.db);

    const results: LinkedCycleResult[] = [];
    for (const row of rows.rows) {
      const cycle = await this.store.load(row.Id);
      if (cycle === null || cycle.closedAt === null) {
        continue;
      }
      const realized = buildCycleView(cycle, emptyPrices, today)["realized"] as {
        profit: number;
        capital: number;
        annualizedReturn: number | null;
        daysHeld: number;
      } | null;
      if (realized === null) {
        continue;
      }
      results.push({
        cycleId: Number(cycle.id),
        underlying: cycle.underlying,
        openedAt: utcInstant(cycle.openedAt),
        closedAt: utcInstant(cycle.closedAt),
        scanCandidateId: Number(row.ScanCandidateId),
        quotedAt: utcInstant(row.QuotedAt),
        projectedAnnualizedReturn: Number(row.ProjectedAnnualizedReturn),
        projectedPremiumPerShare: Number(row.PremiumPerShare),
        projectedCollateral: Number(row.Collateral),
        projectedDte: row.Dte,
        realizedAnnualizedReturn: realized.annualizedReturn,
        profit: realized.profit,
        capital: realized.capital,
        daysHeld: realized.daysHeld,
      });
    }
    return results;
  }

  // The candidates in range, and the distinct puts whose first scan of all is in range, each as that scan showed it
  // (no path yet). The first scan is chosen before the range is applied, so a put is followed the same way whatever
  // dates are asked for.
  private async puts(
    query: HistoryQuery,
    since: Date | null,
    before: Date | null,
  ): Promise<{ candidates: number; puts: FollowedPut[] }> {
    const byTicker = query.ticker === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`c."Underlying" = ${query.ticker}`;
    // A put first shown on or after `from` cannot expire before it, so older contracts need not be read.
    const expiryBound =
      query.from === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`c."Expiry" >= ${query.from.toString()}::date`;
    const quotedBound = before === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`c."QuotedAt" < ${before}`;
    const rows = await sql<{
      Id: string;
      Underlying: string;
      Strike: string;
      Expiry: string;
      QuotedAt: Date;
      Delta: string | null;
      PremiumPerShare: string;
      SavedRuleSetId: string;
    }>`
      SELECT c."Id", c."Underlying", c."Strike", c."Expiry"::text AS "Expiry", c."QuotedAt", c."Delta",
             c."PremiumPerShare", r."SavedRuleSetId"
      FROM "ScanCandidate" c JOIN "ScanRun" r ON r."Id" = c."ScanRunId"
      WHERE ${byTicker} AND ${expiryBound} AND ${quotedBound}
    `.execute(this.store.db);

    const inRange = (quotedAt: Date): boolean => since === null || quotedAt.getTime() >= since.getTime();
    const firsts = new Map<string, (typeof rows.rows)[number]>();
    for (const row of rows.rows) {
      const key = putKey(row.Underlying, row.Expiry, row.Strike);
      const held = firsts.get(key);
      const earlier =
        held === undefined ||
        row.QuotedAt.getTime() < held.QuotedAt.getTime() ||
        (row.QuotedAt.getTime() === held.QuotedAt.getTime() && BigInt(row.Id) < BigInt(held.Id));
      if (earlier) {
        firsts.set(key, row);
      }
    }
    const shown = [...firsts.values()].filter((row) => inRange(row.QuotedAt));

    const cutoffs = new Map<string, Cutoffs>();
    for (const id of new Set(shown.map((row) => row.SavedRuleSetId))) {
      const rule = await this.store.ruleById(id);
      if (rule !== null) {
        cutoffs.set(id, cutoffsOf(rule));
      }
    }

    const puts = shown.map((row) => ({
      underlying: row.Underlying,
      strike: Number(row.Strike),
      expiry: DateOnly.parse(row.Expiry),
      enteredOn: marketDate(row.QuotedAt),
      deltaAtEntry: row.Delta === null ? null : Number(row.Delta),
      premiumPerShare: Number(row.PremiumPerShare),
      cutoffs: cutoffs.get(row.SavedRuleSetId) ?? new Cutoffs(),
      days: [],
      freshness: PathFreshness.simulated,
    }));
    return { candidates: rows.rows.filter((row) => inRange(row.QuotedAt)).length, puts };
  }

  private async paths(
    puts: readonly FollowedPut[],
  ): Promise<Map<string, { days: PathDay[]; freshness: PathFreshness }>> {
    const found = new Map<string, { days: PathDay[]; freshness: PathFreshness }>();
    if (puts.length === 0) {
      return found;
    }
    const underlyings = [...new Set(puts.map((put) => put.underlying))];
    const earliest = puts
      .map((put) => put.expiry)
      .reduce((low, expiry) => (expiry.dayNumber < low.dayNumber ? expiry : low));
    const rows = await sql<{
      Underlying: string;
      Expiry: string;
      Strike: string;
      DaysJson: unknown;
      Freshness: string;
    }>`
      SELECT "Underlying", "Expiry"::text AS "Expiry", "Strike", "DaysJson", "Freshness" FROM "PutPath"
      WHERE "Underlying" = ANY(${underlyings}::text[]) AND "Expiry" >= ${earliest.toString()}::date
    `.execute(this.store.db);
    for (const row of rows.rows) {
      found.set(putKey(row.Underlying, row.Expiry, row.Strike), {
        days: readDays(row.DaysJson),
        freshness: pathFreshness(row.Freshness),
      });
    }
    return found;
  }

  private async tickers(): Promise<string[]> {
    const rows = await sql<{ Underlying: string }>`
      SELECT "Underlying" FROM "ScanCandidate"
      UNION
      SELECT "Underlying" FROM "WheelCycle"
      WHERE "ScanCandidateId" IS NOT NULL AND "ClosedAt" IS NOT NULL AND "VoidedAt" IS NULL
    `.execute(this.store.db);
    // Ordinal order, as the wheel sorts them.
    return rows.rows.map((row) => row.Underlying).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }
}

/** A saved rule set's cutoffs, as the scan that showed a put chose it under them. */
export function cutoffsOf(rule: RuleRow): Cutoffs {
  return new Cutoffs({
    profitTakePercent: Number(rule.profitTakePercent),
    rollAtDaysToExpiry: rule.rollAtDaysToExpiry,
    rollWhenStrikeTested: rule.rollWhenStrikeTested,
    stopLossMultiple: Number(rule.stopLossMultiple),
  });
}
