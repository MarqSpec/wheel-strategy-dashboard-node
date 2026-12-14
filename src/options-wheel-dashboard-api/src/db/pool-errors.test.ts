import { EventEmitter } from "node:events";

import pg from "pg";
import { describe, expect, it } from "vitest";

import { syntheticCredential } from "../test/credentials.js";
import {
  attachPoolErrorListener,
  POOL_ERROR_MESSAGE,
  poolErrorFields,
  type PoolErrorFields,
  type PoolErrorLog,
} from "./pool-errors.js";

/** A synthetic connection string and user: the message must never reach the log. */
const SECRET_TEXT = `postgres://demo-user:${syntheticCredential("demo", "secret")}@db.example.invalid:5432/wheel_demo`;

class FakeDatabaseError extends Error {
  readonly code = "57P01";
  constructor() {
    super(`terminating connection due to administrator command (${SECRET_TEXT})`);
    this.name = "error";
  }
}

function capture(): { log: PoolErrorLog; lines: { fields: PoolErrorFields; message: string }[] } {
  const lines: { fields: PoolErrorFields; message: string }[] = [];
  return {
    lines,
    log: {
      warn(fields, message) {
        lines.push({ fields, message });
      },
    },
  };
}

/** A pool that never connects: only its events are driven here. */
function idlePool(): pg.Pool {
  return new pg.Pool({ connectionString: "postgres://demo@127.0.0.1:1/none" });
}

function fakeClient(): pg.PoolClient {
  return new EventEmitter() as unknown as pg.PoolClient;
}

describe("attachPoolErrorListener", () => {
  it("should log an idle connection's error by its type and code only", () => {
    const { log, lines } = capture();
    const pool = attachPoolErrorListener(idlePool(), "api", log);

    pool.emit("error", new FakeDatabaseError(), fakeClient());

    expect(lines).toEqual([
      {
        fields: { pool: "api", state: "idle", exception: "FakeDatabaseError", code: "57P01" },
        message: POOL_ERROR_MESSAGE,
      },
    ]);
    const written = JSON.stringify(lines);
    expect(written).not.toContain("demo-secret");
    expect(written).not.toContain("administrator command");
  });

  it("should keep the error event from throwing, which it does with no listener", () => {
    expect(() => idlePool().emit("error", new FakeDatabaseError(), fakeClient())).toThrow(FakeDatabaseError);

    const pool = attachPoolErrorListener(idlePool(), "api", capture().log);
    expect(() => pool.emit("error", new FakeDatabaseError(), fakeClient())).not.toThrow();
  });

  it("should listen on a checked-out client until it is released", () => {
    const { log, lines } = capture();
    const pool = attachPoolErrorListener(idlePool(), "api", log);
    const client = fakeClient();

    pool.emit("acquire", client);
    expect(client.listenerCount("error")).toBe(1);
    expect(() => client.emit("error", new Error(SECRET_TEXT))).not.toThrow();
    pool.emit("release", undefined, client);

    expect(client.listenerCount("error")).toBe(0);
    expect(lines).toEqual([
      { fields: { pool: "api", state: "in use", exception: "Error" }, message: POOL_ERROR_MESSAGE },
    ]);
    expect(JSON.stringify(lines)).not.toContain("demo-secret");
  });

  it("should log a connection once, however many errors it raises", () => {
    const { log, lines } = capture();
    const pool = attachPoolErrorListener(idlePool(), "migrations", log);
    const client = fakeClient();

    pool.emit("acquire", client);
    client.emit("error", new FakeDatabaseError());
    client.emit("error", new Error("Connection terminated unexpectedly"));
    pool.emit("release", undefined, client);
    pool.emit("error", new Error("Connection terminated unexpectedly"), client);
    pool.emit("error", new FakeDatabaseError(), fakeClient());

    expect(lines.map((line) => line.fields)).toEqual([
      { pool: "migrations", state: "in use", exception: "FakeDatabaseError", code: "57P01" },
      { pool: "migrations", state: "idle", exception: "FakeDatabaseError", code: "57P01" },
    ]);
  });
});

describe("poolErrorFields", () => {
  it("should name a socket error's code and leave out a code that is not text", () => {
    const reset = Object.assign(new Error(SECRET_TEXT), { code: "ECONNRESET" });
    expect(poolErrorFields("api", "idle", reset)).toEqual({
      pool: "api",
      state: "idle",
      exception: "Error",
      code: "ECONNRESET",
    });
    const numbered = Object.assign(new TypeError(SECRET_TEXT), { code: 7 });
    expect(poolErrorFields("api", "idle", numbered)).toEqual({ pool: "api", state: "idle", exception: "TypeError" });
    expect(poolErrorFields("api", "in use", "dropped")).toEqual({ pool: "api", state: "in use", exception: "string" });
  });
});
