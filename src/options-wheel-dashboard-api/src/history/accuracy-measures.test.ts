import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { CutoffKind, Cutoffs, cutoffKindOrder } from "../rules/rule-set.js";

import {
  type LinkedCycleResult,
  assignmentCalibration,
  cutoffHitRate,
  isThin,
  median,
  picks,
  projectedVsRealized,
} from "./accuracy-measures.js";
import {
  type CutoffFiring,
  type FollowedPut,
  PathFreshness,
  PutOutcome,
  type PutFollowUpResult,
} from "./put-follow-up.js";

// reference: REQUIREMENTS.md FR-12, FR-20;
// Ported from wheel `AccuracyMeasuresTests`: each measure on synthetic puts and
// cycles whose answer is counted by hand.

const every = [...cutoffKindOrder];

function put(delta: number | null): FollowedPut {
  return {
    underlying: "GLBX",
    strike: 50,
    expiry: DateOnly.of(2026, 4, 6),
    enteredOn: DateOnly.of(2026, 3, 2),
    deltaAtEntry: delta,
    premiumPerShare: 2,
    cutoffs: new Cutoffs(),
    days: [],
    freshness: PathFreshness.simulated,
  };
}

function ended(held: PutOutcome, first: CutoffKind | null = null, ...firings: CutoffFiring[]): PutFollowUpResult {
  return {
    heldToExpiry: held,
    outcome: first === null ? held : PutOutcome.cutoffFirst,
    firstCutoff: first,
    firings,
    measured: every,
  };
}

function measured(kinds: readonly CutoffKind[], ...firings: CutoffFiring[]): PutFollowUpResult {
  return {
    heldToExpiry: PutOutcome.expiredWorthless,
    outcome: PutOutcome.expiredWorthless,
    firstCutoff: null,
    firings,
    measured: kinds,
  };
}

const fired = (kind: CutoffKind, change: number | null): CutoffFiring => ({
  kind,
  firedOn: DateOnly.of(2026, 3, 16),
  priceChangeAfter: change,
});

const day = 86_400_000;
function cycle(id: number, closedAt: number): LinkedCycleResult {
  return {
    cycleId: id,
    underlying: "GLBX",
    openedAt: new Date(closedAt - 30 * day).toISOString(),
    closedAt: new Date(closedAt).toISOString(),
    scanCandidateId: id + 100,
    quotedAt: new Date(closedAt - 31 * day).toISOString(),
    projectedAnnualizedReturn: 0.2,
    projectedPremiumPerShare: 1,
    projectedCollateral: 5000,
    projectedDte: 36,
    realizedAnnualizedReturn: 0.18,
    profit: 150,
    capital: 5000,
    daysHeld: 30,
  };
}

describe("isThin", () => {
  it.each([
    [0, true],
    [19, true],
    [20, false],
  ])("flags a sample of %i as thin: %s", (size, thin) => {
    expect(isThin(size)).toBe(thin);
  });
});

describe("projectedVsRealized", () => {
  it("lists the latest closed first with its sample size", () => {
    const march = Date.parse("2026-03-31T20:00:00Z");
    const view = projectedVsRealized([cycle(1, march), cycle(2, march + 14 * day), cycle(3, march - 14 * day)]);
    expect(view.sampleSize).toBe(3);
    expect(view.thin).toBe(true);
    expect(view.cycles.map((row) => row.cycleId)).toEqual([2, 1, 3]);
  });

  it("is not thin when twenty cycles closed", () => {
    const start = Date.parse("2026-01-05T20:00:00Z");
    const cycles = Array.from({ length: 20 }, (_, i) => cycle(i + 1, start + (i + 1) * day));
    expect(projectedVsRealized(cycles).thin).toBe(false);
  });
});

