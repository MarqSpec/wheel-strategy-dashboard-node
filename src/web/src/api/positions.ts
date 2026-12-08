import { z } from "zod";

import { type KeySubmit } from "./apiKey.ts";
import { request } from "./client.ts";

// The Positions routes (INTERFACES.md D.1): the shapes the API answers, parsed at the boundary.

export const LEG_KINDS = [
  "sellCashSecuredPut",
  "buyToClose",
  "roll",
  "expire",
  "assignment",
  "sellCoveredCall",
  "calledAway",
  "sharesSold",
] as const;

export type LegKind = (typeof LEG_KINDS)[number];

const Freshness = z.enum(["live", "delayed", "simulated"]);
const Right = z.enum(["put", "call"]);

const PricePoint = z.object({ value: z.number(), freshness: Freshness, asOf: z.string() });

export const CutoffKindSchema = z.enum(["profitTake", "rollAtDaysToExpiry", "strikeTested", "stopLoss"]);
export type CutoffKind = z.infer<typeof CutoffKindSchema>;

const Cutoffs = z.object({
  profitTakePercent: z.number(),
  rollAtDaysToExpiry: z.number(),
  rollWhenStrikeTested: z.boolean(),
  stopLossMultiple: z.number(),
});

export const Cycle = z.object({
  id: z.number(),
  underlying: z.string(),
  state: z.enum(["open", "closed", "void"]),
  openedAt: z.string(),
  closedAt: z.string().nullable(),
  ruleSet: z.object({ id: z.number(), name: z.string(), rules: z.object({ cutoffs: Cutoffs }) }),
  scanCandidate: z.object({ id: z.number(), quotedAt: z.string(), underlyingPrice: z.number() }).nullable(),
  netPremium: z.number(),
  sharesHeld: z.number(),
  costBasis: z.number().nullable(),
  breakeven: z.number().nullable(),
  putStrike: z.number().nullable(),
  openOption: z
    .object({
      right: Right,
      strike: z.number(),
      expiry: z.string(),
      contracts: z.number(),
      premiumPerShare: z.number(),
      daysToExpiry: z.number(),
    })
    .nullable(),
  prices: z.object({
    underlying: PricePoint.nullable(),
    optionBuyBack: PricePoint.nullable(),
    entry: PricePoint.nullable(),
  }),
  cutoffs: z.array(
    z.object({
      kind: CutoffKindSchema,
      enabled: z.boolean(),
      level: z.number().nullable(),
      current: z.number().nullable(),
      hit: z.boolean().nullable(),
      firesOn: z.string().nullable(),
    }),
  ),
  legs: z.array(
    z.object({
      id: z.number(),
      kind: z.enum(LEG_KINDS),
      filledAt: z.string(),
      right: Right,
      strike: z.number(),
      expiry: z.string(),
      contracts: z.number(),
      premiumPerShare: z.number(),
      buyBackPerShare: z.number(),
      fees: z.number(),
      net: z.number(),
      replacesLegId: z.number().nullable(),
      voidedAt: z.string().nullable(),
      voidReason: z.string().nullable(),
    }),
  ),
  realized: z
    .object({
      profit: z.number(),
      capital: z.number(),
      return: z.number(),
      annualizedReturn: z.number().nullable(),
      daysHeld: z.number(),
      closedBy: z.enum(LEG_KINDS),
    })
    .nullable(),
  voidedAt: z.string().nullable(),
  voidReason: z.string().nullable(),
});

export type Cycle = z.infer<typeof Cycle>;
export type CycleState = Cycle["state"];
export type CycleLeg = Cycle["legs"][number];
export type CycleCutoff = Cycle["cutoffs"][number];

const CyclePage = z.object({ items: z.array(Cycle), nextCursor: z.number().nullable() });
export type CyclePage = z.infer<typeof CyclePage>;

/** A leg as the form sends it; a field the kind does not use is left out. */
export interface LegRequest {
  kind: LegKind;
  filledAt: string;
  fees?: number;
  contracts?: number;
  strike?: number;
  expiry?: string;
  premiumPerShare?: number;
  buyBackPerShare?: number;
  salePricePerShare?: number;
}

/** The cycles in state, newest first; cursor continues a page. */
export function listCycles(
  state: CycleState,
  cursor?: number,
  signal?: AbortSignal,
  submit?: KeySubmit,
): Promise<CyclePage> {
  const query = new URLSearchParams({ state, limit: "50" });
  if (cursor !== undefined) {
    query.set("cursor", String(cursor));
  }
  return request("GET", `/api/positions/cycles?${query}`, CyclePage, undefined, signal, submit);
}

/** Opens a cycle with the cash-secured put that starts it. */
export function openCycle(underlying: string, leg: LegRequest): Promise<Cycle> {
  return request("POST", "/api/positions/cycles", Cycle, { underlying, leg });
}

/** Records a leg on an open cycle. */
export function recordLeg(cycleId: number, leg: LegRequest): Promise<Cycle> {
  return request("POST", `/api/positions/cycles/${cycleId}/legs`, Cycle, leg);
}

/** Corrects a recorded leg; the whole cycle must still be legal. */
export function editLeg(cycleId: number, legId: number, leg: LegRequest): Promise<Cycle> {
  return request("PUT", `/api/positions/cycles/${cycleId}/legs/${legId}`, Cycle, leg);
}

/** The longest reason the API keeps for a void (INTERFACES.md D.1). */
export const MAX_VOID_REASON = 200;

/** Marks a mistaken leg void: it stays listed but leaves the cycle's numbers. Nothing is deleted (FR-8). */
export function voidLeg(cycleId: number, legId: number, reason?: string): Promise<Cycle> {
  return request("POST", `/api/positions/cycles/${cycleId}/legs/${legId}/void`, Cycle, { reason });
}

/** Counts a void leg again; the whole cycle must still be legal. */
export function restoreLeg(cycleId: number, legId: number): Promise<Cycle> {
  return request("POST", `/api/positions/cycles/${cycleId}/legs/${legId}/restore`, Cycle);
}

/** Marks a mistaken cycle void: it keeps its legs and is listed as void. */
export function voidCycle(cycleId: number, reason?: string): Promise<Cycle> {
  return request("POST", `/api/positions/cycles/${cycleId}/void`, Cycle, { reason });
}

/** Counts a void cycle again. */
export function restoreCycle(cycleId: number): Promise<Cycle> {
  return request("POST", `/api/positions/cycles/${cycleId}/restore`, Cycle);
}
