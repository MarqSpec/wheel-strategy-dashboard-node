import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrateToLatest } from "../../options-wheel-dashboard-api/src/db/migrate.js";
import { type PoolErrorFields, type PoolErrorLog } from "../../options-wheel-dashboard-api/src/db/pool-errors.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";

// The database ends one of the API pool's connections (`pg_terminate_backend`, as a restart or an idle timeout on the
// server does). Before a separate change that was an `error` event with no listener, which ends the process; vitest fails the run
// on it as an unhandled error. Now the pool logs it by type and code, and the next query opens a new connection.

describe("a connection the database drops", () => {
  let store: CycleStore | undefined;
  let admin: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  let connectionString: string | undefined;
  const logged: PoolErrorFields[] = [];
  const log: PoolErrorLog = {
    warn(fields) {
      logged.push(fields);
    },
  };
  const serverUrl = process.env["DATABASE_URL"];

  function pool(): CycleStore {
    if (store === undefined) {
      throw new Error("the database did not start");
    }
    return store;
  }

  async function terminate(pid: number): Promise<void> {
    if (admin === undefined) {
      throw new Error("the database did not start");
    }
    const ended = await sql<{ ended: boolean }>`SELECT pg_terminate_backend(${pid}) AS ended`.execute(admin.db);
    expect(ended.rows[0]?.ended).toBe(true);
  }

  async function untilLogged(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (logged.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function backendPid(db: CycleStore["db"]): Promise<number> {
    const row = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(db);
    const pid = row.rows[0]?.pid;
    if (pid === undefined) {
      throw new Error("no backend pid");
    }
    return pid;
  }

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    connectionString = database.connectionString;
    store = CycleStore.open(database.connectionString, log);
    admin = CycleStore.open(serverUrl);
  });

  beforeEach(() => {
    logged.length = 0;
  });

  afterAll(async () => {
    await store?.close();
    await admin?.close();
    await closeDatabase?.();
  });

  it("should log an idle pooled connection the database ends and answer the next query", async () => {
    const pid = await backendPid(pool().db);

    await terminate(pid);
    await untilLogged();

    expect(logged).toEqual([{ pool: "api", state: "idle", exception: "DatabaseError", code: "57P01" }]);
    const next = await backendPid(pool().db);
    expect(next).not.toBe(pid);
  });

  it("should fail the next query on a checked-out connection the database ends, then answer on a new one", async () => {
    let pid = 0;
    await pool()
      .db.connection()
      .execute(async (connection) => {
        pid = await backendPid(connection);
        await terminate(pid);
        await untilLogged();
        await expect(sql`SELECT 1`.execute(connection)).rejects.toThrow();
      });

    expect(logged).toEqual([{ pool: "api", state: "in use", exception: "DatabaseError", code: "57P01" }]);
    const next = await backendPid(pool().db);
    expect(next).not.toBe(pid);
  });

  // The migrations open a pool of their own; a connection the database ends while they hold it is logged too, and
  // the migrations go on over a new connection.
  it("should log a connection the database ends under the migrations' pool and still migrate", async () => {
    if (connectionString === undefined) {
      throw new Error("the database did not start");
    }
    let pid: number | undefined;
    await migrateToLatest(connectionString, log, async (migrations) => {
      const row = await migrations.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      pid = row.rows[0]?.pid;
      if (pid === undefined) {
        throw new Error("no backend pid");
      }
      await terminate(pid);
      await untilLogged();
    });

    expect(pid).toBeDefined();
    expect(logged).toEqual([{ pool: "migrations", state: "idle", exception: "DatabaseError", code: "57P01" }]);
  });
});
