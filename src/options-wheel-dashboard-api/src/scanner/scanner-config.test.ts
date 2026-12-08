import { describe, expect, it } from "vitest";

import { readScannerSettings, readScanRetentionSettings } from "./scanner-config.js";

// Ports the .NET version's ScannerOptions' ranges, ScanRetentionOptionsTests and ScanRetentionJobOptionsTests.
describe("readScannerSettings", () => {
  it("should be the wheel's defaults when nothing is configured", () => {
    expect(readScannerSettings({})).toEqual({
      scheduleEnabled: true,
      intervalMinutes: 15,
      rateLimitRetries: 2,
      rateLimitBackoffSeconds: 5,
      maxBackoffSeconds: 60,
    });
  });

  it("should keep the default when a value is blank", () => {
    expect(readScannerSettings({ Scanner__IntervalMinutes: " ", Scanner__ScheduleEnabled: "" }).intervalMinutes).toBe(
      15,
    );
  });

  it.each([
    ["false", false],
    ["False", false],
    [" TRUE ", true],
  ])("should read ScheduleEnabled %s as %s", (value, expected) => {
    expect(readScannerSettings({ Scanner__ScheduleEnabled: value }).scheduleEnabled).toBe(expected);
  });

  it.each([
    ["Scanner__IntervalMinutes", "5", "intervalMinutes", 5],
    ["Scanner__IntervalMinutes", " +60 ", "intervalMinutes", 60],
    ["Scanner__RateLimitRetries", "0", "rateLimitRetries", 0],
    ["Scanner__RateLimitBackoffSeconds", "60", "rateLimitBackoffSeconds", 60],
    ["Scanner__MaxBackoffSeconds", "300", "maxBackoffSeconds", 300],
  ])("should accept %s=%s at its bound", (key, value, field, expected) => {
    expect(readScannerSettings({ [key]: value })).toMatchObject({ [field]: expected });
  });

  it.each([
    ["Scanner__IntervalMinutes", "4"],
    ["Scanner__IntervalMinutes", "61"],
    ["Scanner__IntervalMinutes", "15.5"],
    ["Scanner__RateLimitRetries", "6"],
    ["Scanner__RateLimitBackoffSeconds", "-1"],
    ["Scanner__MaxBackoffSeconds", "301"],
    ["Scanner__ScheduleEnabled", "yes"],
  ])("should refuse to start when %s is %s", (key, value) => {
    expect(() => readScannerSettings({ [key]: value })).toThrow(key);
  });
});

describe("readScanRetentionSettings", () => {
  it("should keep scans two years and purge once a day in batches of 100 when nothing is configured", () => {
    expect(readScanRetentionSettings({})).toEqual({
      candidateDays: 730,
      purgeEnabled: true,
      purgeIntervalHours: 24,
      purgeBatch: 100,
    });
  });

  it.each([
    ["ScanRetention__CandidateDays", "1"],
    ["ScanRetention__CandidateDays", "36500"],
    ["ScanRetention__PurgeIntervalHours", "1"],
    ["ScanRetention__PurgeIntervalHours", "168"],
    ["ScanRetention__PurgeBatch", "1"],
    ["ScanRetention__PurgeBatch", "1000"],
  ])("should accept %s=%s", (key, value) => {
    expect(() => readScanRetentionSettings({ [key]: value })).not.toThrow();
  });

  it.each([
    ["ScanRetention__CandidateDays", "0"],
    ["ScanRetention__CandidateDays", "36501"],
    ["ScanRetention__PurgeIntervalHours", "0"],
    ["ScanRetention__PurgeIntervalHours", "169"],
    ["ScanRetention__PurgeBatch", "0"],
    ["ScanRetention__PurgeBatch", "1001"],
  ])("should refuse to start when %s is %s", (key, value) => {
    expect(() => readScanRetentionSettings({ [key]: value })).toThrow(key);
  });

  it("should turn the purge off when PurgeEnabled is false", () => {
    expect(readScanRetentionSettings({ ScanRetention__PurgeEnabled: "false" }).purgeEnabled).toBe(false);
  });
});
