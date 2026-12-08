import { type Kysely, sql } from "kysely";

/**
 * The backtest market-data cache keyed by feed, with a nullable risk-free rate: the .NET migrations
 * 20261203215531_BacktestCacheFeed and 20261204170253_BacktestRateNullable, in one step.
 *
 * A stored row cannot say which feed wrote it, and a rate-0 row cannot say whether a History or scanner read
 * wrote it with no IV. The tables are a cache, so Up clears them rather than labelling them, and a backtest
 * fetches them again. The DataLoad key has a nullable rate, so NULLS NOT DISTINCT keeps one sessions-only load
 * per key.
 */
const UP = `
DROP INDEX "IX_BacktestUnderlyingBar_Underlying_Date";
DROP INDEX "IX_BacktestOptionBar_Underlying_Expiry_Right_Strike_Date";
DROP INDEX "IX_BacktestDataLoad_Underlying_FirstDate";
DROP INDEX "IX_BacktestDividend_Underlying_ExDate";
DELETE FROM "BacktestOptionBar";
DELETE FROM "BacktestUnderlyingBar";
DELETE FROM "BacktestDividend";
DELETE FROM "BacktestDataLoad";
ALTER TABLE "BacktestUnderlyingBar" ADD "Feed" character varying(32) NOT NULL;
ALTER TABLE "BacktestOptionBar" ADD "Feed" character varying(32) NOT NULL;
ALTER TABLE "BacktestOptionBar" ADD "NoTrade" boolean NOT NULL;
ALTER TABLE "BacktestDataLoad" ADD "Feed" character varying(32) NOT NULL;
ALTER TABLE "BacktestDividend" ADD "Feed" character varying(32) NOT NULL;
ALTER TABLE "BacktestOptionBar" ALTER COLUMN "RiskFreeRate" DROP NOT NULL;
ALTER TABLE "BacktestDataLoad" ALTER COLUMN "RiskFreeRate" DROP NOT NULL;
CREATE UNIQUE INDEX "IX_BacktestUnderlyingBar_Underlying_Date_Feed" ON "BacktestUnderlyingBar" ("Underlying", "Date", "Feed");
CREATE UNIQUE INDEX "IX_BacktestOptionBar_Underlying_Expiry_Right_Strike_Date_Feed" ON "BacktestOptionBar" ("Underlying", "Expiry", "Right", "Strike", "Date", "Feed");
CREATE UNIQUE INDEX "IX_BacktestDataLoad_Underlying_Feed_FirstDate_LastDate_MaxDays~" ON "BacktestDataLoad" ("Underlying", "Feed", "FirstDate", "LastDate", "MaxDaysToExpiry", "StrikeBandPercent", "RiskFreeRate") NULLS NOT DISTINCT;
CREATE UNIQUE INDEX "IX_BacktestDividend_Underlying_ExDate_Feed" ON "BacktestDividend" ("Underlying", "ExDate", "Feed");
`;

/** Lossy, as in .NET: the old key cannot tell two feeds apart, so Down clears the cache again. */
const DOWN = `
DELETE FROM "BacktestOptionBar";
DELETE FROM "BacktestUnderlyingBar";
DELETE FROM "BacktestDividend";
DELETE FROM "BacktestDataLoad";
DROP INDEX "IX_BacktestUnderlyingBar_Underlying_Date_Feed";
DROP INDEX "IX_BacktestOptionBar_Underlying_Expiry_Right_Strike_Date_Feed";
DROP INDEX "IX_BacktestDataLoad_Underlying_Feed_FirstDate_LastDate_MaxDays~";
DROP INDEX "IX_BacktestDividend_Underlying_ExDate_Feed";
ALTER TABLE "BacktestOptionBar" ALTER COLUMN "RiskFreeRate" SET NOT NULL;
ALTER TABLE "BacktestDataLoad" ALTER COLUMN "RiskFreeRate" SET NOT NULL;
ALTER TABLE "BacktestUnderlyingBar" DROP COLUMN "Feed";
ALTER TABLE "BacktestOptionBar" DROP COLUMN "Feed";
ALTER TABLE "BacktestOptionBar" DROP COLUMN "NoTrade";
ALTER TABLE "BacktestDataLoad" DROP COLUMN "Feed";
ALTER TABLE "BacktestDividend" DROP COLUMN "Feed";
CREATE UNIQUE INDEX "IX_BacktestUnderlyingBar_Underlying_Date" ON "BacktestUnderlyingBar" ("Underlying", "Date");
CREATE UNIQUE INDEX "IX_BacktestOptionBar_Underlying_Expiry_Right_Strike_Date" ON "BacktestOptionBar" ("Underlying", "Expiry", "Right", "Strike", "Date");
CREATE INDEX "IX_BacktestDataLoad_Underlying_FirstDate" ON "BacktestDataLoad" ("Underlying", "FirstDate");
CREATE UNIQUE INDEX "IX_BacktestDividend_Underlying_ExDate" ON "BacktestDividend" ("Underlying", "ExDate");
`;

async function runScript(db: Kysely<unknown>, script: string): Promise<void> {
  for (const statement of script
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)) {
    await sql.raw(statement).execute(db);
  }
}

/** Keys the backtest cache by feed and lets its risk-free rate be absent. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await runScript(db, UP);
}

/** Returns to the 001 cache key, clearing the cache. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await runScript(db, DOWN);
}
