import { describe, expect, it } from "vitest";

import { readHistorySettings } from "./history-config.js";

// reference: REQUIREMENTS.md FR-12, NFR-3;
// Ports wheel `HistoryOptionsTests`: the ranges `HistoryOptions` validates.
describe("readHistorySettings", () => {
  it("is the wheel's defaults when nothing is configured", () => {
    expect(readHistorySettings({})).toEqual({
      followingDays: 10,
      readEnabled: true,
      readIntervalMinutes: 60,
      readBatch: 100,
    });
  });

  it("keeps the default when a value is blank", () => {
    expect(readHistorySettings({ History__FollowingDays: " ", History__ReadEnabled: "" })).toMatchObject({
      followingDays: 10,
      readEnabled: true,
    });
  });

  it.each(["1", "10", " +5 "])("accepts FollowingDays=%s in range", (value) => {
    expect(readHistorySettings({ History__FollowingDays: value }).followingDays).toBe(Number(value.trim()));
  });

  // A put's path runs 16 calendar days past expiry, about 10 trading days, so a longer window would read past its end.
  it.each([
    ["History__FollowingDays", "0"],
    ["History__FollowingDays", "11"],
    ["History__FollowingDays", "2.5"],
    ["History__ReadIntervalMinutes", "4"],
    ["History__ReadIntervalMinutes", "1441"],
    ["History__ReadBatch", "0"],
    ["History__ReadBatch", "1001"],
    ["History__ReadEnabled", "yes"],
  ])("refuses %s=%s and names it", (key, value) => {
    expect(() => readHistorySettings({ [key]: value })).toThrow(
      new RegExp(`^The History settings are out of range: ${key}.*The API does not start\\.$`),
    );
  });

  it.each([
    ["false", false],
    ["False", false],
    [" TRUE ", true],
  ])("reads ReadEnabled %s as %s", (value, expected) => {
    expect(readHistorySettings({ History__ReadEnabled: value }).readEnabled).toBe(expected);
  });

  it.each([
    ["History__ReadIntervalMinutes", "5", "readIntervalMinutes", 5],
    ["History__ReadIntervalMinutes", "1440", "readIntervalMinutes", 1440],
    ["History__ReadBatch", "1", "readBatch", 1],
    ["History__ReadBatch", "1000", "readBatch", 1000],
  ])("accepts %s=%s at its bound", (key, value, field, expected) => {
    expect(readHistorySettings({ [key]: value })).toMatchObject({ [field]: expected });
  });
});
