import { describe, expect, it } from "vitest";

import { DateOnly } from "./date-only.js";

describe("DateOnly", () => {
  it("should number 0001-01-01 as day 0, a Monday", () => {
    const first = DateOnly.parse("0001-01-01");

    expect(first.dayNumber).toBe(0);
    expect(first.year).toBe(1);
    expect(first.month).toBe(1);
    expect(first.day).toBe(1);
    expect(first.dayOfWeek).toBe(1);
    expect(first.toString()).toBe("0001-01-01");
  });

  it("should number 1970-01-01 as day 719162, a Thursday", () => {
    const unix = DateOnly.parse("1970-01-01");

    expect(unix.dayNumber).toBe(719162);
    expect(unix.dayOfWeek).toBe(4);
  });

  it("should keep 2020-01-06 as a Monday and add a week", () => {
    const epoch = DateOnly.of(2020, 1, 6);

    expect(epoch.dayOfWeek).toBe(1);
    expect(epoch.addDays(7).toString()).toBe("2020-01-13");
    expect(DateOnly.fromDayNumber(epoch.dayNumber).toString()).toBe("2020-01-06");
  });

  it("should reject a day that is not on the calendar", () => {
    expect(() => DateOnly.of(2026, 2, 31)).toThrow(/calendar date/);
    expect(() => DateOnly.parse("2026-13-01")).toThrow(/calendar date/);
  });
});
