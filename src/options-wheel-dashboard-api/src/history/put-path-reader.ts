import { type Logger } from "pino";

import { type BacktestDataLoader } from "../backtest/backtest-data-loader.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionSymbol } from "../market-data/option-symbol.js";
import { Ticker } from "../market-data/ticker.js";
import {
  type DailyBar,
  type Freshness,
  MarketDataError,
  type MarketDataProvider,
  OptionRight,
} from "../market-data/types.js";
import { type CycleStore, sql } from "../positions/cycle-store.js";
import { marketDate } from "../positions/market-date.js";

import { writeDays } from "./history-service.js";
import { type PathDay, PathFreshness, pathFreshnessOrder } from "./put-follow-up.js";

// reference: REQUIREMENTS.md FR-12, FR-17, NFR-3;
// Ported from wheel `PutPathReader`, with its optional read through
// the backtest data cache.

/** Calendar days past expiry the path covers, so a cutoff fired near expiry has its following days. */
export const SETTLE_DAYS = 16;

/** How many times a put whose read came back with no bars is read in all before it is left empty. */
export const MAX_READS = 3;

/** How long after an empty read the put is read again. */
export const RETRY_AFTER_MS = 86_400_000;

/** What one pass did: paths with days stored, and puts still waiting after it. */
export interface PutPathPass {
  readonly read: number;
  readonly waiting: number;
}

/** `DataFreshness` as the `PutPath.Freshness` column stores it. */
const storedFreshness: Readonly<Record<PathFreshness, string>> = {
  live: "Live",
  delayed: "Delayed",
  simulated: "Simulated",
};

/**
 * The backtest data cache the reader reads bars through, and the feed they are cached under. With it, a put's bars
 * are read once from the provider and kept for the backtest; without it, every read goes to the provider.
 */
export interface PutPathCache {
  readonly loader: Pick<BacktestDataLoader, "readDailyBars" | "readOptionBars">;
  readonly feed: string;
}

/**
 * Reads the daily path of each scanned put once it has expired and the days after it are in: the underlying's bars
 * and the put's own bars from the first scan that showed it to `SETTLE_DAYS` calendar days past expiry, stored as one
 * `PutPath` row. A put is read once; one the provider cannot read now is left for the next pass, and one it returns
 * no bars for is stored empty and read again after `RETRY_AFTER_MS`, up to `MAX_READS` reads in all. It reads the
 * market and nothing else (D-8).
 */
export class PutPathReader {
  constructor(
    private readonly store: CycleStore,
    private readonly market: MarketDataProvider,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
    private readonly cache?: PutPathCache,
  ) {}

