import type pg from "pg";

/**
 * What a dropped connection is logged with (NFR-2): the pool's name, whether the connection was idle in the pool or
 * checked out, the error's type and its code (a Postgres SQLSTATE such as `57P01`, or a socket code such as
 * `ECONNRESET`). Never the error's message: it can carry a host, a database or a user name.
 */
export interface PoolErrorFields {
  readonly pool: string;
  readonly state: "idle" | "in use";
  readonly exception: string;
  readonly code?: string;
}

/** The one method the listener needs; a pino `Logger` is one. */
export interface PoolErrorLog {
  warn(fields: PoolErrorFields, message: string): void;
}

export const POOL_ERROR_MESSAGE =
  "Database: the server dropped a pooled connection; the pool discards it and the next query opens a new one.";

/** For a caller that has no logger (the migrations run by a test or a tool): the console, as `throwaway.ts` uses. */
export const consolePoolErrorLog: PoolErrorLog = {
  warn(fields, message) {
    console.warn(message, fields);
  },
};

export function poolErrorFields(pool: string, state: PoolErrorFields["state"], error: unknown): PoolErrorFields {
  const exception = error instanceof Error ? error.constructor.name : typeof error;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? { pool, state, exception, code } : { pool, state, exception };
}

/**
 * Keeps a dropped connection from stopping the process. A `pg.Pool` re-emits the error of a connection that dies
 * while idle in it, and a checked-out client emits its own: either, with no listener, is an uncaught `error` event,
 * which ends a Node process. This logs the first error of each connection and nothing else; pg already takes an idle
 * connection out of the pool when it dies, and discards a checked-out one that can no longer query when it is
 * released, so the next query opens a new connection. A query that was running on the connection still rejects
 * with the error, as before.
 */
export function attachPoolErrorListener(pool: pg.Pool, name: string, log: PoolErrorLog = consolePoolErrorLog): pg.Pool {
  const reported = new WeakSet<pg.PoolClient>();
  const inUse = new WeakMap<pg.PoolClient, (error: Error) => void>();
  const report = (state: PoolErrorFields["state"], error: unknown, client: pg.PoolClient): void => {
    if (reported.has(client)) {
      return;
    }
    reported.add(client);
    log.warn(poolErrorFields(name, state, error), POOL_ERROR_MESSAGE);
  };
  pool.on("error", (error, client) => {
    report("idle", error, client);
  });
  // A checked-out client has no listener of pg's own: one is added while it is out and removed when it comes back,
  // when the pool's own idle listener takes over again.
  pool.on("acquire", (client) => {
    const listener = (error: Error): void => {
      report("in use", error, client);
    };
    inUse.set(client, listener);
    client.on("error", listener);
  });
  pool.on("release", (_error, client) => {
    const listener = inUse.get(client);
    if (listener !== undefined) {
      client.removeListener("error", listener);
      inUse.delete(client);
    }
  });
  return pool;
}
