import { type Kysely, sql } from "kysely";

import { CycleStore, type RuleRow } from "../positions/cycle-store.js";

// reference: REQUIREMENTS.md FR-4, FR-5 (D-6);

/** What a scan run is doing, as `RunStatus` stores it (the enum name). */
export const RunStatus = {
  running: "Running",
  complete: "Complete",
  partial: "Partial",
  cancelled: "Cancelled",
  failed: "Failed",
} as const;

export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];

/** What started a run, as `ScanTrigger` stores it. */
export const ScanTrigger = {
  scheduled: "Scheduled",
  onDemand: "OnDemand",
} as const;

export type ScanTrigger = (typeof ScanTrigger)[keyof typeof ScanTrigger];

/** How live a value was, as `DataFreshness` stores it; the order is least live last. */
export const DataFreshness = {
  live: "Live",
  delayed: "Delayed",
  simulated: "Simulated",
} as const;

export type DataFreshness = (typeof DataFreshness)[keyof typeof DataFreshness];

/** One `ScanRun` row. Money and ids are the text Postgres returns; a value not read yet is null. */
export interface ScanRunRow {
  readonly id: string;
  readonly startedAt: Date;
  completedAt: Date | null;
  status: RunStatus;
  readonly trigger: ScanTrigger;
  readonly cashBudget: string;
  readonly filterJson: string;
  readonly savedRuleSetId: string;
  universeSize: number;
  tickersRead: number;
  stopReason: string | null;
  startTicker: string | null;
  nextTicker: string | null;
  freshness: DataFreshness | null;
  quotedAt: Date | null;
}

/** One `ScanCandidate` row as written; the store gives it an id. */
export interface NewScanCandidate {
  readonly underlying: string;
  readonly underlyingPrice: string;
  readonly strike: string;
  readonly expiry: string;
  readonly dte: number;
  readonly delta: string | null;
  readonly premiumPerShare: string;
  readonly spreadPercent: string;
  readonly openInterest: number | null;
  readonly collateral: string;
  readonly projectedAnnualizedReturn: string;
  readonly freshness: DataFreshness;
  readonly quotedAt: Date;
  readonly closesJson: string;
  readonly liquidityJson: string;
}

export interface ScanCandidateRow extends NewScanCandidate {
  readonly id: string;
  readonly scanRunId: string;
}

/** A run with its rule set and every candidate it stored, for the views. */
export interface LoadedScanRun {
  readonly run: ScanRunRow;
  readonly ruleSet: RuleRow;
  readonly candidates: readonly ScanCandidateRow[];
}

/** What an earlier scan of the same put kept: the vendor has no history of open interest or spread. */
export interface ShownPut {
  readonly quotedAt: Date;
  readonly openInterest: number | null;
  readonly spreadPercent: string;
}

interface ScanDatabase {
  ScanRun: { Id: string };
}

interface RunRecord {
  Id: string;
  StartedAt: Date;
  CompletedAt: Date | null;
  Status: string;
  Trigger: string;
  CashBudget: string;
  FilterJson: string;
  SavedRuleSetId: string;
  UniverseSize: number;
  TickersRead: number;
  StopReason: string | null;
  StartTicker: string | null;
  NextTicker: string | null;
  Freshness: string | null;
  QuotedAt: Date | null;
}

interface CandidateRecord {
  Id: string;
  ScanRunId: string;
  Underlying: string;
  UnderlyingPrice: string;
  Strike: string;
  Expiry: string;
  Dte: number;
  Delta: string | null;
  PremiumPerShare: string;
  SpreadPercent: string;
  OpenInterest: number | null;
  Collateral: string;
  ProjectedAnnualizedReturn: string;
  Freshness: string;
  QuotedAt: Date;
  ClosesJson: string;
  LiquidityJson: string;
}

