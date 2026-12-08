import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { type BacktestRequest } from "./backtest-run-view.js";

// reference: REQUIREMENTS.md UC-4, FR-14;
// The body of POST /api/backtest/runs as the wheel reads it: `JsonSerializer.Deserialize` of a
// `BacktestRequest` with `System.Text.Json` web defaults. Property names match whatever their case, and a name given
// twice keeps its last value; a name it does not know is skipped; a number may also come as a JSON string; a date is
// exactly `yyyy-MM-dd`. Anything else that does not read, a root that is not an object, or a literal `null`, is not a
// request.

/** A JSON number's own text. */
class JsonNumber {
  constructor(readonly source: string) {}
}

const fields = [
  "tickers",
  "from",
  "to",
  "startingCash",
  "ruleSetId",
  "spreadFraction",
  "commissionPerContract",
] as const;

type Field = (typeof fields)[number];

const byUpperName = new Map<string, Field>(fields.map((field) => [field.toUpperCase(), field]));

// A JSON number, as `Utf8Parser` reads one from a string under `AllowReadingFromString`.
const numberText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const integerText = /^-?(?:0|[1-9]\d*)$/;
const maxLong = 9223372036854775807n;

class NotARequest extends Error {}

/**
 * The request in `body`; null when it is not one. One leading byte order mark is not part of the request, and a mark
 * anywhere else is not JSON (the .NET version's D-25).
 */
export function parseBacktestRequest(body: string): BacktestRequest | null {
  const text = body.startsWith("\uFEFF") ? body.slice(1) : body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
      typeof value === "number" && context !== undefined ? new JsonNumber(context.source) : value,
    );
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const values = new Map<Field, unknown>();
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const field = byUpperName.get(name.toUpperCase());
    if (field !== undefined) {
      values.set(field, value);
    }
  }

  try {
    return {
      tickers: readTickers(values.get("tickers")),
      from: readDate(values.get("from")),
      to: readDate(values.get("to")),
      startingCash: readDecimal(values.get("startingCash")),
      ruleSetId: readLong(values.get("ruleSetId")),
      spreadFraction: readDecimal(values.get("spreadFraction")),
      commissionPerContract: readDecimal(values.get("commissionPerContract")),
    };
  } catch {
    // A value of the wrong kind, a date that is not one, or a number out of range: `JsonException`.
    return null;
  }
}

function readTickers(value: unknown): (string | null)[] | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new NotARequest();
  }
  return value.map((item: unknown) => {
    if (item === null) {
      return null;
    }
    if (typeof item !== "string") {
      throw new NotARequest();
    }
    return item;
  });
}

function readDate(value: unknown): DateOnly | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    throw new NotARequest();
  }
  // `DateOnly.parse` refuses a day the month does not have.
  return DateOnly.parse(value);
}

function numberSource(value: unknown): string {
  if (value instanceof JsonNumber) {
    return value.source;
  }
  if (typeof value === "string" && numberText.test(value)) {
    return value;
  }
  throw new NotARequest();
}

function readDecimal(value: unknown): Decimal | null {
  if (value === undefined || value === null) {
    return null;
  }
  return Decimal.fromJson(numberSource(value));
}

function readLong(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const source = numberSource(value);
  if (!integerText.test(source)) {
    throw new NotARequest();
  }
  const long = BigInt(source);
  if (long > maxLong || long < -maxLong - 1n) {
    throw new NotARequest();
  }
  return long.toString();
}
