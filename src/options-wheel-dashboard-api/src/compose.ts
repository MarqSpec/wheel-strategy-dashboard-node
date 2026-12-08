import { type Logger } from "pino";

import { type BacktestCacheJobOptions, BacktestCachePurgeJob } from "./backtest/backtest-cache-purge.js";
import { BacktestCacheStore } from "./backtest/backtest-cache-store.js";
import { BacktestCoordinator } from "./backtest/backtest-coordinator.js";
import { BacktestDataLoader } from "./backtest/backtest-data-loader.js";
import { backtestFeed, type BacktestDataOptions, toSettings } from "./backtest/backtest-data-options.js";
import { type BacktestDataSettings } from "./backtest/backtest-data-request.js";
import { BacktestRunStore } from "./backtest/backtest-run-store.js";
import { BacktestService } from "./backtest/backtest-service.js";
import { type HistorySettings } from "./history/history-config.js";
import { HistoryService } from "./history/history-service.js";
import { PutPathJob } from "./history/put-path-job.js";
import { PutPathReader } from "./history/put-path-reader.js";
import { alpacaOptionsFrom, readAlpacaSettings } from "./market-data/alpaca/alpaca-options.js";
import { createMarketDataProvider, type MarketDataDependencies } from "./market-data/alpaca/create-market-data.js";
import { type MarketDataProvider } from "./market-data/types.js";
import { type CycleStore } from "./positions/cycle-store.js";
import { WheelCycleService } from "./positions/wheel-cycle-service.js";
import { ScanCoordinator } from "./scanner/scan-coordinator.js";
import { ScanJob } from "./scanner/scan-job.js";
import { ScanRetentionJob, storePurge } from "./scanner/scan-retention.js";
import { ScanService } from "./scanner/scan-service.js";
import { ScanStore } from "./scanner/scan-store.js";
import { type ScannerSettings, type ScanRetentionSettings } from "./scanner/scanner-config.js";

// reference: REQUIREMENTS.md D-2, D-8; ARCHITECTURE.md *Market data*

export interface ComposeOptions {
  readonly now: () => Date;
  readonly logger: Logger;
  readonly scanner: ScannerSettings;
  readonly retention: ScanRetentionSettings;
  /** The `Backtest__` market-data settings, read at start-up (`readBacktestDataOptions`). */
  readonly backtestData: BacktestDataOptions;
  /** The `Backtest__` cache purge schedule, read at start-up (`readBacktestCacheJobOptions`). */
  readonly backtestCache: BacktestCacheJobOptions;
  /** The `History__` settings, read at start-up (`readHistorySettings`). */
  readonly history: HistorySettings;
  /** The market data client's own dependencies; tests pass a fake transport and clock. */
  readonly market?: MarketDataDependencies;
}

/** The services the process runs over its database. */
export interface ComposedServices {
  /** The one market-data provider the scanner and the positions routes both read. */
  readonly market: MarketDataProvider;
  readonly cycles: WheelCycleService;
  readonly scans: ScanService;
  readonly coordinator: ScanCoordinator;
  readonly job: ScanJob;
  readonly retention: ScanRetentionJob;
  /** The settings every backtest's bars are loaded and priced with, its feed the provider's. */
  readonly backtestSettings: BacktestDataSettings;
  /** The backtest's market-data cache; the service and the purge job share it. */
  readonly backtestLoader: BacktestDataLoader;
  readonly backtests: BacktestService;
  readonly backtestCoordinator: BacktestCoordinator;
  /** Purges the cached bars past `Backtest__RetentionYears` (D-21); started once the port is bound. */
  readonly backtestPurge: BacktestCachePurgeJob;
  /** The History measures over the store; they read no market data on a request. */
  readonly history: HistoryService;
  /** Reads each expired put's path through the backtest data cache over the same provider, one batch per pass (FR-12). */
  readonly putPaths: PutPathJob;
}

/**
 * Builds the services over `store` (positions, the scanner and the backtest), with one market-data provider for all of them: Alpaca when both keys are set
 * and the synthetic market (with `SyntheticMarket__Seed`) only when they are not (D-2). Nothing here places an order
 * (D-8). Nothing is started: main.ts starts the jobs once the port is bound.
 */
export function composeServices(store: CycleStore, env: NodeJS.ProcessEnv, options: ComposeOptions): ComposedServices {
  const { now, logger } = options;
  const market = createMarketDataProvider(env, options.market);
  // The same choice as the provider's: no Alpaca keys means the synthetic market, and its bars are not cached under an
  // Alpaca feed (`AddBacktestApi`).
  const alpaca = alpacaOptionsFrom(options.market?.settings ?? readAlpacaSettings(env));
  const backtestSettings = toSettings(options.backtestData, backtestFeed(alpaca));
  const backtestLoader = new BacktestDataLoader(BacktestCacheStore.over(store), market, now, logger);
  // The scanner, History and the backtest share one cache: a scan's completed sessions are read from the provider once.
  const cache = { loader: backtestLoader, feed: backtestSettings.feed };
  const scans = new ScanService(
    ScanStore.over(store),
    market,
    now,
    {
      rateLimitRetries: options.scanner.rateLimitRetries,
      rateLimitBackoffMs: options.scanner.rateLimitBackoffSeconds * 1_000,
      maxBackoffMs: options.scanner.maxBackoffSeconds * 1_000,
    },
    logger,
    undefined,
    cache,
  );
  const coordinator = new ScanCoordinator(scans, logger);
  const backtests = new BacktestService(BacktestRunStore.over(store), backtestLoader, backtestSettings, now, logger);
  return {
    market,
    cycles: new WheelCycleService(store, market, now),
    scans,
    coordinator,
    job: new ScanJob(coordinator, scans, options.scanner, now, logger),
    // Retention runs on its own schedule: a pass at start-up, then every PurgeIntervalHours (D-6).
    retention: new ScanRetentionJob(storePurge(ScanStore.over(store)), options.retention, now, logger),
    backtestSettings,
    backtestLoader,
    backtests,
    backtestCoordinator: new BacktestCoordinator(backtests, logger),
    backtestPurge: new BacktestCachePurgeJob(backtestLoader, options.backtestData, options.backtestCache, now, logger),
    history: new HistoryService(store, now),
    putPaths: new PutPathJob(new PutPathReader(store, market, now, logger, cache), options.history, logger),
  };
}
