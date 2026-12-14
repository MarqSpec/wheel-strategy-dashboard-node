import { isLegKind, LegKind } from "../ledger/leg-kind.js";
import { parseOptionRight } from "../ledger/option-right.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { JsonConversionError } from "../rules/rule-set.js";
import { LegInput } from "./leg-input.js";
import { BODY_JSON_MESSAGE, TYPE_MESSAGE } from "./problems.js";
import { PositionsException } from "./positions-exception.js";

/**
 * The kind strings `PositionsEndpoints` accepts, in the dictionary's order. The match is ordinal.
 * An option right is a different type, read by `optionRightFromJson`. The request body has no right
 * field; the right is chosen from the kind. Responses pass a stored right through `optionRightFromJson`
 * so the wire value is the canonical `put` or `call`.
 */
export const LEG_KINDS = [
  LegKind.sellCashSecuredPut,
  LegKind.sellCoveredCall,
  LegKind.buyToClose,
  LegKind.roll,
  LegKind.expire,
  LegKind.assignment,
  LegKind.calledAway,
  LegKind.sharesSold,
] as const;

const LONG_MIN = -9223372036854775808n;
const LONG_MAX = 9223372036854775807n;
const filledAtText = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * What `JsonStringEnumConverter(CamelCase, allowIntegerValues: false)` accepts for `OptionRight`.
 * Names are case-insensitive and trimmed. A comma-separated list is combined the way the converter
 * combines enum names: `Put` is 0 and `Call` is 1, so `put,call` is `call`. Digits are refused.
 * The strict `parseOptionRight` still sees only `put` or `call`.
 */
export function optionRightFromJson(value: unknown, path: string): OptionRight {
  if (typeof value !== "string") {
    throw new JsonConversionError("OptionRight", path);
  }
  let bits = 0;
  let seen = false;
  for (const part of value.split(",")) {
    const text = part.trim().toLowerCase();
    if (text === OptionRight.put) {
      seen = true;
    } else if (text === OptionRight.call) {
      bits |= 1;
      seen = true;
    } else {
      throw new JsonConversionError("OptionRight", path);
    }
  }
  if (!seen) {
    throw new JsonConversionError("OptionRight", path);
  }
  return parseOptionRight(bits === 0 ? OptionRight.put : OptionRight.call);
}

export function bodyJsonError(): PositionsException {
  return PositionsException.validation("body", BODY_JSON_MESSAGE);
}

export function typeError(field: string): PositionsException {
  return PositionsException.validation(field, TYPE_MESSAGE);
}

/**
 * The raw JSON token at `path` (`strike`, or `leg.strike`), ignoring keys that sit inside strings.
 * A same-named key earlier in a string does not win. The last real key wins.
 */
export function rawValue(json: string, path: string): string | undefined {
  const matches = collect(json).filter((item) => item.path.toLowerCase() === path.toLowerCase());
  return matches.at(-1)?.token;
}

const legFields = new Set([
  "kind",
  "filledat",
  "fees",
  "contracts",
  "strike",
  "expiry",
  "premiumpershare",
  "buybackpershare",
  "salepricepershare",
]);

/** The first property System.Text.Json would fail on, in document order. */
function refuseFirstBadToken(raw: string, prefix: string): void {
  if (raw.trim().length === 0) {
    return;
  }
  for (const item of collect(raw)) {
    const path = item.path;
    const name = path.split(".").at(-1)?.toLowerCase() ?? "";
    const inScope =
      prefix.length === 0 ? !path.includes(".") : path.toLowerCase().startsWith(`${prefix.toLowerCase()}.`);
    if (!inScope || !legFields.has(name)) {
      continue;
    }
    const field = prefix.length === 0 ? (path.split(".").at(-1) ?? path) : path;
    if (item.token === "null") {
      continue;
    }
    if (name === "contracts") {
      if (integerText(undefined, item.token) === undefined) {
        fail(field);
      }
    } else if (name === "kind" || name === "filledat" || name === "expiry") {
      if (!item.token.startsWith('"')) {
        fail(field);
      }
    } else if (!decimalToken(unquote(item.token))) {
      fail(field);
    }
  }
}

function fail(field: string): never {
  throw typeError(field);
}

function decimalToken(token: string): boolean {
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
    return false;
  }
  try {
    Decimal.parse(token);
    return true;
  } catch {
    return false;
  }
}

/** A long the wheel would bind: an integer token inside Int64, returned without a fraction. */
export function readLong(value: unknown, token: string | undefined, field: string): string {
  const text = integerText(value, token);
  if (text === undefined) {
    throw typeError(field);
  }
  let big: bigint;
  try {
    big = BigInt(text);
  } catch {
    throw typeError(field);
  }
  if (big < LONG_MIN || big > LONG_MAX) {
    throw typeError(field);
  }
  return big.toString();
}

