import { readInt32, readLong } from "../positions/json-boundary.js";
import { Decimal } from "../rules/decimal.js";
import { EntryRules } from "../rules/rule-set.js";

/** The document version this build reads. */
export const scanFilterVersion = 1;

const bodyField = "body";
const typeMessage = "This value is not of the type the schema gives it.";
const byteOrderMark = "\uFEFF";
const loneSurrogate = "The body holds a lone surrogate (\\uD800 to \\uDFFF with no pair), which is not text.";
const rootFields = new Set(["version", "cash", "minSharePrice", "maxSharePrice", "ruleSetId", "entry"]);
const entryFields = new Set([
  "minDaysToExpiry",
  "maxDaysToExpiry",
  "minDelta",
  "maxDelta",
  "minOpenInterest",
  "maxSpreadPercent",
]);
const required = ["version", "cash"];
const zero = Decimal.parse("0");
const one = Decimal.parse("1");

type JsonValue =
  | { kind: "object"; fields: { name: string; value: JsonValue }[] }
  | { kind: "array"; values: JsonValue[] }
  | { kind: "number"; token: string }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "null" };

/** Entry rules a filter sets for one scan. Each omitted field keeps the rule set's. */
export class EntryOverrides {
  readonly minDaysToExpiry: number | null;
  readonly maxDaysToExpiry: number | null;
  readonly minDelta: Decimal | null;
  readonly maxDelta: Decimal | null;
  readonly minOpenInterest: number | null;
  readonly maxSpreadPercent: Decimal | null;

  constructor(init: {
    minDaysToExpiry?: number | null;
    maxDaysToExpiry?: number | null;
    minDelta?: Decimal | number | null;
    maxDelta?: Decimal | number | null;
    minOpenInterest?: number | null;
    maxSpreadPercent?: Decimal | number | null;
  }) {
    this.minDaysToExpiry = init.minDaysToExpiry ?? null;
    this.maxDaysToExpiry = init.maxDaysToExpiry ?? null;
    this.minDelta = asDecimal(init.minDelta);
    this.maxDelta = asDecimal(init.maxDelta);
    this.minOpenInterest = init.minOpenInterest ?? null;
    this.maxSpreadPercent = asDecimal(init.maxSpreadPercent);
  }

  /** The rule set's entry rules with these overrides in place. */
  applyTo(rules: EntryRules): EntryRules {
    return new EntryRules({
      minDaysToExpiry: this.minDaysToExpiry ?? rules.minDaysToExpiry,
      maxDaysToExpiry: this.maxDaysToExpiry ?? rules.maxDaysToExpiry,
      minDelta: this.minDelta?.toNumber() ?? rules.minDelta,
      maxDelta: this.maxDelta?.toNumber() ?? rules.maxDelta,
      minOpenInterest: this.minOpenInterest ?? rules.minOpenInterest,
      maxSpreadPercent: this.maxSpreadPercent?.toNumber() ?? rules.maxSpreadPercent,
    });
  }

  /**
   * Every way the merged rules are inconsistent, as `EntryRules.Errors` says it.
   * The sentences are the wheel's, which do not add the integer checks `EntryRules.errors` uses for JSON.
   */
  validate(rules: EntryRules): string[] {
    const minDays = this.minDaysToExpiry ?? rules.minDaysToExpiry;
    const maxDays = this.maxDaysToExpiry ?? rules.maxDaysToExpiry;
    const minDelta = this.minDelta ?? Decimal.from(rules.minDelta);
    const maxDelta = this.maxDelta ?? Decimal.from(rules.maxDelta);
    const openInterest = this.minOpenInterest ?? rules.minOpenInterest;
    const spread = this.maxSpreadPercent ?? Decimal.from(rules.maxSpreadPercent);
    const messages: string[] = [];
    if (minDays < 0) {
      messages.push("The minimum days to expiry cannot be negative.");
    }
    if (minDays > maxDays) {
      messages.push("The minimum days to expiry cannot exceed the maximum.");
    }
    if (minDelta.lessThanOrEqual(zero) || one.lessThan(maxDelta)) {
      messages.push("The delta range must lie above 0 and at most 1.");
    }
    if (maxDelta.lessThan(minDelta)) {
      messages.push("The minimum delta cannot exceed the maximum.");
    }
    if (openInterest < 0) {
      messages.push("The minimum open interest cannot be negative.");
    }
    if (spread.isNegative()) {
      messages.push("The maximum spread cannot be negative.");
    }
    return messages;
  }
}

