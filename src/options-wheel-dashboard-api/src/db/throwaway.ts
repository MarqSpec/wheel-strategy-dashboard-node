import { randomUUID } from "node:crypto";

import pg from "pg";

import { migrateToLatest } from "./migrate.js";

/**
 * A throwaway database on the Postgres that `serverUrl` names, migrated with the committed
 * migrations and dropped afterwards. Mirrors MigratedDatabaseFixture: the `wheel` database's rows
 * are never touched.
 */
export async function openMigratedDatabase(
  serverUrl: string,
): Promise<{ connectionString: string; close: () => Promise<void> }> {
  const databaseName = `wheel_it_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }
  const connectionString = connectionStringFor(serverUrl, databaseName);
  await migrateToLatest(connectionString);
  return {
    connectionString,
    close: async () => {
      const drop = new pg.Client({ connectionString: serverUrl });
      await drop.connect();
      try {
        await waitForBackendsToLeave(drop, databaseName);
        await drop.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      } finally {
        await drop.end();
      }
    },
  };
}

export async function withMigratedDatabase(
  serverUrl: string,
  run: (connectionString: string) => Promise<void>,
): Promise<void> {
  const database = await openMigratedDatabase(serverUrl);
  try {
    await run(database.connectionString);
  } finally {
    await database.close();
  }
}

/**
 * Waits until no server process is connected to the database, for up to `timeoutMs`. A pg pool's `end()` resolves once
 * it has asked each idle client to end, not once the server has let it go, so a `DROP ... WITH (FORCE)` straight
 * after it can terminate a connection that is still closing: the client then emits 57P01, which a pool with no error
 * listener raised as an unhandled error, and which the pool's listener now logs instead (`attachPoolErrorListener`).
 * The wheel's fixture closes its pooled connections (`NpgsqlConnection.ClearAllPools`) before the same drop.
 * `WITH (FORCE)` still ends any connection left after the wait, and a warning names the database and how many
 * connections it ends.
 *
 * A wait longer than `slowMs` warns too, though the connections left: a pool a test never ended keeps its clients
 * until pg-pool's idle timeout (10 s by default, as long as this wait) and lets them go just before the deadline, so
 * only the time it took shows the leak. The integration scripts run Vitest with `--silent=false`, so either warning
 * shows in a passing run as well as a failing one.
 */
export async function waitForBackendsToLeave(
  client: pg.Client,
  databaseName: string,
  timeoutMs = 10_000,
  slowMs = 1_000,
): Promise<void> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  for (;;) {
    const result = await client.query<{ connected: number }>(
      "SELECT count(*)::int AS connected FROM pg_stat_activity WHERE datname = $1",
      [databaseName],
    );
    const connected = result.rows[0]?.connected ?? 0;
    if (connected === 0) {
      const waited = Date.now() - started;
      if (waited > slowMs) {
        console.warn(
          `Throwaway database ${databaseName} took ${String(waited)} ms for its connections to leave; ` +
            "a pool left open until its idle timeout is the likely cause.",
        );
      }
      return;
    }
    if (Date.now() >= deadline) {
      console.warn(
        `Throwaway database ${databaseName} still has ${String(connected)} connection(s) ` +
          `after ${String(timeoutMs)} ms; dropping it WITH (FORCE), which terminates them.`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function connectionStringFor(serverUrl: string, databaseName: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}