describe("assignmentCalibration", () => {
  it("buckets by absolute delta at entry, with the rate of each", () => {
    const view = assignmentCalibration([
      { put: put(-0.17), result: ended(PutOutcome.expiredWorthless) },
      { put: put(-0.18), result: ended(PutOutcome.assigned) },
      { put: put(-0.2), result: ended(PutOutcome.assigned) },
      { put: put(-0.22), result: ended(PutOutcome.expiredWorthless) },
      { put: put(-0.24), result: ended(PutOutcome.expiredWorthless, CutoffKind.profitTake) },
      { put: put(-0.27), result: ended(PutOutcome.assigned, CutoffKind.strikeTested) },
      { put: put(null), result: ended(PutOutcome.assigned) },
      { put: put(-0.21), result: ended(PutOutcome.unknown) },
    ]);
    expect(view.sampleSize).toBe(6);
    expect(view.thin).toBe(true);
    expect(view.withoutDelta).toBe(1);
    expect(view.buckets).toEqual([
      { from: 0.15, to: 0.2, assigned: 1, sampleSize: 2, rate: 0.5, thin: true },
      { from: 0.2, to: 0.25, assigned: 1, sampleSize: 3, rate: 1 / 3, thin: true },
      { from: 0.25, to: 0.3, assigned: 1, sampleSize: 1, rate: 1, thin: true },
    ]);
  });

  it("holds no bucket when no put reached a known expiry", () => {
    expect(assignmentCalibration([{ put: put(-0.2), result: ended(PutOutcome.unknown) }])).toEqual({
      sampleSize: 0,
      thin: true,
      withoutDelta: 0,
      buckets: [],
    });
  });
});

describe("picks", () => {
  it("counts each end and what is not yet followed", () => {
    const view = picks(40, 7, [
      ended(PutOutcome.expiredWorthless),
      ended(PutOutcome.expiredWorthless),
      ended(PutOutcome.assigned),
      ended(PutOutcome.expiredWorthless, CutoffKind.profitTake),
      ended(PutOutcome.unknown),
    ]);
    expect(view).toEqual({
      candidates: 40,
      puts: 7,
      notYetFollowed: 2,
      unknown: 1,
      sampleSize: 4,
      thin: true,
      outcomes: [
        { outcome: PutOutcome.expiredWorthless, count: 2, share: 0.5 },
        { outcome: PutOutcome.assigned, count: 1, share: 0.25 },
        { outcome: PutOutcome.cutoffFirst, count: 1, share: 0.25 },
      ],
      firstCutoffs: [{ kind: CutoffKind.profitTake, count: 1 }],
    });
  });

  it("shows zero shares when nothing has been followed", () => {
    const view = picks(0, 0, []);
    expect(view.sampleSize).toBe(0);
    expect(view.outcomes.every((row) => row.count === 0 && row.share === 0)).toBe(true);
  });
});

