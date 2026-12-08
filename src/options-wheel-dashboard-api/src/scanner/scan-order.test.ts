import { describe, expect, it } from "vitest";

import { Ticker } from "../market-data/ticker.js";
import { scanOrder, sliceRead } from "./scan-order.js";

// Ports the .NET version's ScanOrderTests and ScanSlicesTests.
const universe = ["STRK", "ACME", "INIT", "GLBX", "ACME"].map((ticker) => ({ ticker: Ticker.parse(ticker) }));

function tickers(order: readonly { ticker: Ticker }[]): string[] {
  return order.map((asset) => asset.ticker.value);
}

describe("scanOrder", () => {
  it("should sort the universe A to Z once when there is no resume point", () => {
    expect(tickers(scanOrder(universe, null))).toEqual(["ACME", "GLBX", "INIT", "STRK"]);
  });

  it.each([
    ["INIT", ["INIT", "STRK", "ACME", "GLBX"]],
    ["HOOK", ["INIT", "STRK", "ACME", "GLBX"]],
    ["ACME", ["ACME", "GLBX", "INIT", "STRK"]],
    ["AAAA", ["ACME", "GLBX", "INIT", "STRK"]],
    ["ZZZZ", ["ACME", "GLBX", "INIT", "STRK"]],
  ])("should begin at the first ticker not before %s and wrap round", (resumeAt, expected) => {
    expect(tickers(scanOrder(universe, resumeAt))).toEqual(expected);
  });

  it("should return nothing when the universe is empty", () => {
    expect(scanOrder([], "INIT")).toEqual([]);
  });

  it("should keep the first of two assets with one ticker when the provider lists it twice", () => {
    const first = { ticker: Ticker.parse("ACME"), name: "first" };
    const second = { ticker: Ticker.parse("ACME"), name: "second" };
    expect(scanOrder([first, second], null)).toEqual([first]);
  });
});

describe("sliceRead", () => {
  it.each([
    ["ACME", true],
    ["INIT", true],
    ["STRK", false],
    ["WHLX", false],
  ])("should cover from the top up to where it stopped when the run began at the top (%s)", (ticker, read) => {
    expect(sliceRead(null, "STRK", ticker)).toBe(read);
  });

  it.each([
    ["STRK", true],
    ["WHLX", true],
    ["ACME", true],
    ["GLBX", false],
    ["INIT", false],
  ])("should wrap round to the top when the run began part way and stopped before its start (%s)", (ticker, read) => {
    expect(sliceRead("STRK", "GLBX", ticker)).toBe(read);
  });

  it.each([
    ["GLBX", true],
    ["INIT", true],
    ["STRK", false],
    ["ACME", false],
  ])("should cover only its stretch when the run began and stopped part way (%s)", (ticker, read) => {
    expect(sliceRead("GLBX", "STRK", ticker)).toBe(read);
  });

  it("should cover every ticker when the run went through its whole list", () => {
    expect(sliceRead("STRK", null, "ACME")).toBe(true);
  });

  it("should cover nothing when the run stopped where it began", () => {
    expect(sliceRead("STRK", "STRK", "STRK")).toBe(false);
  });
});
