import { describe, expect, it } from "vitest";

import { equityPaths, ladderFraction, rateWidth, sparkPath } from "./scales.ts";

describe("d3 charts", () => {
  it("should draw higher equity higher, with the fixture's middle point", () => {
    const { stroke, baseline } = equityPaths([24998.04, 25480.1, 26459.66], 600, 120);

    expect(stroke).toBe("M0,120L300,80.4L600,0");
    expect(baseline).toBeCloseTo(120, 5);
  });

  it("should break a sparkline where a value is missing", () => {
    const path = sparkPath([1, null, 3], 72, 18);

    expect(path.match(/M/g)).toHaveLength(2);
  });

  it("should place a higher price further along the ladder", () => {
    expect(ladderFraction(110, 100, 120)).toBeCloseTo(0.5);
    expect(ladderFraction(120, 100, 120)).toBeGreaterThan(ladderFraction(100, 100, 120));
  });

  it("should clamp a rate bar to the scale", () => {
    expect(rateWidth(0.5, 160)).toBe(80);
    expect(rateWidth(2, 160)).toBe(160);
  });
});
