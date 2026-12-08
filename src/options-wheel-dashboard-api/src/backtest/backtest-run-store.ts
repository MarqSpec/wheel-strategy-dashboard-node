import { type Kysely, sql } from "kysely";

import { CycleStore, type RuleRow } from "../positions/cycle-store.js";
import { type DataFreshness, RunStatus } from "../scanner/scan-store.js";

// reference: REQUIREMENTS.md FR-14, FR-15;
// The `BacktestRun` and `BacktestCycle` tables of `001_initial`, as the wheel's `WheelDbContext` reads and writes them
// for `BacktestService`. Money and ids are the text Postgres returns; dates are `yyyy-MM-dd`.

/** One `BacktestRun` row, with its rule set's current name. A value not stored yet is null. */
export interface BacktestRunRow {
  readonly id: string;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly status: RunStatus;
  readonly stopReason: string | null;
  readonly savedRuleSetId: string;
  /** The joined rule set's name as it stands now; empty when it is missing. */
  readonly ruleSetName: string;
  readonly tickers: readonly string[];
  readonly fromDate: string;
  readonly toDate: string;
  readonly startingCash: string;
  readonly rulesJson: string;
  readonly fillModelJson: string;
  readonly dataSettingsJson: string;
  readonly assumptionsJson: string;
  readonly freshness: DataFreshness | null;
  readonly dataFromDate: string | null;
  readonly dataToDate: string | null;
  readonly endingEquity: string | null;
  readonly totalReturn: string | null;
  readonly annualizedReturn: string | null;
  readonly maxDrawdown: string | null;
  readonly assignmentCount: number | null;
  readonly calledAwayCount: number | null;
  readonly closedCycleCount: number | null;
  readonly tradingDays: number | null;
  readonly equityJson: string | null;
}

/** A run as `StartAsync` stores it: running, with every input. */
export interface NewBacktestRun {
  readonly startedAt: Date;
  readonly savedRuleSetId: string;
  readonly tickers: readonly string[];
  readonly fromDate: string;
  readonly toDate: string;
  readonly startingCash: string;
  readonly rulesJson: string;
  readonly fillModelJson: string;
  readonly dataSettingsJson: string;
  readonly assumptionsJson: string;
}

/** What a completed run came to, as `Store` sets it. */
export interface BacktestRunResult {
  readonly freshness: DataFreshness;
  readonly dataFromDate: string | null;
  readonly dataToDate: string | null;
  readonly endingEquity: string;
  readonly totalReturn: string;
  readonly annualizedReturn: string | null;
  readonly maxDrawdown: string;
  readonly assignmentCount: number;
  readonly calledAwayCount: number;
  readonly closedCycleCount: number;
  readonly tradingDays: number;
  readonly equityJson: string;
}

/** One `BacktestCycle` row as written; the store gives it an id. */
export interface NewBacktestCycle {
  readonly underlying: string;
  readonly openedOn: string;
  readonly closedOn: string | null;
  readonly collateral: string;
  readonly premiumCollected: string;
  readonly dividends: string;
  readonly realizedPnl: string | null;
  readonly realizedReturn: string | null;
  readonly legsJson: string;
}

export interface BacktestCycleRow extends NewBacktestCycle {
  readonly id: string;
}

interface BacktestDatabase {
  BacktestRun: { Id: string };
}

interface RunRecord {
  Id: string;
  StartedAt: Date;
  CompletedAt: Date | null;
  Status: string;
  StopReason: string | null;
  SavedRuleSetId: string;
  RuleSetName: string | null;
  Tickers: string[];
  FromDate: string;
  ToDate: string;
  StartingCash: string;
  RulesJson: string;
  FillModelJson: string;
  DataSettingsJson: string;
  AssumptionsJson: string;
  Freshness: string | null;
  DataFromDate: string | null;
  DataToDate: string | null;
  EndingEquity: string | null;
  TotalReturn: string | null;
  AnnualizedReturn: string | null;
  MaxDrawdown: string | null;
  AssignmentCount: number | null;
  CalledAwayCount: number | null;
  ClosedCycleCount: number | null;
  TradingDays: number | null;
  EquityJson: string | null;
}

interface CycleRecord {
  Id: string;
  Underlying: string;
  OpenedOn: string;
  ClosedOn: string | null;
  Collateral: string;
  PremiumCollected: string;
  Dividends: string;
  RealizedPnl: string | null;
  RealizedReturn: string | null;
  LegsJson: string;
}

