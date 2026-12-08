import { describe, expect, it } from "vitest";

import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { type RuleRow } from "../positions/cycle-store.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, RuleSet } from "../rules/rule-set.js";
import { DataFreshness, RunStatus } from "../scanner/scan-store.js";
import { BacktestDataSettings } from "./backtest-data-request.js";
import { type SimulatedLeg } from "./backtest-result.js";
import {
  backtestRunJson,
  backtestSummaryJson,
  type BacktestRunSummary,
  type BacktestRunView,
  BacktestStep,
  equityFromJson,
  equityJson,
  fillFromJson,
  fillJson,
  fillModelOf,
  legsFromJson,
  legsJson,
  rulesFromJson,
  rulesJsonOf,
  thinBelow,
} from "./backtest-run-view.js";
import { FillModel } from "./fill-model.js";

// The documents a backtest run is stored with and the JSON the routes answer with, as `System.Text.Json` web defaults
// write the wheel's records. Synthetic values only.

const d = (text: string): Decimal => Decimal.fromJson(text);

const savedRule: RuleRow = {
  id: "3",
  name: "Own",
  createdAt: new Date("2026-07-01T15:30:00.000Z"),
  profitTakePercent: "70.000000",
  rollAtDaysToExpiry: 0,
  rollWhenStrikeTested: false,
  stopLossMultiple: "4.000000",
  maxDaysToExpiry: 45,
  maxDelta: "0.350000",
  maxSpreadPercent: "10.000000",
  minDaysToExpiry: 30,
  minDelta: "0.150000",
  minOpenInterest: 100,
};

const roll: SimulatedLeg = {
  date: DateOnly.of(2026, 2, 9),
  kind: LegKind.roll,
  right: OptionRight.put,
  strike: d("95.00"),
  expiry: DateOnly.of(2026, 3, 20),
  contracts: 1,
  pricePerShare: d("1.2500"),
  fees: d("0"),
  underlyingClose: d("96.10"),
  reason: CutoffKind.strikeTested,
  buyBackPerShare: d("2.10"),
  rolledFromStrike: d("100"),
  rolledFromExpiry: DateOnly.of(2026, 2, 20),
};

const sale: SimulatedLeg = {
  ...roll,
  kind: LegKind.sellCashSecuredPut,
  reason: null,
  buyBackPerShare: null,
  rolledFromStrike: null,
  rolledFromExpiry: null,
};

const summary: BacktestRunSummary = {
  id: "41",
  startedAt: new Date("2026-07-01T15:30:00.000Z"),
  completedAt: new Date("2026-07-01T15:31:02.500Z"),
  status: RunStatus.complete,
  stopReason: null,
  ruleSetId: "3",
  ruleSetName: "Own",
  tickers: ["ACME", "GLBX"],
  from: DateOnly.of(2026, 1, 5),
  to: DateOnly.of(2026, 4, 30),
  startingCash: d("1000000.000000"),
  freshness: DataFreshness.simulated,
  statistics: {
    endingEquity: d("1012345.670000"),
    totalReturn: d("0.012346"),
    annualizedReturn: null,
    maxDrawdown: d("0.004000"),
    assignmentCount: 1,
    calledAwayCount: 0,
    cycleCount: 2,
    closedCycleCount: 1,
    tradingDays: 80,
  },
};

