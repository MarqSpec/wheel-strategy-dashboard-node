import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { loadConfig } from "../config.js";
import { readInt32 } from "../positions/json-boundary.js";
import { EntryRules } from "../rules/rule-set.js";
import { ungroupDigits } from "../test/golden.js";
import { scanFilterSchema } from "./scan-filter.schema.js";
import {
  parseScanFilter,
  serializeScanFilter,
  validateScanFilter,
  type EntryOverrides,
  type ScanFilter,
} from "./scan-filter.js";

const valid = '{"version":1,"cash":25000}';

function errorsOf(json: string): Record<string, string[]> {
  return parseScanFilter(json).errors;
}

function accepted(json: string): ScanFilter {
  const parsed = parseScanFilter(json);
  if (parsed.filter === null) {
    throw new Error(JSON.stringify(parsed.errors));
  }
  return parsed.filter;
}

describe("a ScanFilter document", () => {
  it("should read version and cash and leave the optional fields empty", () => {
    const filter = accepted(valid);
    expect(filter.version).toBe(1);
    expect(filter.cash.toString()).toBe("25000");
    expect(filter.minSharePrice).toBeNull();
    expect(filter.maxSharePrice).toBeNull();
    expect(filter.ruleSetId).toBeNull();
    expect(filter.entry).toBeNull();
    expect(filter.allowsSharePrice(0)).toBe(true);
    expect(filter.allowsSharePrice(10_000)).toBe(true);
  });

  it("should include both ends of the share-price range", () => {
    const filter = accepted('{"version":1,"cash":1,"minSharePrice":10,"maxSharePrice":20}');
    expect(filter.allowsSharePrice(10)).toBe(true);
    expect(filter.allowsSharePrice(20)).toBe(true);
    expect(filter.allowsSharePrice(9.99)).toBe(false);
    expect(filter.allowsSharePrice(20.01)).toBe(false);
  });

  it.each([
    ["", "body", "The body must be a ScanFilter JSON document."],
    ["   ", "body", "The body must be a ScanFilter JSON document."],
    ["[", "body", "The body is not valid JSON."],
    ["[]", "body", "The body must be a JSON object."],
    ["null", "body", "The body must be a JSON object."],
    ["{}", "version", "This field is required."],
    ['{"version":1}', "cash", "This field is required."],
    ['{"cash":1}', "version", "This field is required."],
    ['{"version":1,"cash":1,"note":true}', "note", "This field is not part of a ScanFilter document."],
    ['{"version":1,"cash":1,"cash":2}', "cash", "This field appears more than once."],
    ['{"version":1,"cash":"1"}', "cash", "This value is not of the type the schema gives it."],
    ['{"version":1.5,"cash":1}', "version", "This value is not of the type the schema gives it."],
    ['{"version":2,"cash":1}', "version", "Only version 1 is read."],
    ['{"version":1,"cash":0}', "cash", "The cash must be more than 0."],
    ['{"version":1,"cash":-1}', "cash", "The cash must be more than 0."],
    ['{"version":1,"cash":1,"minSharePrice":-0.01}', "minSharePrice", "The minimum share price cannot be negative."],
    ['{"version":1,"cash":1,"maxSharePrice":0}', "maxSharePrice", "The maximum share price must be more than 0."],
    [
      '{"version":1,"cash":1,"minSharePrice":20,"maxSharePrice":10}',
      "maxSharePrice",
      "The maximum share price cannot be below the minimum.",
    ],
    ['{"version":1,"cash":1,"ruleSetId":0}', "ruleSetId", "A rule set id is 1 or more."],
    ['{"version":1,"cash":1,"ruleSetId":1.5}', "ruleSetId", "This value is not of the type the schema gives it."],
    [
      '{"version":1,"cash":1,"entry":{"minDaysToExpiry":-1}}',
      "entry.minDaysToExpiry",
      "The minimum days to expiry cannot be negative.",
    ],
    [
      '{"version":1,"cash":1,"entry":{"maxDaysToExpiry":-1}}',
      "entry.maxDaysToExpiry",
      "The maximum days to expiry cannot be negative.",
    ],
    [
      '{"version":1,"cash":1,"entry":{"minDaysToExpiry":40,"maxDaysToExpiry":10}}',
      "entry.maxDaysToExpiry",
      "The maximum days to expiry cannot be below the minimum.",
    ],
    ['{"version":1,"cash":1,"entry":{"minDelta":0}}', "entry.minDelta", "A delta lies above 0 and at most 1."],
    ['{"version":1,"cash":1,"entry":{"maxDelta":1.1}}', "entry.maxDelta", "A delta lies above 0 and at most 1."],
    [
      '{"version":1,"cash":1,"entry":{"minDelta":0.4,"maxDelta":0.2}}',
      "entry.maxDelta",
      "The maximum delta cannot be below the minimum.",
    ],
    [
      '{"version":1,"cash":1,"entry":{"minOpenInterest":-1}}',
      "entry.minOpenInterest",
      "The minimum open interest cannot be negative.",
    ],
    [
      '{"version":1,"cash":1,"entry":{"maxSpreadPercent":-1}}',
      "entry.maxSpreadPercent",
      "The maximum spread cannot be negative.",
    ],
    ['{"version":1,"cash":1,"entry":[]}', "entry", "This value is not of the type the schema gives it."],
    ['{"version":1,"cash":1,"entry":{"note":1}}', "entry.note", "This field is not part of a ScanFilter document."],
    [
      '{"version":1,"cash":1,"entry":{"minDelta":0.2,"minDelta":0.3}}',
      "entry.minDelta",
      "This field appears more than once.",
    ],
  ])("should refuse %j on %s", (json, field, message) => {
    expect(errorsOf(json)[field]).toEqual([message]);
    expect(parseScanFilter(json).filter).toBeNull();
  });

  it("should name Cash as unknown and still require cash", () => {
    const errors = errorsOf('{"Version":1,"Cash":1}');
    expect(errors["Version"]).toEqual(["This field is not part of a ScanFilter document."]);
    expect(errors["Cash"]).toEqual(["This field is not part of a ScanFilter document."]);
    expect(errors["version"]).toEqual(["This field is required."]);
    expect(errors["cash"]).toEqual(["This field is required."]);
  });

  it("should keep a null optional field and a null entry", () => {
    const filter = accepted('{"version":1,"cash":1,"minSharePrice":null,"ruleSetId":null,"entry":null}');
    expect(filter.minSharePrice).toBeNull();
    expect(filter.ruleSetId).toBeNull();
    expect(filter.entry).toBeNull();
  });

  it("should write the document without null fields", () => {
    const filter = accepted('{"version":1,"cash":1,"entry":{"minDelta":0.2}}');
    expect(JSON.parse(serializeScanFilter(filter))).toEqual({ version: 1, cash: 1, entry: { minDelta: 0.2 } });
  });

  it("should refuse a missing rule set and not also judge its entry", () => {
    const filter = accepted('{"version":1,"cash":1,"ruleSetId":9,"entry":{"minDaysToExpiry":50}}');
    expect(validateScanFilter(filter, null)).toEqual({ ruleSetId: ["No saved rule set has that id."] });
  });

  it("should judge overrides against the rule set that was found", () => {
    const filter = accepted('{"version":1,"cash":1,"entry":{"minDaysToExpiry":50}}');
    expect(validateScanFilter(filter, new EntryRules())["entry"]).toContain(
      "The minimum days to expiry cannot exceed the maximum.",
    );
  });
});

