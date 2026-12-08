import { Kysely, PostgresDialect, sql, type SqlBool } from "kysely";

export { sql };
import pg from "pg";

import { attachPoolErrorListener, type PoolErrorLog } from "../db/pool-errors.js";

/** The rows the positions service reads and writes. The tables are the EF names from `001_initial`. */
export interface RuleRow {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;
  readonly profitTakePercent: string;
  readonly rollAtDaysToExpiry: number;
  readonly rollWhenStrikeTested: boolean;
  readonly stopLossMultiple: string;
  readonly maxDaysToExpiry: number;
  readonly maxDelta: string;
  readonly maxSpreadPercent: string;
  readonly minDaysToExpiry: number;
  readonly minDelta: string;
  readonly minOpenInterest: number;
}

export interface CandidateRow {
  readonly id: string;
  readonly underlying: string;
  readonly quotedAt: Date;
  readonly underlyingPrice: string;
  readonly freshness: string;
}

export interface RevisionRow {
  readonly id: string;
  readonly change: string;
  readonly changedAt: Date;
  readonly reason: string | null;
  readonly kind: string;
  readonly filledAt: Date;
  readonly right: string;
  readonly strike: string;
  readonly expiry: string;
  readonly contracts: number;
  readonly premiumPerShare: string;
  readonly buyBackPerShare: string;
  readonly fees: string;
}

export interface CycleRevisionRow {
  readonly id: string;
  readonly change: string;
  readonly changedAt: Date;
  readonly reason: string | null;
}

export interface LegRow {
  id: string;
  kind: string;
  right: string;
  strike: string;
  expiry: string;
  contracts: number;
  premiumPerShare: string;
  buyBackPerShare: string;
  fees: string;
  filledAt: Date;
  underlying: string;
  replacesLegId: string | null;
  voidedAt: Date | null;
  voidReason: string | null;
  revisions: RevisionRow[];
}

export interface CycleRow {
  id: string;
  underlying: string;
  openedAt: Date;
  closedAt: Date | null;
  voidedAt: Date | null;
  voidReason: string | null;
  savedRuleSetId: string;
  scanCandidateId: string | null;
  ruleSet: RuleRow;
  scanCandidate: CandidateRow | null;
  legs: LegRow[];
  revisions: CycleRevisionRow[];
}

interface Database {
  WheelCycle: { Id: string };
}

export type CycleFilterName = "all" | "open" | "closed" | "void";

/** Kysely over the existing wheel tables. No new migration: `001_initial` already has them. */
export class CycleStore {
  readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  /**
   * The API's one long-lived pool. A connection the database drops is logged by type and code and discarded, and the
   * process keeps running (`attachPoolErrorListener`).
   */
  static open(connectionString: string, log?: PoolErrorLog): CycleStore {
    const pool = attachPoolErrorListener(new pg.Pool({ connectionString }), "api", log);
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    return new CycleStore(db);
  }

  async close(): Promise<void> {
    await this.db.destroy();
  }

  transaction<T>(run: (store: CycleStore) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((trx) => run(new CycleStore(trx)));
  }

  async replacesOf(legId: string): Promise<string | null> {
    const rows = await sql<{ ReplacesLegId: string | null }>`
      SELECT "ReplacesLegId" FROM "Leg" WHERE "Id" = ${legId}
    `.execute(this.db);
    return rows.rows[0]?.ReplacesLegId ?? null;
  }

  async lock(cycleId: string): Promise<void> {
    await sql`SELECT 1 FROM "WheelCycle" WHERE "Id" = ${cycleId} FOR UPDATE`.execute(this.db);
  }

  async listIds(filter: CycleFilterName, limit: number, cursor: string | null): Promise<string[]> {
    const state =
      filter === "open"
        ? sql<SqlBool>`"ClosedAt" IS NULL AND "VoidedAt" IS NULL`
        : filter === "closed"
          ? sql<SqlBool>`"ClosedAt" IS NOT NULL AND "VoidedAt" IS NULL`
          : filter === "void"
            ? sql<SqlBool>`"VoidedAt" IS NOT NULL`
            : sql<SqlBool>`TRUE`;
    const after = cursor === null ? sql<SqlBool>`TRUE` : sql<SqlBool>`"Id" < CAST(${cursor} AS bigint)`;
    const rows = await sql<{ Id: string }>`
      SELECT "Id" FROM "WheelCycle" WHERE ${state} AND ${after} ORDER BY "Id" DESC LIMIT ${limit}
    `.execute(this.db);
    return rows.rows.map((row) => row.Id);
  }

