import { fetch as undiciFetch, type Dispatcher } from "undici";

import { MarketDataErrorKind } from "../types.js";
import {
  AlpacaCallError,
  AlpacaStatusError,
  AlpacaTransportError,
  isTransientFailure,
  mapAlpacaFailure,
  reportedRetryAfterMs,
  retryAfterHeaderMs,
} from "./alpaca-errors.js";
import { type AlpacaOptions } from "./alpaca-options.js";

/**
 * The only HTTP exit. `alpacaGet` calls `assertAlpacaRequest` before a socket exists. The allowlist is the
 * method, the configured host, and the path: GET only; the data host serves the five market-data paths; the
 * trading host serves only `/v2/assets` and `/v2/options/contracts`. A trailing-dot host, a broker-api host
 * and a sandbox host are refused. Nothing falls back from one host to the other.
 *
 * Retry matches the .NET version's `AddAlpacaPipeline`: three retries, Polly exponential `UseJitter`
 * (`DecorrelatedJitterBackoffV2`, not a fixed scale of the delay), an integer or HTTP-date `Retry-After`
 * capped at the time left in the total budget (at least 60 seconds), an attempt timeout, and a circuit
 * breaker that counts only transient failures. `X-RateLimit-Reset` is never that sleep.
 */

export const MAX_RETRY_ATTEMPTS = 3;
export const CIRCUIT_FAILURE_RATIO = 0.1;
export const CIRCUIT_MINIMUM_THROUGHPUT = 100;
export const CIRCUIT_BREAK_MS = 5_000;

const KEY_HEADER = "APCA-API-KEY-ID";
const SECRET_HEADER = "APCA-API-SECRET-KEY";

export interface AlpacaLogger {
  warn(message: string): void;
}

export interface AlpacaHttpDeps {
  readonly dispatcher?: Dispatcher;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
  readonly fetch?: typeof undiciFetch;
}

/** Sampling window: at least 30 seconds, and at least twice the attempt timeout. */
export function circuitSamplingMs(attemptTimeoutMs: number): number {
  return Math.max(30_000, 2 * attemptTimeoutMs);
}

const DATA_PATHS: readonly RegExp[] = [
  /^\/v2\/stocks\/[^/]+\/snapshot$/,
  /^\/v2\/stocks\/[^/]+\/bars$/,
  /^\/v1beta1\/options\/snapshots\/[^/]+$/,
  /^\/v1beta1\/options\/bars$/,
  /^\/v1\/corporate-actions$/,
];

const TRADING_PATHS: readonly RegExp[] = [/^\/v2\/assets$/, /^\/v2\/options\/contracts$/];

/**
 * Exact allowlist. `alpacaGet` is the caller that must hit this: a test sends a forbidden path through
 * `alpacaGet` and expects no request. Deleting that call lets the forbidden path through.
 */
export function assertAlpacaRequest(method: string, url: URL, options: AlpacaOptions): void {
  if (method !== "GET") {
    throw new AlpacaCallError(MarketDataErrorKind.invalidRequest, "InvalidRequest: Alpaca client issues GET only.");
  }
  if (forbiddenHost(url.hostname)) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidRequest,
      "InvalidRequest: Alpaca client does not call this host.",
    );
  }
  const onData = url.hostname === options.dataBaseUrl.hostname && pathAllowed(DATA_PATHS, url.pathname);
  const onTrading = url.hostname === options.tradingBaseUrl.hostname && pathAllowed(TRADING_PATHS, url.pathname);
  if (onData || onTrading) {
    return;
  }
  throw new AlpacaCallError(
    MarketDataErrorKind.invalidRequest,
    "InvalidRequest: Alpaca client does not call this path.",
  );
}

function forbiddenHost(hostname: string): boolean {
  return hostname.endsWith(".") || hostname.includes("broker-api") || hostname.includes("sandbox");
}

function pathAllowed(patterns: readonly RegExp[], pathname: string): boolean {
  return patterns.some((pattern) => pattern.test(pathname));
}

interface Sample {
  readonly at: number;
  readonly failed: boolean;
}

/** The standard handler's circuit breaker: 10% failures over the sampling window, after 100 calls, open for 5 seconds. */
export class AlpacaCircuitBreaker {
  private readonly samples: Sample[] = [];
  private openUntil = 0;
  private halfOpen = false;