describe("numbers the wheel reads as int, long and decimal", () => {
  it("should refuse an int32 overflow as a type error, including version", () => {
    expect(errorsOf(`{"version":${String(2_147_483_648)},"cash":1}`)["version"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
    expect(errorsOf(`{"version":${String(-2_147_483_649)},"cash":1}`)["version"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
    expect(
      errorsOf(`{"version":1,"cash":1,"entry":{"minOpenInterest":${String(2_147_483_648)}}}`)["entry.minOpenInterest"],
    ).toEqual(["This value is not of the type the schema gives it."]);
    expect(readInt32(undefined, String(2_147_483_647), "version")).toBe(2_147_483_647);
  });

  it("should keep a long rule set id past 2^53 and refuse one past int64", () => {
    const filter = accepted('{"version":1,"cash":1,"ruleSetId":9007199254740993}');
    expect(filter.ruleSetId).toBe("9007199254740993");
    expect(serializeScanFilter(filter)).toBe('{"version":1,"cash":1,"ruleSetId":9007199254740993}');
    expect(errorsOf('{"version":1,"cash":1,"ruleSetId":9223372036854775808}')["ruleSetId"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
  });

  it("should refuse a decimal the wheel cannot hold, and a cash that rounds to 0", () => {
    for (const cash of ["1e29", "1e308", "1.7976931348623157e308", "79228162514264337593543950336"]) {
      expect(errorsOf(`{"version":1,"cash":${cash}}`)["cash"]).toEqual([
        "This value is not of the type the schema gives it.",
      ]);
    }
    expect(errorsOf('{"version":1,"cash":1e-29}')["cash"]).toEqual(["The cash must be more than 0."]);
    expect(
      errorsOf('{"version":1,"cash":1,"entry":{"minDelta":1.0000000000000000000000000001}}')["entry.minDelta"],
    ).toEqual(["A delta lies above 0 and at most 1."]);
    expect(
      errorsOf('{"version":1,"cash":1,"minSharePrice":10.00000000000000001,"maxSharePrice":10}')["maxSharePrice"],
    ).toEqual(["The maximum share price cannot be below the minimum."]);
  });

  it("should name 1e309 on the field, and only the unknown field when the number sits there", () => {
    expect(errorsOf('{"version":1,"cash":1e309}')["cash"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
    expect(errorsOf('{"version":1,"cash":1,"note":1e309}')["note"]).toEqual([
      "This field is not part of a ScanFilter document.",
    ]);
    expect(errorsOf('{"version":1,"cash":1,"note":1e309}')["cash"]).toBeUndefined();
  });
});

describe("the first bad value in document order", () => {
  it.each([
    ['{"cash":"x","version":"y"}', "cash"],
    ['{"entry":{"minDelta":"x"},"version":"y","cash":1}', "entry.minDelta"],
    ['{"version":1,"cash":1,"entry":{"maxDelta":"x","minDelta":"y"}}', "entry.maxDelta"],
    ['{"version":1,"cash":1,"maxSharePrice":"x","minSharePrice":"y"}', "maxSharePrice"],
  ])("should name %s as %s", (json, field) => {
    expect(Object.keys(errorsOf(json))).toEqual([field]);
  });
});

describe("bounds the schema includes", () => {
  it("should accept the inclusive edges and refuse version 0", () => {
    expect(accepted('{"version":1,"cash":1,"minSharePrice":0}').minSharePrice?.toString()).toBe("0");
    expect(accepted('{"version":1,"cash":1,"minSharePrice":10,"maxSharePrice":10}').allowsSharePrice(10)).toBe(true);
    expect(
      accepted('{"version":1,"cash":1,"entry":{"minDaysToExpiry":0,"maxDaysToExpiry":0}}').entry?.minDaysToExpiry,
    ).toBe(0);
    expect(accepted('{"version":1,"cash":1,"entry":{"minDelta":1,"maxDelta":1}}').entry?.maxDelta?.toString()).toBe(
      "1",
    );
    expect(accepted('{"version":1,"cash":1,"entry":{"minOpenInterest":0}}').entry?.minOpenInterest).toBe(0);
    expect(accepted('{"version":1,"cash":1,"entry":{"maxSpreadPercent":0}}').entry?.maxSpreadPercent?.toString()).toBe(
      "0",
    );
    expect(errorsOf('{"version":0,"cash":1}')["version"]).toEqual(["Only version 1 is read."]);
    expect(errorsOf('{"version":1,"cash":1,"entry":{"maxDelta":0}}')["entry.maxDelta"]).toEqual([
      "A delta lies above 0 and at most 1.",
    ]);
  });

  it("should not add the range sentence when the maximum is already out of range", () => {
    expect(errorsOf('{"version":1,"cash":1,"minSharePrice":5,"maxSharePrice":-1}')).toEqual({
      maxSharePrice: ["The maximum share price must be more than 0."],
    });
    expect(errorsOf('{"version":1,"cash":1,"entry":{"minDaysToExpiry":-1,"maxDaysToExpiry":-2}}')).toEqual({
      "entry.minDaysToExpiry": ["The minimum days to expiry cannot be negative."],
      "entry.maxDaysToExpiry": ["The maximum days to expiry cannot be negative."],
    });
    const delta = errorsOf('{"version":1,"cash":1,"entry":{"minDelta":0.2,"maxDelta":0}}');
    expect(delta["entry.maxDelta"]).toEqual(["A delta lies above 0 and at most 1."]);
    expect(delta["entry.maxDelta"]).toHaveLength(1);
  });
});

describe("EntryOverrides.applyTo", () => {
  const rules = new EntryRules();

  function overrides(json: string): EntryOverrides {
    const entry = accepted(json).entry;
    if (entry === null) {
      throw new Error("expected entry");
    }
    return entry;
  }

  it("should replace each of the six rules", () => {
    const merged = overrides(
      '{"version":1,"cash":1,"entry":{"minDaysToExpiry":1,"maxDaysToExpiry":2,"minDelta":0.1,"maxDelta":0.4,"minOpenInterest":7,"maxSpreadPercent":3}}',
    ).applyTo(rules);
    expect(merged.minDaysToExpiry).toBe(1);
    expect(merged.maxDaysToExpiry).toBe(2);
    expect(merged.minDelta).toBe(0.1);
    expect(merged.maxDelta).toBe(0.4);
    expect(merged.minOpenInterest).toBe(7);
    expect(merged.maxSpreadPercent).toBe(3);
  });

  it("should use the rule set it was given, and the built-in default only when none was passed", () => {
    const filter = accepted('{"version":1,"cash":1,"entry":{"minDaysToExpiry":50}}');
    const wide = new EntryRules({ maxDaysToExpiry: 80 });
    expect(validateScanFilter(filter, wide)).toEqual({});
    expect(validateScanFilter(accepted('{"version":1,"cash":1}'), null)).toEqual({});
  });
});

describe("ScanFilterDocument.Serialize", () => {
  it("should keep decimal scale and every optional field", () => {
    const filter = accepted(
      '{"version":1,"cash":25000.50,"minSharePrice":1.10,"maxSharePrice":2.00,"ruleSetId":4,"entry":{"maxSpreadPercent":1.50}}',
    );
    expect(serializeScanFilter(filter)).toBe(
      '{"version":1,"cash":25000.50,"minSharePrice":1.10,"maxSharePrice":2.00,"ruleSetId":4,"entry":{"maxSpreadPercent":1.50}}',
    );
  });
});

describe("JSON the wheel's reader accepts or refuses", () => {
  it("should decode escapes, refuse raw controls and leading zeros, and cap depth at 64", () => {
    expect(accepted('{"vers\\u0069on":1,"cash":1}').version).toBe(1);
    const broken = errorsOf('{"a\\bb":1,"version":1,"cash":1}');
    expect(broken["a\bb"]).toEqual(["This field is not part of a ScanFilter document."]);
    expect(errorsOf('{"\\uD83D\\uDE00":1,"version":1,"cash":1}')["\u{1F600}"]).toEqual([
      "This field is not part of a ScanFilter document.",
    ]);
    expect(errorsOf('{"version":01,"cash":1}')["body"]).toEqual(["The body is not valid JSON."]);
    expect(errorsOf('{"version":1,"cash":"a\nb"}')["body"]).toEqual(["The body is not valid JSON."]);
    expect(errorsOf('{"version":1,"cash":1} x')["body"]).toEqual(["The body is not valid JSON."]);
    expect(errorsOf('{"version":1E0,"cash":1}')["version"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
    expect(errorsOf('{"version":1e+0,"cash":1}')["version"]).toEqual([
      "This value is not of the type the schema gives it.",
    ]);
    expect(errorsOf('{"version":1.,"cash":1}')["body"]).toEqual(["The body is not valid JSON."]);
    expect(errorsOf('{"version":1,"cash":1,"entry":[')["body"]).toEqual(["The body is not valid JSON."]);
    expect(errorsOf("\r\n" + '{"version":1,"cash":1}')["body"]).toBeUndefined();
    expect(errorsOf("\u0085")["body"]).toEqual(["The body must be a ScanFilter JSON document."]);
    expect(errorsOf("\uFEFF")["body"]).toEqual(["The body must be a ScanFilter JSON document."]);
    const nested = (count: number): string => `{"entry":${'{"a":'.repeat(count)}1${"}".repeat(count)}}`;
    expect(errorsOf(nested(63))["body"]).toBeUndefined();
    expect(errorsOf(nested(64))["body"]).toEqual(["The body is not valid JSON."]);
  });

  it("should shape-check the last repeated entry", () => {
    expect(errorsOf('{"version":1,"cash":1,"entry":{"note":1},"entry":{}}')).toEqual({
      entry: ["This field appears more than once."],
    });
  });
});

// One leading byte order mark is ignored by the parse itself, so a document reads the same over HTTP and from its
// text; any other U+FEFF is not part of a JSON document (the .NET version's D-25).
describe("a byte order mark", () => {
  it("should be ignored, and the document read as without it, when it is the first character", () => {
    const plain = accepted('{"version":1,"cash":5000,"maxSharePrice":80}');

    const marked = parseScanFilter('\uFEFF{"version":1,"cash":5000,"maxSharePrice":80}');

    expect(marked.errors).toEqual({});
    expect(marked.filter).not.toBeNull();
    expect(serializeScanFilter(marked.filter ?? plain)).toBe(serializeScanFilter(plain));
  });

  it.each([
    ['\uFEFF\uFEFF{"version":1,"cash":5000}', "The body is not valid JSON."],
    [' \uFEFF{"version":1,"cash":5000}', "The body is not valid JSON."],
    ['{"version":1,"cash":5000}\uFEFF', "The body is not valid JSON."],
    ["\uFEFF", "The body must be a ScanFilter JSON document."],
    ["\uFEFF  ", "The body must be a ScanFilter JSON document."],
  ])("should refuse the body when a mark is anywhere but first, or is all there is: %j", (json, message) => {
    const parsed = parseScanFilter(json);

    expect(parsed.filter).toBeNull();
    expect(parsed.errors).toEqual({ body: [message] });
  });
});

// A field name may escape a lone surrogate, which parses as JSON but is not text: the document is refused under
// `body`, as the .NET version refuses it, not reported as an unknown field. A lone surrogate in a value
// lands on its field's type check.
describe("a lone surrogate", () => {
  const loneSurrogate = "The body holds a lone surrogate (\\uD800 to \\uDFFF with no pair), which is not text.";

  it.each([
    '{"\\uD800":1,"version":1,"cash":5000}',
    '{"version":1,"cash":5000,"\\uDC00":1}',
    '{"version":1,"cash":5000,"entry":{"\\uDBFF":1}}',
    '{"version":1,"cash":5000,"x\\uD800y":1}',
    '{"version":1,"cash":5000,"\\uDE00\\uD83D":1}',
  ])("should refuse the body when a field name escapes one: %s", (json) => {
    const parsed = parseScanFilter(json);

    expect(parsed.filter).toBeNull();
    expect(parsed.errors).toEqual({ body: [loneSurrogate] });
    expect(parsed.errorOrder).toEqual(["body"]);
  });

  it("should refuse the body when the text itself holds one", () => {
    const parsed = parseScanFilter('{"version":1,"cash":5000,"x":"\uD800"}');

    expect(parsed.filter).toBeNull();
    expect(parsed.errors).toEqual({ body: [loneSurrogate] });
  });

  it("should name the field when a paired surrogate names an unknown one, or a value holds a lone one", () => {
    expect(Object.keys(errorsOf('{"version":1,"cash":5000,"\\uD83D\\uDE00":1}'))).toEqual(["\u{1F600}"]);
    expect(Object.keys(errorsOf('{"version":1,"cash":"\\uD800"}'))).toEqual(["cash"]);
  });
});

describe("edges the wheel reads that the golden does not hold", () => {
  const min = (token: string): string =>
    serializeScanFilter(accepted(`{"version":1,"cash":1,"minSharePrice":${token}}`)).slice(
      '{"version":1,"cash":1,"minSharePrice":'.length,
      -1,
    );

  it.each([
    ["1.00000000000000000000000000005", "1.0000000000000000000000000001"],
    ["1.00000000000000000000000000025", "1.0000000000000000000000000003"],
    ["79228162514264337593543950334.5", "79228162514264337593543950335"],
    ["10.00000000000000000000000000025", "10.000000000000000000000000000"],
    ["25000.00000000000000000000000000001", "25000.000000000000000000000000"],
    ["0.999999999999999999999999999949", "0.9999999999999999999999999999"],
    ["0.12345678901234567890123456785", "0.1234567890123456789012345678"],
    ["2.5e-28", "0.0000000000000000000000000002"],
    ["0.00000000000000000000000000035", "0.0000000000000000000000000004"],
    ["8.0000000000000000000000000005", "8.000000000000000000000000000"],
    ["8.0000000000000000000000000025", "8.000000000000000000000000002"],
    ["0e-30", "0.0000000000000000000000000000"],
    ["0e99999999999999999999", "0"],
    ["0e300000000", "0"],
    [`1e-${"9".repeat(400)}`, "0.0000000000000000000000000000"],
  ])("should read %s as the wheel's decimal %s", (token, expected) => {
    expect(min(token)).toBe(expected);
  });

  it("should read a huge zero exponent without building 10 to that power", () => {
    const started = performance.now();
    expect(min("0e300000000")).toBe("0");
    // The rejected path computes 10n**300000000n and takes tens of seconds. Two seconds still
    // catches that, and it does not fail when the machine is merely slow.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("should round a 30th significant digit up, so a delta just past 1 is refused", () => {
    expect(errorsOf('{"version":1,"cash":1,"entry":{"minDelta":1.00000000000000000000000000005}}')).toEqual({
      "entry.minDelta": ["A delta lies above 0 and at most 1."],
    });
  });

  it.each([
    ['{"version":1,"cash":1,"\u001f":1}', { body: ["The body is not valid JSON."] }],
    ['{"version":1,"cash":1,"x":truX}', { body: ["The body is not valid JSON."] }],
    ['{"version":1,"cash":1,"\\/":1}', { "/": ["This field is not part of a ScanFilter document."] }],
    ["\u00a0", { body: ["The body must be a ScanFilter JSON document."] }],
  ])("should answer %j as the wheel does", (json, expected) => {
    expect(errorsOf(json)).toEqual(expected);
  });

  it("should judge the merged delta range and spread, not only the overrides", () => {
    const loose = new EntryRules({ maxDelta: 1.5 });
    expect(accepted('{"version":1,"cash":1,"entry":{"minDelta":0.1}}').entry?.validate(loose)).toContain(
      "The delta range must lie above 0 and at most 1.",
    );
    const negativeSpread = new EntryRules({ maxSpreadPercent: -1 });
    expect(accepted('{"version":1,"cash":1,"entry":{"maxSpreadPercent":5}}').entry?.validate(negativeSpread)).toEqual(
      [],
    );
  });
});

describe("blank bodies, escapes and decimal edges the golden leaves out", () => {
  const prefix = '{"version":1,"cash":1,"minSharePrice":';
  const minPrice = (token: string): string =>
    serializeScanFilter(accepted(`${prefix}${token}}`)).slice(prefix.length, -1);
  const blankBody = { body: ["The body must be a ScanFilter JSON document."] };
  const badJson = { body: ["The body is not valid JSON."] };
  const blank = [
    ...[0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000],
    ...Array.from({ length: 11 }, (_, index) => 0x2000 + index),
  ];

  it.each(blank)("should treat code point %d alone as a blank body, as char.IsWhiteSpace does", (code) => {
    expect(errorsOf(String.fromCharCode(code))).toEqual(blankBody);
  });

  // U+FEFF is not blank either, but one leading mark is ignored before the blank check, so it is pinned under "a byte
  // order mark" instead (the wheel's D-25).
  it.each([0x0e, 0x1f, 0x180e, 0x200b])("should not treat code point %d alone as blank", (code) => {
    expect(errorsOf(String.fromCharCode(code))).toEqual(badJson);
  });

  it("should accept only space, tab, CR and LF between tokens", () => {
    expect(errorsOf('{"version":1,"cash":1}\f')).toEqual(badJson);
    expect(errorsOf('{"version":1,\f"cash":1}')).toEqual(badJson);
    expect(errorsOf('{"version":1,"cash":1}\u0085')).toEqual(badJson);
  });

  it("should keep the case of an escaped character in a field name", () => {
    expect(errorsOf('{"version":1,"cash":1,"\\u00c9":1}')).toEqual({
      "\u00c9": ["This field is not part of a ScanFilter document."],
    });
  });

  it.each([
    ["6e-29", "0.0000000000000000000000000001"],
    ["9e-29", "0.0000000000000000000000000001"],
    ["5e-29", "0.0000000000000000000000000000"],
    ["4e-29", "0.0000000000000000000000000000"],
    ["0.12345678901234567890123456785", "0.1234567890123456789012345678"],
    ["0.123456789012345678901234567850000000000000001", "0.1234567890123456789012345679"],
    ["0.12345678901234567890123456775", "0.1234567890123456789012345678"],
    ["0.123456789012345678901234567750000000000000001", "0.1234567890123456789012345678"],
    ["1.00000000000000000000000000025000000000000000000001", "1.0000000000000000000000000003"],
  ])("should read %s as the wheel's decimal %s", (token, expected) => {
    expect(minPrice(token)).toBe(expected);
  });
});

describe("scanner/routes", () => {
  it("should send the schema document", async () => {
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", ALLOWED_HOSTS: "localhost" }),
      logger: silentLogger(),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/scanner/filter-schema",
      headers: { host: "localhost" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/schema+json");
    expect(response.body).toBe(scanFilterSchema);
    const wheelSchema = readFileSync(new URL("./scan-filter.v1.schema.json", import.meta.url));
    expect(response.body).toBe(wheelSchema.toString("utf8"));
    expect(createHash("sha256").update(wheelSchema).digest("hex")).toBe(
      ungroupDigits("380bef2e3de1cbd8ead74_983_980_239a27f5c9e8598ad55d8d2681c34c8b67597"),
    );
    await app.close();
  });
});
