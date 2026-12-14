import { readFileSync } from "node:fs";

import { MockAgent, fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";

import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../../test/credentials.js";
import { MarketDataError, MarketDataErrorKind } from "../types.js";
import { alpacaOptionsFrom } from "./alpaca-options.js";
import {
  AlpacaStatusError,
  AlpacaTransportError,
  mapAlpacaFailure,
  rateLimitResetMs,
  retryAfterHeaderMs,
} from "./alpaca-errors.js";
import {
  AlpacaCircuitBreaker,
  CIRCUIT_BREAK_MS,
  CIRCUIT_FAILURE_RATIO,
  CIRCUIT_MINIMUM_THROUGHPUT,
  assertAlpacaRequest,
  alpacaGet,
  circuitSamplingMs,
  createCircuitBreaker,
  pollyRetryDelayMs,
  type AlpacaLogger,
} from "./alpaca-http.js";

const NOW = new Date("2026-11-27T18:00:00.000Z");
const KEY = syntheticAlpacaKeyId("0003");
const SECRET = syntheticAlpacaSecret("0003");

function options() {
  return alpacaOptionsFrom({
    keyId: KEY,
    secretKey: SECRET,
    dataBaseUrl: "https://data.alpaca.invalid",
    tradingBaseUrl: "https://paper-api.alpaca.invalid",
    stockFeed: "iex",
    optionFeed: "indicative",
    attemptTimeout: "00:00:10",
    retryDelay: "00:00:00.001",
  });
}

function requestHref(input: string | URL | { readonly url: string }): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function logger(): { logs: string[] } & AlpacaLogger {
  const logs: string[] = [];
  return { logs, warn: (message) => logs.push(message) };
}

describe("Alpaca HTTP", () => {
  it("should allow only the two trading-host reads and the five data paths", () => {
    const configured = options();
    const allow = (method: string, href: string): void => {
      expect(() => {
        assertAlpacaRequest(method, new URL(href), configured);
      }).not.toThrow();
    };
    const refuse = (method: string, href: string, message: RegExp): void => {
      expect(() => {
        assertAlpacaRequest(method, new URL(href), configured);
      }).toThrow(message);
    };
    allow("GET", "https://data.alpaca.invalid/v2/stocks/ACME/snapshot");
    allow("GET", "https://data.alpaca.invalid/v2/stocks/ACME/bars");
    allow("GET", "https://data.alpaca.invalid/v1beta1/options/snapshots/ACME");
    allow("GET", "https://data.alpaca.invalid/v1beta1/options/bars");
    allow("GET", "https://data.alpaca.invalid/v1/corporate-actions");
    allow("GET", "https://paper-api.alpaca.invalid/v2/assets");
    allow("GET", "https://paper-api.alpaca.invalid/v2/options/contracts");
    refuse("GET", "https://paper-api.alpaca.invalid/v2/assets/x", /this path/);
    refuse("GET", "https://paper-api.alpaca.invalid/v2/assetsx", /this path/);
    refuse("GET", "https://paper-api.alpaca.invalid/v2/options/contracts/x", /this path/);
    refuse("GET", "https://paper-api.alpaca.invalid/v2/options/contractsx", /this path/);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      refuse(method, "https://data.alpaca.invalid/v2/stocks/ACME/snapshot", /GET only/);
    }
    for (const path of ["/v2/orders", "/v2/positions", "/v2/account"]) {
      refuse("GET", `https://data.alpaca.invalid${path}`, /this path/);
      refuse("GET", `https://paper-api.alpaca.invalid${path}`, /this path/);
    }
    refuse("GET", "https://paper-api.alpaca.markets./v2/assets", /this host/);
    refuse("GET", "https://broker-api.alpaca.markets/v2/assets", /this host/);
    refuse("GET", "https://broker-api.sandbox.alpaca.markets/v2/assets", /this host/);
    refuse("GET", "https://data.sandbox.alpaca.markets/v2/stocks/ACME/snapshot", /this host/);
    refuse("GET", "https://paper-api.alpaca.invalid/v2/stocks/ACME/snapshot", /this path/);
    refuse("GET", "https://data.alpaca.invalid/v2/assets", /this path/);
    expect(() => {
      assertAlpacaRequest("POST", new URL("https://data.alpaca.invalid/v2/orders"), configured);
    }).toThrow(MarketDataError);
  });

  it("should not name a write method in the client", () => {
    const files = ["./alpaca-http.ts", "./alpaca-market-data.ts", "./alpaca-options.ts", "./create-market-data.ts"];
    const source = files.map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    expect(source).not.toMatch(/\b(?:POST|PUT|PATCH|DELETE)\b/);
  });

  it("should map statuses, transport failures, and a rate-limit wait", () => {
    expect(mapAlpacaFailure(new AlpacaStatusError(401)).kind).toBe(MarketDataErrorKind.authentication);
    expect(mapAlpacaFailure(new AlpacaStatusError(403)).kind).toBe(MarketDataErrorKind.notEntitled);
    expect(mapAlpacaFailure(new AlpacaStatusError(429, 7000, 7000)).kind).toBe(MarketDataErrorKind.rateLimited);
    expect(mapAlpacaFailure(new AlpacaStatusError(429, 7000, 7000)).retryAfterMs).toBe(7000);
    expect(mapAlpacaFailure(new AlpacaStatusError(400)).kind).toBe(MarketDataErrorKind.invalidRequest);
    expect(mapAlpacaFailure(new AlpacaStatusError(404)).kind).toBe(MarketDataErrorKind.invalidRequest);
    expect(mapAlpacaFailure(new AlpacaStatusError(422)).kind).toBe(MarketDataErrorKind.invalidRequest);
    expect(mapAlpacaFailure(new AlpacaStatusError(500)).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaStatusError(502)).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaStatusError(503)).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaStatusError(408)).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaTransportError("json")).kind).toBe(MarketDataErrorKind.invalidResponse);
    expect(mapAlpacaFailure(new AlpacaTransportError("network")).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaTransportError("timeout")).kind).toBe(MarketDataErrorKind.unavailable);
    expect(mapAlpacaFailure(new AlpacaTransportError("circuit")).message).toContain("paused");
    for (const error of [mapAlpacaFailure(new AlpacaStatusError(401)), mapAlpacaFailure(new AlpacaStatusError(500))]) {
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain("vendor body");
      expect(error.message.startsWith(`${error.message.slice(0, error.message.indexOf(":"))}:`)).toBe(true);
    }
  });

  it("should read the rate-limit wait from Retry-After or X-RateLimit-Reset", () => {
    const delta = new Headers({ "retry-after": "7" });
    expect(retryAfterHeaderMs(delta, NOW)).toBe(7000);
    expect(retryAfterHeaderMs(new Headers({ "retry-after": "1.5" }), NOW)).toBeUndefined();
    expect(retryAfterHeaderMs(new Headers({ "retry-after": "-5" }), NOW)).toBeUndefined();
    expect(retryAfterHeaderMs(new Headers({ "retry-after": "2026-11-27T18:00:09Z" }), NOW)).toBeUndefined();
    const date = new Headers({ "retry-after": "Fri, 27 Nov 2026 18:00:09 GMT" });
    expect(retryAfterHeaderMs(date, NOW)).toBe(9000);
    const past = new Headers({ "retry-after": "Fri, 27 Nov 2026 17:59:30 GMT" });
    expect(retryAfterHeaderMs(past, NOW)).toBe(0);
    const reset = new Headers({ "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1000) + 42) });
    expect(retryAfterHeaderMs(reset, NOW)).toBeUndefined();
    expect(rateLimitResetMs(reset, NOW)).toBe(42_000);
    const resetPast = new Headers({ "x-ratelimit-reset": String(Math.floor(NOW.getTime() / 1000) - 30) });
    expect(rateLimitResetMs(resetPast, NOW)).toBe(0);
    expect(retryAfterHeaderMs(new Headers(), NOW)).toBeUndefined();
  });

  it("should cap a long Retry-After at the remaining total budget", async () => {
    for (const retryAfter of ["100", "3600"]) {
      const agent = new MockAgent();
      agent.disableNetConnect();
      const pool = agent.get("https://data.alpaca.invalid");
      pool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(429, "{}", {
        headers: { "content-type": "application/json", "retry-after": retryAfter },
      });
      pool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(200, "{}", {
        headers: { "content-type": "application/json" },
      });
      const waits: number[] = [];
      await alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/bars",
        [],
        "getDailyBars",
        new AbortController().signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(1, 1000, 60_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
          fetch: async (input, init) => undiciFetch(input, { ...init, dispatcher: agent }),
        },
      );
      expect(waits[0]).toBeLessThanOrEqual(60_000);
      expect(waits[0]).toBeGreaterThan(59_000);
      await agent.close();
    }
  });

  it("should retry a 408 and not use X-RateLimit-Reset as the wait", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    pool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(408, "{}", {
      headers: { "content-type": "application/json" },
    });
    pool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(200, JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
    });
    let calls = 0;
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/bars",
        [],
        "getDailyBars",
        new AbortController().signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(1, 1000, 60_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          sleep: () => Promise.resolve(),
          fetch: async (input, init) => {
            calls += 1;
            return undiciFetch(input, { ...init, dispatcher: agent });
          },
        },
      ),
    ).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
    await agent.close();

    const resetAgent = new MockAgent();
    resetAgent.disableNetConnect();
    const resetPool = resetAgent.get("https://data.alpaca.invalid");
    const future = String(Math.floor(NOW.getTime() / 1000) + 100);
    resetPool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(429, "{}", {
      headers: { "content-type": "application/json", "x-ratelimit-reset": future },
    });
    resetPool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(200, "{}", {
      headers: { "content-type": "application/json" },
    });
    const waits: number[] = [];
    const slow = alpacaOptionsFrom({
      keyId: KEY,
      secretKey: SECRET,
      dataBaseUrl: "https://data.alpaca.invalid",
      tradingBaseUrl: "https://paper-api.alpaca.invalid",
      stockFeed: "iex",
      optionFeed: "indicative",
      attemptTimeout: "00:00:10",
      retryDelay: "00:00:02",
    });
    await alpacaGet(
      slow,
      slow.dataBaseUrl,
      "/v2/stocks/ACME/bars",
      [],
      "getDailyBars",
      new AbortController().signal,
      () => NOW,
      logger(),
      new AlpacaCircuitBreaker(1, 1000, 60_000, 5_000, () => NOW.getTime()),
      {
        dispatcher: resetAgent,
        random: () => 0.5,
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
        fetch: async (input, init) => undiciFetch(input, { ...init, dispatcher: resetAgent }),
      },
    );
    expect(waits[0]).toBeCloseTo(1794.8098, 3);
    expect(waits[0]).not.toBe(100_000);
    await resetAgent.close();
  });

  it("should attach the key, retry a transient failure, and wait out Retry-After", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    pool.intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" }).reply(503, "{}", {
      headers: { "content-type": "application/json" },
    });
    pool.intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" }).reply(429, "{}", {
      headers: { "content-type": "application/json", "retry-after": "1" },
    });
    pool
      .intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" })
      .reply(200, JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    const seen: { method: string; href: string; key: string | null; secret: string | null }[] = [];
    const waits: number[] = [];
    const log = logger();
    const body = await alpacaGet(
      options(),
      options().dataBaseUrl,
      "/v2/stocks/ACME/snapshot",
      [["feed", "iex"]],
      "getLatestStockQuote",
      new AbortController().signal,
      () => NOW,
      log,
      new AlpacaCircuitBreaker(0.1, 100, 30_000, 5_000, () => NOW.getTime()),
      {
        dispatcher: agent,
        random: () => 0,
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            method: init?.method ?? "GET",
            href: requestHref(input),
            key: headers.get("APCA-API-KEY-ID"),
            secret: headers.get("APCA-API-SECRET-KEY"),
          });
          return undiciFetch(input, { ...init, dispatcher: agent });
        },
      },
    );
    expect(body).toEqual({ ok: true });
    expect(seen).toHaveLength(3);
    expect(seen.every((call) => call.method === "GET" && call.href.startsWith("https://data.alpaca.invalid/"))).toBe(
      true,
    );
    expect(seen[0]?.key).toBe(KEY);
    expect(seen[0]?.secret).toBe(SECRET);
    expect(waits[1]).toBe(1000);
    expect(log.logs).toEqual([]);
    await agent.close();
  });

  it("should not retry a refused key, and the log must not contain it", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    pool
      .intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" })
      .reply(401, JSON.stringify({ message: SECRET }), {
        headers: { "content-type": "application/json" },
      });
    let calls = 0;
    const log = logger();
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/snapshot",
        [["feed", "iex"]],
        "getLatestStockQuote",
        new AbortController().signal,
        () => NOW,
        log,
        new AlpacaCircuitBreaker(0.1, 100, 30_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          fetch: async (input, init) => {
            calls += 1;
            return undiciFetch(input, { ...init, dispatcher: agent });
          },
        },
      ),
    ).rejects.toMatchObject({ kind: MarketDataErrorKind.authentication });
    expect(calls).toBe(1);
    expect(log.logs).toEqual(["Alpaca getLatestStockQuote failed: Authentication"]);
    expect(log.logs.join("\n")).not.toContain(KEY);
    expect(log.logs.join("\n")).not.toContain(SECRET);
    await agent.close();
  });

  it("should stop after three retries when Alpaca keeps failing", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    for (let count = 0; count < 6; count += 1) {
      pool
        .intercept({ path: "/v2/stocks/ACME/bars", method: "GET" })
        .reply(502, "{}", { headers: { "content-type": "application/json" } });
    }
    let calls = 0;
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/bars",
        [],
        "getLatestStockQuote",
        new AbortController().signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(0.1, 100, 30_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          random: () => 0,
          sleep: () => Promise.resolve(),
          fetch: async (input, init) => {
            calls += 1;
            return undiciFetch(input, { ...init, dispatcher: agent });
          },
        },
      ),
    ).rejects.toMatchObject({ kind: MarketDataErrorKind.unavailable });
    expect(calls).toBe(4);
    await agent.close();
  });

  it("should refuse a forbidden path inside alpacaGet before any request", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    pool.intercept({ path: "/v2/orders", method: "GET" }).reply(200, "{}", {
      headers: { "content-type": "application/json" },
    });
    let calls = 0;
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/orders",
        [],
        "getLatestStockQuote",
        new AbortController().signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(0.1, 100, 30_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          fetch: async (input, init) => {
            calls += 1;
            return undiciFetch(input, { ...init, dispatcher: agent });
          },
        },
      ),
    ).rejects.toThrow(/this path/);
    expect(calls).toBe(0);
    await agent.close();
  });

  it("should keep a past rate-limit reset off the retry delay", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    const past = String(Math.floor(NOW.getTime() / 1000) - 30);
    for (let count = 0; count < 4; count += 1) {
      pool.intercept({ path: "/v2/stocks/ACME/bars", method: "GET" }).reply(502, "{}", {
        headers: { "content-type": "application/json", "x-ratelimit-reset": past },
      });
    }
    const waits: number[] = [];
    const slow = alpacaOptionsFrom({
      keyId: KEY,
      secretKey: SECRET,
      dataBaseUrl: "https://data.alpaca.invalid",
      tradingBaseUrl: "https://paper-api.alpaca.invalid",
      stockFeed: "iex",
      optionFeed: "indicative",
      attemptTimeout: "00:00:10",
      retryDelay: "00:00:02",
    });
    await expect(
      alpacaGet(
        slow,
        slow.dataBaseUrl,
        "/v2/stocks/ACME/bars",
        [],
        "getDailyBars",
        new AbortController().signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(1, 1000, 60_000, 5_000, () => NOW.getTime()),
        {
          dispatcher: agent,
          random: () => 0.5,
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
          fetch: async (input, init) => undiciFetch(input, { ...init, dispatcher: agent }),
        },
      ),
    ).rejects.toMatchObject({ kind: MarketDataErrorKind.unavailable });
    const state = { prev: 0 };
    const expected = [0, 1, 2].map((attempt) => pollyRetryDelayMs(attempt, 2000, 0.5, state));
    expect(waits).toEqual(expected);
    expect(waits.every((wait) => wait > 1000)).toBe(true);
    await agent.close();
  });

  it("should use Polly's decorrelated jitter", () => {
    const state = { prev: 0 };
    const delays = [0, 1, 2].map((attempt) => pollyRetryDelayMs(attempt, 2000, 0.5, state));
    expect(delays[0]).toBeCloseTo(1794.8098, 3);
    expect(delays[1]).toBeCloseTo(2186.007, 3);
    expect(delays[2]).toBeCloseTo(4071.4959, 3);
  });

  it("should pin the circuit breaker to the .NET thresholds", () => {
    expect(CIRCUIT_FAILURE_RATIO).toBe(0.1);
    expect(CIRCUIT_MINIMUM_THROUGHPUT).toBe(100);
    expect(CIRCUIT_BREAK_MS).toBe(5_000);
    expect(circuitSamplingMs(10_000)).toBe(30_000);
    expect(circuitSamplingMs(20_000)).toBe(40_000);
    const breaker = createCircuitBreaker(options(), () => 0);
    for (let count = 0; count < 90; count += 1) {
      breaker.record(false);
    }
    for (let count = 0; count < 9; count += 1) {
      breaker.record(true);
    }
    breaker.assertClosed();
    breaker.record(true);
    expect(() => {
      breaker.assertClosed();
    }).toThrow(AlpacaTransportError);
  });

  it("should leave the circuit closed after 120 unknown-ticker responses", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const pool = agent.get("https://data.alpaca.invalid");
    for (let count = 0; count < 120; count += 1) {
      pool.intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" }).reply(404, "{}", {
        headers: { "content-type": "application/json" },
      });
    }
    pool
      .intercept({ path: "/v2/stocks/ACME/snapshot?feed=iex", method: "GET" })
      .reply(200, JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    const breaker = createCircuitBreaker(options(), () => NOW.getTime());
    for (let count = 0; count < 120; count += 1) {
      await expect(
        alpacaGet(
          options(),
          options().dataBaseUrl,
          "/v2/stocks/ACME/snapshot",
          [["feed", "iex"]],
          "getLatestStockQuote",
          new AbortController().signal,
          () => NOW,
          logger(),
          breaker,
          { dispatcher: agent, fetch: (input, init) => undiciFetch(input, { ...init, dispatcher: agent }) },
        ),
      ).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/snapshot",
        [["feed", "iex"]],
        "getLatestStockQuote",
        new AbortController().signal,
        () => NOW,
        logger(),
        breaker,
        { dispatcher: agent, fetch: (input, init) => undiciFetch(input, { ...init, dispatcher: agent }) },
      ),
    ).resolves.toEqual({ ok: true });
    await agent.close();
  });

  it("should pause calls once the circuit is open", () => {
    let now = 0;
    const breaker = new AlpacaCircuitBreaker(0.5, 2, 10_000, 5_000, () => now);
    breaker.record(true);
    breaker.record(true);
    expect(() => {
      breaker.assertClosed();
    }).toThrow(AlpacaTransportError);
    now = 5_000;
    breaker.assertClosed();
    breaker.record(false);
    breaker.assertClosed();
  });

  it("should rethrow the caller's cancellation and not send", async () => {
    const controller = new AbortController();
    controller.abort();
    const agent = new MockAgent();
    agent.disableNetConnect();
    await expect(
      alpacaGet(
        options(),
        options().dataBaseUrl,
        "/v2/stocks/ACME/bars",
        [],
        "getDailyBars",
        controller.signal,
        () => NOW,
        logger(),
        new AlpacaCircuitBreaker(1, 100, 1, 1, () => 0),
        {
          dispatcher: agent,
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    await agent.close();
  });
});
