import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../../test/credentials.js";
import {
  AlpacaOptions,
  AlpacaOptionsError,
  alpacaOptionsFrom,
  validateAlpacaOptions,
  type AlpacaSettings,
} from "./alpaca-options.js";
import { AlpacaMarketDataProvider } from "./alpaca-market-data.js";

const KEY = syntheticAlpacaKeyId("0001");
const SECRET = syntheticAlpacaSecret("0001");

function settings(overrides: Partial<AlpacaSettings> = {}): AlpacaSettings {
  return {
    keyId: "",
    secretKey: "",
    dataBaseUrl: undefined,
    tradingBaseUrl: undefined,
    stockFeed: undefined,
    optionFeed: undefined,
    attemptTimeout: undefined,
    retryDelay: undefined,
    ...overrides,
  };
}

describe("Alpaca options", () => {
  it("should accept a keyless configuration", () => {
    expect(validateAlpacaOptions(alpacaOptionsFrom(settings()))).toEqual([]);
  });

  it("should accept a key and a secret together", () => {
    const options = alpacaOptionsFrom(settings({ keyId: KEY, secretKey: SECRET }));
    expect(options.hasCredentials).toBe(true);
    expect(options.dataBaseUrl.href).toBe("https://data.alpaca.markets/");
    expect(options.tradingBaseUrl.href).toBe("https://paper-api.alpaca.markets/");
    expect(options.stockFeed).toBe("iex");
    expect(options.optionFeed).toBe("indicative");
    expect(options.attemptTimeoutMs).toBe(10_000);
    expect(options.retryDelayMs).toBe(2_000);
  });

  it("should refuse a key without its secret and keep both values out of the message", () => {
    expect(() => alpacaOptionsFrom(settings({ keyId: KEY, secretKey: "   " }))).toThrow(AlpacaOptionsError);
    try {
      alpacaOptionsFrom(
        settings({
          keyId: KEY,
          secretKey: SECRET,
          dataBaseUrl: "http://data.example.test",
          stockFeed: "nonsense",
        }),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(AlpacaOptionsError);
      const message = error instanceof Error ? error.message : "";
      expect(message).toContain("Alpaca__DataBaseUrl");
      expect(message).toContain("Alpaca__StockFeed");
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(SECRET);
    }
  });

  it("should refuse a base URL that is not absolute https", () => {
    for (const dataBaseUrl of ["http://data.alpaca.markets", "ftp://data.alpaca.markets", "/v2"]) {
      expect(() => alpacaOptionsFrom(settings({ dataBaseUrl }))).toThrow(/Alpaca__DataBaseUrl/);
    }
    expect(() => alpacaOptionsFrom(settings({ tradingBaseUrl: "http://paper-api.alpaca.markets" }))).toThrow(
      /Alpaca__TradingBaseUrl/,
    );
  });

  it("should treat a blank optional setting as unset", () => {
    const configured = alpacaOptionsFrom(
      settings({
        dataBaseUrl: "",
        tradingBaseUrl: "   ",
        stockFeed: "",
        optionFeed: " ",
        attemptTimeout: "",
        retryDelay: "",
      }),
    );
    expect(configured.dataBaseUrl.href).toBe("https://data.alpaca.markets/");
    expect(configured.tradingBaseUrl.href).toBe("https://paper-api.alpaca.markets/");
    expect(configured.stockFeed).toBe("iex");
    expect(configured.optionFeed).toBe("indicative");
    expect(configured.attemptTimeoutMs).toBe(10_000);
    expect(configured.retryDelayMs).toBe(2_000);
  });

  it("should accept Alpaca's feeds and refuse anything else", () => {
    expect(alpacaOptionsFrom(settings({ stockFeed: "sip", optionFeed: "opra" })).stockFeed).toBe("sip");
    expect(alpacaOptionsFrom(settings({ stockFeed: "delayed_sip" })).optionFeed).toBe("indicative");
    for (const [stockFeed, optionFeed] of [
      ["IEX", "indicative"],
      ["otc", "indicative"],
      ["iex", "opra "],
    ] as const) {
      expect(() => alpacaOptionsFrom(settings({ stockFeed, optionFeed }))).toThrow(/Alpaca__/);
    }
  });

  it("should refuse a timeout or a retry delay outside its range", () => {
    expect(() => alpacaOptionsFrom(settings({ attemptTimeout: "00:02:01" }))).toThrow(/Alpaca__AttemptTimeout/);
    expect(() => alpacaOptionsFrom(settings({ attemptTimeout: "00:00:00" }))).toThrow(/Alpaca__AttemptTimeout/);
    expect(() => alpacaOptionsFrom(settings({ retryDelay: "00:00:31" }))).toThrow(/Alpaca__RetryDelay/);
    expect(alpacaOptionsFrom(settings({ retryDelay: "00:00:00.001" })).retryDelayMs).toBe(1);
  });

  it("should leave the key and the secret out of toString, JSON and inspect", () => {
    const configured = new AlpacaOptions(
      KEY,
      SECRET,
      new URL("https://data.alpaca.markets"),
      new URL("https://paper-api.alpaca.markets"),
      "iex",
      "indicative",
      10_000,
      2_000,
    );
    const provider = new AlpacaMarketDataProvider(configured);
    for (const printed of [
      configured.toString(),
      JSON.stringify(configured),
      inspect(configured),
      inspect(configured, { showHidden: true }),
      JSON.stringify(provider),
      inspect(provider),
      inspect(provider, { showHidden: true }),
    ]) {
      expect(printed).not.toContain(KEY);
      expect(printed).not.toContain(SECRET);
    }
    expect(configured.toString()).toContain("configured");
    expect(configured.toString()).toContain("TradingBaseUrl");
  });
});
