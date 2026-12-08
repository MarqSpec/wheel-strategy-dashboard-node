#!/usr/bin/env node
import { buildApp, processLogger, type AppDependencies } from "./app.js";
import { readBacktestCacheJobOptions, type BacktestCachePurgeJob } from "./backtest/backtest-cache-purge.js";
import { closeInterruptedBacktests, type BacktestCoordinator } from "./backtest/backtest-coordinator.js";
import { readBacktestDataOptions } from "./backtest/backtest-data-options.js";
import { composeServices } from "./compose.js";
import { readHistorySettings } from "./history/history-config.js";
import { type PutPathJob } from "./history/put-path-job.js";
import { migrateToLatest } from "./db/migrate.js";
import { CycleStore } from "./positions/cycle-store.js";
import { type ScanCoordinator } from "./scanner/scan-coordinator.js";
import { type ScanJob } from "./scanner/scan-job.js";
import { type ScanRetentionJob } from "./scanner/scan-retention.js";
import { readScannerSettings, readScanRetentionSettings } from "./scanner/scanner-config.js";
import { boot } from "./startup.js";

const logger = processLogger();
// Both pools log a connection the database drops with this logger and keep the process running.
const config = await boot(process.env, (databaseUrl) => migrateToLatest(databaseUrl, logger));
// A setting out of range stops the start here, before the port is bound (the wheel's ValidateOnStart).
const scannerSettings = readScannerSettings(process.env);
const retentionSettings = readScanRetentionSettings(process.env);
const backtestData = readBacktestDataOptions(process.env);
const backtestCache = readBacktestCacheJobOptions(process.env);
const historySettings = readHistorySettings(process.env);
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? "8080");
const now = (): Date => new Date();

const store = config.databaseUrl === undefined ? undefined : CycleStore.open(config.databaseUrl, logger);
let deps: AppDependencies = { config, logger };
let job: ScanJob | undefined;
let coordinator: ScanCoordinator | undefined;
let retention: ScanRetentionJob | undefined;
let backtestCoordinator: BacktestCoordinator | undefined;
let backtestPurge: BacktestCachePurgeJob | undefined;
let putPaths: PutPathJob | undefined;
if (store !== undefined) {
  // One provider for the scanner, the positions routes and the backtest: Alpaca when both keys are set and the
  // synthetic market otherwise (D-2); it never orders (D-8).
  const services = composeServices(store, process.env, {
    now,
    logger,
    scanner: scannerSettings,
    retention: retentionSettings,
    backtestData,
    backtestCache,
    history: historySettings,
  });
  ({ job, coordinator, retention, backtestCoordinator, backtestPurge, putPaths } = services);
  // A run lives only in the process that ran it: the runs a stopped API left running are closed before the port is
  // bound (`BacktestStartup`).
  await closeInterruptedBacktests(services.backtests, logger);
  deps = {
    config,
    logger,
    cycles: services.cycles,
    scanner: { scans: services.scans, coordinator: services.coordinator, settings: scannerSettings, now },
    backtest: { backtests: services.backtests, coordinator: services.backtestCoordinator },
    history: { history: services.history, settings: historySettings },
  };
}
const app = await buildApp(deps);
await app.listen({ host, port });
job?.start();
retention?.start();
backtestPurge?.start();
putPaths?.start();

// Stop accepting connections on SIGTERM and let in-flight requests finish, so a container stops cleanly. A scan or a
// backtest still running is stored as cancelled before the pool closes.
process.on("SIGTERM", () => {
  void app
    .close()
    .then(() => Promise.all([job?.stop(), retention?.stop(), backtestPurge?.stop(), putPaths?.stop()]))
    .then(() => Promise.all([coordinator?.stop(), backtestCoordinator?.stop()]))
    .finally(() => {
      void store?.close();
    });
});