describe("cutoffHitRate", () => {
  it("counts each cutoff over every followed put, with the median change after", () => {
    const view = cutoffHitRate(
      [
        ended(
          PutOutcome.expiredWorthless,
          CutoffKind.profitTake,
          fired(CutoffKind.profitTake, 0.03),
          fired(CutoffKind.rollAtDaysToExpiry, 0.01),
        ),
        ended(
          PutOutcome.expiredWorthless,
          CutoffKind.profitTake,
          fired(CutoffKind.profitTake, -0.01),
          fired(CutoffKind.rollAtDaysToExpiry, null),
        ),
        ended(
          PutOutcome.assigned,
          CutoffKind.strikeTested,
          fired(CutoffKind.strikeTested, -0.05),
          fired(CutoffKind.rollAtDaysToExpiry, -0.02),
        ),
        ended(PutOutcome.expiredWorthless, null, fired(CutoffKind.rollAtDaysToExpiry, 0)),
      ],
      10,
    );
    expect(view.sampleSize).toBe(4);
    expect(view.followingDays).toBe(10);
    const row = (
      kind: CutoffKind,
      count: number,
      rate: number,
      medianPriceChange: number | null,
      priceChangeSampleSize: number,
    ) => ({
      kind,
      fired: count,
      sampleSize: 4,
      rate,
      thin: true,
      medianPriceChange,
      priceChangeSampleSize,
      priceChangeThin: true,
    });
    expect(view.cutoffs).toEqual([
      row(CutoffKind.profitTake, 2, 0.5, 0.01, 2),
      row(CutoffKind.rollAtDaysToExpiry, 4, 1, 0, 3),
      row(CutoffKind.strikeTested, 1, 0.25, -0.05, 1),
      row(CutoffKind.stopLoss, 0, 0, null, 0),
    ]);
  });

  it("counts each cutoff only over the puts it was measured on", () => {
    const noOptionCloses = [CutoffKind.rollAtDaysToExpiry, CutoffKind.strikeTested];
    const view = cutoffHitRate(
      [
        measured(every, fired(CutoffKind.profitTake, 0.02), fired(CutoffKind.rollAtDaysToExpiry, 0.01)),
        measured(every, fired(CutoffKind.rollAtDaysToExpiry, 0.01)),
        measured(noOptionCloses, fired(CutoffKind.rollAtDaysToExpiry, 0.01)),
        measured(noOptionCloses, fired(CutoffKind.rollAtDaysToExpiry, 0.01), fired(CutoffKind.strikeTested, -0.04)),
        measured([]),
      ],
      10,
    );
    expect(view.sampleSize).toBe(4);
    expect(view.cutoffs.map((c) => [c.kind, c.fired, c.sampleSize, c.rate])).toEqual([
      [CutoffKind.profitTake, 1, 2, 0.5],
      [CutoffKind.rollAtDaysToExpiry, 4, 4, 1],
      [CutoffKind.strikeTested, 1, 4, 0.25],
      [CutoffKind.stopLoss, 0, 2, 0],
    ]);
  });

  // A put whose path stops before expiry is measured on nothing, so what fired on it enters no rate and no median.
  it("leaves out the firings of a put measured on nothing", () => {
    const view = cutoffHitRate(
      [
        measured(every, fired(CutoffKind.profitTake, 0.02)),
        measured(every),
        {
          heldToExpiry: PutOutcome.unknown,
          outcome: PutOutcome.cutoffFirst,
          firstCutoff: CutoffKind.profitTake,
          firings: [fired(CutoffKind.profitTake, 0.5)],
          measured: [],
        },
      ],
      10,
    );
    expect(view.sampleSize).toBe(2);
    expect(view.cutoffs[0]).toEqual({
      kind: CutoffKind.profitTake,
      fired: 1,
      sampleSize: 2,
      rate: 0.5,
      thin: true,
      medianPriceChange: 0.02,
      priceChangeSampleSize: 1,
      priceChangeThin: true,
    });
  });

  // FR-20: the median's own sample is flagged by its own count, apart from the rate's.
  it("flags the median thin by the number of changes behind it", () => {
    // 21 puts: the roll fired on each with its change known; the profit-take fired on each, 19 with a change.
    const followed = Array.from({ length: 21 }, (_, i) =>
      measured(every, fired(CutoffKind.profitTake, i < 19 ? 0.01 : null), fired(CutoffKind.rollAtDaysToExpiry, 0.01)),
    );
    expect(
      cutoffHitRate(followed, 10).cutoffs.map((c) => [c.kind, c.thin, c.priceChangeSampleSize, c.priceChangeThin]),
    ).toEqual([
      [CutoffKind.profitTake, false, 19, true],
      [CutoffKind.rollAtDaysToExpiry, false, 21, false],
      [CutoffKind.strikeTested, false, 0, true],
      [CutoffKind.stopLoss, false, 0, true],
    ]);
  });

  it("leaves each rate null when no put was followed", () => {
    const view = cutoffHitRate([], 10);
    expect(view.sampleSize).toBe(0);
    expect(view.cutoffs.every((c) => c.rate === null && c.fired === 0 && c.sampleSize === 0 && c.thin)).toBe(true);
  });
});

describe("median", () => {
  it.each([
    [[0.3, -0.1, 0.2], 0.2],
    [[0.4, 0.1, -0.2, 0.3], 0.2],
  ])("takes the middle, or the mean of the middle two, of %j", (values, expected) => {
    expect(median(values)).toBe(expected);
  });

  it("is null when there is no value", () => {
    expect(median([])).toBeNull();
  });
});
