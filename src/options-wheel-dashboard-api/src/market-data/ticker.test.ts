import { describe, expect, it } from "vitest";

import { Ticker } from "./ticker.js";

describe("Ticker.parse", () => {
  it.each([
    ["ACME", "ACME"],
    ["acme", "ACME"],
    [" glbx ", "GLBX"],
    ["BRK.B", "BRK.B"],
  ])("should normalise %j to %s", (raw, expected) => {
    expect(Ticker.parse(raw).value).toBe(expected);
  });

  it.each(["", "   ", "1ACME", "AC ME", "ACME/WS", "ABCDEFGHIJK", "ACME;DROP"])("should reject %j", (raw) => {
    expect(() => Ticker.parse(raw)).toThrow(/ticker/);
  });

  it("should return undefined when the symbol is missing", () => {
    expect(Ticker.tryParse(undefined)).toBeUndefined();
  });
});
