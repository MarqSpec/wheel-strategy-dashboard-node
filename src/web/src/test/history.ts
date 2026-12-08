import type { HistoryView } from "../api/history.ts";

// Synthetic History measures for the component tests, shaped as GET /api/history/ answers. Every ticker and figure is
// made up.

const measuredAt = "2026-12-08T15:15:00Z";

/** Measures over three closed cycles (thin) and 1,284 followed puts. */
export function history(partial: Partial<HistoryView> = {}): HistoryView {
  return {
    measuredAt,
    ticker: null,
    from: null,
    to: null,
    thinBelow: 20,
    freshness: ["delayed"],
    tickers: ["TYRL", "UMBR", "WAYN"],
    projectedVsRealized: {
      sampleSize: 3,
      thin: true,
      cycles: [
        {
          cycleId: 31,
          underlying: "UMBR",
          openedAt: "2026-10-16T14:40:00Z",
          closedAt: "2026-11-13T20:00:00Z",
          scanCandidateId: 812,
          quotedAt: "2026-10-16T14:15:00Z",
          projectedAnnualizedReturn: 0.184,
          projectedPremiumPerShare: 1.21,
          projectedCollateral: 6000,
          projectedDte: 40,
          realizedAnnualizedReturn: 0.23,
          profit: 105.84,
          capital: 6000,
          daysHeld: 28,
        },
        {
          cycleId: 30,
          underlying: "WAYN",
          openedAt: "2026-10-01T14:40:00Z",
          closedAt: "2026-10-30T20:00:00Z",
          scanCandidateId: 790,
          quotedAt: "2026-10-01T14:15:00Z",
          projectedAnnualizedReturn: 0.21,
          projectedPremiumPerShare: 1.06,
          projectedCollateral: 4500,
          projectedDte: 41,
          realizedAnnualizedReturn: null,
          profit: 0,
          capital: 4500,
          daysHeld: 0,
        },
        {
          cycleId: 29,
          underlying: "TYRL",
          openedAt: "2026-08-28T14:40:00Z",
          closedAt: "2026-09-25T20:00:00Z",
          scanCandidateId: 701,
          quotedAt: "2026-08-28T14:15:00Z",
          projectedAnnualizedReturn: 0.169,
          projectedPremiumPerShare: 1.3,
          projectedCollateral: 8000,
          projectedDte: 35,
          realizedAnnualizedReturn: -0.042,
          profit: -25.78,
          capital: 8000,
          daysHeld: 28,
        },
      ],
    },
    assignment: {
      sampleSize: 92,
      thin: false,
      withoutDelta: 4,
      buckets: [
        { from: 0.15, to: 0.2, assigned: 2, sampleSize: 31, rate: 0.0645, thin: false },
        { from: 0.2, to: 0.25, assigned: 6, sampleSize: 44, rate: 0.1364, thin: false },
        { from: 0.25, to: 0.3, assigned: 4, sampleSize: 17, rate: 0.2353, thin: true },
      ],
    },
    picks: {
      candidates: 4210,
      puts: 1498,
      notYetFollowed: 214,
      unknown: 0,
      sampleSize: 1284,
      thin: false,
      outcomes: [
        { outcome: "expiredWorthless", count: 1016, share: 0.7913 },
        { outcome: "assigned", count: 168, share: 0.1308 },
        { outcome: "cutoffFirst", count: 100, share: 0.0779 },
      ],
      firstCutoffs: [
        { kind: "profitTake", count: 80 },
        { kind: "strikeTested", count: 20 },
      ],
    },
    cutoffs: {
      sampleSize: 1284,
      thin: false,
      followingDays: 10,
      cutoffs: [
        {
          kind: "profitTake",
          fired: 822,
          sampleSize: 1284,
          rate: 0.6402,
          thin: false,
          medianPriceChange: 0.012,
          priceChangeSampleSize: 790,
          priceChangeThin: false,
        },
        {
          kind: "rollAtDaysToExpiry",
          fired: 462,
          sampleSize: 1284,
          rate: 0.3598,
          thin: false,
          medianPriceChange: -0.004,
          priceChangeSampleSize: 451,
          priceChangeThin: false,
        },
        {
          kind: "strikeTested",
          fired: 180,
          sampleSize: 1284,
          rate: 0.1402,
          thin: false,
          medianPriceChange: -0.031,
          priceChangeSampleSize: 12,
          priceChangeThin: true,
        },
        {
          kind: "stopLoss",
          fired: 0,
          sampleSize: 0,
          rate: null,
          thin: true,
          medianPriceChange: null,
          priceChangeSampleSize: 0,
          priceChangeThin: true,
        },
      ],
    },
    ...partial,
  };
}

/** Measures with nothing in them: no cycle has closed and no scanned put has been followed. */
export function emptyHistory(notYetFollowed = 0): HistoryView {
  return history({
    freshness: [],
    tickers: [],
    projectedVsRealized: { sampleSize: 0, thin: true, cycles: [] },
    assignment: { sampleSize: 0, thin: true, withoutDelta: 0, buckets: [] },
    picks: {
      candidates: notYetFollowed,
      puts: notYetFollowed,
      notYetFollowed,
      unknown: 0,
      sampleSize: 0,
      thin: true,
      outcomes: [
        { outcome: "expiredWorthless", count: 0, share: 0 },
        { outcome: "assigned", count: 0, share: 0 },
        { outcome: "cutoffFirst", count: 0, share: 0 },
      ],
      firstCutoffs: [],
    },
    cutoffs: {
      sampleSize: 0,
      thin: true,
      followingDays: 10,
      cutoffs: (["profitTake", "rollAtDaysToExpiry", "strikeTested", "stopLoss"] as const).map((kind) => ({
        kind,
        fired: 0,
        sampleSize: 0,
        rate: null,
        thin: true,
        medianPriceChange: null,
        priceChangeSampleSize: 0,
        priceChangeThin: true,
      })),
    },
  });
}