  async load(cycleId: string): Promise<CycleRow | null> {
    const cycles = await sql<{
      Id: string;
      Underlying: string;
      OpenedAt: Date;
      ClosedAt: Date | null;
      VoidedAt: Date | null;
      VoidReason: string | null;
      SavedRuleSetId: string;
      ScanCandidateId: string | null;
    }>`SELECT * FROM "WheelCycle" WHERE "Id" = ${cycleId}`.execute(this.db);
    const cycle = cycles.rows[0];
    if (cycle === undefined) {
      return null;
    }
    const rule = await this.ruleById(cycle.SavedRuleSetId);
    if (rule === null) {
      return null;
    }
    const candidate = cycle.ScanCandidateId === null ? null : await this.candidateById(cycle.ScanCandidateId);
    const legs = await this.legsOf(cycle.Id);
    const revisions = await sql<{
      Id: string;
      Change: string;
      ChangedAt: Date;
      Reason: string | null;
    }>`
      SELECT "Id", "Change", "ChangedAt", "Reason" FROM "CycleRevision"
      WHERE "WheelCycleId" = ${cycle.Id} ORDER BY "ChangedAt", "Id"
    `.execute(this.db);
    return {
      id: cycle.Id,
      underlying: cycle.Underlying,
      openedAt: cycle.OpenedAt,
      closedAt: cycle.ClosedAt,
      voidedAt: cycle.VoidedAt,
      voidReason: cycle.VoidReason,
      savedRuleSetId: cycle.SavedRuleSetId,
      scanCandidateId: cycle.ScanCandidateId,
      ruleSet: rule,
      scanCandidate: candidate,
      legs,
      revisions: revisions.rows.map((row) => ({
        id: row.Id,
        change: row.Change,
        changedAt: row.ChangedAt,
        reason: row.Reason,
      })),
    };
  }

