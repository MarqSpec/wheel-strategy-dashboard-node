import { describe, expect, it } from "vitest";

import { Cutoffs, EntryRules, JsonConversionError } from "./rule-set.js";

/**
 * The sentences System.Text.Json writes for `JsonSerializerDefaults.Web` on SDK 10, before the
 * line and byte position. A null value type throws. An omitted field keeps the initializer.
 * `EntryOverrides` is a different type: there, null still means keep the saved rule, and it is not here.
 */
const throws = [
  ["entry", "minDaysToExpiry", "System.Int32"],
  ["entry", "maxDaysToExpiry", "System.Int32"],
  ["entry", "minDelta", "System.Decimal"],
  ["entry", "maxDelta", "System.Decimal"],
  ["entry", "minOpenInterest", "System.Int32"],
  ["entry", "maxSpreadPercent", "System.Decimal"],
  ["cutoffs", "profitTakePercent", "System.Decimal"],
  ["cutoffs", "rollAtDaysToExpiry", "System.Int32"],
  ["cutoffs", "rollWhenStrikeTested", "System.Boolean"],
  ["cutoffs", "stopLossMultiple", "System.Decimal"],
] as const;

function construct(group: "entry" | "cutoffs", field: string): void {
  if (group === "entry") {
    new EntryRules({ [field]: null });
    return;
  }
  new Cutoffs({ [field]: null });
}

describe("JSON null on a rule value", () => {
  it.each(throws)("should reject a null %s.%s the way System.Text.Json does", (group, field, clrType) => {
    const path = `$.${field}`;
    expect(() => {
      construct(group, field);
    }).toThrow(JsonConversionError);
    try {
      construct(group, field);
    } catch (error) {
      expect(error).toBeInstanceOf(JsonConversionError);
      expect((error as JsonConversionError).path).toBe(path);
      expect((error as JsonConversionError).message).toBe(
        `The JSON value could not be converted to ${clrType}. Path: ${path}`,
      );
    }
  });

  it("should keep each default when the field is omitted", () => {
    expect(new EntryRules()).toMatchObject({
      minDaysToExpiry: 30,
      maxDaysToExpiry: 45,
      minDelta: 0.2,
      maxDelta: 0.3,
      minOpenInterest: 100,
      maxSpreadPercent: 10,
    });
    expect(new Cutoffs()).toMatchObject({
      profitTakePercent: 50,
      rollAtDaysToExpiry: 21,
      rollWhenStrikeTested: true,
      stopLossMultiple: 2,
    });
  });
});