  constructor(
    private readonly failureRatio: number,
    private readonly minimumThroughput: number,
    private readonly samplingMs: number,
    private readonly breakMs: number,
    private readonly now: () => number,
  ) {}

  assertClosed(): void {
    const now = this.now();
    if (now < this.openUntil) {
      throw new AlpacaTransportError("circuit");
    }
    if (this.openUntil !== 0) {
      this.halfOpen = true;
      this.openUntil = 0;
    }
  }

  record(failed: boolean): void {
    const now = this.now();
    if (this.halfOpen) {
      this.halfOpen = false;
      this.samples.length = 0;
      if (failed) {
        this.openUntil = now + this.breakMs;
      }
      return;
    }
    this.samples.push({ at: now, failed });
    const cutoff = now - this.samplingMs;
    while (this.samples[0] !== undefined && this.samples[0].at < cutoff) {
      this.samples.shift();
    }
    const failures = this.samples.filter((sample) => sample.failed).length;
    if (this.samples.length >= this.minimumThroughput && failures / this.samples.length >= this.failureRatio) {
      this.openUntil = now + this.breakMs;
      this.samples.length = 0;
    }
  }
}

export function createCircuitBreaker(options: AlpacaOptions, now: () => number): AlpacaCircuitBreaker {
  return new AlpacaCircuitBreaker(
    CIRCUIT_FAILURE_RATIO,
    CIRCUIT_MINIMUM_THROUGHPUT,
    circuitSamplingMs(options.attemptTimeoutMs),
    CIRCUIT_BREAK_MS,
    now,
  );
}

export async function alpacaGet(
  options: AlpacaOptions,
  base: URL,
  path: string,
  query: readonly (readonly [string, string | undefined])[],
  operation: string,
  signal: AbortSignal,
  clock: () => Date,
  logger: AlpacaLogger,
  breaker: AlpacaCircuitBreaker,
  deps: AlpacaHttpDeps = {},
): Promise<unknown> {
  if (!options.hasCredentials) {
    throw logged(
      logger,
      operation,
      new AlpacaCallError(
        MarketDataErrorKind.authentication,
        "Authentication: no Alpaca key is configured; set Alpaca__KeyId and Alpaca__SecretKey.",
      ),
    );
  }
  const url = withQuery(base, path, query);
  const method = "GET";
  assertAlpacaRequest(method, url, options);
  const sleep = deps.sleep ?? delay;
  const random = deps.random ?? Math.random;
  const totalMs = Math.max(60_000, options.attemptTimeoutMs);
  const started = Date.now();
  const retryState: RetryDelayState = { prev: 0 };

  for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
    throwIfCallerCancelled(signal);
    if (Date.now() - started > totalMs) {
      throw logged(logger, operation, mapAlpacaFailure(new AlpacaTransportError("timeout")));
    }
    try {
      breaker.assertClosed();
      const body = await once(options, url, signal, clock, deps);
      breaker.record(false);
      return body;
    } catch (error) {
      if (isCallerCancellation(error, signal)) {
        throw abortError();
      }
      if (error instanceof AlpacaTransportError && error.reason === "circuit") {
        throw logged(logger, operation, mapAlpacaFailure(error));
      }
      // A 404 or a 401 is not a failure of the circuit. Only 5xx, 408, 429, timeouts and network errors are.
      breaker.record(isTransientFailure(error));
      const mapped = mapAlpacaFailure(error);
      const retry = isTransientFailure(error) && attempt < MAX_RETRY_ATTEMPTS;
      if (!retry) {
        throw logged(logger, operation, mapped);
      }
      const requested = waitMs(error, options.retryDelayMs, attempt, random, retryState);
      const remaining = Math.max(0, totalMs - (Date.now() - started));
      await sleep(Math.min(requested, remaining), signal);
    }
  }
  throw logged(logger, operation, mapAlpacaFailure(new AlpacaTransportError("timeout")));
}