  /** Reads up to `limit` expired puts that are due, earliest expiry first. */
  async readDue(limit: number, signal: AbortSignal): Promise<PutPathPass> {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError("The limit must be at least 1. (Parameter 'limit')");
    }
    const now = this.now();
    const lastExpiry = marketDate(now).addDays(-SETTLE_DAYS);
    const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);

    // Due: no path yet, or an empty one read fewer than MAX_READS times and not since RETRY_AFTER_MS.
    const due = await sql<{ Underlying: string; Expiry: string; Strike: string; FirstQuotedAt: Date }>`
      SELECT c."Underlying", c."Expiry"::text AS "Expiry", c."Strike", min(c."QuotedAt") AS "FirstQuotedAt"
      FROM "ScanCandidate" c
      WHERE c."Expiry" < ${lastExpiry.toString()}::date
        AND NOT EXISTS (
          SELECT 1 FROM "PutPath" p
          WHERE p."Underlying" = c."Underlying" AND p."Expiry" = c."Expiry" AND p."Strike" = c."Strike"
            AND (p."DayCount" > 0 OR p."Reads" >= ${MAX_READS} OR p."ReadAt" > ${retryBefore})
        )
      GROUP BY c."Underlying", c."Expiry", c."Strike"
      ORDER BY c."Expiry", c."Underlying", c."Strike"
    `.execute(this.store.db);

    const bars = new Map<string, readonly DailyBar[]>();
    let read = 0;
    let givenUp = 0;
    for (const put of due.rows.slice(0, limit)) {
      signal.throwIfAborted();
      const expiry = DateOnly.parse(put.Expiry);
      const first = marketDate(put.FirstQuotedAt);
      const last = expiry.addDays(SETTLE_DAYS);
      try {
        const path = await this.read(put.Underlying, Number(put.Strike), expiry, first, last, bars, signal);
        const stored = await sql<{ Reads: number }>`
          INSERT INTO "PutPath" (
            "Underlying", "Strike", "Expiry", "FirstDate", "LastDate", "Freshness", "ReadAt", "Reads", "DayCount",
            "DaysJson"
          ) VALUES (
            ${put.Underlying}, ${put.Strike}, ${put.Expiry}::date, ${first.toString()}::date, ${last.toString()}::date,
            ${storedFreshness[path.freshness]}, ${now}, 1, ${path.days.length}, ${writeDays(path.days)}::jsonb
          )
          ON CONFLICT ("Underlying", "Expiry", "Strike") DO UPDATE SET
            "FirstDate" = EXCLUDED."FirstDate", "LastDate" = EXCLUDED."LastDate", "Freshness" = EXCLUDED."Freshness",
            "ReadAt" = EXCLUDED."ReadAt", "Reads" = "PutPath"."Reads" + 1, "DayCount" = EXCLUDED."DayCount",
            "DaysJson" = EXCLUDED."DaysJson"
          RETURNING "Reads"
        `.execute(this.store.db);
        if (path.days.length > 0) {
          read += 1;
        } else {
          const reads = stored.rows[0]?.Reads ?? MAX_READS;
          this.logger?.info({ reads, maxReads: MAX_READS }, "Put paths: the provider had no bars for a put.");
          if (reads >= MAX_READS) {
            givenUp += 1;
          }
        }
      } catch (error) {
        if (!(error instanceof MarketDataError)) {
          throw error;
        }
        // Logged by kind only, never with the vendor's text or a key (NFR-2); the next pass tries again.
        this.logger?.warn({ kind: error.kind }, "Put paths: a put could not be read; the next pass tries again.");
      }
    }
    return { read, waiting: due.rows.length - read - givenUp };
  }

  private async read(
    underlying: string,
    strike: number,
    expiry: DateOnly,
    first: DateOnly,
    last: DateOnly,
    stockByRange: Map<string, readonly DailyBar[]>,
    signal: AbortSignal,
  ): Promise<{ days: PathDay[]; freshness: PathFreshness }> {
    const ticker = Ticker.parse(underlying);
    const key = `${underlying}|${first.toString()}|${last.toString()}`;
    let stock = stockByRange.get(key);
    if (stock === undefined) {
      stock =
        this.cache === undefined
          ? await this.market.getDailyBars(ticker, first, last, signal)
          : await this.cache.loader.readDailyBars(ticker, first, last, this.cache.feed, signal);
      stockByRange.set(key, stock);
    }
    const contract = OptionSymbol.create(ticker, expiry, OptionRight.put, strike);
    const option =
      this.cache === undefined
        ? await this.market.getOptionBars(contract, first, expiry, signal)
        : await this.cache.loader.readOptionBars(contract, first, expiry, this.cache.feed, signal);
    const optionClose = new Map(option.map((bar) => [bar.date.dayNumber, bar.close]));

    const days = stock
      .filter((bar) => bar.date.dayNumber >= first.dayNumber && bar.date.dayNumber <= last.dayNumber)
      .sort((left, right) => left.date.dayNumber - right.date.dayNumber)
      .map((bar) => ({ date: bar.date, close: bar.close, optionClose: optionClose.get(bar.date.dayNumber) ?? null }));

    // The least live of every bar read; simulated when there were none.
    const all: Freshness[] = [...stock, ...option].map((bar) => bar.provenance.freshness);
    const freshness =
      all.length === 0
        ? PathFreshness.simulated
        : (pathFreshnessOrder[Math.max(...all.map((value) => pathFreshnessOrder.indexOf(value)))] ??
          PathFreshness.simulated);
    return { days, freshness };
  }
}
