import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { appliedMigrationCount, readCatalog } from "../../options-wheel-dashboard-api/src/db/catalog.js";
import { migrateToLatest } from "../../options-wheel-dashboard-api/src/db/migrate.js";
import * as backtestCacheFeed from "../../options-wheel-dashboard-api/src/db/migrations/002_backtest_cache_feed.js";
import { type PoolErrorFields } from "../../options-wheel-dashboard-api/src/db/pool-errors.js";
import { openMigratedDatabase, withMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";

type MigrationDatabase = Parameters<typeof backtestCacheFeed.up>[0];

/**
 * Expected catalog of the .NET EF schema.
 *
 * The Postgres 17 catalog after this port's migrations, checked against a database that the .NET API
 * migrated itself: every table, column type, nullability, default, index, NULLS NOT DISTINCT and foreign
 * key is the same. Column order is this port's own.
 * Kysely's own migration tables are not part of the product catalog.
 */
const expectedPath = join(dirname(fileURLToPath(import.meta.url)), "ef-schema.snapshot.json");

describe("committed migrations", () => {
  it("should match the .NET EF catalog on a throwaway database and then drop it", async () => {
    const serverUrl = process.env["DATABASE_URL"];
    expect(serverUrl, "Set DATABASE_URL to a Postgres 17 server (docker compose up postgres)").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    await withMigratedDatabase(serverUrl, async (connectionString) => {
      const actual = await readCatalog(connectionString);
      const expected = JSON.parse(readFileSync(expectedPath, "utf8")) as {
        tables: unknown;
        foreignKeys: unknown;
      };
      expect(actual.tables).toEqual(expected.tables);
      expect(actual.foreignKeys).toEqual(expected.foreignKeys);

      await migrateToLatest(connectionString);
      expect(await appliedMigrationCount(connectionString)).toBe("2");
    });
  });

  // A sessions-only load stores no rate. NULLS NOT DISTINCT keeps one such row per key, as in .NET.
  it("should refuse a second backtest load with the same key and no rate", async () => {
    const serverUrl = process.env["DATABASE_URL"];
    expect(serverUrl, "Set DATABASE_URL to a Postgres 17 server (docker compose up postgres)").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    await withMigratedDatabase(serverUrl, async (connectionString) => {
      const store = CycleStore.open(connectionString);
      try {
        const insert = sql`INSERT INTO "BacktestDataLoad" ("ContractCount", "FirstDate", "Freshness", "LastDate",
            "LoadedAt", "MaxDaysToExpiry", "OptionBarCount", "RiskFreeRate", "StrikeBandPercent", "Underlying",
            "UnknownCount", "Feed")
          VALUES (0, '2026-01-02', 'simulated', '2026-03-31', '2026-12-05T00:00:00Z', 0, 0, NULL, 30, 'AAA', 0,
            'synthetic')`;
        await insert.execute(store.db);

        await expect(insert.execute(store.db)).rejects.toMatchObject({ code: "23505" });
      } finally {
        await store.close();
      }
    });
  });

  // Down is lossy, as in .NET: it clears the cache and restores the 001 key, and Up then restores this one.
  it("should roll the feed key back and forward to the same catalog", async () => {
    const serverUrl = process.env["DATABASE_URL"];
    expect(serverUrl, "Set DATABASE_URL to a Postgres 17 server (docker compose up postgres)").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    await withMigratedDatabase(serverUrl, async (connectionString) => {
      const migrated = await readCatalog(connectionString);
      const store = CycleStore.open(connectionString);
      const db = store.db as unknown as MigrationDatabase;
      try {
        await backtestCacheFeed.down(db);
        const rolledBack = await readCatalog(connectionString);
        expect(rolledBack.tables["BacktestDataLoad"]?.indexes.map((index) => index.name)).toContain(
          "IX_BacktestDataLoad_Underlying_FirstDate",
        );
        expect(rolledBack.tables["BacktestOptionBar"]?.columns.map((column) => column.name)).not.toContain("Feed");

        await backtestCacheFeed.up(db);
      } finally {
        await store.close();
      }
      expect(await readCatalog(connectionString)).toEqual(migrated);
    });
  });

  // A pool's end() resolves before the server has let its connections go. Dropping the database WITH (FORCE) under a
  // connection that is still connected terminated it, and the pool, which had no error listener, surfaced its 57P01
  // as an unhandled error at teardown. Here the pool closes only after the drop has started. Since a separate change the pool
  // logs such an error instead of raising it, so the test reads that log: a drop that does not wait leaves a line.
  it("should wait for a pool's connections to leave before it drops the database", async () => {
    const serverUrl = process.env["DATABASE_URL"];
    expect(serverUrl, "Set DATABASE_URL to a Postgres 17 server (docker compose up postgres)").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    const databaseName = new URL(database.connectionString).pathname.slice(1);
    const dropped: PoolErrorFields[] = [];
    const store = CycleStore.open(database.connectionString, {
      warn(fields) {
        dropped.push(fields);
      },
    });
    await sql`SELECT 1`.execute(store.db);

    const closed = new Promise<void>((resolve) => {
      setTimeout(() => {
        void store.close().then(resolve, resolve);
      }, 300);
    });
    await database.close();
    await closed;
    expect(dropped).toEqual([]);

    const admin = CycleStore.open(serverUrl);
    try {
      const left = await sql`SELECT 1 FROM pg_database WHERE datname = ${databaseName}`.execute(admin.db);
      expect(left.rows).toEqual([]);
    } finally {
      await admin.close();
    }
  });
});
