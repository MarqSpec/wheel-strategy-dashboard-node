import { describe, expect, it } from "vitest";

import { OptionRight } from "../market-data/types.js";
import { parseOptionRight } from "./option-right.js";

describe("parseOptionRight", () => {
  it.each([OptionRight.put, OptionRight.call])("should accept %s", (value) => {
    expect(parseOptionRight(value)).toBe(value);
  });

  it.each(["Put", "PUT", "Call", "CALL", " put", "put ", " call", "call ", "0", "1"])("should reject %j", (value) => {
    expect(() => {
      parseOptionRight(value);
    }).toThrow(RangeError);
    expect(() => {
      parseOptionRight(value);
    }).toThrow("Unknown option right. (Parameter 'option')");
  });
});
