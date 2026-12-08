import { describe, expect, it } from "vitest";

import { appendAll } from "./arrays.js";

// A spread call such as `target.push(...source)` passes one argument per item, and V8 throws `RangeError: Maximum call
// stack size exceeded` once a source runs to roughly 100,000 to 300,000 items, depending on the stack.

/** More items than any stack takes as call arguments: the issue's 276,000 option bars, rounded up. */
const tooManyForArguments = 300_000;

describe("appendAll", () => {
  it("should append every item in order when the source has more items than a call takes as arguments", () => {
    const source = Array.from({ length: tooManyForArguments }, (_, index) => index);
    const target = [-2, -1];

    appendAll(target, source);

    expect(target.length).toBe(tooManyForArguments + 2);
    expect(target.slice(0, 3)).toEqual([-2, -1, 0]);
    expect(target.at(-1)).toBe(tooManyForArguments - 1);
    expect(target.every((value, index) => value === index - 2)).toBe(true);
  });

  it("should return the target and leave the source unchanged when it appends", () => {
    const source = ["b", "c"];
    const target = ["a"];

    const appended = appendAll(target, source);

    expect(appended).toBe(target);
    expect(target).toEqual(["a", "b", "c"]);
    expect(source).toEqual(["b", "c"]);
  });

  it("should leave the target as it was when the source is empty", () => {
    const target = [1, 2];

    appendAll(target, []);

    expect(target).toEqual([1, 2]);
  });

  it("should append the source once when the source is the target", () => {
    const target = [1, 2];

    appendAll(target, target);

    expect(target).toEqual([1, 2, 1, 2]);
  });
});
