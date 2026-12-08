import { MarketDataError, MarketDataErrorKind, type MarketDataErrorKind as Kind } from "../types.js";

/**
 * Maps one Alpaca or transport failure onto `MarketDataError`, the same table as the .NET
 * version's `AlpacaErrors`. The message names the kind and never a header, a key, or the vendor body.
 */

export class AlpacaStatusError extends Error {
  readonly status: number;
  /** `Retry-After` only. Absent means the retry uses Polly's delay. Zero is a date already in the past. */
  readonly retryAfterHeaderMs: number | undefined;
  /** What the caller is told to wait: `Retry-After`, otherwise `X-RateLimit-Reset`. */
  readonly retryAfterMs: number | undefined;

  constructor(status: number, retryAfterHeaderMs?: number, retryAfterMs?: number) {
    super("Alpaca status");
    this.name = "AlpacaStatusError";
    this.status = status;
    this.retryAfterHeaderMs = retryAfterHeaderMs;
    this.retryAfterMs = retryAfterMs;
  }
}

export type AlpacaTransportReason = "network" | "timeout" | "circuit" | "json";

export class AlpacaTransportError extends Error {
  readonly reason: AlpacaTransportReason;

  constructor(reason: AlpacaTransportReason) {
    super(reason);
    this.name = "AlpacaTransportError";
    this.reason = reason;
  }
}

/** A mapped failure that still remembers the HTTP status, so a missing symbol can be told from a bad request. */
export class AlpacaCallError extends MarketDataError {
  readonly status: number | undefined;

  constructor(kind: Kind, message: string, retryAfterMs?: number, status?: number) {
    super(kind, message, retryAfterMs);
    this.name = "MarketDataError";
    this.status = status;
  }
}

export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isTransientFailure(error: unknown): boolean {
  if (error instanceof AlpacaStatusError) {
    return isTransientStatus(error.status);
  }
  return error instanceof AlpacaTransportError && (error.reason === "network" || error.reason === "timeout");
}

/** IMF-fix HTTP-date, the only date form .NET's `RetryConditionHeaderValue` takes besides an integer delta. */
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * `Retry-After` as .NET parses it: an integer number of seconds, or an HTTP-date. A decimal (`1.5`), a
 * negative (`-5`), and an ISO-8601 date are ignored, so the retry uses Polly's delay instead.
 * `Date.parse("1.5")` is a date in 2001, which is why the integer check comes first and the date must
 * match the HTTP-date shape. A date already in the past is zero. `X-RateLimit-Reset` is not this header.
 */
export function retryAfterHeaderMs(headers: { get(name: string): string | null }, now: Date): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter === null) {
    return undefined;
  }
  const trimmed = retryAfter.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  if (HTTP_DATE.test(trimmed)) {
    const date = Date.parse(trimmed);
    if (!Number.isNaN(date)) {
      return Math.max(0, date - now.getTime());
    }
  }
  return undefined;
}

/** `X-RateLimit-Reset` as a wait for the caller. A reset already in the past is zero. It is not a retry delay. */
export function rateLimitResetMs(headers: { get(name: string): string | null }, now: Date): number | undefined {
  const reset = headers.get("x-ratelimit-reset");
  if (reset !== null && /^-?\d+$/.test(reset.trim())) {
    return Math.max(0, Number(reset) * 1000 - now.getTime());
  }
  return undefined;
}

/** The wait reported on a 429: `Retry-After` when it is present, otherwise `X-RateLimit-Reset`. */
export function reportedRetryAfterMs(headers: { get(name: string): string | null }, now: Date): number | undefined {
  return retryAfterHeaderMs(headers, now) ?? rateLimitResetMs(headers, now);
}

export function mapAlpacaFailure(error: unknown): AlpacaCallError {
  if (error instanceof AlpacaCallError) {
    return error;
  }
  if (error instanceof AlpacaStatusError) {
    return fromStatus(error);
  }
  if (error instanceof AlpacaTransportError) {
    return fromTransport(error);
  }
  if (error instanceof MarketDataError) {
    return new AlpacaCallError(error.kind, error.message, error.retryAfterMs);
  }
  return new AlpacaCallError(MarketDataErrorKind.unavailable, "Unavailable: Alpaca could not be reached; retry later.");
}

function fromStatus(error: AlpacaStatusError): AlpacaCallError {
  const status = error.status;
  if (status >= 200 && status < 300) {
    return invalidResponse();
  }
  if (status === 401) {
    return new AlpacaCallError(
      MarketDataErrorKind.authentication,
      "Authentication: Alpaca refused the configured key; check Alpaca__KeyId, Alpaca__SecretKey and that Alpaca__TradingBaseUrl matches the key's account.",
      undefined,
      status,
    );
  }
  if (status === 403) {
    return new AlpacaCallError(
      MarketDataErrorKind.notEntitled,
      "NotEntitled: the Alpaca subscription does not cover this data; check the configured feeds.",
      undefined,
      status,
    );
  }
  if (status === 429) {
    return new AlpacaCallError(
      MarketDataErrorKind.rateLimited,
      "RateLimited: Alpaca's rate limit is exhausted; retry later.",
      error.retryAfterMs,
      status,
    );
  }
  if (status === 400 || status === 404 || status === 422) {
    return new AlpacaCallError(
      MarketDataErrorKind.invalidRequest,
      "InvalidRequest: Alpaca refused the request's arguments.",
      undefined,
      status,
    );
  }
  return new AlpacaCallError(
    MarketDataErrorKind.unavailable,
    "Unavailable: Alpaca failed; retry later.",
    undefined,
    status,
  );
}

function fromTransport(error: AlpacaTransportError): AlpacaCallError {
  if (error.reason === "json") {
    return invalidResponse();
  }
  if (error.reason === "circuit") {
    return new AlpacaCallError(
      MarketDataErrorKind.unavailable,
      "Unavailable: Alpaca has been failing and calls are paused; retry later.",
    );
  }
  if (error.reason === "timeout") {
    return new AlpacaCallError(
      MarketDataErrorKind.unavailable,
      "Unavailable: Alpaca did not answer in time; retry later.",
    );
  }
  return new AlpacaCallError(MarketDataErrorKind.unavailable, "Unavailable: Alpaca could not be reached; retry later.");
}

function invalidResponse(): AlpacaCallError {
  return new AlpacaCallError(
    MarketDataErrorKind.invalidResponse,
    "InvalidResponse: Alpaca's answer could not be read.",
  );
}
