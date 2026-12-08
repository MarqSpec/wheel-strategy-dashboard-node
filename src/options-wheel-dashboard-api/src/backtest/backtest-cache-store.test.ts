import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { optionReadRows, sessionRuns } from "./backtest-cache-store.js";

// A large load's solved bars are read back in runs of sessions of about `optionReadRows` bars, so the driver never
// parses a few hundred thousand rows in a burst. The runs cover the whole range, whatever the counts say.

const from = DateOnly.of(2026, 1, 5);
const to = DateOnly.of(2026, 1, 16);
const day = (offset: number): DateOnly => from.addDays(offset);
const text = (runs: readonly { first: DateOnly; last: DateOnly }[]): string[] =>
  runs.map((run) => `${run.first.toString()}..${run.last.toString()}`);

describe("sessionRuns", () => {
  it("should read the whole range in one run when no session has a bar", () => {
    expect(text(sessionRuns(from, to, []))).toEqual(["2026-01-05..2026-01-16"]);
  });

  it("should read the whole range in one run when its bars fit in one read", () => {
    const counts = [0, 1, 2, 3].map((offset) => ({ date: day(offset), bars: 100 }));

    expect(text(sessionRuns(from, to, counts, 400))).toEqual(["2026-01-05..2026-01-16"]);
  });

  it("should start a new run at the session that would take a run past the limit", () => {
    const counts = [0, 1, 2, 3].map((offset) => ({ date: day(offset), bars: 150 }));

    expect(text(sessionRuns(from, to, counts, 300))).toEqual(["2026-01-05..2026-01-06", "2026-01-07..2026-01-16"]);
  });

  it("should read a session that holds more than the limit on its own", () => {
    const counts = [
      { date: day(0), bars: 10 },
      { date: day(1), bars: 900 },
      { date: day(2), bars: 10 },
    ];

    expect(text(sessionRuns(from, to, counts, 300))).toEqual([
      "2026-01-05..2026-01-05",
      "2026-01-06..2026-01-06",
      "2026-01-07..2026-01-16",
    ]);
  });

  it("should cut the range into runs that meet end to end, each within the default limit", () => {
    const counts = Array.from({ length: 12 }, (_, offset) => ({ date: day(offset), bars: optionReadRows / 3 + 1 }));

    const runs = sessionRuns(from, to, counts);

    expect(runs[0]?.first).toEqual(from);
    expect(runs.at(-1)?.last).toEqual(to);
    for (let index = 1; index < runs.length; index += 1) {
      expect(runs[index]?.first.dayNumber, "each run starts the day after the last ends").toBe(
        (runs[index - 1]?.last.dayNumber ?? 0) + 1,
      );
    }
    for (const run of runs) {
      const held = counts
        .filter((count) => count.date.dayNumber >= run.first.dayNumber && count.date.dayNumber <= run.last.dayNumber)
        .reduce((sum, count) => sum + count.bars, 0);
      expect(held).toBeLessThanOrEqual(optionReadRows);
    }
    expect(runs.length, "two sessions a run").toBe(6);
  });
});
