import { describe, expect, it } from "vitest";

import { easternToIso, isoToEastern, marketDate, signedPercent } from "./format.ts";

describe("easternToIso", () => {
  it("should use the daylight-saving offset when the time falls in summer time", () => {
    expect(easternToIso("2026-10-20T10:00")).toBe("2026-10-20T10:00:00-04:00");
  });

  it("should use the standard offset when the time falls in winter time", () => {
    expect(easternToIso("2026-12-08T10:12")).toBe("2026-12-08T10:12:00-05:00");
  });

  it("should give null when the text is not a wall-clock time", () => {
    expect(easternToIso("")).toBeNull();
  });
});

describe("isoToEastern", () => {
  it("should give the Eastern wall-clock time when the instant is in UTC", () => {
    expect(isoToEastern("2026-12-08T15:12:00Z")).toBe("2026-12-08T10:12");
  });
});

describe("marketDate", () => {
  it("should give the Eastern date when the UTC instant is already the next day", () => {
    expect(marketDate("2026-11-21T02:00:00Z")).toBe("2026-11-20");
  });
});

describe("signedPercent", () => {
  it("should give a plus sign when the change is a rise", () => {
    expect(signedPercent(0.012)).toBe("+1.2%");
  });

  it("should give a minus sign when the change is a fall", () => {
    expect(signedPercent(-0.004)).toBe("−0.4%");
  });

  it("should give no sign when the change rounds to zero", () => {
    expect(signedPercent(-0.0001)).toBe("0.0%");
  });

  it("should give a dash when there is no value", () => {
    expect(signedPercent(null)).toBe("—");
  });
});