const runSelect = sql`
  SELECT r."Id", r."StartedAt", r."CompletedAt", r."Status", r."StopReason", r."SavedRuleSetId", s."Name" AS "RuleSetName",
    r."Tickers", r."FromDate"::text AS "FromDate", r."ToDate"::text AS "ToDate", r."StartingCash",
    r."RulesJson"::text AS "RulesJson", r."FillModelJson"::text AS "FillModelJson",
    r."DataSettingsJson"::text AS "DataSettingsJson", r."AssumptionsJson"::text AS "AssumptionsJson", r."Freshness",
    r."DataFromDate"::text AS "DataFromDate", r."DataToDate"::text AS "DataToDate", r."EndingEquity", r."TotalReturn",
    r."AnnualizedReturn", r."MaxDrawdown", r."AssignmentCount", r."CalledAwayCount", r."ClosedCycleCount",
    r."TradingDays", r."EquityJson"::text AS "EquityJson"
  FROM "BacktestRun" r LEFT JOIN "SavedRuleSet" s ON s."Id" = r."SavedRuleSetId"
`;

/**
 * The backtest run tables over Kysely, sharing the positions store's pool (one database, D-9). Reads and writes
 * stored runs only; nothing here reaches the market or places an order (D-8).
 */
export class BacktestRunStore {
  private constructor(
    private readonly db: Kysely<BacktestDatabase>,
    private readonly rules: CycleStore,
  ) {}

  /** The run store on the same connection as `cycles`. */
  static over(cycles: CycleStore): BacktestRunStore {
    return new BacktestRunStore(cycles.db as unknown as Kysely<BacktestDatabase>, cycles);
  }

  /** Runs `work` in one transaction, so a run's result and its cycles are stored together. */
  transaction<T>(work: (store: BacktestRunStore) => Promise<T>): Promise<T> {
    return this.rules.transaction((rules) => work(BacktestRunStore.over(rules)));
  }

  ruleById(id: string): Promise<RuleRow | null> {
    return this.rules.ruleById(id);
  }

  ruleByName(name: string): Promise<RuleRow | null> {
    return this.rules.ruleByName(name);
  }

  insertDefaultRule(createdAt: Date): Promise<RuleRow> {
    return this.rules.insertDefaultRule(createdAt);
  }