describe("the stored documents", () => {
  it("should write a saved rule set's decimals as Postgres keeps them and read them back", () => {
    const json = rulesJsonOf(savedRule);

    expect(json).toBe(
      '{"entry":{"minDaysToExpiry":30,"maxDaysToExpiry":45,"minDelta":0.150000,"maxDelta":0.350000,' +
        '"minOpenInterest":100,"maxSpreadPercent":10.000000},"cutoffs":{"profitTakePercent":70.000000,' +
        '"rollAtDaysToExpiry":0,"rollWhenStrikeTested":false,"stopLossMultiple":4.000000}}',
    );
    const rules = rulesFromJson(json);
    expect(rules.entry?.minDelta).toBe(0.15);
    expect(rules.entry?.maxDelta).toBe(0.35);
    expect(rules.cutoffs?.rollAtDaysToExpiry).toBe(0);
    expect(rules.cutoffs?.rollWhenStrikeTested).toBe(false);
    expect(rules.cutoffs?.stopLossMultiple).toBe(4);
  });

  it("should write the default rule set a run adds as RuleSet.Default holds it", () => {
    const json = rulesJsonOf(null);

    expect(json).toBe(
      '{"entry":{"minDaysToExpiry":30,"maxDaysToExpiry":45,"minDelta":0.20,"maxDelta":0.30,"minOpenInterest":100,' +
        '"maxSpreadPercent":10},"cutoffs":{"profitTakePercent":50,"rollAtDaysToExpiry":21,"rollWhenStrikeTested":true,' +
        '"stopLossMultiple":2}}',
    );
    expect(rulesFromJson(json)).toEqual(RuleSet.default);
  });

  it("should keep the fill model's decimals with their scale", () => {
    const fill = new FillModel({ spreadFraction: d("0.40"), commissionPerContract: d("1.25") });

    expect(fillJson(fill)).toBe('{"spreadFraction":0.40,"commissionPerContract":1.25}');
    expect(fillFromJson(fillJson(fill)).spreadFraction.toJson()).toBe("0.40");
    expect(fillJson(FillModel.default)).toBe('{"spreadFraction":0.25,"commissionPerContract":0}');
  });

  it("should fill a request's left-out fill fields with D-12's defaults", () => {
    const request = {
      tickers: null,
      from: null,
      to: null,
      startingCash: null,
      ruleSetId: null,
      spreadFraction: null,
      commissionPerContract: d("0.65"),
    };

    const fill = fillModelOf(request);

    expect(fill.spreadFraction.toJson()).toBe("0.25");
    expect(fill.commissionPerContract.toJson()).toBe("0.65");
  });

  it("should round-trip the equity curve with its decimals exact", () => {
    const points = [
      { date: DateOnly.of(2026, 1, 5), equity: d("1000000.00") },
      { date: DateOnly.of(2026, 1, 6), equity: d("999987.123456789") },
    ];

    const json = equityJson(points);

    expect(json).toBe('[{"date":"2026-01-05","equity":1000000.00},{"date":"2026-01-06","equity":999987.123456789}]');
    expect(equityFromJson(json)).toEqual(points);
    expect(equityJson([])).toBe("[]");
  });

  it("should write every field of a leg, its enums camelCase and its nulls written, and read it back", () => {
    const json = legsJson([sale, roll]);

    expect(JSON.parse(json)).toEqual([
      {
        date: "2026-02-09",
        kind: "sellCashSecuredPut",
        right: "put",
        strike: 95,
        expiry: "2026-03-20",
        contracts: 1,
        pricePerShare: 1.25,
        fees: 0,
        underlyingClose: 96.1,
        reason: null,
        buyBackPerShare: null,
        rolledFromStrike: null,
        rolledFromExpiry: null,
      },
      {
        date: "2026-02-09",
        kind: "roll",
        right: "put",
        strike: 95,
        expiry: "2026-03-20",
        contracts: 1,
        pricePerShare: 1.25,
        fees: 0,
        underlyingClose: 96.1,
        reason: "strikeTested",
        buyBackPerShare: 2.1,
        rolledFromStrike: 100,
        rolledFromExpiry: "2026-02-20",
      },
    ]);
    expect(legsFromJson(json)).toEqual([sale, roll]);
  });

  it("should refuse a stored leg whose kind is not one", () => {
    expect(() => legsFromJson(legsJson([sale]).replace("sellCashSecuredPut", "short"))).toThrow(/leg kind/);
  });
});

