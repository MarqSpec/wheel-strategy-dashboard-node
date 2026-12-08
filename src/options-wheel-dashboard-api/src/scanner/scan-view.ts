import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";
import { type RuleRow } from "../positions/cycle-store.js";
import { compareOrdinal, sliceRead } from "./scan-order.js";
import { parseScanFilter, type ScanFilter } from "./scan-filter.js";
import { DataFreshness, type LoadedScanRun, type ScanRunRow } from "./scan-store.js";
import { utcInstant, utcInstantOrNull } from "../utc-instant.js";

// reference: REQUIREMENTS.md FR-3, FR-4, FR-7, FR-17;

/** The run as the Scanner reads it: the .NET version's `ScanRunView`, camelCase, every null written. */
export type ScanRunJson = Record<string, unknown>;

const freshnessOrder: readonly DataFreshness[] = [DataFreshness.live, DataFreshness.delayed, DataFreshness.simulated];

/** The stored entry rules of a saved rule set. */
export function entryRulesOf(rule: RuleRow): EntryRules {
  return new EntryRules({
    minDaysToExpiry: rule.minDaysToExpiry,
    maxDaysToExpiry: rule.maxDaysToExpiry,
    minDelta: Number(rule.minDelta),
    maxDelta: Number(rule.maxDelta),
    minOpenInterest: rule.minOpenInterest,
    maxSpreadPercent: Number(rule.maxSpreadPercent),
  });
}

/** A stored run's filter. A run is only stored with a document that parsed, so one that no longer does is a bug. */
export function storedFilter(run: ScanRunRow): ScanFilter {
  const filter = parseScanFilter(run.filterJson).filter;
  if (filter === null) {
    throw new Error("A stored run's filter no longer reads as a ScanFilter document.");
  }
  return filter;
}

/**
 * The less live of `worst` and data read at `freshness` as of `at`; between two equally live, the older time
 * (FR-17: a badge says how old the oldest data behind the value is). The .NET version's `ScanService.Worse`.
 */
export function worse(
  worst: { freshness: DataFreshness | null; quotedAt: Date | null },
  freshness: DataFreshness,
  at: Date,
): { freshness: DataFreshness | null; quotedAt: Date | null } {
  const seen = worst.freshness;
  const seenAt = worst.quotedAt;
  if (seen !== null && seenAt !== null) {
    const rank = freshnessOrder.indexOf(seen) - freshnessOrder.indexOf(freshness);
    if (rank > 0 || (rank === 0 && seenAt.getTime() <= at.getTime())) {
      return worst;
    }
  }
  return { freshness, quotedAt: at };
}

/**
 * The view of `newest`, its list made from `runs` (newest first, `newest` among them): each ticker from the
 * newest run that read it, highest projected annualized return first.
 */