/** An `int` the wheel would bind: `readLong`'s integer token, then the Int32 range. Outside it is a type error. */
export function readInt32(value: unknown, token: string | undefined, field: string): number {
  const text = readLong(value, token, field);
  const parsed = BigInt(text);
  if (parsed < BigInt(INT32_MIN) || parsed > BigInt(INT32_MAX)) {
    throw typeError(field);
  }
  return Number(parsed);
}

/** A leg body. `prefix` is `leg` when the leg is nested on an open-cycle body, otherwise empty. */
export function readLeg(value: unknown, raw: string, prefix = ""): LegInput {
  if (value === null || Array.isArray(value)) {
    throw bodyJsonError();
  }
  if (typeof value !== "object") {
    throw typeError(prefix.length === 0 ? "body" : prefix);
  }
  const body = value as Record<string, unknown>;
  const path = (name: string): string => (prefix.length === 0 ? name : `${prefix}.${name}`);
  const token = (name: string): string | undefined => rawValue(raw, path(name));
  refuseFirstBadToken(raw, prefix);
  const contracts = readOptionalInt(body, "contracts", token("contracts"), path("contracts"));
  const strike = readOptionalDecimal(body, "strike", token("strike"), path("strike"));
  const premiumPerShare = readOptionalDecimal(
    body,
    "premiumPerShare",
    token("premiumPerShare"),
    path("premiumPerShare"),
  );
  const buyBackPerShare = readOptionalDecimal(
    body,
    "buyBackPerShare",
    token("buyBackPerShare"),
    path("buyBackPerShare"),
  );
  const salePricePerShare = readOptionalDecimal(
    body,
    "salePricePerShare",
    token("salePricePerShare"),
    path("salePricePerShare"),
  );
  const fees = readOptionalDecimal(body, "fees", token("fees"), path("fees"));
  const expiry = readExpiry(body, path("expiry"));

  const errors: Record<string, string[]> = {};
  const kindName = readName(body, "kind");
  if (kindName !== undefined && kindName !== null && typeof kindName !== "string") {
    throw typeError(path("kind"));
  }
  const kind = typeof kindName === "string" && isLegKind(kindName) ? kindName : null;
  if (kindName !== undefined && kind === null) {
    errors["kind"] = [`The kind must be one of ${LEG_KINDS.join(", ")}.`];
  }
  if (kind === null && kindName === undefined) {
    errors["kind"] = [`The kind must be one of ${LEG_KINDS.join(", ")}.`];
  }
  const filledAt = readFilledAt(readName(body, "filledAt"), path("filledAt"));
  if (filledAt === null) {
    errors["filledAt"] = ["Enter the fill time."];
  }
  if (Object.keys(errors).length > 0 || kind === null || filledAt === null) {
    throw PositionsException.validation(errors);
  }
  return new LegInput(
    kind,
    filledAt,
    fees ?? 0,
    contracts,
    strike,
    expiry,
    premiumPerShare,
    buyBackPerShare,
    salePricePerShare,
  );
}

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

function readOptionalInt(
  body: Record<string, unknown>,
  name: string,
  token: string | undefined,
  field: string,
): number | null {
  const found = lookup(body, name);
  if (!found.present || found.value === null) {
    return null;
  }
  const text = integerText(found.value, token);
  if (text === undefined) {
    throw typeError(field);
  }
  const asNumber = Number(text);
  if (!Number.isSafeInteger(asNumber) || asNumber < INT32_MIN || asNumber > INT32_MAX) {
    throw typeError(field);
  }
  return asNumber;
}

function readOptionalDecimal(
  body: Record<string, unknown>,
  name: string,
  token: string | undefined,
  field: string,
): number | null {
  const found = lookup(body, name);
  if (!found.present || found.value === null) {
    return null;
  }
  if (token !== undefined) {
    return readDecimal(unquote(token), field);
  }
  return readDecimal(found.value, field);
}

function readDecimal(value: unknown, field: string): number {
  if (typeof value === "number" && Object.is(value, -0)) {
    return -0;
  }
  const text = typeof value === "number" ? value.toString() : typeof value === "string" ? value : undefined;
  if (text === undefined || !/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw typeError(field);
  }
  try {
    const parsed = Decimal.parse(text);
    const asNumber = parsed.toNumber();
    if (!Number.isFinite(asNumber)) {
      throw typeError(field);
    }
    return text.startsWith("-") && asNumber === 0 ? -0 : asNumber;
  } catch (error) {
    if (error instanceof PositionsException) {
      throw error;
    }
    throw typeError(field);
  }
}

function readExpiry(body: Record<string, unknown>, field: string): DateOnly | null {
  const found = lookup(body, "expiry");
  if (!found.present || found.value === null) {
    return null;
  }
  if (typeof found.value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(found.value)) {
    throw typeError(field);
  }
  try {
    return DateOnly.parse(found.value);
  } catch {
    throw typeError(field);
  }
}

