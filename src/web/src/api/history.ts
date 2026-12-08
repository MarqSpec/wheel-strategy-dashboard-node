import { z } from "zod";

import { type KeySubmit } from "./apiKey.ts";
import { request } from "./client.ts";

// The History route (INTERFACES.md): the accuracy measures as the API answers them, parsed at the
// boundary. The tab only shows them; every figure arrives with its sample size and thin flag (FR-20).

const Freshness = z.enum(["live", "delayed", "simulated"]);

const LinkedCycle = z.object({
  cycleId: z.number(),
  underlying: z.string(),
  openedAt: z.string(),
  closedAt: z.string(),
  scanCandidateId: z.number(),
  quotedAt: z.string(),
  projectedAnnualizedReturn: z.number(),
  projectedPremiumPerShare: z.number(),
  projectedCollateral: z.number(),
  projectedDte: z.number(),
  realizedAnnualizedReturn: z.number().nullable(),
  profit: z.number(),
  capital: z.number(),
  daysHeld: z.number(),
});
export type LinkedCycle = z.infer<typeof LinkedCycle>;

const DeltaBucket = z.object({
  from: z.number(),
  to: z.number(),
  assigned: z.number(),
  sampleSize: z.number(),
  rate: z.number(),
  thin: z.boolean(),
});

export const PutOutcome = z.enum(["expiredWorthless", "assigned", "cutoffFirst"]);
export type PutOutcome = z.infer<typeof PutOutcome>;

export const CutoffKind = z.enum(["profitTake", "rollAtDaysToExpiry", "strikeTested", "stopLoss"]);
export type CutoffKind = z.infer<typeof CutoffKind>;

const CutoffRate = z.object({
  kind: CutoffKind,
  fired: z.number(),
  sampleSize: z.number(),
  rate: z.number().nullable(),
  thin: z.boolean(),
  medianPriceChange: z.number().nullable(),
  priceChangeSampleSize: z.number(),
  priceChangeThin: z.boolean(),
});
export type CutoffRate = z.infer<typeof CutoffRate>;

export const HistoryView = z.object({
  measuredAt: z.string(),
  ticker: z.string().nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  thinBelow: z.number(),
  freshness: z.array(Freshness),
  tickers: z.array(z.string()),
  projectedVsRealized: z.object({ sampleSize: z.number(), thin: z.boolean(), cycles: z.array(LinkedCycle) }),
  assignment: z.object({
    sampleSize: z.number(),
    thin: z.boolean(),
    withoutDelta: z.number(),
    buckets: z.array(DeltaBucket),
  }),
  picks: z.object({
    candidates: z.number(),
    puts: z.number(),
    notYetFollowed: z.number(),
    unknown: z.number(),
    sampleSize: z.number(),
    thin: z.boolean(),
    outcomes: z.array(z.object({ outcome: PutOutcome, count: z.number(), share: z.number() })),
    firstCutoffs: z.array(z.object({ kind: CutoffKind, count: z.number() })),
  }),
  cutoffs: z.object({
    sampleSize: z.number(),
    thin: z.boolean(),
    followingDays: z.number(),
    cutoffs: z.array(CutoffRate),
  }),
});
export type HistoryView = z.infer<typeof HistoryView>;

/** What to measure: one ticker or all, between two New York dates (`yyyy-MM-dd`, both inclusive); empty means unbounded. */
export interface HistoryQuery {
  ticker: string;
  from: string;
  to: string;
}

/** The measures for `query`. */
export function getHistory(query: HistoryQuery, signal?: AbortSignal, submit?: KeySubmit): Promise<HistoryView> {
  const params = new URLSearchParams();
  for (const name of ["ticker", "from", "to"] as const) {
    if (query[name] !== "") {
      params.set(name, query[name]);
    }
  }
  const search = params.size === 0 ? "" : `?${params.toString()}`;
  return request("GET", `/api/history/${search}`, HistoryView, undefined, signal, submit);
}
