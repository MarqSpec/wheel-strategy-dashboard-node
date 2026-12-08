import { describe, expect, it } from "vitest";

import { DateOnly } from "../market-data/date-only.js";
import { atNewYork, ScanSchedule, toNewYork } from "./scan-schedule.js";

// Ports the .NET version's ScanScheduleTests. 2026-12-01 is a Tuesday; New York is on EST (UTC-5) then.
const fifteen = 15 * 60_000;

function newYork(day: number, hour: number, minute: number, second = 0): Date {
  return new Date(Date.UTC(2026, 11, day, hour + 5, minute, second));
}

describe("ScanSchedule.next", () => {
  it.each([
    [9, 0, 9, 30],
    [9, 30, 9, 30],
    [9, 31, 9, 45],
    [10, 44, 10, 45],
    [15, 50, 16, 0],
  ])("should be the next quarter hour of the session when it is %i:%i on a trading day", (h, m, nh, nm) => {
    expect(ScanSchedule.next(newYork(1, h, m), fifteen)).toEqual(newYork(1, nh, nm));
  });

  it("should be tomorrow's open after the close", () => {
    expect(ScanSchedule.next(newYork(1, 16, 0, 1), fifteen)).toEqual(newYork(2, 9, 30));
  });

  it("should skip the weekend", () => {
    expect(ScanSchedule.next(newYork(4, 17, 0), fifteen)).toEqual(newYork(7, 9, 30));
    expect(ScanSchedule.next(newYork(5, 11, 0), fifteen)).toEqual(newYork(7, 9, 30));
  });

  it("should follow the New York clock across a daylight saving change", () => {
    const friday = new Date(Date.UTC(2027, 2, 12, 22, 0, 0));
    expect(ScanSchedule.next(friday, fifteen)).toEqual(new Date(Date.UTC(2027, 2, 15, 13, 30, 0)));
  });

  it.each([0, -1, Number.NaN])("should refuse an interval of %d", (interval) => {
    expect(() => ScanSchedule.next(newYork(1, 10, 0), interval)).toThrow(RangeError);
  });
});

describe("ScanSchedule.isOpen", () => {
  it.each([
    [1, 9, 29, false],
    [1, 9, 30, true],
    [1, 16, 0, true],
    [1, 16, 1, false],
    [5, 12, 0, false],
  ])("should hold the session from the open to the close (day %i %i:%i)", (day, h, m, open) => {
    expect(ScanSchedule.isOpen(newYork(day, h, m))).toBe(open);
  });
});

describe("toNewYork and atNewYork", () => {
  it("should read the New York date and time when the UTC date is a day ahead", () => {
    const read = toNewYork(new Date("2026-11-27T02:00:00.250Z"));
    expect(read.date.toString()).toBe("2026-11-26");
    expect(read.timeOfDayMs).toBe((21 * 60 * 60 + 0) * 1000 + 250);
  });

  it("should give the UTC instant of a New York wall time on each side of a daylight saving change", () => {
    expect(atNewYork(DateOnly.parse("2027-03-12"), 0).toISOString()).toBe("2027-03-12T05:00:00.000Z");
    expect(atNewYork(DateOnly.parse("2027-03-15"), 0).toISOString()).toBe("2027-03-15T04:00:00.000Z");
  });
});
