import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { ScanRetentionJob, storePurge } from "../../options-wheel-dashboard-api/src/scanner/scan-retention.js";
import { ScanStore } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { readScanRetentionSettings } from "../../options-wheel-dashboard-api/src/scanner/scanner-config.js";

// reference: REQUIREMENTS.md FR-5 (D-6), FR-10;
// Ports the .NET version's ScanRetentionTests and ScanRetentionJobTests (integration): the purge against real rows on
// a throwaway migrated Postgres 17, emptied before each test.

const cutoff = new Date("2001-01-01T00:00:00.000Z");
const signal = new AbortController().signal;

describe("scan retention on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function db(): CycleStore["db"] {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles.db;
  }

  function store(): ScanStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return ScanStore.over(cycles);
  }

  async function ruleSet(): Promise<string> {
    const rule = await store().insertDefaultRule(new Date("2026-12-01T00:00:00Z"));
    return rule.id;
  }

  async function run(startedAt: Date, ruleSetId: string): Promise<string> {
    const stored = await store().insertRun({
      startedAt,
      completedAt: startedAt,
      status: "Complete",
      trigger: "OnDemand",
      cashBudget: "1000",
      filterJson: '{"version":1,"cash":1000}',
      savedRuleSetId: ruleSetId,
      universeSize: 0,
      tickersRead: 0,
      stopReason: null,
      startTicker: null,
      nextTicker: null,
      freshness: null,
      quotedAt: null,
    });
    return stored.id;
  }

  async function candidate(runId: string, underlying: string): Promise<string> {
    return store().insertCandidate(runId, {
      underlying,
      underlyingPrice: "40",
      strike: "38",
      expiry: "2026-12-18",
      dte: 30,
      delta: null,
      premiumPerShare: "1",
      spreadPercent: "2",
      openInterest: null,
      collateral: "3800",
      projectedAnnualizedReturn: "0.3",
      freshness: "Simulated",
      quotedAt: new Date("2026-11-18T15:00:00Z"),
      closesJson: "[]",
      liquidityJson: "[]",
    });
  }

  async function path(underlying: string): Promise<void> {
    await sql`
      INSERT INTO "PutPath" (
        "DayCount", "DaysJson", "Expiry", "FirstDate", "Freshness", "LastDate", "ReadAt", "Reads", "Strike", "Underlying"
      ) VALUES (0, '[]'::jsonb, '2026-12-18', '2026-11-18', 'Simulated', '2026-11-18', now(), 1, 38, ${underlying})
    `.execute(db());
  }

  async function count(table: "ScanRun" | "ScanCandidate" | "PutPath"): Promise<number> {
    const rows = await sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(table)}`.execute(db());
    return Number(rows.rows[0]?.n ?? 0);
  }

  async function link(candidateId: string, ruleSetId: string): Promise<void> {
    await sql`
      INSERT INTO "WheelCycle" ("Underlying", "OpenedAt", "SavedRuleSetId", "ScanCandidateId")
      VALUES ('SYNA', now(), ${ruleSetId}, ${candidateId})
    `.execute(db());
  }

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    cycles = CycleStore.open(database.connectionString);
  });

  beforeEach(async () => {
    await sql`TRUNCATE "WheelCycle", "ScanCandidate", "ScanRun", "PutPath", "SavedRuleSet" CASCADE`.execute(db());
  });

  afterAll(async () => {
    await cycles?.close();
    await closeDatabase?.();
  });

  it("should delete the run and its candidates when the run is expired", async () => {
    const expired = await run(new Date(cutoff.getTime() - 1), await ruleSet());
    await candidate(expired, "SYNA");
    await candidate(expired, "SYNB");

    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 2, runs: 1 });
    expect(await store().runById(expired)).toBeNull();
    expect(await count("ScanCandidate")).toBe(0);
  });

  // The boundary: a run that started exactly at the cutoff is still inside the retention period.
  it("should keep the run when it started at the cutoff", async () => {
    const kept = await run(cutoff, await ruleSet());
    await candidate(kept, "SYNA");

    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 0, runs: 0 });
    expect(await count("ScanCandidate")).toBe(1);
  });

  // FR-10: a candidate a cycle is linked to survives, and so does its run; its unlinked sibling does not.
  it("should keep a linked candidate and its run when the run is expired", async () => {
    const rule = await ruleSet();
    const expired = await run(new Date(cutoff.getTime() - 86_400_000), rule);
    const linked = await candidate(expired, "SYNA");
    await candidate(expired, "SYNB");
    await link(linked, rule);

    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 1, runs: 0 });
    expect((await store().load(expired))?.candidates.map((c) => c.id)).toEqual([linked]);
  });

  it("should delete a put path no candidate shows and keep one a kept candidate shows", async () => {
    const rule = await ruleSet();
    const expired = await run(new Date(cutoff.getTime() - 86_400_000), rule);
    await candidate(expired, "SYNPGONE");
    const kept = await run(cutoff, rule);
    await candidate(kept, "SYNPKEPT");
    await path("SYNPGONE");
    await path("SYNPKEPT");

    await storePurge(store()).purge(cutoff, 100, signal);

    const left = await sql<{ Underlying: string }>`SELECT "Underlying" FROM "PutPath"`.execute(db());
    expect(left.rows.map((row) => row.Underlying)).toEqual(["SYNPKEPT"]);
  });

  it("should delete nothing when the same cutoff is applied again", async () => {
    const expired = await run(new Date(cutoff.getTime() - 1), await ruleSet());
    await candidate(expired, "SYNA");

    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 1, runs: 1 });
    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 0, runs: 0 });
  });

  it("should delete nothing when the tables are empty", async () => {
    expect(await storePurge(store()).purge(cutoff, 100, signal)).toEqual({ candidates: 0, runs: 0 });
  });

  it("should delete only one candidate in one batch when more are expired", async () => {
    const expired = await run(new Date(cutoff.getTime() - 1), await ruleSet());
    await candidate(expired, "SYNA");
    await candidate(expired, "SYNB");

    expect(await store().purgeOneBatch(cutoff, 1)).toEqual({ candidates: 1, runs: 0, paths: 0 });
    expect(await count("ScanCandidate")).toBe(1);
  });

  it("should drain every expired row one batch at a time when the batch is one", async () => {
    const rule = await ruleSet();
    for (const at of [1, 2, 3]) {
      const expired = await run(new Date(cutoff.getTime() - at), rule);
      await candidate(expired, `SYN${String(at)}`);
    }

    expect(await storePurge(store()).purge(cutoff, 1, signal)).toEqual({ candidates: 3, runs: 3 });
    expect(await count("ScanRun")).toBe(0);
  });

  // The job's pass: the clock and the configured days decide the cutoff; a run one millisecond inside it stays.
  it("should delete only a run started before the cutoff when the clock is at the boundary", async () => {
    const now = new Date("2026-12-02T07:00:00.000Z");
    const settings = readScanRetentionSettings({ ScanRetention__CandidateDays: "730" });
    const boundary = new Date(now.getTime() - 730 * 86_400_000);
    const rule = await ruleSet();
    const before = await run(new Date(boundary.getTime() - 1), rule);
    const at = await run(boundary, rule);
    await candidate(before, "SYNA");
    await candidate(at, "SYNB");

    const job = new ScanRetentionJob(storePurge(store()), settings, () => now);

    expect(await job.purgeOnce()).toEqual({ candidates: 1, runs: 1 });
    expect(await store().runById(before)).toBeNull();
    expect(await store().runById(at)).not.toBeNull();
  });
});
