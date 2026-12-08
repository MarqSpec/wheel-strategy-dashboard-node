import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";
import { parseScanFilter, serializeScanFilter } from "./scan-filter.js";

interface FieldErrors {
  readonly field: string;
  readonly messages: readonly string[];
}

interface Row {
  readonly id: string;
  readonly json: string | null;
  readonly accepted: boolean;
  readonly errors: readonly FieldErrors[];
  readonly serialize: string | null;
  readonly validateDefault: readonly string[] | null;
  readonly validateCustom: readonly string[] | null;
  readonly allows: readonly boolean[] | null;
  readonly exception: string | null;
}

const recorded = JSON.parse(readFileSync(new URL("./scan-filter.golden.json", import.meta.url), "utf8")) as Row[];

// The golden records the .NET version as it answered before its D-25, which has
// `ScanFilterDocument.Parse` ignore one leading byte order mark, so these rows answer as the wheel answers now; its
// `ScanFilterDocumentTests` pin both. The golden itself stays as recorded.
const blankBody = [{ field: "body", messages: ["The body must be a ScanFilter JSON document."] }];
const sinceD25: Readonly<Record<string, Partial<Row>>> = {
  "A:bom": { errors: blankBody },
  "A:bom-doc": { accepted: true, errors: [] },
};
const rows = recorded.map((row) => ({ ...row, ...sinceD25[row.id] }));
const prices = ["0", "1", "10", "10.00000000000000001", "20", "25000"].map((token) => Decimal.fromJson(token));
const defaults = new EntryRules();
const custom = new EntryRules({
  minDaysToExpiry: 10,
  maxDaysToExpiry: 80,
  minDelta: 0.05,
  maxDelta: 0.9,
  minOpenInterest: 0,
  maxSpreadPercent: 50,
});

describe("the .NET ScanFilter fixture", () => {
  it("should match ScanFilterDocument.Parse, Serialize, Validate and AllowsSharePrice", () => {
    const mismatches: string[] = [];
    for (const row of rows) {
      const json = row.json;
      const parsed = parseScanFilter(json);
      if (row.exception !== null) {
        if (parsed.filter !== null) {
          mismatches.push(`${row.id} accepted a document the wheel threw ${row.exception} on`);
        }
        continue;
      }
      const nodeErrors = parsed.errorOrder.map((field) => ({ field, messages: parsed.errors[field] }));
      if ((parsed.filter !== null) !== row.accepted || JSON.stringify(nodeErrors) !== JSON.stringify(row.errors)) {
        mismatches.push(
          `${row.id} accepted node=${String(parsed.filter !== null)} wheel=${String(row.accepted)} errors node=${JSON.stringify(nodeErrors)} wheel=${JSON.stringify(row.errors)}`,
        );
        continue;
      }
      if (parsed.filter === null || row.serialize === null) {
        continue;
      }
      const serial = serializeScanFilter(parsed.filter);
      const validateDefault = parsed.filter.entry?.validate(defaults) ?? [];
      const validateCustom = parsed.filter.entry?.validate(custom) ?? [];
      const allows = prices.map((price) => parsed.filter?.allowsSharePrice(price));
      if (
        serial !== row.serialize ||
        JSON.stringify(validateDefault) !== JSON.stringify(row.validateDefault) ||
        JSON.stringify(validateCustom) !== JSON.stringify(row.validateCustom) ||
        JSON.stringify(allows) !== JSON.stringify(row.allows)
      ) {
        mismatches.push(
          `${row.id} serialize node=${serial} wheel=${row.serialize} validate node=${JSON.stringify(validateDefault)}/${JSON.stringify(validateCustom)} wheel=${JSON.stringify(row.validateDefault)}/${JSON.stringify(row.validateCustom)} allows node=${JSON.stringify(allows)} wheel=${JSON.stringify(row.allows)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
    expect(Object.keys(sinceD25).filter((id) => !recorded.some((row) => row.id === id))).toEqual([]);
  });
});
