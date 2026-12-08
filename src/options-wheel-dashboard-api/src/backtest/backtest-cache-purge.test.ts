import { describe, expect, it } from "vitest";

import { type Logger } from "pino";

import { DateOnly } from "../market-data/date-only.js";
import { defaultBacktestDataOptions, validateBacktestDataOptions } from "./backtest-data-options.js";
import {
  type BacktestCacheJobOptions,
  BacktestCachePurgeJob,
  type BacktestCachePurge,
  defaultBacktestCacheJobOptions,
  type PurgeDelay,
  purgeRetryMs,
  readBacktestCacheJobOptions,
  validateBacktestCacheJobOptions,
} from "./backtest-cache-purge.js";

// reference: REQUIREMENTS.md FR-13, D-21;
// Ports the .NET version's BacktestCachePurgeJobTests: the purge job against a fake purge, an injected clock and an
// injected wait: the cutoff it asks for, when it runs, and that it stays off when told to. The host-composition case
// (Host_ShouldRegisterThePurgeJob...) belongs to app.ts and is not ported here.

// 15:30 UTC on 1 July 2026 is 11:30 in New York, the same date.
const now = new Date("2026-07-01T15:30:00.000Z");
const hour = 3_600_000;

function recording(seen: DateOnly[]): BacktestCachePurge {
  return {
    purgeOlderThan: (cutoff) => {
      seen.push(cutoff);
      return Promise.resolve(2);
    },
  };
}

function schedule(overrides: Partial<BacktestCacheJobOptions> = {}): BacktestCacheJobOptions {
  return { ...defaultBacktestCacheJobOptions, ...overrides };
}

/**
 * A clock and a wait standing in for .NET's `FakeTimeProvider` with its signalling timers: each wait is recorded and
 * resolves a pending `nextWait()`; it completes only when the test `advance`s the clock past it, or rejects when the
 * job stops.
 */
function fakeTime(start: Date): {
  now: () => Date;
  delay: PurgeDelay;
  delays: number[];
  nextWait: () => Promise<void>;
  advance: (ms: number) => void;
} {
  let offset = 0;
  const delays: number[] = [];
  const started: (() => void)[] = [];
  let signalled = 0;
  let pending: { due: number; resolve: () => void } | undefined;
  const delay: PurgeDelay = (ms, signal) => {
    delays.push(ms);
    signalled += 1;
    started.shift()?.();
    return new Promise<void>((resolve, reject) => {
      pending = { due: offset + ms, resolve };
      signal.addEventListener("abort", () => {
        reject(new Error("stopped"));
      });
    });
  };
  let read = 0;
  return {
    now: () => new Date(start.getTime() + offset),
    delay,
    delays,
    nextWait: () => {
      read += 1;
      if (signalled >= read) {
        return Promise.resolve();
      }
      return withTimeout(new Promise<void>((resolve) => started.push(resolve)));
    },
    advance: (ms) => {
      offset += ms;
      if (pending !== undefined && pending.due <= offset) {
        const { resolve } = pending;
        pending = undefined;
        resolve();
      }
    },
  };
}

function withTimeout(promise: Promise<void>): Promise<void> {
  return Promise.race([
    promise,
    new Promise<void>((_resolve, reject) =>
      setTimeout(() => {
        reject(new Error("timed out waiting for the job"));
      }, 5_000),
    ),
  ]);
}

function capturing(messages: string[]): Logger {
  const record = (_fields: unknown, message?: unknown): void => {
    messages.push(String(message));
  };
  return { info: record, warn: record } as unknown as Logger;
}

