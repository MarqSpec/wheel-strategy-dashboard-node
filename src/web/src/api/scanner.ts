import { z } from "zod";

import { type KeySubmit } from "./apiKey.ts";
import { request } from "./client.ts";

// The Scanner routes (INTERFACES.md): the shapes the API answers, parsed at the boundary, and the
// ScanFilter document the tab sends (D-7). Nothing here places an order (D-8).

const Freshness = z.enum(["live", "delayed", "simulated"]);
export type Freshness = z.infer<typeof Freshness>;

const EntryRules = z.object({
  minDaysToExpiry: z.number(),
  maxDaysToExpiry: z.number(),
  minDelta: z.number(),
  maxDelta: z.number(),
  minOpenInterest: z.number(),
  maxSpreadPercent: z.number(),
});
export type EntryRules = z.infer<typeof EntryRules>;

/** The entry rules a filter may override, each by the name the API reads (`entry.minDelta`). */
export const ENTRY_RULES = [
  "minDaysToExpiry",
  "maxDaysToExpiry",
  "minDelta",
  "maxDelta",
  "minOpenInterest",
  "maxSpreadPercent",
] as const satisfies readonly (keyof EntryRules)[];

// Each bound is the API schema's (`scan-filter.v1.schema.json`); `scanner.test.ts` holds this copy to that file.
const delta = z.number().gt(0).max(1);
const EntryOverrides = z.strictObject({
  minDaysToExpiry: z.int().min(0).nullish(),
  maxDaysToExpiry: z.int().min(0).nullish(),
  minDelta: delta.nullish(),
  maxDelta: delta.nullish(),
  minOpenInterest: z.int().min(0).nullish(),
  maxSpreadPercent: z.number().min(0).nullish(),
});

/**
 * The ScanFilter v1 document (D-7), with the API schema's bounds, so a document this refuses is one the API refuses
 * too: the API's schema is `GET /api/scanner/filter-schema`.
 */
export const ScanFilter = z.strictObject({
  version: z.literal(1),
  cash: z.number().gt(0),
  minSharePrice: z.number().min(0).nullish(),
  maxSharePrice: z.number().gt(0).nullish(),
  ruleSetId: z.int().min(1).nullish(),
  entry: EntryOverrides.nullish(),
});
export type ScanFilter = z.infer<typeof ScanFilter>;

const ScanCandidate = z.object({
  id: z.number(),
  /** The scan that read it: in a list merged across scans, the newest one that read the ticker (FR-4). */
  runId: z.number(),
  underlying: z.string(),
  underlyingPrice: z.number(),
  strike: z.number(),
  expiry: z.string(),
  dte: z.number(),
  delta: z.number().nullable(),
  premiumPerShare: z.number(),
  collateral: z.number(),
  projectedAnnualizedReturn: z.number(),
  openInterest: z.number().nullable(),
  spreadPercent: z.number(),
  freshness: Freshness,
  quotedAt: z.string(),
  closes: z.array(z.object({ date: z.string(), close: z.number() })),
  liquidity: z.array(
    z.object({
      date: z.string(),
      volume: z.number().nullable(),
      openInterest: z.number().nullable(),
      spreadPercent: z.number().nullable(),
    }),
  ),
});
export type ScanCandidate = z.infer<typeof ScanCandidate>;

/** One scan's part of a list merged across the scans that resumed one another (FR-4). */
export const ScanSlice = z.object({
  runId: z.number(),
  startedAt: z.string(),
  status: z.enum(["running", "complete", "partial", "cancelled", "failed"]),
  /** Where it began; null at the top of the A to Z list. */
  startTicker: z.string().nullable(),
  /** The ticker it had not read when it stopped; null when it went through its whole list. */
  nextTicker: z.string().nullable(),
  tickersRead: z.number(),
});
export type ScanSlice = z.infer<typeof ScanSlice>;

export const ScanRun = z.object({
  id: z.number(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  status: z.enum(["running", "complete", "partial", "cancelled", "failed"]),
  trigger: z.enum(["scheduled", "onDemand"]),
  filter: ScanFilter,
  ruleSetId: z.number(),
  ruleSetName: z.string(),
  entryRules: EntryRules,
  universeSize: z.number(),
  tickersRead: z.number(),
  stopReason: z.string().nullable(),
  /** The ticker the scan began at when it resumed one cut short; null when it began at the top. */
  startTicker: z.string().nullable(),
  /**
   * The least live data read, share quotes and option chains alike, and the oldest time read at it, across every scan
   * in `slices`; null before a quote was read (FR-17).
   */
  freshness: Freshness.nullable(),
  quotedAt: z.string().nullable(),
  /** The scans its list is made of, newest first; one entry when it was read on its own (FR-4). */
  slices: z.array(ScanSlice),
  candidates: z.array(ScanCandidate),
});
export type ScanRun = z.infer<typeof ScanRun>;

const ScanSchedule = z.object({
  enabled: z.boolean(),
  intervalMinutes: z.number(),
  nextRunAt: z.string().nullable(),
  running: z.boolean(),
});
export type ScanSchedule = z.infer<typeof ScanSchedule>;

const RuleSets = z.array(z.object({ id: z.number(), name: z.string(), rules: z.object({ entry: EntryRules }) }));
export type RuleSetChoice = z.infer<typeof RuleSets>[number];

/** The newest scan that has ended; the API answers 404 before the first one. */
export function latestScan(signal?: AbortSignal, submit?: KeySubmit): Promise<ScanRun> {
  return request("GET", "/api/scanner/runs/latest", ScanRun, undefined, signal, submit);
}

/** One scan, running or not. */
export function getScan(runId: number, signal?: AbortSignal): Promise<ScanRun> {
  return request("GET", `/api/scanner/runs/${runId}`, ScanRun, undefined, signal);
}

/** Starts a scan with the filter; the answer is the run, still running. A scan already running is a Conflict. */
export function startScan(filter: ScanFilter): Promise<ScanRun> {
  return request("POST", "/api/scanner/runs", ScanRun, filter);
}

/** Whether the scheduled scan is on, when it runs next and whether a scan is running now. */
export function scanSchedule(signal?: AbortSignal): Promise<ScanSchedule> {
  return request("GET", "/api/scanner/schedule", ScanSchedule, undefined, signal);
}

/** The saved rule sets; the route needs `positions:read`. */
export function listRuleSets(signal?: AbortSignal): Promise<RuleSetChoice[]> {
  return request("GET", "/api/rules/", RuleSets, undefined, signal);
}