  async insertCycle(row: {
    underlying: string;
    openedAt: Date;
    savedRuleSetId: string;
    scanCandidateId: string | null;
  }): Promise<string> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "WheelCycle" ("Underlying", "OpenedAt", "SavedRuleSetId", "ScanCandidateId")
      VALUES (${row.underlying}, ${row.openedAt}, ${row.savedRuleSetId}, ${row.scanCandidateId})
      RETURNING "Id"
    `.execute(this.db);
    return inserted.rows[0]?.Id ?? "";
  }

  async updateCycle(row: CycleRow): Promise<void> {
    await sql`
      UPDATE "WheelCycle" SET
        "Underlying" = ${row.underlying},
        "OpenedAt" = ${row.openedAt},
        "ClosedAt" = ${row.closedAt},
        "VoidedAt" = ${row.voidedAt},
        "VoidReason" = ${row.voidReason},
        "SavedRuleSetId" = ${row.savedRuleSetId},
        "ScanCandidateId" = ${row.scanCandidateId}
      WHERE "Id" = ${row.id}
    `.execute(this.db);
  }

  async insertLeg(cycleId: string, leg: LegRow): Promise<string> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "Leg" (
        "WheelCycleId", "Underlying", "Kind", "Right", "Strike", "Expiry", "Contracts",
        "PremiumPerShare", "BuyBackPerShare", "Fees", "FilledAt", "ReplacesLegId", "VoidedAt", "VoidReason"
      ) VALUES (
        ${cycleId}, ${leg.underlying}, ${leg.kind}, ${leg.right}, ${leg.strike}, ${leg.expiry}, ${leg.contracts},
        ${leg.premiumPerShare}, ${leg.buyBackPerShare}, ${leg.fees}, ${leg.filledAt}, ${leg.replacesLegId},
        ${leg.voidedAt}, ${leg.voidReason}
      ) RETURNING "Id"
    `.execute(this.db);
    return inserted.rows[0]?.Id ?? "";
  }

  async updateLeg(leg: LegRow): Promise<void> {
    await sql`
      UPDATE "Leg" SET
        "Kind" = ${leg.kind}, "Right" = ${leg.right}, "Strike" = ${leg.strike}, "Expiry" = ${leg.expiry},
        "Contracts" = ${leg.contracts}, "PremiumPerShare" = ${leg.premiumPerShare},
        "BuyBackPerShare" = ${leg.buyBackPerShare}, "Fees" = ${leg.fees}, "FilledAt" = ${leg.filledAt},
        "ReplacesLegId" = ${leg.replacesLegId}, "VoidedAt" = ${leg.voidedAt}, "VoidReason" = ${leg.voidReason},
        "Underlying" = ${leg.underlying}
      WHERE "Id" = ${leg.id}
    `.execute(this.db);
  }

  async insertLegRevision(legId: string, revision: RevisionRow): Promise<void> {
    await sql`
      INSERT INTO "LegRevision" (
        "LegId", "Change", "ChangedAt", "Reason", "Kind", "FilledAt", "Right", "Strike", "Expiry", "Contracts",
        "PremiumPerShare", "BuyBackPerShare", "Fees"
      ) VALUES (
        ${legId}, ${revision.change}, ${revision.changedAt}, ${revision.reason}, ${revision.kind}, ${revision.filledAt},
        ${revision.right}, ${revision.strike}, ${revision.expiry}, ${revision.contracts}, ${revision.premiumPerShare},
        ${revision.buyBackPerShare}, ${revision.fees}
      )
    `.execute(this.db);
  }

  async insertCycleRevision(cycleId: string, change: string, changedAt: Date, reason: string | null): Promise<void> {
    await sql`
      INSERT INTO "CycleRevision" ("WheelCycleId", "Change", "ChangedAt", "Reason")
      VALUES (${cycleId}, ${change}, ${changedAt}, ${reason})
    `.execute(this.db);
  }

  async ruleById(id: string): Promise<RuleRow | null> {
    const rows = await this.ruleQuery(sql<SqlBool>`"Id" = ${id}`);
    return rows[0] ?? null;
  }

  async ruleByName(name: string): Promise<RuleRow | null> {
    const rows = await this.ruleQuery(sql<SqlBool>`"Name" = ${name}`);
    return rows[0] ?? null;
  }

  async insertDefaultRule(createdAt: Date): Promise<RuleRow> {
    const inserted = await sql<{ Id: string }>`
      INSERT INTO "SavedRuleSet" (
        "Name", "CreatedAt", "ProfitTakePercent", "RollAtDaysToExpiry", "RollWhenStrikeTested", "StopLossMultiple",
        "MaxDaysToExpiry", "MaxDelta", "MaxSpreadPercent", "MinDaysToExpiry", "MinDelta", "MinOpenInterest"
      ) VALUES (
        'Default', ${createdAt}, 50, 21, true, 2, 45, 0.3, 10, 30, 0.2, 100
      ) RETURNING "Id"
    `.execute(this.db);
    const id = inserted.rows[0]?.Id ?? "";
    const rule = await this.ruleById(id);
    if (rule === null) {
      throw new Error("The default rule set was not stored.");
    }
    return rule;
  }

  async listRules(): Promise<RuleRow[]> {
    return this.ruleQuery(sql<SqlBool>`TRUE`, sql`ORDER BY "Name"`);
  }

  async candidateById(id: string): Promise<CandidateRow | null> {
    const rows = await sql<{
      Id: string;
      Underlying: string;
      QuotedAt: Date;
      UnderlyingPrice: string;
      Freshness: string;
    }>`
      SELECT "Id", "Underlying", "QuotedAt", "UnderlyingPrice", "Freshness" FROM "ScanCandidate" WHERE "Id" = ${id}
    `.execute(this.db);
    const row = rows.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      id: row.Id,
      underlying: row.Underlying,
      quotedAt: row.QuotedAt,
      underlyingPrice: row.UnderlyingPrice,
      freshness: row.Freshness,
    };
  }

  private async legsOf(cycleId: string): Promise<LegRow[]> {
    const rows = await sql<{
      Id: string;
      Kind: string;
      Right: string;
      Strike: string;
      Expiry: Date | string;
      Contracts: number;
      PremiumPerShare: string;
      BuyBackPerShare: string;
      Fees: string;
      FilledAt: Date;
      Underlying: string;
      ReplacesLegId: string | null;
      VoidedAt: Date | null;
      VoidReason: string | null;
    }>`
      SELECT * FROM "Leg" WHERE "WheelCycleId" = ${cycleId} ORDER BY "FilledAt", "Id"
    `.execute(this.db);
    const legs = rows.rows.map((row) => ({
      id: row.Id,
      kind: row.Kind,
      right: row.Right,
      strike: row.Strike,
      expiry: asDate(row.Expiry),
      contracts: row.Contracts,
      premiumPerShare: row.PremiumPerShare,
      buyBackPerShare: row.BuyBackPerShare,
      fees: row.Fees,
      filledAt: row.FilledAt,
      underlying: row.Underlying,
      replacesLegId: row.ReplacesLegId,
      voidedAt: row.VoidedAt,
      voidReason: row.VoidReason,
      revisions: [] as RevisionRow[],
    }));
    if (legs.length === 0) {
      return legs;
    }
    const revisions = await sql<{
      Id: string;
      LegId: string;
      Change: string;
      ChangedAt: Date;
      Reason: string | null;
      Kind: string;
      FilledAt: Date;
      Right: string;
      Strike: string;
      Expiry: Date | string;
      Contracts: number;
      PremiumPerShare: string;
      BuyBackPerShare: string;
      Fees: string;
    }>`SELECT * FROM "LegRevision" WHERE "LegId" = ANY(${legs.map((leg) => leg.id)}) ORDER BY "ChangedAt", "Id"`.execute(
      this.db,
    );
    for (const row of revisions.rows) {
      const leg = legs.find((item) => item.id === row.LegId);
      leg?.revisions.push({
        id: row.Id,
        change: row.Change,
        changedAt: row.ChangedAt,
        reason: row.Reason,
        kind: row.Kind,
        filledAt: row.FilledAt,
        right: row.Right,
        strike: row.Strike,
        expiry: asDate(row.Expiry),
        contracts: row.Contracts,
        premiumPerShare: row.PremiumPerShare,
        buyBackPerShare: row.BuyBackPerShare,
        fees: row.Fees,
      });
    }
    return legs;
  }

  private async ruleQuery(where: ReturnType<typeof sql<SqlBool>>, order = sql``): Promise<RuleRow[]> {
    const rows = await sql<{
      Id: string;
      Name: string;
      CreatedAt: Date;
      ProfitTakePercent: string;
      RollAtDaysToExpiry: number;
      RollWhenStrikeTested: boolean;
      StopLossMultiple: string;
      MaxDaysToExpiry: number;
      MaxDelta: string;
      MaxSpreadPercent: string;
      MinDaysToExpiry: number;
      MinDelta: string;
      MinOpenInterest: number;
    }>`SELECT * FROM "SavedRuleSet" WHERE ${where} ${order}`.execute(this.db);
    return rows.rows.map((row) => ({
      id: row.Id,
      name: row.Name,
      createdAt: row.CreatedAt,
      profitTakePercent: row.ProfitTakePercent,
      rollAtDaysToExpiry: row.RollAtDaysToExpiry,
      rollWhenStrikeTested: row.RollWhenStrikeTested,
      stopLossMultiple: row.StopLossMultiple,
      maxDaysToExpiry: row.MaxDaysToExpiry,
      maxDelta: row.MaxDelta,
      maxSpreadPercent: row.MaxSpreadPercent,
      minDaysToExpiry: row.MinDaysToExpiry,
      minDelta: row.MinDelta,
      minOpenInterest: row.MinOpenInterest,
    }));
  }
}

function asDate(value: Date | string): string {
  if (typeof value === "string") {
    return value.slice(0, 10);
  }
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${String(value.getFullYear())}-${month}-${day}`;
}