function readFilledAt(value: unknown, field: string): Date | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw typeError(field);
  }
  const match = filledAtText.exec(value);
  if (match === null) {
    throw typeError(field);
  }
  const date = match[1] ?? "";
  const hour = match[2];
  const minute = match[3];
  const second = match[4] ?? "00";
  const fraction = match[5] ?? "";
  const offset = match[6] ?? "Z";
  const hourNumber = hour === undefined ? 0 : Number(hour);
  const minuteNumber = minute === undefined ? 0 : Number(minute);
  const secondNumber = Number(second);
  if (hourNumber > 23 || minuteNumber > 59 || secondNumber > 59) {
    throw typeError(field);
  }
  try {
    if (DateOnly.parse(date).toString() !== date) {
      throw typeError(field);
    }
  } catch (error) {
    if (error instanceof PositionsException) {
      throw error;
    }
    throw typeError(field);
  }
  if (!offsetIsValid(offset)) {
    throw typeError(field);
  }
  const text =
    hour === undefined ? `${date}T00:00:00Z` : `${date}T${hour}:${minute ?? "00"}:${second}${fraction}${offset}`;
  const parsed = new Date(text);
  if (!Number.isFinite(parsed.getTime())) {
    throw typeError(field);
  }
  return parsed;
}

/** The clock parts are checked before the offset is applied, so `23:30-06:00` is the next UTC day. */
function offsetIsValid(offset: string): boolean {
  if (offset === "Z") {
    return true;
  }
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (match === null) {
    return false;
  }
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  return hours < 14 || (hours === 14 && minutes === 0);
}

function readName(body: Record<string, unknown>, name: string): unknown {
  const found = lookup(body, name);
  return found.present ? found.value : undefined;
}

function lookup(body: Record<string, unknown>, name: string): { present: boolean; value: unknown } {
  let found: { present: boolean; value: unknown } = { present: false, value: undefined };
  for (const key of Object.keys(body)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      found = { present: true, value: body[key] };
    }
  }
  return found;
}

function integerText(value: unknown, token: string | undefined): string | undefined {
  const text = token === undefined ? undefined : unquote(token);
  if (text !== undefined) {
    return /^-?\d+$/.test(text) ? text : undefined;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(Object.is(value, -0) ? 0 : value);
  }
  return undefined;
}

/** `AllowReadingFromString`: a JSON string token `"1"` is the integer 1. `"1.0"` is not. */
function unquote(token: string): string {
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1);
  }
  return token;
}

function collect(json: string): { path: string; token: string }[] {
  const found: { path: string; token: string }[] = [];
  let index = 0;
  const skip = (): void => {
    while (index < json.length && /\s/.test(json[index] ?? "")) {
      index += 1;
    }
  };
  const readString = (): string => {
    index += 1;
    let text = "";
    while (index < json.length) {
      const char = json[index] ?? "";
      if (char === "\\") {
        text += json.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        return text;
      }
      text += char;
      index += 1;
    }
    return text;
  };
  const walk = (prefix: string): void => {
    skip();
    if (json[index] !== "{") {
      return;
    }
    index += 1;
    while (index < json.length) {
      skip();
      if (json[index] === "}") {
        index += 1;
        return;
      }
      if (json[index] !== '"') {
        return;
      }
      const key = readString();
      skip();
      if (json[index] !== ":") {
        return;
      }
      index += 1;
      skip();
      const here = prefix.length === 0 ? key : `${prefix}.${key}`;
      if (json[index] !== "{" && json[index] !== "[") {
        found.push({ path: here, token: primitive(json, index) });
      }
      if (json[index] === "{") {
        walk(here);
      } else if (json[index] === "[") {
        skipArray();
      } else {
        index = endOfPrimitive(json, index);
      }
      skip();
      if (json[index] === ",") {
        index += 1;
      }
    }
    return;
  };
  const skipArray = (): void => {
    let depth = 0;
    let inString = false;
    while (index < json.length) {
      const char = json[index] ?? "";
      if (inString) {
        if (char === "\\") {
          index += 2;
          continue;
        }
        if (char === '"') {
          inString = false;
        }
        index += 1;
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === "[") {
        depth += 1;
      } else if (char === "]") {
        depth -= 1;
        index += 1;
        if (depth === 0) {
          return;
        }
        continue;
      }
      index += 1;
    }
  };
  walk("");
  return found;
}

function primitive(json: string, start: number): string {
  const end = endOfPrimitive(json, start);
  return json.slice(start, end).trim();
}

function endOfPrimitive(json: string, start: number): number {
  if (json[start] === '"') {
    let index = start + 1;
    while (index < json.length) {
      if (json[index] === "\\") {
        index += 2;
        continue;
      }
      if (json[index] === '"') {
        return index + 1;
      }
      index += 1;
    }
    return json.length;
  }
  let index = start;
  while (index < json.length && !",}]".includes(json[index] ?? "")) {
    index += 1;
  }
  return index;
}