describe("the wire", () => {
  it("should write a summary camelCase, with its money as numbers and its instants as UTC", () => {
    expect(backtestSummaryJson(summary)).toEqual({
      id: 41,
      startedAt: "2026-07-01T15:30:00.000Z",
      completedAt: "2026-07-01T15:31:02.500Z",
      status: "complete",
      stopReason: null,
      ruleSetId: 3,
      ruleSetName: "Own",
      tickers: ["ACME", "GLBX"],
      from: "2026-01-05",
      to: "2026-04-30",
      startingCash: 1000000,
      freshness: "simulated",
      statistics: {
        endingEquity: 1012345.67,
        totalReturn: 0.012346,
        annualizedReturn: null,
        maxDrawdown: 0.004,
        assignmentCount: 1,
        calledAwayCount: 0,
        cycleCount: 2,
        closedCycleCount: 1,
        tradingDays: 80,
      },
    });
  });

  it("should write a run that has not completed with its nulls written", () => {
    const running = { ...summary, status: RunStatus.running, completedAt: null, freshness: null, statistics: null };
    const view: BacktestRunView = {
      summary: running,
      rules: rulesFromJson(rulesJsonOf(savedRule)),
      fill: FillModel.default,
      data: new BacktestDataSettings({ strikeBandPercent: d("10") }),
      dataFrom: null,
      dataTo: null,
      assumptions: ["One sentence."],
      thinBelow,
      progress: { step: BacktestStep.loading, done: 1, total: 2 },
      cycles: [],
      equity: [],
    };

    const json = backtestRunJson(view);

    expect(Object.keys(json)).toEqual([
      "summary",
      "rules",
      "fill",
      "data",
      "dataFrom",
      "dataTo",
      "assumptions",
      "thinBelow",
      "progress",
      "cycles",
      "equity",
    ]);
    expect(json["summary"]).toMatchObject({ status: "running", completedAt: null, freshness: null, statistics: null });
    expect(json["rules"]).toEqual({
      entry: {
        minDaysToExpiry: 30,
        maxDaysToExpiry: 45,
        minDelta: 0.15,
        maxDelta: 0.35,
        minOpenInterest: 100,
        maxSpreadPercent: 10,
      },
      cutoffs: { profitTakePercent: 70, rollAtDaysToExpiry: 0, rollWhenStrikeTested: false, stopLossMultiple: 4 },
    });
    expect(json["fill"]).toEqual({ spreadFraction: 0.25, commissionPerContract: 0 });
    expect(json["data"]).toEqual({ riskFreeRate: 0.04, spreadPercent: 5, strikeBandPercent: 10, feed: "synthetic" });
    expect(json["thinBelow"]).toBe(20);
    expect(json["progress"]).toEqual({ step: "loading", done: 1, total: 2 });
    expect(json["dataFrom"]).toBeNull();
  });

  it("should write each cycle with its legs and the equity curve", () => {
    const view: BacktestRunView = {
      summary,
      rules: RuleSet.default,
      fill: FillModel.default,
      data: new BacktestDataSettings(),
      dataFrom: DateOnly.of(2026, 1, 5),
      dataTo: DateOnly.of(2026, 4, 30),
      assumptions: [],
      thinBelow,
      progress: null,
      cycles: [
        {
          underlying: "ACME",
          openedOn: DateOnly.of(2026, 1, 5),
          closedOn: null,
          collateral: d("10000.000000"),
          netPremium: d("125.000000"),
          dividends: d("0.000000"),
          realizedPnl: null,
          realizedReturn: null,
          legs: [sale],
        },
      ],
      equity: [{ date: DateOnly.of(2026, 1, 5), equity: d("1000000.00") }],
    };

    const json = backtestRunJson(view);

    expect(json["dataFrom"]).toBe("2026-01-05");
    expect(json["progress"]).toBeNull();
    expect(json["cycles"]).toEqual([
      {
        underlying: "ACME",
        openedOn: "2026-01-05",
        closedOn: null,
        collateral: 10000,
        netPremium: 125,
        dividends: 0,
        realizedPnl: null,
        realizedReturn: null,
        legs: JSON.parse(legsJson([sale])) as unknown[],
      },
    ]);
    expect(json["equity"]).toEqual([{ date: "2026-01-05", equity: 1000000 }]);
  });
});