  /** Stores a new run as running; returns its id. */
  async insertRun(run: NewBacktestRun): Promise<string> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "BacktestRun" (
        "StartedAt", "Status", "SavedRuleSetId", "Tickers", "FromDate", "ToDate", "StartingCash", "RulesJson",
        "FillModelJson", "DataSettingsJson", "AssumptionsJson"
      ) VALUES (
        ${run.startedAt}, ${RunStatus.running}, ${run.savedRuleSetId}, ${[...run.tickers]}::text[],
        ${run.fromDate}::date, ${run.toDate}::date, ${run.startingCash}, ${run.rulesJson}::jsonb,
        ${run.fillModelJson}::jsonb, ${run.dataSettingsJson}::jsonb, ${run.assumptionsJson}::jsonb
      ) RETURNING "Id"
    `.execute(this.db);
    const id = inserted.rows[0]?.Id;
    if (id === undefined) {
      throw new Error("The backtest run was not stored.");
    }
    return id;
  }

  async runById(id: string): Promise<BacktestRunRow | null> {
    const rows = await sql<RunRecord>`${runSelect} WHERE r."Id" = ${id}`.execute(this.db);
    const row = rows.rows[0];
    return row === undefined ? null : runRow(row);
  }

  /** The newest `limit` runs, by start time then id. */
  async newestRuns(limit: number): Promise<BacktestRunRow[]> {
    const rows = await sql<RunRecord>`
      ${runSelect} ORDER BY r."StartedAt" DESC, r."Id" DESC LIMIT ${limit}
    `.execute(this.db);
    return rows.rows.map(runRow);
  }

  /** Every cycle of one run, in the order they were stored. */
  async cycles(runId: string): Promise<BacktestCycleRow[]> {
    const rows = await sql<CycleRecord>`
      SELECT "Id", "Underlying", "OpenedOn"::text AS "OpenedOn", "ClosedOn"::text AS "ClosedOn", "Collateral",
        "PremiumCollected", "Dividends", "RealizedPnl", "RealizedReturn", "LegsJson"::text AS "LegsJson"
      FROM "BacktestCycle" WHERE "BacktestRunId" = ${runId} ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map((row) => ({
      id: row.Id,
      underlying: row.Underlying,
      openedOn: row.OpenedOn,
      closedOn: row.ClosedOn,
      collateral: row.Collateral,
      premiumCollected: row.PremiumCollected,
      dividends: row.Dividends,
      realizedPnl: row.RealizedPnl,
      realizedReturn: row.RealizedReturn,
      legsJson: row.LegsJson,
    }));
  }

  /** How many cycles each of `runIds` has; a run with none is left out. */
  async cycleCounts(runIds: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (runIds.length === 0) {
      return counts;
    }
    const rows = await sql<{ BacktestRunId: string; Count: number }>`
      SELECT "BacktestRunId", COUNT(*)::int AS "Count" FROM "BacktestCycle"
      WHERE "BacktestRunId" = ANY(${[...runIds]}::bigint[]) GROUP BY "BacktestRunId"
    `.execute(this.db);
    for (const row of rows.rows) {
      counts.set(row.BacktestRunId, row.Count);
    }
    return counts;
  }

  /** Stores what a run came to and each of its cycles. Call it inside `transaction`. */
  async storeResult(runId: string, result: BacktestRunResult, cycles: readonly NewBacktestCycle[]): Promise<void> {
    await sql`
      UPDATE "BacktestRun" SET
        "Freshness" = ${result.freshness}, "DataFromDate" = ${result.dataFromDate}::date,
        "DataToDate" = ${result.dataToDate}::date, "EndingEquity" = ${result.endingEquity},
        "TotalReturn" = ${result.totalReturn}, "AnnualizedReturn" = ${result.annualizedReturn},
        "MaxDrawdown" = ${result.maxDrawdown}, "AssignmentCount" = ${result.assignmentCount},
        "CalledAwayCount" = ${result.calledAwayCount}, "ClosedCycleCount" = ${result.closedCycleCount},
        "TradingDays" = ${result.tradingDays}, "EquityJson" = ${result.equityJson}::jsonb
      WHERE "Id" = ${runId}
    `.execute(this.db);
    for (const cycle of cycles) {
      await sql`
        INSERT INTO "BacktestCycle" (
          "BacktestRunId", "Underlying", "OpenedOn", "ClosedOn", "Collateral", "PremiumCollected", "Dividends",
          "RealizedPnl", "RealizedReturn", "LegsJson"
        ) VALUES (
          ${runId}, ${cycle.underlying}, ${cycle.openedOn}::date, ${cycle.closedOn}::date, ${cycle.collateral},
          ${cycle.premiumCollected}, ${cycle.dividends}, ${cycle.realizedPnl}, ${cycle.realizedReturn},
          ${cycle.legsJson}::jsonb
        )
      `.execute(this.db);
    }
  }

  /** Stores how a run ended. */
  async finish(runId: string, status: RunStatus, stopReason: string | null, completedAt: Date): Promise<void> {
    await sql`
      UPDATE "BacktestRun" SET "Status" = ${status}, "StopReason" = ${stopReason}, "CompletedAt" = ${completedAt}
      WHERE "Id" = ${runId}
    `.execute(this.db);
  }

  /** Closes every run still running with `stopReason`; returns how many. */
  async closeRunning(status: RunStatus, stopReason: string, completedAt: Date): Promise<number> {
    const closed = await sql`
      UPDATE "BacktestRun" SET "Status" = ${status}, "StopReason" = ${stopReason}, "CompletedAt" = ${completedAt}
      WHERE "Status" = ${RunStatus.running}
    `.execute(this.db);
    return Number(closed.numAffectedRows ?? 0n);
  }
}

function runRow(row: RunRecord): BacktestRunRow {
  return {
    id: row.Id,
    startedAt: row.StartedAt,
    completedAt: row.CompletedAt,
    status: row.Status as RunStatus,
    stopReason: row.StopReason,
    savedRuleSetId: row.SavedRuleSetId,
    ruleSetName: row.RuleSetName ?? "",
    tickers: row.Tickers,
    fromDate: row.FromDate,
    toDate: row.ToDate,
    startingCash: row.StartingCash,
    rulesJson: row.RulesJson,
    fillModelJson: row.FillModelJson,
    dataSettingsJson: row.DataSettingsJson,
    assumptionsJson: row.AssumptionsJson,
    freshness: row.Freshness as DataFreshness | null,
    dataFromDate: row.DataFromDate,
    dataToDate: row.DataToDate,
    endingEquity: row.EndingEquity,
    totalReturn: row.TotalReturn,
    annualizedReturn: row.AnnualizedReturn,
    maxDrawdown: row.MaxDrawdown,
    assignmentCount: row.AssignmentCount,
    calledAwayCount: row.CalledAwayCount,
    closedCycleCount: row.ClosedCycleCount,
    tradingDays: row.TradingDays,
    equityJson: row.EquityJson,
  };
}