async function once(
  options: AlpacaOptions,
  url: URL,
  signal: AbortSignal,
  clock: () => Date,
  deps: AlpacaHttpDeps,
): Promise<unknown> {
  const attempt = attemptController(signal, options.attemptTimeoutMs);
  try {
    const headers: Record<string, string> = {
      [KEY_HEADER]: options.keyId,
      [SECRET_HEADER]: options.secretKey,
    };
    const fetchImpl = deps.fetch ?? undiciFetch;
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: attempt.signal,
      ...(deps.dispatcher === undefined ? {} : { dispatcher: deps.dispatcher }),
    });
    const text = await response.text();
    if (!response.ok) {
      const now = clock();
      throw new AlpacaStatusError(
        response.status,
        retryAfterHeaderMs(response.headers, now),
        reportedRetryAfterMs(response.headers, now),
      );
    }
    try {
      return parseJson(text);
    } catch {
      throw new AlpacaTransportError("json");
    }
  } catch (error) {
    if (
      error instanceof AlpacaStatusError ||
      error instanceof AlpacaTransportError ||
      error instanceof AlpacaCallError
    ) {
      throw error;
    }
    if (isTimeout(error, signal)) {
      throw new AlpacaTransportError("timeout");
    }
    if (isCallerCancellation(error, signal)) {
      throw error;
    }
    throw new AlpacaTransportError("network");
  } finally {
    attempt.cancel();
  }
}

/**
 * Polly 8 `DecorrelatedJitterBackoffV2` (`RetryHelper`), the delay `UseJitter` selects for exponential backoff.
 * `state.prev` starts at 0 and is updated on every retry, including one whose sleep is then replaced by `Retry-After`.
 */
export interface RetryDelayState {
  prev: number;
}

const EXPONENTIAL_FACTOR = 2;
const P_FACTOR = 4;
const RP_SCALING_FACTOR = 1 / 1.4;
// .NET caps at TimeSpan.MaxValue.Ticks. JS cannot hold that integer, so the cap is the largest safe integer.
const MAX_TIMESPAN_TICKS = Number.MAX_SAFE_INTEGER;

export function pollyRetryDelayMs(attempt: number, baseMs: number, random: number, state: RetryDelayState): number {
  if (baseMs === 0) {
    return 0;
  }
  const targetTicks = baseMs * 10_000;
  const t = attempt + random;
  const next = EXPONENTIAL_FACTOR ** t * Math.tanh(Math.sqrt(P_FACTOR * t));
  if (!Number.isFinite(next)) {
    state.prev = next;
    return MAX_TIMESPAN_TICKS / 10_000;
  }
  const intrinsic = next - state.prev;
  state.prev = next;
  const ticks = Math.min(intrinsic * RP_SCALING_FACTOR * targetTicks, MAX_TIMESPAN_TICKS);
  return (ticks < 0 ? 0 : Math.trunc(ticks)) / 10_000;
}

function waitMs(error: unknown, baseMs: number, attempt: number, random: () => number, state: RetryDelayState): number {
  if (error instanceof AlpacaStatusError && error.retryAfterHeaderMs !== undefined) {
    pollyRetryDelayMs(attempt, baseMs, random(), state);
    return error.retryAfterHeaderMs;
  }
  return pollyRetryDelayMs(attempt, baseMs, random(), state);
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function withQuery(base: URL, path: string, query: readonly (readonly [string, string | undefined])[]): URL {
  const url = new URL(path, base);
  for (const [key, value] of query) {
    if (value !== undefined && value.length > 0) {
      url.searchParams.append(key, value);
    }
  }
  return url;
}

function logged(logger: AlpacaLogger, operation: string, error: AlpacaCallError): AlpacaCallError {
  const kind = error.message.slice(0, error.message.indexOf(":"));
  logger.warn(`Alpaca ${operation} failed: ${kind}`);
  return error;
}

function attemptController(caller: AbortSignal, timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, timeoutMs);
  const onAbort = (): void => {
    controller.abort(caller.reason);
  };
  if (caller.aborted) {
    controller.abort(caller.reason);
  } else {
    caller.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cancel: (): void => {
      clearTimeout(timer);
      caller.removeEventListener("abort", onAbort);
    },
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfCallerCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw abortError();
  }
}

function isCallerCancellation(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted && isAbortError(error);
}

function isTimeout(error: unknown, signal: AbortSignal): boolean {
  return !signal.aborted && error instanceof DOMException && error.name === "TimeoutError";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}

function abortError(): DOMException {
  return new DOMException("The operation was canceled.", "AbortError");
}
