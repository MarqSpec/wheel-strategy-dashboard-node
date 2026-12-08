import { describe, expect, it } from "vitest";

import { utcInstant, utcInstantOrNull, utcInstantPattern } from "./utc-instant.js";

describe("utcInstant", () => {
  it("should write ISO 8601 UTC with milliseconds and a Z", () => {
    expect(utcInstant(new Date("2026-12-04T20:54:33Z"))).toBe("2026-12-04T20:54:33.000Z");
  });

  it("should write an instant read with an offset in UTC", () => {
    expect(utcInstant(new Date("2026-12-04T15:54:33.5-05:00"))).toBe("2026-12-04T20:54:33.500Z");
    expect(utcInstant(new Date("2026-12-04T20:54:33+00:00"))).toBe("2026-12-04T20:54:33.000Z");
  });

  it("should refuse an invalid date or one outside the years 0000 to 9999", () => {
    expect(() => utcInstant(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => utcInstant(new Date(Date.UTC(10000, 0, 1)))).toThrow(RangeError);
  });

  it("should write null for an instant that is not there", () => {
    expect(utcInstantOrNull(null)).toBeNull();
    expect(utcInstantOrNull(undefined)).toBeNull();
    expect(utcInstantOrNull(new Date(0))).toBe("1970-01-01T00:00:00.000Z");
  });

  it.each([
    ["2026-12-04T20:54:33.000Z", true],
    ["2026-12-04T20:54:33Z", false],
    ["2026-12-04T20:54:33.000+00:00", false],
    ["2026-12-04T15:54:33.000-05:00", false],
    ["2026-12-04", false],
  ])("should match %s: %s", (text, matches) => {
    expect(utcInstantPattern.test(text)).toBe(matches);
  });
});