const runColumns = sql`
  "Id", "StartedAt", "CompletedAt", "Status", "Trigger", "CashBudget", "FilterJson"::text AS "FilterJson",
  "SavedRuleSetId", "UniverseSize", "TickersRead", "StopReason", "StartTicker", "NextTicker", "Freshness", "QuotedAt"
`;

/**
 * The scan tables of `001_initial` over Kysely, sharing the positions store's pool (one database, D-9). Reads and
 * writes stored scans only; nothing here reaches the market or places an order (D-8).
 */
export class ScanStore {
  private readonly db: Kysely<ScanDatabase>;
  private readonly rules: CycleStore;

  private constructor(db: Kysely<ScanDatabase>, rules: CycleStore) {
    this.db = db;
    this.rules = rules;
  }

  /** The scan store on the same connection as `cycles`. */
  static over(cycles: CycleStore): ScanStore {
    return new ScanStore(cycles.db as unknown as Kysely<ScanDatabase>, cycles);
  }

  /** Runs `work` in one transaction, so a candidate and the run's progress are stored together. */
  transaction<T>(work: (store: ScanStore) => Promise<T>): Promise<T> {
    return this.rules.transaction((rules) => work(ScanStore.over(rules)));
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

  async insertRun(row: Omit<ScanRunRow, "id">): Promise<ScanRunRow> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "ScanRun" (
        "StartedAt", "CompletedAt", "Status", "Trigger", "CashBudget", "FilterJson", "SavedRuleSetId",
        "UniverseSize", "TickersRead", "StopReason", "StartTicker", "NextTicker", "Freshness", "QuotedAt"
      ) VALUES (
        ${row.startedAt}, ${row.completedAt}, ${row.status}, ${row.trigger}, ${row.cashBudget},
        ${row.filterJson}::jsonb, ${row.savedRuleSetId}, ${row.universeSize}, ${row.tickersRead}, ${row.stopReason},
        ${row.startTicker}, ${row.nextTicker}, ${row.freshness}, ${row.quotedAt}
      ) RETURNING "Id"
    `.execute(this.db);
    const id = inserted.rows[0]?.Id;
    if (id === undefined) {
      throw new Error("The scan run was not stored.");
    }
    return { ...row, id };
  }

  /** Stores how far a run got and how it ended. */
  async updateRun(run: ScanRunRow): Promise<void> {
    await sql`
      UPDATE "ScanRun" SET
        "CompletedAt" = ${run.completedAt}, "Status" = ${run.status}, "UniverseSize" = ${run.universeSize},
        "TickersRead" = ${run.tickersRead}, "StopReason" = ${run.stopReason}, "StartTicker" = ${run.startTicker},
        "NextTicker" = ${run.nextTicker}, "Freshness" = ${run.freshness}, "QuotedAt" = ${run.quotedAt}
      WHERE "Id" = ${run.id}
    `.execute(this.db);
  }

  async insertCandidate(runId: string, candidate: NewScanCandidate): Promise<string> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "ScanCandidate" (
        "ScanRunId", "Underlying", "UnderlyingPrice", "Strike", "Expiry", "Dte", "Delta", "PremiumPerShare",
        "SpreadPercent", "OpenInterest", "Collateral", "ProjectedAnnualizedReturn", "Freshness", "QuotedAt",
        "ClosesJson", "LiquidityJson"
      ) VALUES (
        ${runId}, ${candidate.underlying}, ${candidate.underlyingPrice}, ${candidate.strike}, ${candidate.expiry},
        ${candidate.dte}, ${candidate.delta}, ${candidate.premiumPerShare}, ${candidate.spreadPercent},
        ${candidate.openInterest}, ${candidate.collateral}, ${candidate.projectedAnnualizedReturn},
        ${candidate.freshness}, ${candidate.quotedAt}, ${candidate.closesJson}::jsonb, ${candidate.liquidityJson}::jsonb
      ) RETURNING "Id"
    `.execute(this.db);
    const id = inserted.rows[0]?.Id;
    if (id === undefined) {
      throw new Error("The scan candidate was not stored.");
    }
    return id;
  }