/** The one document a scan is asked with. */
export class ScanFilter {
  readonly version: number;
  readonly cash: Decimal;
  readonly minSharePrice: Decimal | null;
  readonly maxSharePrice: Decimal | null;
  readonly ruleSetId: string | null;
  readonly entry: EntryOverrides | null;

  constructor(init: {
    version: number;
    cash: Decimal | number;
    minSharePrice?: Decimal | number | null;
    maxSharePrice?: Decimal | number | null;
    ruleSetId?: string | number | null;
    entry?: EntryOverrides | null;
  }) {
    this.version = init.version;
    this.cash = init.cash instanceof Decimal ? init.cash : Decimal.from(init.cash);
    this.minSharePrice = asDecimal(init.minSharePrice);
    this.maxSharePrice = asDecimal(init.maxSharePrice);
    this.ruleSetId = init.ruleSetId == null ? null : String(init.ruleSetId);
    this.entry = init.entry ?? null;
  }

  /** Whether a share price lies in the filter's range, both ends included. */
  allowsSharePrice(price: Decimal | number): boolean {
    const value = price instanceof Decimal ? price : Decimal.from(price);
    const min = this.minSharePrice;
    const max = this.maxSharePrice;
    return (min === null || !value.lessThan(min)) && (max === null || !max.lessThan(value));
  }
}

function sameDecimal(left: Decimal | null, right: Decimal | null): boolean {
  return left === null || right === null ? left === right : left.equals(right);
}

/**
 * Whether two filters are the same document, as .NET record equality compares two `ScanFilter`s: each field by
 * value, so `5000` and `5000.00` are equal. A scan resumes and merges only across runs with the same filter (FR-4).
 */
export function scanFiltersEqual(left: ScanFilter | null, right: ScanFilter | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  const a = left.entry;
  const b = right.entry;
  const entries =
    a === null || b === null
      ? a === b
      : a.minDaysToExpiry === b.minDaysToExpiry &&
        a.maxDaysToExpiry === b.maxDaysToExpiry &&
        sameDecimal(a.minDelta, b.minDelta) &&
        sameDecimal(a.maxDelta, b.maxDelta) &&
        a.minOpenInterest === b.minOpenInterest &&
        sameDecimal(a.maxSpreadPercent, b.maxSpreadPercent);
  return (
    left.version === right.version &&
    left.cash.equals(right.cash) &&
    sameDecimal(left.minSharePrice, right.minSharePrice) &&
    sameDecimal(left.maxSharePrice, right.maxSharePrice) &&
    left.ruleSetId === right.ruleSetId &&
    entries
  );
}

export interface ScanFilterParse {
  readonly filter: ScanFilter | null;
  readonly errors: Record<string, string[]>;
  /** Insertion order. A JSON object would list integer-like keys first; this does not. */
  readonly errorOrder: readonly string[];
}

/**
 * The rule set a filter names. `rules` is null only when no saved rule set applies.
 * Pass the saved default rule set's entry rules when one exists; `null` with an omitted id
 * means there is no saved default, and the check uses `RuleSet.Default`'s entry rules.
 * An id that is not saved is refused and its entry is not also judged.
 * This is the check `ScanService.ValidateAsync` makes, without a database.
 */
export function validateScanFilter(filter: ScanFilter, rules: EntryRules | null): Record<string, string[]> {
  if (filter.ruleSetId !== null && rules === null) {
    return { ruleSetId: ["No saved rule set has that id."] };
  }
  const entry = filter.entry;
  if (entry === null) {
    return {};
  }
  const messages = entry.validate(rules ?? new EntryRules());
  return messages.length === 0 ? {} : { entry: messages };
}

