import { describe, expect, it } from "vitest";

import { type Logger } from "pino";

import {
  retentionCutoff,
  retryDelayMs,
  ScanRetentionJob,
  type Purged,
  type RetentionDelay,
  type ScanRetentionPurge,
} from "./scan-retention.js";
import { readScanRetentionSettings, type ScanRetentionSettings } from "./scanner-config.js";

// Ports the .NET version's ScanRetentionJobTests with a faked purge, clock and wait: no database.
const now = new Date("2026-12-02T07:00:00.000Z");
const day = 86_400_000;

function settings(overrides: Partial<ScanRetentionSettings> = {}): ScanRetentionSettings {
  return { ...readScanRetentionSettings({}), ...overrides };
}

function fakePurge(result: () => Promise<Purged>): ScanRetentionPurge & { seen: { cutoff: Date; batch: number }[] } {
  const seen: { cutoff: Date; batch: number }[] = [];
  return {
    seen,
    purge: (cutoff, batch) => {
      seen.push({ cutoff, batch });
      return result();
    },
  };
}

/** Records each wait and lets the loop run `passes` passes before holding until the job stops. */
function waitsFor(
  passes: number,
  moved?: { offset: number },
): { waits: number[]; delay: RetentionDelay; done: Promise<void> } {
  const waits: number[] = [];
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  const delay: RetentionDelay = (ms, signal) => {
    waits.push(ms);
    if (waits.length >= passes) {
      finish();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("stopped"));
        });
      });
    }
    if (moved !== undefined) {
      moved.offset += ms;
    }
    return Promise.resolve();
  };
  return { waits, delay, done };
}

function capturing(lines: Record<string, unknown>[]): Logger {
  const record = (fields: unknown, message?: unknown): void => {
    lines.push({ ...(fields as object), message });
  };
  return { info: record, warn: record } as unknown as Logger;
}

describe("retentionCutoff", () => {
  it("should be the configured days before the clock", () => {
    expect(retentionCutoff(settings({ candidateDays: 730 }), now)).toEqual(new Date(now.getTime() - 730 * day));
  });

  it("should be one day before the clock when the days are one", () => {
    expect(retentionCutoff(settings({ candidateDays: 1 }), now)).toEqual(new Date(now.getTime() - day));
  });
});

describe("retryDelayMs", () => {
  it.each([
    [1, 1],
    [2, 2],
    [3, 4],
    [4, 8],
    [5, 15],
    [9, 15],
  ])("should wait %i failures' worth of %i minutes", (failures, minutes) => {
    expect(retryDelayMs(failures)).toBe(minutes * 60_000);
  });

  it.each([0, -1, 1.5])("should refuse %d failures", (failures) => {
    expect(() => retryDelayMs(failures)).toThrow(RangeError);
  });
});

describe("ScanRetentionJob", () => {
  it("should ask for that cutoff and batch when the clock and settings are set", async () => {
    const purge = fakePurge(() => Promise.resolve({ candidates: 0, runs: 0 }));
    const job = new ScanRetentionJob(purge, settings({ candidateDays: 30, purgeBatch: 7 }), () => now);

    expect(await job.purgeOnce()).toEqual({ candidates: 0, runs: 0 });
    expect(purge.seen).toEqual([{ cutoff: new Date(now.getTime() - 30 * day), batch: 7 }]);
  });

  it("should pass the cutoff a day later when the interval elapses", async () => {
    const purge = fakePurge(() => Promise.resolve({ candidates: 0, runs: 0 }));
    const moved = { offset: 0 };
    const { waits, delay, done } = waitsFor(2, moved);
    const job = new ScanRetentionJob(
      purge,
      settings({ candidateDays: 10, purgeIntervalHours: 24 }),
      () => new Date(now.getTime() + moved.offset),
      undefined,
      delay,
    );

    job.start();
    await done;
    await job.stop();

    expect(waits).toEqual([24 * 3_600_000, 24 * 3_600_000]);
    expect(purge.seen.map((call) => call.cutoff.getTime() - (purge.seen[0]?.cutoff.getTime() ?? 0))).toEqual([0, day]);
  });

  it("should back off and stay at fifteen minutes when passes keep failing", async () => {
    const purge = fakePurge(() => Promise.reject(new Error("not-a-connection-string")));
    const lines: Record<string, unknown>[] = [];
    const { waits, delay, done } = waitsFor(7);
    const job = new ScanRetentionJob(purge, settings(), () => now, capturing(lines), delay);

    job.start();
    await done;
    await job.stop();

    expect(waits.map((ms) => ms / 60_000)).toEqual([1, 2, 4, 8, 15, 15, 15]);
    expect(lines[0]).toMatchObject({ exception: "Error" });
    expect(JSON.stringify(lines)).not.toContain("not-a-connection-string");
  });

  it("should return to the interval when the pass after a failure succeeds", async () => {
    let calls = 0;
    const purge = fakePurge(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("down")) : Promise.resolve({ candidates: 2, runs: 1 });
    });
    const lines: Record<string, unknown>[] = [];
    const { waits, delay, done } = waitsFor(2);
    const job = new ScanRetentionJob(purge, settings({ purgeIntervalHours: 6 }), () => now, capturing(lines), delay);

    job.start();
    await done;
    await job.stop();

    expect(waits).toEqual([60_000, 6 * 3_600_000]);
    expect(lines[1]).toMatchObject({ candidates: 2, runs: 1 });
  });

  it("should not purge when the job is off", async () => {
    const purge = fakePurge(() => Promise.resolve({ candidates: 0, runs: 0 }));
    const job = new ScanRetentionJob(purge, settings({ purgeEnabled: false }), () => now);

    job.start();
    await job.stop();

    expect(purge.seen).toEqual([]);
  });
});