  async runById(id: string): Promise<ScanRunRow | null> {
    const rows = await sql<RunRecord>`SELECT ${runColumns} FROM "ScanRun" WHERE "Id" = ${id}`.execute(this.db);
    const row = rows.rows[0];
    return row === undefined ? null : runRow(row);
  }

  /** A run with its rule set and candidates; null when none has that id. */
  async load(id: string): Promise<LoadedScanRun | null> {
    const run = await this.runById(id);
    if (run === null) {
      return null;
    }
    const ruleSet = await this.ruleById(run.savedRuleSetId);
    if (ruleSet === null) {
      throw new Error("A stored run's rule set is missing.");
    }
    const rows = await sql<CandidateRecord>`
      SELECT "Id", "ScanRunId", "Underlying", "UnderlyingPrice", "Strike", "Expiry"::text AS "Expiry", "Dte", "Delta",
        "PremiumPerShare", "SpreadPercent", "OpenInterest", "Collateral", "ProjectedAnnualizedReturn", "Freshness",
        "QuotedAt", "ClosesJson"::text AS "ClosesJson", "LiquidityJson"::text AS "LiquidityJson"
      FROM "ScanCandidate" WHERE "ScanRunId" = ${id} ORDER BY "Id"
    `.execute(this.db);
    return { run, ruleSet, candidates: rows.rows.map(candidateRow) };
  }

  /** The newest run before `runId` that is no longer running and read the universe: the one a run resumes from. */
  async previousRead(runId: string): Promise<ScanRunRow | null> {
    const rows = await sql<RunRecord>`
      SELECT ${runColumns} FROM "ScanRun"
      WHERE "Id" < ${runId} AND "Status" <> ${RunStatus.running} AND "UniverseSize" > 0
      ORDER BY "Id" DESC LIMIT 1
    `.execute(this.db);
    const row = rows.rows[0];
    return row === undefined ? null : runRow(row);
  }

  /** The id of the newest run that has ended, by start time then id; null before one has. */
  async latestEndedId(): Promise<string | null> {
    const rows = await sql<{ Id: string }>`
      SELECT "Id" FROM "ScanRun" WHERE "Status" <> ${RunStatus.running}
      ORDER BY "StartedAt" DESC, "Id" DESC LIMIT 1
    `.execute(this.db);
    return rows.rows[0]?.Id ?? null;
  }

  /** The filter document of the newest run, ended or not; null before any run. */
  async newestFilterJson(): Promise<string | null> {
    const rows = await sql<{ FilterJson: string }>`
      SELECT "FilterJson"::text AS "FilterJson" FROM "ScanRun" ORDER BY "StartedAt" DESC, "Id" DESC LIMIT 1
    `.execute(this.db);
    return rows.rows[0]?.FilterJson ?? null;
  }