/** The document as JSON, camelCase, leaving out every null field, keeping decimal scale. */
export function serializeScanFilter(filter: ScanFilter): string {
  const entry = filter.entry;
  const parts = [`"version":${String(filter.version)}`, `"cash":${filter.cash.toJson()}`];
  if (filter.minSharePrice !== null) {
    parts.push(`"minSharePrice":${filter.minSharePrice.toJson()}`);
  }
  if (filter.maxSharePrice !== null) {
    parts.push(`"maxSharePrice":${filter.maxSharePrice.toJson()}`);
  }
  if (filter.ruleSetId !== null) {
    parts.push(`"ruleSetId":${filter.ruleSetId}`);
  }
  if (entry !== null) {
    const overrides: string[] = [];
    if (entry.minDaysToExpiry !== null) {
      overrides.push(`"minDaysToExpiry":${String(entry.minDaysToExpiry)}`);
    }
    if (entry.maxDaysToExpiry !== null) {
      overrides.push(`"maxDaysToExpiry":${String(entry.maxDaysToExpiry)}`);
    }
    if (entry.minDelta !== null) {
      overrides.push(`"minDelta":${entry.minDelta.toJson()}`);
    }
    if (entry.maxDelta !== null) {
      overrides.push(`"maxDelta":${entry.maxDelta.toJson()}`);
    }
    if (entry.minOpenInterest !== null) {
      overrides.push(`"minOpenInterest":${String(entry.minOpenInterest)}`);
    }
    if (entry.maxSpreadPercent !== null) {
      overrides.push(`"maxSpreadPercent":${entry.maxSpreadPercent.toJson()}`);
    }
    parts.push(`"entry":{${overrides.join(",")}}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * Reads a ScanFilter document, refusing every field the schema refuses, and under `body` when it is not JSON or holds
 * a lone surrogate, which is not text.
 */
export function parseScanFilter(given: string | null | undefined): ScanFilterParse {
  // One leading byte order mark is not part of the document, whether the text came over HTTP or not; a mark anywhere
  // else is not JSON (the .NET version's D-25).
  const json = given?.startsWith(byteOrderMark) === true ? given.slice(1) : given;
  if (json === null || json === undefined || isDotNetWhiteSpace(json)) {
    return refused(bodyField, "The body must be a ScanFilter JSON document.");
  }
  // The wheel cannot transcode a lone surrogate in the text itself, so it refuses it before the parse.
  if (!json.isWellFormed()) {
    return refused(bodyField, loneSurrogate);
  }
  let root: JsonValue;
  try {
    root = readJson(json);
  } catch {
    return refused(bodyField, "The body is not valid JSON.");
  }
  if (root.kind !== "object") {
    return refused(bodyField, "The body must be a JSON object.");
  }
  const entryField = root.fields.filter((field) => field.name === "entry").at(-1);
  const entry = entryField?.value.kind === "object" ? entryField.value : undefined;
  // A field name escaping a lone surrogate (`\uD800`) parses, but the wheel cannot read it to name the field, so the
  // whole document is refused, wherever it is in the root or the entry (as in the .NET version).
  if ([...root.fields, ...(entry?.fields ?? [])].some((field) => !field.name.isWellFormed())) {
    return refused(bodyField, loneSurrogate);
  }
  const errors = new Map<string, string[]>();
  checkShape(root, rootFields, "", errors);
  for (const name of required) {
    if (!root.fields.some((field) => field.name === name)) {
      add(errors, name, "This field is required.");
    }
  }
  if (entry !== undefined) {
    checkShape(entry, entryFields, "entry.", errors);
  }
  if (errors.size > 0) {
    return done(null, errors);
  }
  const read = readFilter(root);
  if (read.errors !== null) {
    return read.errors;
  }
  checkValues(read.filter, errors);
  return errors.size > 0 ? done(null, errors) : done(read.filter, errors);
}

function asDecimal(value: Decimal | number | null | undefined): Decimal | null {
  if (value == null) {
    return null;
  }
  return value instanceof Decimal ? value : Decimal.from(value);
}

function readFilter(
  root: JsonValue & { kind: "object" },
): { filter: ScanFilter; errors: null } | { filter: null; errors: ScanFilterParse } {
  const found = new Map<string, number | Decimal | string | EntryOverrides | null>();
  for (const field of root.fields) {
    const bad = readRootField(field.name, field.value);
    if (bad instanceof Error) {
      return { filter: null, errors: refused(bad.message, typeMessage) };
    }
    if (bad !== undefined) {
      found.set(field.name, bad);
    }
  }
  const version = found.get("version");
  const cash = found.get("cash");
  if (typeof version !== "number" || !(cash instanceof Decimal)) {
    return { filter: null, errors: refused(bodyField, typeMessage) };
  }
  const entry = found.get("entry");
  return {
    filter: new ScanFilter({
      version,
      cash,
      minSharePrice: (found.get("minSharePrice") as Decimal | null | undefined) ?? null,
      maxSharePrice: (found.get("maxSharePrice") as Decimal | null | undefined) ?? null,
      ruleSetId: (found.get("ruleSetId") as string | null | undefined) ?? null,
      entry: entry instanceof EntryOverrides ? entry : null,
    }),
    errors: null,
  };
}

function readRootField(
  name: string,
  value: JsonValue,
): number | Decimal | string | EntryOverrides | null | undefined | Error {
  if (name === "version") {
    return requiredInt(value, "version");
  }
  if (name === "cash") {
    return requiredDecimal(value, "cash");
  }
  if (name === "minSharePrice" || name === "maxSharePrice") {
    return optionalDecimal(value, name);
  }
  if (name === "ruleSetId") {
    return optionalLong(value, "ruleSetId");
  }
  if (name === "entry") {
    return readEntry(value);
  }
  return undefined;
}

function readEntry(value: JsonValue): EntryOverrides | null | Error {
  if (value.kind === "null") {
    return null;
  }
  if (value.kind !== "object") {
    return new Error("entry");
  }
  let minDays: number | null = null;
  let maxDays: number | null = null;
  let minDelta: Decimal | null = null;
  let maxDelta: Decimal | null = null;
  let openInterest: number | null = null;
  let spread: Decimal | null = null;
  for (const field of value.fields) {
    const bad = readEntryField(field.name, field.value);
    if (bad instanceof Error) {
      return bad;
    }
    if (field.name === "minDaysToExpiry") {
      minDays = bad as number | null;
    } else if (field.name === "maxDaysToExpiry") {
      maxDays = bad as number | null;
    } else if (field.name === "minDelta") {
      minDelta = bad as Decimal | null;
    } else if (field.name === "maxDelta") {
      maxDelta = bad as Decimal | null;
    } else if (field.name === "minOpenInterest") {
      openInterest = bad as number | null;
    } else if (field.name === "maxSpreadPercent") {
      spread = bad as Decimal | null;
    }
  }
  return new EntryOverrides({
    minDaysToExpiry: minDays,
    maxDaysToExpiry: maxDays,
    minDelta,
    maxDelta,
    minOpenInterest: openInterest,
    maxSpreadPercent: spread,
  });
}

function readEntryField(name: string, value: JsonValue): number | Decimal | null | undefined | Error {
  if (name === "minDaysToExpiry" || name === "maxDaysToExpiry" || name === "minOpenInterest") {
    return optionalInt(value, `entry.${name}`);
  }
  if (name === "minDelta" || name === "maxDelta" || name === "maxSpreadPercent") {
    return optionalDecimal(value, `entry.${name}`);
  }
  return undefined;
}

function requiredInt(value: JsonValue, field: string): number | Error {
  if (value.kind !== "number") {
    return new Error(field);
  }
  try {
    return readInt32(undefined, value.token, field);
  } catch {
    return new Error(field);
  }
}

function optionalInt(value: JsonValue, field: string): number | null | Error {
  if (value.kind === "null") {
    return null;
  }
  return requiredInt(value, field);
}

function optionalLong(value: JsonValue, field: string): string | null | Error {
  if (value.kind === "null") {
    return null;
  }
  if (value.kind !== "number") {
    return new Error(field);
  }
  try {
    return readLong(undefined, value.token, field);
  } catch {
    return new Error(field);
  }
}

function requiredDecimal(value: JsonValue, field: string): Decimal | Error {
  if (value.kind !== "number") {
    return new Error(field);
  }
  try {
    return Decimal.fromJson(value.token);
  } catch {
    return new Error(field);
  }
}

function optionalDecimal(value: JsonValue, field: string): Decimal | null | Error {
  if (value.kind === "null") {
    return null;
  }
  return requiredDecimal(value, field);
}

function checkValues(filter: ScanFilter, errors: Map<string, string[]>): void {
  if (filter.version !== scanFilterVersion) {
    add(errors, "version", `Only version ${String(scanFilterVersion)} is read.`);
  }
  if (filter.cash.lessThanOrEqual(zero)) {
    add(errors, "cash", "The cash must be more than 0.");
  }
  if (filter.minSharePrice !== null && filter.minSharePrice.isNegative()) {
    add(errors, "minSharePrice", "The minimum share price cannot be negative.");
  }
  if (filter.maxSharePrice !== null && (filter.maxSharePrice.isNegative() || filter.maxSharePrice.isZero())) {
    add(errors, "maxSharePrice", "The maximum share price must be more than 0.");
  } else if (
    filter.minSharePrice !== null &&
    filter.maxSharePrice !== null &&
    filter.maxSharePrice.lessThan(filter.minSharePrice)
  ) {
    add(errors, "maxSharePrice", "The maximum share price cannot be below the minimum.");
  }
  if (filter.ruleSetId !== null && BigInt(filter.ruleSetId) <= 0n) {
    add(errors, "ruleSetId", "A rule set id is 1 or more.");
  }
  if (filter.entry !== null) {
    checkEntry(filter.entry, errors);
  }
}

function checkEntry(entry: EntryOverrides, errors: Map<string, string[]>): void {
  if (entry.minDaysToExpiry !== null && entry.minDaysToExpiry < 0) {
    add(errors, "entry.minDaysToExpiry", "The minimum days to expiry cannot be negative.");
  }
  if (entry.maxDaysToExpiry !== null && entry.maxDaysToExpiry < 0) {
    add(errors, "entry.maxDaysToExpiry", "The maximum days to expiry cannot be negative.");
  } else if (
    entry.minDaysToExpiry !== null &&
    entry.maxDaysToExpiry !== null &&
    entry.minDaysToExpiry > entry.maxDaysToExpiry
  ) {
    add(errors, "entry.maxDaysToExpiry", "The maximum days to expiry cannot be below the minimum.");
  }
  if (entry.minDelta !== null && (entry.minDelta.lessThanOrEqual(zero) || one.lessThan(entry.minDelta))) {
    add(errors, "entry.minDelta", "A delta lies above 0 and at most 1.");
  }
  if (entry.maxDelta !== null && (entry.maxDelta.lessThanOrEqual(zero) || one.lessThan(entry.maxDelta))) {
    add(errors, "entry.maxDelta", "A delta lies above 0 and at most 1.");
  } else if (entry.minDelta !== null && entry.maxDelta !== null && entry.maxDelta.lessThan(entry.minDelta)) {
    add(errors, "entry.maxDelta", "The maximum delta cannot be below the minimum.");
  }
  if (entry.minOpenInterest !== null && entry.minOpenInterest < 0) {
    add(errors, "entry.minOpenInterest", "The minimum open interest cannot be negative.");
  }
  if (entry.maxSpreadPercent !== null && entry.maxSpreadPercent.isNegative()) {
    add(errors, "entry.maxSpreadPercent", "The maximum spread cannot be negative.");
  }
}

function checkShape(
  value: JsonValue & { kind: "object" },
  allowed: Set<string>,
  prefix: string,
  errors: Map<string, string[]>,
): void {
  const seen = new Set<string>();
  for (const field of value.fields) {
    if (!allowed.has(field.name)) {
      add(errors, prefix + field.name, "This field is not part of a ScanFilter document.");
    } else if (seen.has(field.name)) {
      add(errors, prefix + field.name, "This field appears more than once.");
    } else {
      seen.add(field.name);
    }
  }
}

function add(errors: Map<string, string[]>, field: string, message: string): void {
  const messages = errors.get(field);
  if (messages === undefined) {
    errors.set(field, [message]);
    return;
  }
  messages.push(message);
}

function refused(field: string, message: string): ScanFilterParse {
  return { filter: null, errors: { [field]: [message] }, errorOrder: [field] };
}

function done(filter: ScanFilter | null, errors: Map<string, string[]>): ScanFilterParse {
  const record: Record<string, string[]> = {};
  const errorOrder: string[] = [];
  for (const [field, messages] of errors) {
    record[field] = messages;
    errorOrder.push(field);
  }
  return { filter, errors: record, errorOrder };
}

/** `char.IsWhiteSpace`, which treats NEL as blank and does not treat a BOM as blank. */
function isDotNetWhiteSpace(text: string): boolean {
  if (text.length === 0) {
    return true;
  }
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const blank =
      code === 0x20 ||
      (code >= 0x09 && code <= 0x0d) ||
      code === 0x85 ||
      code === 0xa0 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000;
    if (!blank) {
      return false;
    }
  }
  return true;
}

class JsonReadError extends Error {}

/** `Utf8JsonReader` rules: duplicates kept, depth 64, raw number text, `\uXXXX` decoded. */
function readJson(json: string): JsonValue {
  let index = 0;
  let depth = 0;
  const skip = (): void => {
    while (index < json.length && " \n\r\t".includes(json[index] ?? "")) {
      index += 1;
    }
  };
  const fail = (reason: string): never => {
    throw new JsonReadError(reason);
  };
  const parseValue = (): JsonValue => {
    skip();
    const char = json[index];
    if (char === "{") {
      return parseObject();
    }
    if (char === "[") {
      return parseArray();
    }
    if (char === '"') {
      return { kind: "string", value: parseString() };
    }
    if (char === "t" && json.startsWith("true", index)) {
      index += 4;
      return { kind: "bool", value: true };
    }
    if (char === "f" && json.startsWith("false", index)) {
      index += 5;
      return { kind: "bool", value: false };
    }
    if (char === "n" && json.startsWith("null", index)) {
      index += 4;
      return { kind: "null" };
    }
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) {
      return parseNumber();
    }
    return fail("value");
  };
  const begin = (): void => {
    depth += 1;
    if (depth > 64) {
      fail("depth");
    }
  };
  const parseObject = (): JsonValue & { kind: "object" } => {
    begin();
    index += 1;
    const fields: { name: string; value: JsonValue }[] = [];
    skip();
    if (json[index] === "}") {
      index += 1;
      depth -= 1;
      return { kind: "object", fields };
    }
    while (index < json.length) {
      skip();
      if (json[index] !== '"') {
        fail("key");
      }
      const name = parseString();
      skip();
      if (json[index] !== ":") {
        fail("colon");
      }
      index += 1;
      fields.push({ name, value: parseValue() });
      skip();
      if (json[index] === ",") {
        index += 1;
        continue;
      }
      if (json[index] === "}") {
        index += 1;
        depth -= 1;
        return { kind: "object", fields };
      }
      fail("object");
    }
    return fail("object");
  };
  const parseArray = (): JsonValue => {
    begin();
    index += 1;
    const values: JsonValue[] = [];
    skip();
    if (json[index] === "]") {
      index += 1;
      depth -= 1;
      return { kind: "array", values };
    }
    while (index < json.length) {
      values.push(parseValue());
      skip();
      if (json[index] === ",") {
        index += 1;
        continue;
      }
      if (json[index] === "]") {
        index += 1;
        depth -= 1;
        return { kind: "array", values };
      }
      fail("array");
    }
    return fail("array");
  };
  const parseString = (): string => {
    index += 1;
    let text = "";
    while (index < json.length) {
      const char = json[index] ?? "";
      const code = char.charCodeAt(0);
      if (code < 0x20) {
        fail("control");
      }
      if (char === '"') {
        index += 1;
        return text;
      }
      if (char !== "\\") {
        text += char;
        index += 1;
        continue;
      }
      const next = json[index + 1];
      if (next === "u") {
        text += decodeUnicode();
        continue;
      }
      index += 2;
      if (next === "n") {
        text += "\n";
      } else if (next === "t") {
        text += "\t";
      } else if (next === "b") {
        text += "\b";
      } else if (next === "f") {
        text += "\f";
      } else if (next === "r") {
        text += "\r";
      } else if (next === '"' || next === "\\" || next === "/") {
        text += next;
      } else {
        fail("escape");
      }
    }
    return fail("string");
  };
  const hex = (): number => {
    const raw = json.slice(index, index + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(raw)) {
      fail("unicode");
    }
    index += 4;
    return Number.parseInt(raw, 16);
  };
  const decodeUnicode = (): string => {
    index += 2;
    // A surrogate pair is two `\u` units. `fromCharCode` of each is the same string as pairing them.
    return String.fromCharCode(hex());
  };
  const parseNumber = (): JsonValue => {
    const start = index;
    if (json[index] === "-") {
      index += 1;
    }
    if (json[index] === "0") {
      index += 1;
      if (/\d/.test(json[index] ?? "")) {
        fail("zero");
      }
    } else if (/\d/.test(json[index] ?? "")) {
      while (/\d/.test(json[index] ?? "")) {
        index += 1;
      }
    } else {
      fail("number");
    }
    if (json[index] === ".") {
      index += 1;
      if (!/\d/.test(json[index] ?? "")) {
        fail("fraction");
      }
      while (/\d/.test(json[index] ?? "")) {
        index += 1;
      }
    }
    if (json[index] === "e" || json[index] === "E") {
      index += 1;
      if (json[index] === "+" || json[index] === "-") {
        index += 1;
      }
      if (!/\d/.test(json[index] ?? "")) {
        fail("exponent");
      }
      while (/\d/.test(json[index] ?? "")) {
        index += 1;
      }
    }
    return { kind: "number", token: json.slice(start, index) };
  };
  const parsed = parseValue();
  skip();
  if (index !== json.length) {
    fail("trailing");
  }
  return parsed;
}
