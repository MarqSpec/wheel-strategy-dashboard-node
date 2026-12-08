import { Kysely, PostgresDialect } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import pg from "pg";

import { attachPoolErrorListener, type PoolErrorLog } from "./pool-errors.js";
import * as initial from "./migrations/001_initial.js";
import * as backtestCacheFeed from "./migrations/002_backtest_cache_feed.js";

const migrations: Record<string, Migration> = {
  "001_initial": initial,
  "002_backtest_cache_feed": backtestCacheFeed,
};

/**
 * Applies every committed migration to the database named by the connection string. A connection the database drops
 * while they run is logged by type and code, not thrown at the process (`attachPoolErrorListener`).
 * `beforeMigrating` is a seam for tests only: it is awaited with the migrations' pool before the migrator runs, so a
 * test can drop one of its connections at a known moment. `main.ts` does not pass it.
 */
export async function migrateToLatest(
  connectionString: string,
  log?: PoolErrorLog,
  beforeMigrating?: (pool: pg.Pool) => Promise<void>,
): Promise<void> {
  const pool = attachPoolErrorListener(new pg.Pool({ connectionString }), "migrations", log);
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  try {
    await beforeMigrating?.(pool);
    const migrator = new Migrator({
      db,
      provider: {
        getMigrations() {
          return Promise.resolve(migrations);
        },
      },
    });
    const { error } = await migrator.migrateToLatest();
    if (error instanceof Error) {
      throw error;
    }
    if (error) {
      throw new Error("migration failed");
    }
  } finally {
    await db.destroy();
  }
}
