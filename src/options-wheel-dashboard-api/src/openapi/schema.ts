/**
 * Builders for the API's OpenAPI document (OpenAPI 3.1), in the dialect the wheel's ASP.NET Core document is written
 * in, so the two documents read alike (ARCHITECTURE.md *HTTP edges*):
 * - a whole number is `integer` or a string of digits, with its `int32` or `int64` format, as System.Text.Json reads
 *   one; a decimal is `number` or a string of digits, `double`;
 * - a value that may be null puts `"null"` first in its `type`, and a nullable reference is a `oneOf` with null;
 * - an instant carries only `format: date-time`, and a calendar date is a `date` string.
 */

import { type SchemaName } from "./components.js";

/** A JSON Schema, as the document writes it. */
export type JsonSchema = Readonly<Record<string, unknown>>;

const WHOLE = "^-?(?:0|[1-9]\\d*)$";
const DECIMAL = "^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$";

interface Nullable {
  readonly nullable?: true;
}

interface WithDefault<T> extends Nullable {
  readonly default?: T;
}

function types(nullable: boolean | undefined, ...core: string[]): string | string[] {
  if (nullable === true) {
    return ["null", ...core];
  }
  return core.length === 1 ? (core[0] ?? "") : core;
}

function whole(format: "int32" | "int64", options: WithDefault<number>): JsonSchema {
  return {
    pattern: WHOLE,
    type: types(options.nullable, "integer", "string"),
    format,
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** A 32-bit whole number. */
export function int32(options: WithDefault<number> = {}): JsonSchema {
  return whole("int32", options);
}

/** A 64-bit whole number, such as an id. */
export function int64(options: WithDefault<number> = {}): JsonSchema {
  return whole("int64", options);
}

/** A decimal amount. */
export function decimal(options: WithDefault<number> = {}): JsonSchema {
  return {
    pattern: DECIMAL,
    type: types(options.nullable, "number", "string"),
    format: "double",
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** A string. */
export function text(options: WithDefault<string> = {}): JsonSchema {
  return {
    type: types(options.nullable, "string"),
    ...(options.default === undefined ? {} : { default: options.default }),
  };
}

/** A calendar date, `YYYY-MM-DD`. */
export function date(options: Nullable = {}): JsonSchema {
  return { type: types(options.nullable, "string"), format: "date" };
}

/** An instant, ISO 8601 UTC with a `Z` (D-22). The wheel's document gives it no type, null or not. */
export function dateTime(): JsonSchema {
  return { format: "date-time" };
}

/** A boolean. */
export function bool(options: Nullable = {}): JsonSchema {
  return { type: types(options.nullable, "boolean") };
}

/** A value the document leaves open, as the wheel's does for a void's time. */
export function unknownValue(): JsonSchema {
  return {};
}

/** One of the listed values; the wheel lists null among a nullable enum's. */
export function enumOf(...values: readonly (string | null)[]): JsonSchema {
  return { enum: [...values] };
}

/** A list of items. */
export function arrayOf(items: JsonSchema, options: Nullable = {}): JsonSchema {
  return { type: types(options.nullable, "array"), items };
}

/** An object whose every property is one schema, such as a validation problem's `errors`. */
export function mapOf(values: JsonSchema): JsonSchema {
  return { type: "object", additionalProperties: values };
}

/** An object with the named properties; `required` lists those always present, null or not. */
export function objectOf<P extends Record<string, JsonSchema>>(
  properties: P,
  required?: readonly (keyof P & string)[],
): JsonSchema {
  return required === undefined
    ? { type: "object", properties }
    : { required: [...required], type: "object", properties };
}

/** A component schema, by name. */
export function ref(name: SchemaName): JsonSchema {
  return { $ref: `#/components/schemas/${name}` };
}

/** A component schema, or null. */
export function nullableRef(name: SchemaName): JsonSchema {
  return { oneOf: [{ type: "null" }, ref(name)] };
}

/** A parameter of an operation. */
export interface Parameter {
  readonly name: string;
  readonly in: "path" | "query";
  readonly required?: true;
  readonly schema: JsonSchema;
}

/** A path segment holding a 64-bit id, such as `{cycleId}`. */
export function pathId(name: string): Parameter {
  return { name, in: "path", required: true, schema: { pattern: WHOLE, type: "integer", format: "int64" } };
}

/** A query parameter. */
export function query(name: string, schema: JsonSchema): Parameter {
  return { name, in: "query", schema };
}

/** An answer an operation gives. */
export interface Response {
  readonly description: string;
  readonly mediaType: string;
  readonly schema: JsonSchema;
}

/** A success answer with its body. */
export function ok(description: string, mediaType: string, schema: JsonSchema): Response {
  return { description, mediaType, schema };
}

/** A 400 problem naming the fields refused. */
export function badRequest(): Response {
  return ok("Bad Request", "application/problem+json", ref("HttpValidationProblemDetails"));
}

/** A 404 problem. */
export function notFound(): Response {
  return ok("Not Found", "application/problem+json", ref("ProblemDetails"));
}

/** A 409 problem. */
export function conflict(): Response {
  return ok("Conflict", "application/problem+json", ref("ProblemDetails"));
}

/** The tags, in the order the wheel's document lists them. */
export const tagNames = ["Scanner", "Positions", "Rules", "History", "Backtest"] as const;

export type TagName = (typeof tagNames)[number];

/** One route the API serves, as the document describes it. */
export interface Operation {
  readonly method: "get" | "post" | "put";
  /** The route's path, `{name}` for a segment it reads. */
  readonly path: string;
  readonly tag: TagName;
  readonly summary: string;
  readonly description: string;
  readonly operationId: string;
  readonly parameters?: readonly Parameter[];
  readonly body?: { readonly schema: JsonSchema; readonly required: boolean };
  readonly responses: Readonly<Record<number, Response>>;
}
