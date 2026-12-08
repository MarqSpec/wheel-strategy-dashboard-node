import type { ScanCandidate, ScanRun, ScanSchedule } from "../api/scanner.ts";

// Synthetic scans for the component tests, shaped as the Scanner routes answer. Every ticker and figure is made up.

const quotedAt = "2026-12-08T15:15:00Z";

function closes(from: number, to: number) {
  return Array.from({ length: 90 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 7, 1) + i * 86_400_000).toISOString().slice(0, 10),
    close: Number((from + ((to - from) * i) / 89).toFixed(2)),
  }));
}

/** A put's liquidity by day: [volume, open interest, spread %], a null where the day has none. */
function liquidity(days: [number | null, number | null, number | null][]) {
  return days.map(([volume, openInterest, spreadPercent], i) => ({
    date: new Date(Date.UTC(2026, 10, 2) + i * 86_400_000).toISOString().slice(0, 10),
    volume,
    openInterest,
    spreadPercent,
  }));
}

export function candidate(
  id: number,
  partial: Partial<ScanCandidate> & Pick<ScanCandidate, "underlying">,
): ScanCandidate {
  return {
    id,
    runId: 41,
    underlyingPrice: 100,
    strike: 95,
    expiry: "2027-01-15",
    dte: 38,
    delta: -0.25,
    premiumPerShare: 1.5,
    collateral: 9500,
    projectedAnnualizedReturn: 0.15,
    openInterest: 500,
    spreadPercent: 5,
    freshness: "delayed",
    quotedAt,
    closes: closes(90, 100),
    liquidity: liquidity([
      [120, 800, 4.1],
      [80, null, 4.6],
      [null, 820, null],
      [140, 860, 4.3],
    ]),
    ...partial,
  };
}

/** Three tickers, highest projected annualized return first, as the API orders them. */
export const candidates: ScanCandidate[] = [
  candidate(1, {
    underlying: "GLBX",
    underlyingPrice: 112.4,
    strike: 105,
    expiry: "2027-01-15",
    dte: 38,
    delta: -0.27,
    premiumPerShare: 2.35,
    collateral: 10500,
    projectedAnnualizedReturn: 0.215,
    openInterest: 860,
    spreadPercent: 4.3,
    closes: closes(101.5, 112.4),
  }),
  candidate(2, {
    underlying: "ACME",
    underlyingPrice: 48.2,
    strike: 45,
    expiry: "2027-01-15",
    dte: 38,
    delta: -0.24,
    premiumPerShare: 0.92,
    collateral: 4500,
    projectedAnnualizedReturn: 0.196,
    openInterest: 1240,
    spreadPercent: 6.5,
  }),
  candidate(3, {
    underlying: "INIT",
    underlyingPrice: 23.75,
    strike: 22,
    expiry: "2027-01-22",
    dte: 45,
    delta: -0.22,
    premiumPerShare: 0.48,
    collateral: 2200,
    projectedAnnualizedReturn: 0.177,
    openInterest: 2310,
    spreadPercent: 8.3,
  }),
];

export function run(partial: Partial<ScanRun> = {}): ScanRun {
  return {
    id: 41,
    startedAt: "2026-12-08T15:30:00Z",
    completedAt: "2026-12-08T15:31:10Z",
    status: "complete",
    trigger: "onDemand",
    filter: { version: 1, cash: 25000, maxSharePrice: 250 },
    ruleSetId: 1,
    ruleSetName: "Default",
    entryRules: {
      minDaysToExpiry: 30,
      maxDaysToExpiry: 45,
      minDelta: 0.2,
      maxDelta: 0.3,
      minOpenInterest: 100,
      maxSpreadPercent: 10,
    },
    universeSize: 530,
    tickersRead: 530,
    stopReason: null,
    startTicker: null,
    freshness: "delayed",
    quotedAt,
    slices: [
      {
        runId: 41,
        startedAt: "2026-12-08T15:30:00Z",
        status: "complete",
        startTicker: null,
        nextTicker: null,
        tickersRead: 530,
      },
    ],
    candidates,
    ...partial,
  };
}

export const schedule: ScanSchedule = {
  enabled: true,
  intervalMinutes: 15,
  nextRunAt: "2026-12-08T15:45:00Z",
  running: false,
};

export const ruleSets = [
  {
    id: 1,
    name: "Default",
    rules: {
      entry: {
        minDaysToExpiry: 30,
        maxDaysToExpiry: 45,
        minDelta: 0.2,
        maxDelta: 0.3,
        minOpenInterest: 100,
        maxSpreadPercent: 10,
      },
    },
  },
  {
    id: 2,
    name: "Short dated",
    rules: {
      entry: {
        minDaysToExpiry: 14,
        maxDaysToExpiry: 21,
        minDelta: 0.15,
        maxDelta: 0.25,
        minOpenInterest: 200,
        maxSpreadPercent: 8,
      },
    },
  },
];