export function scanRunJson(newest: LoadedScanRun, runs: readonly LoadedScanRun[]): ScanRunJson {
  const run = newest.run;
  const filter = storedFilter(run);
  const stored = entryRulesOf(newest.ruleSet);
  const rules = filter.entry?.applyTo(stored) ?? stored;
  const seen = new Set<string>();
  const candidates = runs
    .flatMap((slice, index) =>
      slice.candidates.filter(
        (candidate) =>
          !runs
            .slice(0, index)
            .some((newer) => sliceRead(newer.run.startTicker, newer.run.nextTicker, candidate.underlying)),
      ),
    )
    .filter((candidate) => {
      if (seen.has(candidate.underlying)) {
        return false;
      }
      seen.add(candidate.underlying);
      return true;
    })
    .sort((left, right) => {
      const a = Decimal.parse(left.projectedAnnualizedReturn);
      const b = Decimal.parse(right.projectedAnnualizedReturn);
      const byReturn = b.lessThan(a) ? -1 : a.lessThan(b) ? 1 : 0;
      return byReturn !== 0 ? byReturn : compareOrdinal(left.underlying, right.underlying);
    });
  let least: { freshness: DataFreshness | null; quotedAt: Date | null } = { freshness: null, quotedAt: null };
  for (const slice of runs) {
    if (slice.run.freshness !== null && slice.run.quotedAt !== null) {
      least = worse(least, slice.run.freshness, slice.run.quotedAt);
    }
  }
  return {
    id: Number(run.id),
    startedAt: utcInstant(run.startedAt),
    completedAt: utcInstantOrNull(run.completedAt),
    status: camel(run.status),
    trigger: camel(run.trigger),
    filter: filterJson(filter),
    ruleSetId: Number(newest.ruleSet.id),
    ruleSetName: newest.ruleSet.name,
    entryRules: entryRulesJson(rules),
    universeSize: run.universeSize,
    tickersRead: run.tickersRead,
    stopReason: run.stopReason,
    startTicker: run.startTicker,
    freshness: least.freshness === null ? null : camel(least.freshness),
    quotedAt: utcInstantOrNull(least.quotedAt),
    slices: runs.map(({ run: slice }) => ({
      runId: Number(slice.id),
      startedAt: utcInstant(slice.startedAt),
      status: camel(slice.status),
      startTicker: slice.startTicker,
      nextTicker: slice.nextTicker,
      tickersRead: slice.tickersRead,
    })),
    candidates: candidates.map((candidate) => ({
      id: Number(candidate.id),
      runId: Number(candidate.scanRunId),
      underlying: candidate.underlying,
      underlyingPrice: Number(candidate.underlyingPrice),
      strike: Number(candidate.strike),
      expiry: candidate.expiry,
      dte: candidate.dte,
      delta: candidate.delta === null ? null : Number(candidate.delta),
      premiumPerShare: Number(candidate.premiumPerShare),
      collateral: Number(candidate.collateral),
      projectedAnnualizedReturn: Number(candidate.projectedAnnualizedReturn),
      openInterest: candidate.openInterest,
      spreadPercent: Number(candidate.spreadPercent),
      freshness: camel(candidate.freshness),
      quotedAt: utcInstant(candidate.quotedAt),
      closes: readCloses(candidate.closesJson),
      liquidity: readLiquidity(candidate.liquidityJson),
    })),
  };
}

/** The enum name as `JsonStringEnumConverter(JsonNamingPolicy.CamelCase)` writes it: `OnDemand` is `onDemand`. */
export function camel(name: string): string {
  return name.length === 0 ? name : `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

function filterJson(filter: ScanFilter): Record<string, unknown> {
  const entry = filter.entry;
  return {
    version: filter.version,
    cash: filter.cash.toNumber(),
    minSharePrice: filter.minSharePrice?.toNumber() ?? null,
    maxSharePrice: filter.maxSharePrice?.toNumber() ?? null,
    ruleSetId: filter.ruleSetId === null ? null : Number(filter.ruleSetId),
    entry:
      entry === null
        ? null
        : {
            minDaysToExpiry: entry.minDaysToExpiry,
            maxDaysToExpiry: entry.maxDaysToExpiry,
            minDelta: entry.minDelta?.toNumber() ?? null,
            maxDelta: entry.maxDelta?.toNumber() ?? null,
            minOpenInterest: entry.minOpenInterest,
            maxSpreadPercent: entry.maxSpreadPercent?.toNumber() ?? null,
          },
  };
}

function entryRulesJson(rules: EntryRules): Record<string, unknown> {
  return {
    minDaysToExpiry: rules.minDaysToExpiry,
    maxDaysToExpiry: rules.maxDaysToExpiry,
    minDelta: rules.minDelta,
    maxDelta: rules.maxDelta,
    minOpenInterest: rules.minOpenInterest,
    maxSpreadPercent: rules.maxSpreadPercent,
  };
}

function field(point: unknown, name: string): unknown {
  return point !== null && typeof point === "object" ? (point as Record<string, unknown>)[name] : undefined;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function points(json: string): unknown[] {
  const parsed = JSON.parse(json) as unknown;
  return Array.isArray(parsed) ? parsed : [];
}

/** The closes series as `ScanSeries.Closes` reads it back: oldest first, `{ date, close }`. */
export function readCloses(json: string): { date: unknown; close: unknown }[] {
  return points(json).map((point) => ({ date: field(point, "date"), close: field(point, "close") }));
}

/** The liquidity series as `ScanSeries.Liquidity` reads it back; a value not known for a day is null (FR-17). */
export function readLiquidity(
  json: string,
): { date: unknown; volume: number | null; openInterest: number | null; spreadPercent: number | null }[] {
  return points(json).map((point) => ({
    date: field(point, "date"),
    volume: nullableNumber(field(point, "volume")),
    openInterest: nullableNumber(field(point, "openInterest")),
    spreadPercent: nullableNumber(field(point, "spreadPercent")),
  }));
}
