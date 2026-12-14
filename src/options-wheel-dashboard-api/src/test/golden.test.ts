import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { readGolden, ungroupDigits } from "./golden.js";

const sources = new URL("../", import.meta.url);
const goldens = readdirSync(sources, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".golden.json"))
  .sort();

describe("ungroupDigits", () => {
  it("should join the groups when an _ stands between two digits", () => {
    expect(ungroupDigits("0.166_666_666_666_7")).toBe(`0.1${"6".repeat(11)}7`);
    expect(ungroupDigits('{"id":"C:version=2_147_483_648"}')).toBe(`{"id":"C:version=${String(2 ** 31)}"}`);
  });

  it("should keep an _ when a digit is not on both sides of it", () => {
    for (const text of ["snake_case", "a_1", "1_a", "1__2", "_1", "1_"]) {
      expect(ungroupDigits(text)).toBe(text);
    }
  });
});

describe("the golden fixtures", () => {
  it("should be found beside their tests", () => {
    expect(goldens.length).toBeGreaterThanOrEqual(6);
  });

  it.each(goldens)("should hold no run of ten or more digits in %s", (path) => {
    expect(readFileSync(new URL(path, sources), "utf8")).not.toMatch(/[0-9]{10}/);
  });

  it.each(goldens)("should parse %s once its digit groups are joined", (path) => {
    expect(readGolden(new URL(path, sources))).toBeTypeOf("object");
  });
});
