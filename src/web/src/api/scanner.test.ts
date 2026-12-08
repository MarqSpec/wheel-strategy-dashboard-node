import { describe, expect, it } from "vitest";

import schema from "../../../options-wheel-dashboard-api/src/scanner/scan-filter.v1.schema.json";
import { ScanFilter } from "./scanner.ts";

// FR-6: the tab and the API share one schema. Every bound the API's schema file sets is read from that file and
// tried on the tab's copy, so a bound changed in one and not the other fails here.

interface Field {
  type?: string | string[];
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  properties?: Record<string, Field>;
}

const BASE = { version: 1, cash: 25_000 };

/** Every numeric field of the schema, with the document that puts a value in it. */
function fields(): { path: string; field: Field; at: (value: unknown) => Record<string, unknown> }[] {
  const top = schema.properties as Record<string, Field>;
  const entry = top.entry?.properties ?? {};
  return [
    ...Object.entries(top)
      .filter(([name]) => name !== "version" && name !== "entry")
      .map(([name, field]) => ({ path: name, field, at: (value: unknown) => ({ ...BASE, [name]: value }) })),
    ...Object.entries(entry).map(([name, field]) => ({
      path: `entry.${name}`,
      field,
      at: (value: unknown) => ({ ...BASE, entry: { [name]: value } }),
    })),
  ];
}

function types(field: Field): string[] {
  return Array.isArray(field.type) ? field.type : field.type === undefined ? [] : [field.type];
}

function accepts(document: Record<string, unknown>): boolean {
  return ScanFilter.safeParse(document).success;
}

describe("ScanFilter", () => {
  it("should hold every bound of the API's schema, field by field", () => {
    const checked = fields();
    expect(checked.map((f) => f.path)).toEqual([
      "cash",
      "minSharePrice",
      "maxSharePrice",
      "ruleSetId",
      "entry.minDaysToExpiry",
      "entry.maxDaysToExpiry",
      "entry.minDelta",
      "entry.maxDelta",
      "entry.minOpenInterest",
      "entry.maxSpreadPercent",
    ]);

    for (const { path, field, at } of checked) {
      const integer = types(field).includes("integer");
      const step = integer ? 1 : 0.001;
      if (field.minimum !== undefined) {
        expect(accepts(at(field.minimum)), `${path} at its minimum`).toBe(true);
        expect(accepts(at(field.minimum - step)), `${path} below its minimum`).toBe(false);
      }
      if (field.exclusiveMinimum !== undefined) {
        expect(accepts(at(field.exclusiveMinimum)), `${path} at its exclusive minimum`).toBe(false);
        expect(accepts(at(field.exclusiveMinimum + step)), `${path} above its exclusive minimum`).toBe(true);
      }
      if (field.maximum !== undefined) {
        expect(accepts(at(field.maximum)), `${path} at its maximum`).toBe(true);
        expect(accepts(at(field.maximum + step)), `${path} above its maximum`).toBe(false);
      }
      const low = field.minimum ?? field.exclusiveMinimum ?? 0;
      const fraction = field.maximum === undefined ? low + 1.5 : low + (field.maximum - low) / 2 + 0.25;
      expect(accepts(at(fraction)), `${path} with a fraction`).toBe(!integer);
      expect(accepts(at(null)), `${path} as null`).toBe(types(field).includes("null"));
    }
  });

  it("should refuse what the API's schema refuses beyond the bounds", () => {
    expect(schema.required).toEqual(["version", "cash"]);
    expect(accepts({ version: 1 })).toBe(false);
    expect(accepts({ cash: 25_000 })).toBe(false);
    expect(accepts({ ...BASE, version: 2 })).toBe(false);

    expect(schema.additionalProperties).toBe(false);
    expect(accepts({ ...BASE, extra: 1 })).toBe(false);
    expect(schema.properties.entry.additionalProperties).toBe(false);
    expect(accepts({ ...BASE, entry: { extra: 1 } })).toBe(false);
    expect(accepts({ ...BASE, entry: null })).toBe(true);
  });
});
