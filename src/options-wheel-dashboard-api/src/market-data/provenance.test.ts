import { describe, expect, it } from "vitest";

import { Freshness, Provenance } from "./types.js";

describe("Provenance", () => {
  it("should keep a UTC instant", () => {
    const asOf = new Date(Date.UTC(2026, 10, 27, 15, 30, 0));

    expect(new Provenance("synthetic", Freshness.simulated, asOf).asOf).toEqual(asOf);
  });

  it.each(["", " "])("should reject a blank source %j", (source) => {
    expect(() => new Provenance(source, Freshness.live, new Date(0))).toThrow(/source/);
  });
});
