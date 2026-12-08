import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import * as math from "./wheel-math.js";

interface GoldenCase {
  readonly name: string;
  readonly fn: keyof typeof math;
  readonly args: Record<string, number | null>;
  readonly expected: string | boolean | null;
}

const fixture = JSON.parse(readFileSync(new URL("./wheel-math.golden.json", import.meta.url), "utf8")) as {
  cases: GoldenCase[];
};

function same(actual: number | boolean | null, expected: string | boolean | null): boolean {
  if (typeof expected === "boolean" || expected === null) {
    return actual === expected;
  }
  if (typeof actual !== "number") {
    return false;
  }
  const scale = expected.includes(".") ? expected.length - expected.indexOf(".") - 1 : 0;
  const factor = 10 ** scale;
  return (
    Math.round(actual * factor) === Math.round(Number(expected) * factor) && Number(actual.toFixed(scale)) === actual
  );
}

describe("the .NET WheelMath fixture", () => {
  it("should match every asserted result", () => {
    const mismatches: string[] = [];
    for (const item of fixture.cases) {
      const fn = math[item.fn];
      if (typeof fn !== "function") {
        mismatches.push(`${item.name} is not a function`);
        continue;
      }
      const actual = (fn as (...args: unknown[]) => number | boolean | null)(...Object.values(item.args));
      if (!same(actual, item.expected)) {
        mismatches.push(`${item.name} expected ${String(item.expected)} got ${String(actual)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