describe("BacktestCachePurgeJob", () => {
  it("Cutoff should be the session exactly three years back when the window is the default", () => {
    expect(BacktestCachePurgeJob.cutoff(defaultBacktestDataOptions, now)).toEqual(DateOnly.of(2023, 7, 1));
  });

  // 02:00 UTC on 2 July is still 1 July in New York, so the cutoff does not move a day early.
  it("Cutoff should follow the New York date when UTC has already turned the day", () => {
    expect(BacktestCachePurgeJob.cutoff(defaultBacktestDataOptions, new Date("2026-07-02T02:00:00.000Z"))).toEqual(
      DateOnly.of(2023, 7, 1),
    );
  });

  // The years come from options: a hardcoded 3 would pass the default and miss a one-year window.
  it("Cutoff should be one year back when the window is one year", () => {
    expect(BacktestCachePurgeJob.cutoff({ ...defaultBacktestDataOptions, retentionYears: 1 }, now)).toEqual(
      DateOnly.of(2025, 7, 1),
    );
  });

  it("PurgeOnce should ask for the clock's cutoff when the clock is set", async () => {
    const seen: DateOnly[] = [];
    const job = new BacktestCachePurgeJob(recording(seen), defaultBacktestDataOptions, schedule(), () => now);

    const { cutoff, tickers } = await job.purgeOnce(new AbortController().signal);

    expect(cutoff).toEqual(DateOnly.of(2023, 7, 1));
    expect(tickers).toBe(2);
    expect(seen).toEqual([DateOnly.of(2023, 7, 1)]);
  });

  it("Execute should not purge when the job is off", async () => {
    let calls = 0;
    const purge: BacktestCachePurge = {
      purgeOlderThan: () => {
        calls += 1;
        return Promise.reject(new Error("the purge should not run"));
      },
    };
    const job = new BacktestCachePurgeJob(
      purge,
      defaultBacktestDataOptions,
      schedule({ purgeEnabled: false }),
      () => now,
    );

    job.start();
    await withTimeout(job.running);
    await job.stop();

    expect(calls).toBe(0);
  });

  // One pass at start-up, then one each interval, each with the cutoff of the clock's date at that pass.
  it("Execute should purge again with the next day's cutoff when the interval elapses", async () => {
    const time = fakeTime(now);
    const seen: DateOnly[] = [];
    const job = new BacktestCachePurgeJob(
      recording(seen),
      defaultBacktestDataOptions,
      schedule({ purgeIntervalHours: 24 }),
      time.now,
      undefined,
      time.delay,
    );

    job.start();
    await time.nextWait();
    expect(time.delays[0]).toBe(24 * hour);
    time.advance(24 * hour);
    await time.nextWait();
    await job.stop();

    expect(seen).toEqual([DateOnly.of(2023, 7, 1), DateOnly.of(2023, 7, 2)]);
    await expect(job.running).resolves.toBeUndefined();
  });

  it("Execute should wait the configured hours when the interval is not the default", async () => {
    const time = fakeTime(now);
    const job = new BacktestCachePurgeJob(
      recording([]),
      defaultBacktestDataOptions,
      schedule({ purgeIntervalHours: 6 }),
      time.now,
      undefined,
      time.delay,
    );

    job.start();
    await time.nextWait();
    await job.stop();

    expect(time.delays[0]).toBe(6 * hour);
  });

  // The failure is logged by its type only, since the message can carry a connection string, and the next pass
  // comes after a minute, not the interval.
  it("Execute should log the type and retry after a minute when the purge throws", async () => {
    const time = fakeTime(now);
    let calls = 0;
    const purge: BacktestCachePurge = {
      purgeOlderThan: () => {
        calls += 1;
        if (calls === 1) {
          throw new TypeError("not-a-connection-string");
        }
        return Promise.resolve(0);
      },
    };
    const messages: string[] = [];
    const job = new BacktestCachePurgeJob(
      purge,
      defaultBacktestDataOptions,
      schedule({ purgeIntervalHours: 24 }),
      time.now,
      capturing(messages),
      time.delay,
    );

    job.start();
    await time.nextWait();
    expect(time.delays[0]).toBe(purgeRetryMs);
    expect(purgeRetryMs).toBe(60_000);
    time.advance(purgeRetryMs);
    await time.nextWait();
    expect(time.delays[1]).toBe(24 * hour);
    await job.stop();

    await expect(job.running).resolves.toBeUndefined();
    expect(messages.some((message) => message.includes("TypeError"))).toBe(true);
    expect(messages.join("\n")).not.toContain("not-a-connection-string");
  });

  it("Defaults should purge once a day and keep three years when not configured", () => {
    const configured = readBacktestCacheJobOptions({});

    expect(configured.purgeEnabled).toBe(true);
    expect(configured.purgeIntervalHours).toBe(24);
    expect(defaultBacktestDataOptions.retentionYears).toBe(3);
  });

  it.each([1, 24, 168])("Validate should accept the interval when it is in range (%i)", (hours) => {
    expect(validateBacktestCacheJobOptions(schedule({ purgeIntervalHours: hours }))).toEqual([]);
  });

  it.each([0, 169])("Validate should refuse the interval when it is out of range (%i)", (hours) => {
    expect(validateBacktestCacheJobOptions(schedule({ purgeIntervalHours: hours }))).toEqual(["PurgeIntervalHours"]);
  });

  it.each([1, 3, 10])("Validate should accept the years when they are in range (%i)", (years) => {
    expect(validateBacktestDataOptions({ ...defaultBacktestDataOptions, retentionYears: years })).toEqual([]);
  });

  it.each([0, 11])("Validate should refuse the years when they are out of range (%i)", (years) => {
    expect(validateBacktestDataOptions({ ...defaultBacktestDataOptions, retentionYears: years })).toEqual([
      "RetentionYears",
    ]);
  });

  // The environment the host reads: `Backtest__PurgeEnabled` and `Backtest__PurgeIntervalHours`.
  it("should read the schedule from the environment and stop the start when it is out of range", () => {
    expect(readBacktestCacheJobOptions({ Backtest__PurgeEnabled: "False", Backtest__PurgeIntervalHours: "6" })).toEqual(
      { purgeEnabled: false, purgeIntervalHours: 6 },
    );
    expect(() => readBacktestCacheJobOptions({ Backtest__PurgeIntervalHours: "169" })).toThrow(/PurgeIntervalHours/);
    expect(() => readBacktestCacheJobOptions({ Backtest__PurgeEnabled: "maybe" })).toThrow(/PurgeEnabled/);
  });
});
