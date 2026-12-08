import { describe, expect, it } from "vitest";

import { type HistorySettings } from "./history-config.js";
import { type PutPathDelay, PutPathJob, type PutPathPasses } from "./put-path-job.js";
import { type PutPathPass } from "./put-path-reader.js";

// reference: REQUIREMENTS.md FR-12;
// The put-path job with a faked reader and delay: no database, no market, no timers.

const settings = (readEnabled: boolean): HistorySettings => ({
  followingDays: 10,
  readEnabled,
  readIntervalMinutes: 60,
  readBatch: 25,
});

class CountingReader implements PutPathPasses {
  readonly limits: number[] = [];
  constructor(private readonly answer: () => Promise<PutPathPass>) {}
  readDue(limit: number): Promise<PutPathPass> {
    this.limits.push(limit);
    return this.answer();
  }
}

interface Logged {
  level: string;
  fields: unknown;
  message: string;
}

function recordingLogger(lines: Logged[]) {
  const record = (level: string) => (fields: unknown, message: string) => {
    lines.push({ level, fields, message });
  };
  return { info: record("info"), warn: record("warn") } as never;
}

// Lets `passes` passes run, then fails the wait after the last one, as a stop would; `finished` settles then.
function delayFor(passes: number, waits: number[] = []): { delay: PutPathDelay; finished: Promise<void> } {
  let finish = (): void => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const delay: PutPathDelay = (ms) => {
    waits.push(ms);
    if (waits.length >= passes) {
      finish();
      return Promise.reject(new Error("stopped"));
    }
    return Promise.resolve();
  };
  return { delay, finished };
}

async function run(job: PutPathJob, finished: Promise<void>): Promise<void> {
  job.start();
  await finished;
  await job.stop();
}

describe("PutPathJob", () => {
  // History__ReadEnabled=false: the job reads nothing, not even once.
  it("reads nothing when reading is off", async () => {
    const reader = new CountingReader(() => Promise.resolve({ read: 0, waiting: 0 }));
    const job = new PutPathJob(reader, settings(false), undefined, () => Promise.resolve());
    job.start();
    await job.stop();
    expect(reader.limits).toEqual([]);
  });

  it("reads one batch per pass and waits the interval between passes", async () => {
    const reader = new CountingReader(() => Promise.resolve({ read: 2, waiting: 5 }));
    const waits: number[] = [];
    const lines: Logged[] = [];
    const { delay, finished } = delayFor(2, waits);
    await run(new PutPathJob(reader, settings(true), recordingLogger(lines), delay), finished);
    expect(reader.limits).toEqual([25, 25]);
    expect(waits).toEqual([3_600_000, 3_600_000]);
    expect(lines[0]).toEqual({
      level: "info",
      fields: { read: 2, waiting: 5 },
      message: "Put paths: paths read, and puts still waiting.",
    });
  });

  it("logs nothing for a pass with nothing read or waiting", async () => {
    const lines: Logged[] = [];
    const reader = new CountingReader(() => Promise.resolve({ read: 0, waiting: 0 }));
    const { delay, finished } = delayFor(1);
    await run(new PutPathJob(reader, settings(true), recordingLogger(lines), delay), finished);
    expect(lines).toEqual([]);
  });

  // NFR-2: a failed pass is logged by its error's type, never its text, and the next pass still runs.
  it("logs a failed pass by type only and tries again", async () => {
    let calls = 0;
    const reader = new CountingReader(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new TypeError("postgres://user:secret@host/db"))
        : Promise.resolve({ read: 1, waiting: 0 });
    });
    const lines: Logged[] = [];
    const { delay, finished } = delayFor(2);
    await run(new PutPathJob(reader, settings(true), recordingLogger(lines), delay), finished);
    expect(reader.limits).toHaveLength(2);
    expect(lines[0]).toEqual({
      level: "warn",
      fields: { exception: "TypeError" },
      message: "Put paths: a pass failed; the next pass tries again.",
    });
    expect(JSON.stringify(lines)).not.toContain("secret");
  });
});
