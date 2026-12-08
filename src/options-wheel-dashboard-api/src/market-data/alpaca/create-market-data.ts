import { SyntheticMarketDataProvider, type UtcClock } from "../synthetic/synthetic-market.js";
import { type MarketDataProvider } from "../types.js";
import { AlpacaMarketDataProvider } from "./alpaca-market-data.js";
import { type AlpacaHttpDeps, type AlpacaLogger } from "./alpaca-http.js";
import { alpacaOptionsFrom, readAlpacaSettings, type AlpacaSettings } from "./alpaca-options.js";

/**
 * The same choice as the .NET version's `AddMarketData`: Alpaca when both `Alpaca__KeyId` and `Alpaca__SecretKey`
 * are set, otherwise the synthetic market. Nothing here is mounted on a route. .NET registers the provider in the
 * host's dependency injection, not in a controller, and this process does the same: `buildApp` does not call it.
 */

export interface MarketDataDependencies {
  readonly clock?: UtcClock;
  readonly logger?: AlpacaLogger;
  readonly http?: AlpacaHttpDeps;
  readonly settings?: AlpacaSettings;
}

export function createMarketDataProvider(
  env: NodeJS.ProcessEnv = process.env,
  deps: MarketDataDependencies = {},
): MarketDataProvider {
  const settings = deps.settings ?? readAlpacaSettings(env);
  const options = alpacaOptionsFrom(settings);
  if (!options.hasCredentials) {
    const seed = syntheticSeed(env);
    return new SyntheticMarketDataProvider(seed === undefined ? {} : { seed }, deps.clock);
  }
  return new AlpacaMarketDataProvider(options, deps.clock, deps.logger, deps.http);
}

function syntheticSeed(env: NodeJS.ProcessEnv): number | undefined {
  const value = env["SyntheticMarket__Seed"];
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new Error("SyntheticMarket__Seed must be an integer.");
  }
  return Number(value);
}
