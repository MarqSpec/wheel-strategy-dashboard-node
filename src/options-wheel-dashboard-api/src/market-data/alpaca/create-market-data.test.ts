import { describe, expect, it } from "vitest";

import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../../test/credentials.js";
import { SyntheticMarketDataProvider } from "../synthetic/synthetic-market.js";
import { Ticker } from "../ticker.js";
import { AlpacaMarketDataProvider } from "./alpaca-market-data.js";
import { AlpacaOptionsError } from "./alpaca-options.js";
import { createMarketDataProvider } from "./create-market-data.js";

const KEY = syntheticAlpacaKeyId("0007");
const SECRET = syntheticAlpacaSecret("0007");

describe("createMarketDataProvider", () => {
  it("should treat blank Alpaca settings as unset and stay on the synthetic market", async () => {
    const provider = createMarketDataProvider({
      Alpaca__KeyId: "",
      Alpaca__SecretKey: "   ",
      Alpaca__DataBaseUrl: "",
      Alpaca__TradingBaseUrl: "",
      Alpaca__StockFeed: "",
      Alpaca__OptionFeed: " ",
      Alpaca__AttemptTimeout: "",
      Alpaca__RetryDelay: "",
      SyntheticMarket__Seed: "",
    });
    expect(provider).toBeInstanceOf(SyntheticMarketDataProvider);
    const assets = await provider.getOptionableAssets(new AbortController().signal);
    expect(assets.map((asset) => asset.ticker.value)).toContain("ACME");
  });

  it("should use the synthetic market when no Alpaca key is configured", async () => {
    const provider = createMarketDataProvider({});
    expect(provider).toBeInstanceOf(SyntheticMarketDataProvider);
    const assets = await provider.getOptionableAssets(new AbortController().signal);
    expect(assets.map((asset) => asset.ticker.value)).toContain("ACME");
  });

  it("should use Alpaca when the key and the secret are both configured", () => {
    const provider = createMarketDataProvider({
      Alpaca__KeyId: KEY,
      Alpaca__SecretKey: SECRET,
      Alpaca__DataBaseUrl: "https://data.alpaca.invalid",
    });
    expect(provider).toBeInstanceOf(AlpacaMarketDataProvider);
  });

  it("should bind the synthetic seed", async () => {
    const provider = createMarketDataProvider({ SyntheticMarket__Seed: "99" });
    expect(provider).toBeInstanceOf(SyntheticMarketDataProvider);
    const first = await provider.getLatestStockQuote(Ticker.parse("ACME"), new AbortController().signal);
    const again = await createMarketDataProvider({ SyntheticMarket__Seed: "99" }).getLatestStockQuote(
      Ticker.parse("ACME"),
      new AbortController().signal,
    );
    expect(first.last).toBe(again.last);
  });

  it("should fail startup without echoing the secret when the settings are invalid", () => {
    expect(() => createMarketDataProvider({ Alpaca__KeyId: KEY })).toThrow(AlpacaOptionsError);
    try {
      createMarketDataProvider({ Alpaca__SecretKey: SECRET, Alpaca__DataBaseUrl: "http://data.alpaca.markets" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(AlpacaOptionsError);
      const message = error instanceof Error ? error.message : "";
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain("http://data.alpaca.markets");
    }
  });
});
