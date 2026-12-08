import { Decimal } from "../rules/decimal.js";
import { type CutoffKind, cutoffKindOrder } from "../rules/rule-set.js";

import { type FollowedPut, PutOutcome, type PutFollowUpResult } from "./put-follow-up.js";

// reference: REQUIREMENTS.md FR-12, FR-20;
// Ported from wheel `AccuracyMeasures`. Every figure carries its sample size
// and a thin flag; nothing here calls a figure an edge, a grade or a forecast.

/** A sample under this is thin (FR-20). */
export const THIN_BELOW = 20;

/** The width of a delta-at-entry bucket, in millionths of delta: 0.05. */
const BUCKET_MICROS = 50_000;

export function isThin(size: number): boolean {
  return size < THIN_BELOW;
}

/** A closed cycle linked to the scan candidate it came from, with what the scan showed and what it earned. */
export interface LinkedCycleResult {
  readonly cycleId: number;
  readonly underlying: string;
  /** ISO 8601 UTC. */
  readonly openedAt: string;
  readonly closedAt: string;
  readonly scanCandidateId: number;
  readonly quotedAt: string;
  readonly projectedAnnualizedReturn: number;
  readonly projectedPremiumPerShare: number;
  readonly projectedCollateral: number;
  readonly projectedDte: number;
  /** Null when the cycle opened and closed the same day. */
  readonly realizedAnnualizedReturn: number | null;
  readonly profit: number;
  readonly capital: number;
  readonly daysHeld: number;
}

export interface ProjectedVsRealizedView {
  readonly sampleSize: number;
  readonly thin: boolean;
  readonly cycles: readonly LinkedCycleResult[];
}

export interface DeltaBucketView {
  readonly from: number;
  readonly to: number;
  readonly assigned: number;
  readonly sampleSize: number;
  readonly rate: number;
  readonly thin: boolean;
}

export interface AssignmentCalibrationView {
  readonly sampleSize: number;
  readonly thin: boolean;
  readonly withoutDelta: number;
  readonly buckets: readonly DeltaBucketView[];
}

export interface OutcomeCountView {
  readonly outcome: PutOutcome;
  readonly count: number;
  readonly share: number;
}

export interface FirstCutoffCountView {
  readonly kind: CutoffKind;
  readonly count: number;
}

export interface PicksView {
  readonly candidates: number;
  readonly puts: number;
  readonly notYetFollowed: number;
  readonly unknown: number;
  readonly sampleSize: number;
  readonly thin: boolean;
  readonly outcomes: readonly OutcomeCountView[];
  readonly firstCutoffs: readonly FirstCutoffCountView[];
}

export interface CutoffRateView {
  readonly kind: CutoffKind;
  readonly fired: number;
  readonly sampleSize: number;
  readonly rate: number | null;
  readonly thin: boolean;
  readonly medianPriceChange: number | null;
  readonly priceChangeSampleSize: number;
  readonly priceChangeThin: boolean;
}

export interface CutoffHitRateView {
  readonly sampleSize: number;
  readonly thin: boolean;
  readonly followingDays: number;
  readonly cutoffs: readonly CutoffRateView[];
}

/** Projected against realized return: every closed linked cycle, latest closed first. */
export function projectedVsRealized(cycles: readonly LinkedCycleResult[]): ProjectedVsRealizedView {
  const rows = [...cycles].sort(
    (left, right) => Date.parse(right.closedAt) - Date.parse(left.closedAt) || right.cycleId - left.cycleId,
  );
  return { sampleSize: rows.length, thin: isThin(rows.length), cycles: rows };
}

/** The assignment rate of each 0.05 bucket of absolute delta at entry, over the puts held to a known expiry. */
export function assignmentCalibration(
  followed: readonly { readonly put: FollowedPut; readonly result: PutFollowUpResult }[],
): AssignmentCalibrationView {
  const known = followed.filter((item) => item.result.heldToExpiry !== PutOutcome.unknown);
  const withDelta = known.filter((item) => item.put.deltaAtEntry !== null);
  const groups = new Map<number, { size: number; assigned: number }>();
  for (const item of withDelta) {
    // Delta is stored to six places, so whole millionths floor exactly where the wheel's decimal does.
    const micros = Math.round(Math.abs(item.put.deltaAtEntry ?? 0) * 1_000_000);
    const bucket = Math.floor(micros / BUCKET_MICROS);
    const group = groups.get(bucket) ?? { size: 0, assigned: 0 };
    group.size += 1;
    if (item.result.heldToExpiry === PutOutcome.assigned) {
      group.assigned += 1;
    }
    groups.set(bucket, group);
  }
  const buckets = [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([bucket, group]) => ({
      from: (bucket * 5) / 100,
      to: ((bucket + 1) * 5) / 100,
      assigned: group.assigned,
      sampleSize: group.size,
      rate: group.assigned / group.size,
      thin: isThin(group.size),
    }));
  return {
    sampleSize: withDelta.length,
    thin: isThin(withDelta.length),
    withoutDelta: known.length - withDelta.length,
    buckets,
  };
}

/** Every scanned put followed forward: `candidates` stored candidates came to `puts` distinct puts, `followed` read. */
export function picks(candidates: number, puts: number, followed: readonly PutFollowUpResult[]): PicksView {
  const known = followed.filter((result) => result.outcome !== PutOutcome.unknown);
  const size = known.length;
  const outcomes = [PutOutcome.expiredWorthless, PutOutcome.assigned, PutOutcome.cutoffFirst].map((outcome) => {
    const count = known.filter((result) => result.outcome === outcome).length;
    return { outcome, count, share: size === 0 ? 0 : count / size };
  });
  const firstCutoffs = cutoffKindOrder
    .map((kind) => ({ kind, count: known.filter((result) => result.firstCutoff === kind).length }))
    .filter((row) => row.count > 0);
  return {
    candidates,
    puts,
    notYetFollowed: puts - followed.length,
    unknown: followed.length - size,
    sampleSize: size,
    thin: isThin(size),
    outcomes,
    firstCutoffs,
  };
}

/** How often each cutoff fired over the followed puts it was measured on, and the median price change after. */
export function cutoffHitRate(followed: readonly PutFollowUpResult[], followingDays: number): CutoffHitRateView {
  const measured = followed.filter((result) => result.measured.length > 0);
  const cutoffs = cutoffKindOrder.map((kind) => {
    const measuredOn = measured.filter((result) => result.measured.includes(kind));
    const firings = measuredOn.flatMap((result) => result.firings).filter((firing) => firing.kind === kind);
    const changes = firings
      .map((firing) => firing.priceChangeAfter)
      .filter((change): change is number => change !== null);
    return {
      kind,
      fired: firings.length,
      sampleSize: measuredOn.length,
      rate: measuredOn.length === 0 ? null : firings.length / measuredOn.length,
      thin: isThin(measuredOn.length),
      medianPriceChange: median(changes),
      priceChangeSampleSize: changes.length,
      priceChangeThin: isThin(changes.length),
    };
  });
  return { sampleSize: measured.length, thin: isThin(measured.length), followingDays, cutoffs };
}

/** The median: the mean of the middle two when the count is even; null when empty. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? null;
  }
  const low = Decimal.from(sorted[middle - 1] ?? 0);
  const high = Decimal.from(sorted[middle] ?? 0);
  return low.add(high).divide(Decimal.from(2)).toNumber();
}