  async runningRuns(): Promise<ScanRunRow[]> {
    const rows = await sql<RunRecord>`
      SELECT ${runColumns} FROM "ScanRun" WHERE "Status" = ${RunStatus.running} ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map(runRow);
  }

  /**
   * One batch of the retention purge, as the .NET version's `PurgeOneBatchAsync`: at most `batchSize` candidates of
   * runs that started before `cutoff` and that no Wheel cycle links (FR-10), then at most that many such runs left
   * with no candidates, then at most that many put paths no remaining candidate shows. Each delete checks its
   * condition again, so a cycle linked between the read and the delete keeps its candidate.
   */
  async purgeOneBatch(cutoff: Date, batchSize: number): Promise<{ candidates: number; runs: number; paths: number }> {
    const unlinked = sql`NOT EXISTS (SELECT 1 FROM "WheelCycle" w WHERE w."ScanCandidateId" = c."Id")`;
    const candidates = await sql`
      DELETE FROM "ScanCandidate" c
      WHERE c."Id" IN (
        SELECT c."Id" FROM "ScanCandidate" c JOIN "ScanRun" r ON r."Id" = c."ScanRunId"
        WHERE r."StartedAt" < ${cutoff} AND ${unlinked}
        ORDER BY c."Id" LIMIT ${batchSize}
      ) AND ${unlinked}
    `.execute(this.db);
    const empty = sql`NOT EXISTS (SELECT 1 FROM "ScanCandidate" c WHERE c."ScanRunId" = r."Id")`;
    const runs = await sql`
      DELETE FROM "ScanRun" r
      WHERE r."Id" IN (
        SELECT r."Id" FROM "ScanRun" r WHERE r."StartedAt" < ${cutoff} AND ${empty} ORDER BY r."Id" LIMIT ${batchSize}
      ) AND ${empty}
    `.execute(this.db);
    const unshown = sql`NOT EXISTS (
      SELECT 1 FROM "ScanCandidate" c
      WHERE c."Underlying" = p."Underlying" AND c."Expiry" = p."Expiry" AND c."Strike" = p."Strike"
    )`;
    const paths = await sql`
      DELETE FROM "PutPath" p
      WHERE p."Id" IN (SELECT p."Id" FROM "PutPath" p WHERE ${unshown} ORDER BY p."Id" LIMIT ${batchSize})
        AND ${unshown}
    `.execute(this.db);
    return {
      candidates: Number(candidates.numAffectedRows ?? 0n),
      runs: Number(runs.numAffectedRows ?? 0n),
      paths: Number(paths.numAffectedRows ?? 0n),
    };
  }

  /** Every earlier showing of one put quoted at or after `since`. */
  async shownSince(underlying: string, strike: string, expiry: string, since: Date): Promise<ShownPut[]> {
    const rows = await sql<{ QuotedAt: Date; OpenInterest: number | null; SpreadPercent: string }>`
      SELECT "QuotedAt", "OpenInterest", "SpreadPercent" FROM "ScanCandidate"
      WHERE "Underlying" = ${underlying} AND "Strike" = ${strike} AND "Expiry" = ${expiry}::date
        AND "QuotedAt" >= ${since}
      ORDER BY "Id"
    `.execute(this.db);
    return rows.rows.map((row) => ({
      quotedAt: row.QuotedAt,
      openInterest: row.OpenInterest,
      spreadPercent: row.SpreadPercent,
    }));
  }
}

function runRow(row: RunRecord): ScanRunRow {
  return {
    id: row.Id,
    startedAt: row.StartedAt,
    completedAt: row.CompletedAt,
    status: row.Status as RunStatus,
    trigger: row.Trigger as ScanTrigger,
    cashBudget: row.CashBudget,
    filterJson: row.FilterJson,
    savedRuleSetId: row.SavedRuleSetId,
    universeSize: row.UniverseSize,
    tickersRead: row.TickersRead,
    stopReason: row.StopReason,
    startTicker: row.StartTicker,
    nextTicker: row.NextTicker,
    freshness: row.Freshness as DataFreshness | null,
    quotedAt: row.QuotedAt,
  };
}

function candidateRow(row: CandidateRecord): ScanCandidateRow {
  return {
    id: row.Id,
    scanRunId: row.ScanRunId,
    underlying: row.Underlying,
    underlyingPrice: row.UnderlyingPrice,
    strike: row.Strike,
    expiry: row.Expiry,
    dte: row.Dte,
    delta: row.Delta,
    premiumPerShare: row.PremiumPerShare,
    spreadPercent: row.SpreadPercent,
    openInterest: row.OpenInterest,
    collateral: row.Collateral,
    projectedAnnualizedReturn: row.ProjectedAnnualizedReturn,
    freshness: row.Freshness as DataFreshness,
    quotedAt: row.QuotedAt,
    closesJson: row.ClosesJson,
    liquidityJson: row.LiquidityJson,
  };
}
