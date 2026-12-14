import { describe, expect, it } from "vitest";

import { syntheticKey } from "./credentials.ts";

describe("syntheticKey", () => {
  it("should be the label and that many hex digits counting up from 0 when given a label and a count", () => {
    const key = syntheticKey("test", 20);

    expect(key).toMatch(/^synthetic-test-key-[0-9a-f]{20}$/);
    expect(key.slice(-20, -14)).toBe("012345");
    expect(key.slice(-6)).toBe("ef0123");
  });

  it("should differ when the label or the count differs", () => {
    const keys = [
      syntheticKey("test", 20),
      syntheticKey("shared", 18),
      syntheticKey("stored", 16),
      syntheticKey("test", 16),
    ];

    expect(new Set(keys).size).toBe(keys.length);
    expect(syntheticKey("stored", 16)).toHaveLength("synthetic-stored-key-".length + 16);
  });
});
