import { type Logger } from "pino";

import { appendAll } from "../arrays.js";
import { type DateOnly } from "../market-data/date-only.js";
import { type OptionSymbol } from "../market-data/option-symbol.js";
import { Ticker } from "../market-data/ticker.js";
import {
  type DailyBar,
  Freshness,
  type MarketDataProvider,
  type OptionBar,
  type OptionRight,
  Provenance,
} from "../market-data/types.js";
import { marketDate } from "../positions/market-date.js";
import { Decimal } from "../rules/decimal.js";
import { DataFreshness } from "../scanner/scan-store.js";
import { type BacktestCachePurge } from "./backtest-cache-purge.js";
import { type BacktestCacheStore, type ContractKey, type StoredDataLoad } from "./backtest-cache-store.js";
import {
  type BacktestData,
  type BacktestDataSettings,
  type BacktestHistory,
  type BacktestTickerData,
} from "./backtest-data-request.js";
import { BarGreeks, type ExDividend } from "./bar-greeks.js";
import { LoopSlice } from "./loop-slice.js";
import {
  type BacktestDataLoad,
  type BacktestDividend,
  type BacktestOptionBar,
  type BacktestUnderlyingBar,
} from "./market-rows.js";

// reference: REQUIREMENTS.md FR-12, FR-13, FR-17, D-10, D-21
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestDataLoader.cs
// and BacktestDataLoader.Sessions.cs, with the empty-read rule the wheel added.
// The EF queries are the `BacktestCacheStore`'s; each `BeginTransactionAsync` is one
// `store.transaction`, under the same advisory lock.

/** The longest days to expiry a load may ask for. */
export const maxDaysToExpiryLimit = 365;

// A coverage row with these settings says the underlying's sessions were asked for, and nothing about options.
// A backtest's match needs a wider band and a longer expiry, so this row does not answer one. It and the option
// bars History and the scanner store have no rate (null), so a backtest at any rate, 0 included, never reads them
// as solved.
const SESSIONS_ONLY_DAYS = 0;
const SESSIONS_ONLY_BAND = Decimal.parse("0");

const HUNDRED = Decimal.parse("100");

interface Span {
  readonly first: DateOnly;
  readonly last: DateOnly;
}

interface CoverageSpan extends Span {
  readonly contracts: number;
  readonly bars: number;
  readonly unknown: number;
  readonly freshness: DataFreshness;
}

interface FetchedInterval extends Span {
  readonly sessions: BacktestUnderlyingBar[];
  readonly dividends: BacktestDividend[];
  readonly optionBars: BacktestOptionBar[];
  readonly contractCount: number;
  readonly unknownCount: number;
  readonly freshness: DataFreshness;
}

interface Close {
  readonly date: DateOnly;
  readonly close: Decimal;
}

/**
 * Loads the backtest's market data once and caches it (FR-13): each ticker's daily bars, its cash dividends, and the
 * daily bars of every contract that could be held in the range, each with its IV and delta solved by `BarGreeks`. A
 * request reads the cache wherever a load of the same feed and rate, with the same or wider band and days to expiry,
 * already covers the date, and calls the provider only for the gaps before, between and after those loads. A read of
 * one request matches loading that request on its own, for its feed and rate (D-21). Today's session is never cached,
 * since its bar is not final. It reads the market and nothing else (D-8).
 */
export class BacktestDataLoader implements BacktestCachePurge {
  constructor(
    private readonly store: BacktestCacheStore,
    private readonly market: MarketDataProvider,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
  ) {}

  /**
   * Makes sure every ticker's history from `from` to `to` is cached for contracts up to `maxDaysToExpiry` days from
   * expiry, loading what is missing, and says what the cache holds for the request. Sessions from today on are not
   * loaded. A provider failure is a `MarketDataError`, and a range it stopped is left unloaded. Loads of one ticker
   * run one at a time, in every process, and each ticker's `histories` entry is read before the next load of it
   * starts, so it matches loading that request on its own whatever load of the ticker runs beside it. It gives the
   * event loop back about every `simulationSliceMs`, as the simulation does, however quickly the provider answers, and
   * checks `signal` each time.
   */
  async load(
    tickers: Iterable<string>,
    from: DateOnly,
    to: DateOnly,
    maxDaysToExpiry: number,
    settings: BacktestDataSettings,
    signal: AbortSignal,
  ): Promise<BacktestData> {
    check(from, to, maxDaysToExpiry, settings);
    const unique = new Map<string, Ticker>();
    for (const raw of tickers) {
      const ticker = Ticker.parse(raw);
      if (!unique.has(ticker.value)) {
        unique.set(ticker.value, ticker);
      }
    }
    const parsed = [...unique.values()].sort((a, b) => ordinal(a.value, b.value));
    const slice = new LoopSlice(signal);

    // Today's bar is still moving and a provider may not have it yet, so the last session cached is yesterday's.
    const through = minDate(to, marketDate(this.now()).addDays(-1));
    const results: BacktestTickerData[] = [];
    const histories: BacktestHistory[] = [];
    const freshness: DataFreshness[] = [];
    for (const ticker of parsed) {
      // From its first read of the cache to its read of the result, a load holds the ticker, so another load of it, in
      // this process or another, at another rate cannot rewrite the bars it read in between (as in the .NET version).
      const { fromCache, history } = await this.store.holdingLoad(ticker.value, async () => ({
        fromCache:
          through.dayNumber < from.dayNumber ||
          !(await this.loadMissing(ticker, from, through, maxDaysToExpiry, settings, signal, slice)),
        history: await this.read(ticker.value, from, to, maxDaysToExpiry, settings, signal),
      }));
      histories.push(history);
      freshness.push(history.freshness);
      const firstSession = history.sessions[0];
      const lastSession = history.sessions.at(-1);
      results.push({
        ticker: ticker.value,
        dataFrom: firstSession?.date ?? null,
        dataTo: lastSession?.date ?? null,
        sessions: history.sessions.length,
        optionBars: history.optionBars.length,
        unknownBars: await countWhere(history.optionBars, (bar) => bar.impliedVolatility === null, slice),
        fromCache,
      });
    }

    return {
      tickers: results,
      freshness: leastLive(freshness),
      assumptions: settings.assumptions(maxDaysToExpiry),
      histories,
    };
  }

  /**
   * What the cache holds for one ticker's request, decided by the request alone: its sessions from `from` to `to`,
   * the dividends that go ex in them, and the bars solved at the request's rate of each contract within
   * `maxDaysToExpiry` days of expiry from the first session its strike was within the band of the close. A held
   * contract keeps its bars after the price moves away. Call `load` first; this reads the cache only. A `signal`
   * aborted during the read stops it after the query in flight, as the wheel's cancellation token stops its queries,
   * or at the next turn of the event loop it gives back while it parses, picks and orders the bars.
   */
  async read(
    ticker: string,
    from: DateOnly,
    to: DateOnly,
    maxDaysToExpiry: number,
    settings: BacktestDataSettings,
    signal?: AbortSignal,
  ): Promise<BacktestHistory> {
    check(from, to, maxDaysToExpiry, settings);
    signal?.throwIfAborted();
    const slice = new LoopSlice(signal);
    const underlying = Ticker.parse(ticker).value;
    const feed = settings.feed;
    const sessions = await this.store.underlyingBars(underlying, feed, from, to, signal);
    signal?.throwIfAborted();
    const dividends = await this.store.dividends(underlying, feed, from, to);
    signal?.throwIfAborted();
    const cached = await this.store.solvedOptionBars(
      underlying,
      feed,
      settings.riskFreeRate,
      from,
      to,
      maxDaysToExpiry,
      signal,
    );
    signal?.throwIfAborted();

    const closes: Close[] = sessions.map((bar) => ({ date: bar.date, close: bar.close }));
    const band = settings.strikeBandPercent.divide(HUNDRED);
    const bars: BacktestOptionBar[] = [];
    for (const contract of await groupByContract(cached, slice)) {
      if (slice.due()) {
        await slice.yield();
      }
      const inBand = firstInBand(
        closes,
        contract.key.strike,
        contract.key.expiry.addDays(-maxDaysToExpiry),
        contract.key.expiry,
        band,
      );
      if (inBand !== null) {
        appendAll(
          bars,
          contract.bars.filter((bar) => bar.date.dayNumber >= inBand.dayNumber),
        );
      }
    }

    const ordered = await sortBars(bars, slice);
    const freshness = await leastLiveOf<{ readonly freshness: DataFreshness }>(
      [sessions, ordered],
      (row) => row.freshness,
      slice,
    );
    return { ticker: underlying, sessions, optionBars: ordered, dividends, freshness };
  }

  /**
   * The underlying's completed daily bars from `from` to `to` for `feed`, filled through the cache. A session on
   * today's New York date, or later, is read from the provider and not stored.
   */
  async readDailyBars(
    ticker: Ticker,
    from: DateOnly,
    to: DateOnly,
    feed: string,
    signal: AbortSignal,
  ): Promise<DailyBar[]> {
    checkFeed(feed);
    if (from.dayNumber > to.dayNumber) {
      throw new Error("Validation: the range is reversed. (Parameter 'to')");
    }

    const today = marketDate(this.now());
    const through = minDate(to, today.addDays(-1));
    if (from.dayNumber <= through.dayNumber) {
      await this.ensureUnderlying(ticker, from, through, feed, signal);
    }

    const cached =
      through.dayNumber < from.dayNumber
        ? []
        : await this.store.underlyingBars(ticker.value, feed, from, through, signal);
    const bars: DailyBar[] = cached.map((bar) => ({
      ticker,
      date: bar.date,
      open: bar.open.toNumber(),
      high: bar.high.toNumber(),
      low: bar.low.toNumber(),
      close: bar.close.toNumber(),
      volume: 0,
      provenance: new Provenance("cache", toProvider(bar.freshness), this.now()),
    }));

    if (to.dayNumber >= today.dayNumber) {
      const liveFrom = maxDate(from, today);
      const live = await this.market.getDailyBars(ticker, liveFrom, to, signal);
      appendAll(
        bars,
        live.filter((bar) => within(bar.date, liveFrom, to)),
      );
    }

    return bars;
  }

  /**
   * One contract's completed daily bars from `from` to `to` for `feed`, filled through the cache. A day with no trade
   * has no bar. Today's session is read from the provider and not stored.
   */
  async readOptionBars(
    contract: OptionSymbol,
    from: DateOnly,
    to: DateOnly,
    feed: string,
    signal: AbortSignal,
  ): Promise<OptionBar[]> {
    checkFeed(feed);
    if (from.dayNumber > to.dayNumber) {
      throw new Error("Validation: the range is reversed. (Parameter 'to')");
    }

    const ticker = Ticker.parse(contract.root);
    const today = marketDate(this.now());
    const through = minDate(to, today.addDays(-1));
    if (from.dayNumber <= through.dayNumber) {
      await this.ensureContract(contract, ticker, from, through, feed, signal);
    }

    const cached =
      through.dayNumber < from.dayNumber
        ? []
        : await this.store.contractBars(ticker.value, feed, contractKeyOf(contract), from, through);
    const bars: OptionBar[] = cached.map((bar) => {
      const close = bar.close.toNumber();
      return {
        symbol: contract,
        date: bar.date,
        open: close,
        high: close,
        low: close,
        close,
        volume: bar.volume,
        tradeCount: bar.tradeCount,
        provenance: new Provenance("cache", toProvider(bar.freshness), this.now()),
      };
    });

    if (to.dayNumber >= today.dayNumber) {
      const liveFrom = maxDate(from, today);
      const live = await this.market.getOptionBars(contract, liveFrom, to, signal);
      appendAll(
        bars,
        live.filter((bar) => within(bar.date, liveFrom, to)),
      );
    }

    return bars;
  }

  /**
   * Deletes cached bars, option bars and dividends dated before `cutoff`, and trims each load so it no longer claims
   * those dates. One transaction per ticker, under the same lock as a load. Returns how many tickers were visited.
   */
  async purgeOlderThan(cutoff: DateOnly, signal: AbortSignal): Promise<number> {
    const tickers = await this.store.tickers();
    for (const ticker of tickers) {
      signal.throwIfAborted();
      await this.purgeTicker(ticker, cutoff);
    }
    return tickers.length;
  }

  // Subtracts every matching load from the request and calls the provider only for the gaps. Coverage is written
  // in the same transaction as the bars, after the provider has answered, so a failure leaves the range unloaded.
  private async loadMissing(
    ticker: Ticker,
    from: DateOnly,
    through: DateOnly,
    maxDaysToExpiry: number,
    settings: BacktestDataSettings,
    signal: AbortSignal,
    slice: LoopSlice,
  ): Promise<boolean> {
    const matching = await this.store.matchingLoads(
      ticker.value,
      settings.feed,
      settings.riskFreeRate,
      maxDaysToExpiry,
      settings.strikeBandPercent,
    );
    const covered = matching.filter(
      (load) => load.lastDate.dayNumber >= from.dayNumber && load.firstDate.dayNumber <= through.dayNumber,
    );
    const gaps = missingIntervals(from, through, covered.map(spanOf));
    if (gaps.length === 0) {
      return false;
    }

    // One block for every gap: the request plus every matching load chained to it, in both directions.
    // Earlier gaps of this same call are not in the database yet, so their closes are carried forward.
    const scope = coverageBlock(from, through, matching);
    const priorCloses: Close[] = [];
    const fetched: FetchedInterval[] = [];
    for (const gap of gaps) {
      const interval = await this.fetchInterval(
        ticker,
        scope,
        gap,
        maxDaysToExpiry,
        settings,
        priorCloses,
        signal,
        slice,
      );
      fetched.push(interval);
      appendAll(
        priorCloses,
        interval.sessions.map((bar) => ({ date: bar.date, close: bar.close })),
      );
    }

    await this.store.transaction(async (store) => {
      await store.lockTicker(ticker.value);
      for (const interval of fetched) {
        await this.upsertInterval(store, interval);
      }

      const current = await store.matchingLoads(
        ticker.value,
        settings.feed,
        settings.riskFreeRate,
        maxDaysToExpiry,
        settings.strikeBandPercent,
        { from, through },
      );
      const still = missingIntervals(from, through, current.map(spanOf));
      if (still.length > 0) {
        await this.recordCoverage(store, ticker, maxDaysToExpiry, settings, fetched, still);
      }
    });
    return true;
  }

  // Reads one missing interval from the provider. A contract in the band on an earlier covered session keeps its
  // bars here, so the closes from that session on are part of the band check.
  private async fetchInterval(
    ticker: Ticker,
    scope: Span,
    gap: Span,
    maxDaysToExpiry: number,
    settings: BacktestDataSettings,
    priorCloses: readonly Close[],
    signal: AbortSignal,
    slice: LoopSlice,
  ): Promise<FetchedInterval> {
    const { first, last } = gap;
    // Listed contracts expire by last + the days to expiry, and stored dividends are read without a date
    // limit, so corporate actions use that same end.
    const listTo = last.addDays(maxDaysToExpiry);
    const stock = lastPerSession(await this.market.getDailyBars(ticker, first, last, signal)).filter((bar) =>
      within(bar.date, first, last),
    );
    const actions = await this.market.getCorporateActions(ticker, first, listTo, signal);
    const contracts = await this.market.getOptionContracts(ticker, first, listTo, signal);
    const freshness: Freshness[] = stock.map((bar) => bar.provenance.freshness);

    const cachedSessions = await this.store.closesOutside(
      ticker.value,
      settings.feed,
      scope.first,
      scope.last,
      first,
      last,
    );
    // GroupBy date keeping the last, then by date: a session read now wins over the cached one and an earlier gap's.
    const byDate = new Map<number, Close>();
    for (const close of [
      ...priorCloses,
      ...cachedSessions,
      ...stock.map((bar) => ({ date: bar.date, close: toDecimal(bar.close) })),
    ]) {
      byDate.set(close.date.dayNumber, close);
    }
    const closes = [...byDate.values()].sort((a, b) => a.date.dayNumber - b.date.dayNumber);
    const closeOn = new Map<number, Decimal>(stock.map((bar) => [bar.date.dayNumber, toDecimal(bar.close)]));
    for (const session of cachedSessions) {
      closeOn.set(session.date.dayNumber, session.close);
    }

    const storedBars = new Set(
      await slice.map(
        await this.store.optionKeysAtRate(
          ticker.value,
          settings.feed,
          settings.riskFreeRate,
          scope.first,
          scope.last,
          signal,
        ),
        (row) => barKey(row, row.date),
      ),
    );

    const cachedDividends = await this.store.dividends(ticker.value, settings.feed);
    const cachedExDates = new Set(cachedDividends.map((dividend) => dividend.exDate.dayNumber));
    const announcedByDate = new Map<number, BacktestDividend>();
    for (const dividend of actions.dividends) {
      if (cachedExDates.has(dividend.exDate.dayNumber)) {
        continue;
      }
      const cash = toDecimal(dividend.cashPerShare);
      const prior = announcedByDate.get(dividend.exDate.dayNumber);
      announcedByDate.set(dividend.exDate.dayNumber, {
        underlying: ticker.value,
        exDate: dividend.exDate,
        cash: prior === undefined ? cash : prior.cash.add(cash),
        feed: settings.feed,
      });
    }
    const announced = [...announcedByDate.values()];
    const dividends: ExDividend[] = [...cachedDividends, ...announced].map((dividend) => ({
      exDate: dividend.exDate,
      cash: dividend.cash,
    }));

    const band = settings.strikeBandPercent.divide(HUNDRED);
    const rate = settings.riskFreeRate.toNumber();
    const optionBars: BacktestOptionBar[] = [];
    let contractCount = 0;
    for (const contract of contracts) {
      // A provider that answers at once gives the loop no turn, so the contracts are read in slices of the loop.
      if (slice.due()) {
        await slice.yield();
      }
      const windowFirst = contract.expiry.addDays(-maxDaysToExpiry);
      const key: ContractKey = { expiry: contract.expiry, right: contract.right, strike: toDecimal(contract.strike) };
      const inBand = firstInBand(
        closes,
        key.strike,
        maxDate(scope.first, windowFirst),
        minDate(scope.last, contract.expiry),
        band,
      );
      if (inBand === null || inBand.dayNumber > last.dayNumber) {
        continue;
      }

      const barsFirst = maxDate(maxDate(first, windowFirst), inBand);
      const barsLast = minDate(scope.last, contract.expiry);
      const ranges = missingBarRanges(barsFirst, barsLast, closeOn, storedBars, key);
      if (ranges.length === 0) {
        continue;
      }

      contractCount += 1;
      for (const range of ranges) {
        const bars = await this.market.getOptionBars(contract.symbol, range.first, range.last, signal);
        const traded = new Set<number>();
        for (const bar of bars.filter((item) => within(item.date, range.first, range.last))) {
          const underlyingClose = closeOn.get(bar.date.dayNumber);
          if (underlyingClose === undefined) {
            continue;
          }

          traded.add(bar.date.dayNumber);
          const close = toDecimal(bar.close);
          const greeks = BarGreeks.solve(
            {
              right: key.right,
              strike: key.strike,
              expiry: key.expiry,
              date: bar.date,
              close,
              tradeCount: bar.tradeCount,
              underlyingClose,
            },
            rate,
            dividends,
          );
          optionBars.push({
            underlying: ticker.value,
            expiry: key.expiry,
            right: key.right,
            strike: key.strike,
            date: bar.date,
            close,
            volume: bar.volume,
            tradeCount: bar.tradeCount,
            underlyingClose,
            riskFreeRate: settings.riskFreeRate,
            impliedVolatility: greeks.impliedVolatility,
            delta: greeks.delta,
            freshness: fromProvider(bar.provenance.freshness),
            feed: settings.feed,
            noTrade: false,
          });
          freshness.push(bar.provenance.freshness);
        }

        // A session with a close and no trade is covered too, or the next gap asks for it again.
        appendAll(
          optionBars,
          noTradeRows(ticker.value, key, range, closeOn, traded, settings.riskFreeRate, settings.feed),
        );
        if (slice.due()) {
          await slice.yield();
        }
      }
    }

    // One row per session. A provider that repeats a bar would make the insert name that key twice, and the
    // coverage count has to be the row that is kept: the last one in the provider's order.
    const kept = await lastPerKey(optionBars, slice);
    const unknownCount = await countWhere(kept, (bar) => !bar.noTrade && bar.impliedVolatility === null, slice);

    return {
      first,
      last,
      sessions: stock.map((bar) => ({
        underlying: ticker.value,
        date: bar.date,
        open: toDecimal(bar.open),
        high: toDecimal(bar.high),
        low: toDecimal(bar.low),
        close: toDecimal(bar.close),
        freshness: fromProvider(bar.provenance.freshness),
        feed: settings.feed,
      })),
      dividends: announced.filter((dividend) => dividend.exDate.dayNumber <= last.dayNumber),
      optionBars: kept,
      contractCount,
      unknownCount,
      freshness: await leastLiveOf([freshness], fromProvider, slice),
    };
  }

  // Inserts what this interval read. A stored underlying bar or dividend is kept. An option bar is replaced only
  // when this interval solved it again, which is a different rate; a day with no trade is stored so it is not reread.
  private async upsertInterval(store: BacktestCacheStore, interval: FetchedInterval): Promise<void> {
    await store.insertUnderlying(interval.sessions);
    await store.insertDividends(interval.dividends);
    await store.insertOptionBars(interval.optionBars, true);
    this.logger?.info(
      {
        first: interval.first.toString(),
        last: interval.last.toString(),
        contracts: interval.contractCount,
        bars: interval.optionBars.length,
        unknown: interval.unknownCount,
      },
      `Backtest data: loaded ${interval.first.toString()} to ${interval.last.toString()}, ${String(interval.contractCount)} contracts, ${String(interval.optionBars.length)} option bars, ${String(interval.unknownCount)} without IV.`,
    );
  }

  // Merges the gaps still uncovered with the loads of these exact settings. A narrower load at the same rate stays:
  // its bars were not rewritten. A load at another rate is cut back to the dates this gap did not solve.
  private async recordCoverage(
    store: BacktestCacheStore,
    ticker: Ticker,
    maxDaysToExpiry: number,
    settings: BacktestDataSettings,
    fetched: readonly FetchedInterval[],
    still: readonly Span[],
  ): Promise<void> {
    const claimed = still.filter((gap) => fetched.some((interval) => covers(interval, gap)));
    const head = claimed[0];
    if (head === undefined) {
      return;
    }

    const earliest = claimed.reduce((min, gap) => minDate(min, gap.first), head.first);
    const latest = claimed.reduce((max, gap) => maxDate(max, gap.last), head.last);
    const overlapping = await store.overlappingLoads(ticker.value, settings.feed, earliest, latest);
    // A sessions-only load (no rate) claims no option bars, so a backtest leaves it whole.
    const otherRate = overlapping.filter(
      (load) =>
        load.riskFreeRate !== null &&
        !load.riskFreeRate.equals(settings.riskFreeRate) &&
        claimed.some(
          (gap) => load.lastDate.dayNumber >= gap.first.dayNumber && load.firstDate.dayNumber <= gap.last.dayNumber,
        ),
    );
    const trimmed = trimOtherRates(otherRate, claimed);

    const exact = await store.exactLoads(
      ticker.value,
      settings.feed,
      settings.riskFreeRate,
      maxDaysToExpiry,
      settings.strikeBandPercent,
    );
    const pieces: CoverageSpan[] = [
      ...exact.map((load) => ({
        first: load.firstDate,
        last: load.lastDate,
        contracts: load.contractCount,
        bars: load.optionBarCount,
        unknown: load.unknownCount,
        freshness: load.freshness,
      })),
      ...claimed.map((gap) => {
        const holding = fetched.filter((interval) => covers(interval, gap));
        const interval = holding[0];
        if (interval === undefined || holding.length > 1) {
          throw new Error("Sequence contains more than one matching element");
        }
        return {
          first: gap.first,
          last: gap.last,
          contracts: interval.contractCount,
          bars: interval.optionBars.length,
          unknown: interval.unknownCount,
          freshness: interval.freshness,
        };
      }),
    ];
    const loadedAt = this.now();
    const merged: BacktestDataLoad[] = mergeSpans(pieces).map((span) => ({
      underlying: ticker.value,
      firstDate: span.first,
      lastDate: span.last,
      maxDaysToExpiry,
      strikeBandPercent: settings.strikeBandPercent,
      riskFreeRate: settings.riskFreeRate,
      feed: settings.feed,
      loadedAt,
      freshness: span.freshness,
      contractCount: span.contracts,
      optionBarCount: span.bars,
      unknownCount: span.unknown,
    }));

    // EF's SaveChanges: the removed rows go before the added ones, which may take their keys.
    await store.deleteLoads([...otherRate.map((load) => load.id), ...exact.map((load) => load.id)]);
    await store.insertLoads([...trimmed, ...merged]);
  }

  private async ensureUnderlying(
    ticker: Ticker,
    from: DateOnly,
    through: DateOnly,
    feed: string,
    signal: AbortSignal,
  ): Promise<void> {
    const loads = await this.store.loads(ticker.value, feed);
    const gaps = missingIntervals(from, through, loads.map(spanOf));
    if (gaps.length === 0) {
      return;
    }

    const fetched: BacktestUnderlyingBar[] = [];
    for (const gap of gaps) {
      const stock = lastPerSession(await this.market.getDailyBars(ticker, gap.first, gap.last, signal));
      for (const bar of stock.filter((item) => within(item.date, gap.first, gap.last))) {
        fetched.push({
          underlying: ticker.value,
          date: bar.date,
          open: toDecimal(bar.open),
          high: toDecimal(bar.high),
          low: toDecimal(bar.low),
          close: toDecimal(bar.close),
          freshness: fromProvider(bar.provenance.freshness),
          feed,
        });
      }
    }

    await this.store.transaction(async (store) => {
      await store.lockTicker(ticker.value);
      const current = await store.loads(ticker.value, feed);
      const still = missingIntervals(from, through, current.map(spanOf));
      const loadedAt = this.now();
      const added: BacktestDataLoad[] = [];
      for (const gap of still) {
        const bars = fetched.filter((bar) => within(bar.date, gap.first, gap.last));
        if (bars.length === 0 && hasWeekday(gap.first, gap.last)) {
          // The provider had no bars for a range with a weekday in it: not yet published, or not there at all.
          // Record no coverage, so the next read asks the provider again; History's day-later retries need it
          // (FR-12). A weekend alone has no session, so it is recorded and never asked for again.
          continue;
        }

        await store.insertUnderlying(bars);
        added.push({
          underlying: ticker.value,
          firstDate: gap.first,
          lastDate: gap.last,
          maxDaysToExpiry: SESSIONS_ONLY_DAYS,
          strikeBandPercent: SESSIONS_ONLY_BAND,
          riskFreeRate: null,
          feed,
          loadedAt,
          freshness: leastLive(bars.map((bar) => bar.freshness)),
          contractCount: 0,
          optionBarCount: 0,
          unknownCount: 0,
        });
      }
      await store.insertLoads(added);
    });
  }

  private async ensureContract(
    contract: OptionSymbol,
    ticker: Ticker,
    from: DateOnly,
    through: DateOnly,
    feed: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.ensureUnderlying(ticker, from, through, feed, signal);
    const key = contractKeyOf(contract);
    const sessions = await this.store.underlyingBars(ticker.value, feed, from, through, signal);
    const closeOn = new Map<number, Decimal>(sessions.map((bar) => [bar.date.dayNumber, bar.close]));
    const storedDates = await this.store.contractDates(ticker.value, feed, key, from, through);
    const stored = new Set(storedDates.map((date) => barKey(key, date)));
    const ranges = missingBarRanges(from, through, closeOn, stored, key);
    if (ranges.length === 0) {
      return;
    }

    const bars: BacktestOptionBar[] = [];
    for (const range of ranges) {
      const read = await this.market.getOptionBars(contract, range.first, range.last, signal);
      const traded = new Set<number>();
      for (const bar of read.filter((item) => within(item.date, range.first, range.last))) {
        const underlyingClose = closeOn.get(bar.date.dayNumber);
        if (underlyingClose === undefined) {
          continue;
        }

        traded.add(bar.date.dayNumber);
        bars.push({
          underlying: ticker.value,
          expiry: key.expiry,
          right: key.right,
          strike: key.strike,
          date: bar.date,
          close: toDecimal(bar.close),
          volume: bar.volume,
          tradeCount: bar.tradeCount,
          underlyingClose,
          riskFreeRate: null,
          impliedVolatility: null,
          delta: null,
          freshness: fromProvider(bar.provenance.freshness),
          feed,
          noTrade: false,
        });
      }

      appendAll(bars, noTradeRows(ticker.value, key, range, closeOn, traded, null, feed));
    }

    const kept = await lastPerKey(bars, new LoopSlice(signal));
    await this.store.transaction(async (store) => {
      await store.lockTicker(ticker.value);
      await store.insertOptionBars(kept, false);
    });
  }

  private async purgeTicker(ticker: string, cutoff: DateOnly): Promise<void> {
    await this.store.transaction(async (store) => {
      await store.lockTicker(ticker);
      await store.deleteRowsBefore(ticker, cutoff);
      const loads = await store.loadsBefore(ticker, cutoff);
      await store.deleteLoads(loads.map((load) => load.id));
      await store.insertLoads(
        loads
          .filter((load) => load.lastDate.dayNumber >= cutoff.dayNumber)
          .map((load) => copyLoad(load, cutoff, load.lastDate, true)),
      );
    });
  }
}

// A load with new dates; without `keepStats` its counts are zero.
function copyLoad(load: StoredDataLoad, first: DateOnly, last: DateOnly, keepStats: boolean): BacktestDataLoad {
  return {
    underlying: load.underlying,
    firstDate: first,
    lastDate: last,
    maxDaysToExpiry: load.maxDaysToExpiry,
    strikeBandPercent: load.strikeBandPercent,
    riskFreeRate: load.riskFreeRate,
    feed: load.feed,
    loadedAt: load.loadedAt,
    freshness: load.freshness,
    contractCount: keepStats ? load.contractCount : 0,
    optionBarCount: keepStats ? load.optionBarCount : 0,
    unknownCount: keepStats ? load.unknownCount : 0,
  };
}

// Cuts an other-rate load back to the dates this request did not solve. The whole row is not dropped: its first
// remaining piece keeps its counts.
function trimOtherRates(loads: readonly StoredDataLoad[], claimed: readonly Span[]): BacktestDataLoad[] {
  const pieces: BacktestDataLoad[] = [];
  for (const load of loads) {
    let keepStats = true;
    for (const remain of missingIntervals(load.firstDate, load.lastDate, claimed)) {
      pieces.push(copyLoad(load, remain.first, remain.last, keepStats));
      keepStats = false;
    }
  }
  return pieces;
}

// The rows that say a session with a close had no trade, so a later gap does not ask for it again.
function noTradeRows(
  underlying: string,
  key: ContractKey,
  range: Span,
  closeOn: ReadonlyMap<number, Decimal>,
  traded: ReadonlySet<number>,
  riskFreeRate: Decimal | null,
  feed: string,
): BacktestOptionBar[] {
  const rows: BacktestOptionBar[] = [];
  for (let day = range.first; day.dayNumber <= range.last.dayNumber; day = day.addDays(1)) {
    const underlyingClose = closeOn.get(day.dayNumber);
    if (underlyingClose === undefined || traded.has(day.dayNumber)) {
      continue;
    }
    rows.push({
      underlying,
      expiry: key.expiry,
      right: key.right,
      strike: key.strike,
      date: day,
      close: ZERO,
      volume: 0,
      tradeCount: 0,
      underlyingClose,
      riskFreeRate,
      impliedVolatility: null,
      delta: null,
      freshness: DataFreshness.simulated,
      feed,
      noTrade: true,
    });
  }
  return rows;
}

const ZERO = Decimal.parse("0");

// GroupBy (contract, date) and keep each group's last row, in the order each key first appeared. The keys are held a
// session at a time: one map of a few hundred thousand keys grows by rehashing every key it holds in one step, which
// held the event loop for 10 ms and more however the loop was sliced.
async function lastPerKey(bars: readonly BacktestOptionBar[], slice: LoopSlice): Promise<BacktestOptionBar[]> {
  const kept: BacktestOptionBar[] = [];
  const bySession = new Map<number, Map<string, number>>();
  for (const bar of bars) {
    let session = bySession.get(bar.date.dayNumber);
    if (session === undefined) {
      session = new Map<string, number>();
      bySession.set(bar.date.dayNumber, session);
    }
    const name = contractName(bar);
    const at = session.get(name);
    if (at === undefined) {
      session.set(name, kept.length);
      kept.push(bar);
    } else {
      kept[at] = bar;
    }
    if (slice.due()) {
      await slice.yield();
    }
  }
  return kept;
}

async function groupByContract(
  bars: readonly BacktestOptionBar[],
  slice: LoopSlice,
): Promise<{ key: ContractKey; bars: BacktestOptionBar[] }[]> {
  const groups = new Map<string, { key: ContractKey; bars: BacktestOptionBar[] }>();
  for (const bar of bars) {
    const name = contractName(bar);
    const group = groups.get(name);
    if (group === undefined) {
      groups.set(name, { key: { expiry: bar.expiry, right: bar.right, strike: bar.strike }, bars: [bar] });
    } else {
      group.bars.push(bar);
    }
    if (slice.due()) {
      await slice.yield();
    }
  }
  return [...groups.values()];
}

// The bars in `compareBars` order. They are grouped by session and each session's sorted on its own, which orders
// them as the one stable sort would, since a session is the sort's first key, in small sorts the loop can come back
// between.
async function sortBars(bars: readonly BacktestOptionBar[], slice: LoopSlice): Promise<BacktestOptionBar[]> {
  const bySession = new Map<number, BacktestOptionBar[]>();
  for (const bar of bars) {
    const session = bySession.get(bar.date.dayNumber);
    if (session === undefined) {
      bySession.set(bar.date.dayNumber, [bar]);
    } else {
      session.push(bar);
    }
    if (slice.due()) {
      await slice.yield();
    }
  }
  const ordered: BacktestOptionBar[] = [];
  for (const dayNumber of [...bySession.keys()].sort((a, b) => a - b)) {
    for (const bar of (bySession.get(dayNumber) ?? []).sort(compareBars)) {
      ordered.push(bar);
    }
    if (slice.due()) {
      await slice.yield();
    }
  }
  return ordered;
}

// How many bars `counted` is true of, giving the loop back while it reads them.
async function countWhere(
  bars: readonly BacktestOptionBar[],
  counted: (bar: BacktestOptionBar) => boolean,
  slice: LoopSlice,
): Promise<number> {
  let count = 0;
  for (const bar of bars) {
    if (counted(bar)) {
      count += 1;
    }
    if (slice.due()) {
      await slice.yield();
    }
  }
  return count;
}

// The least live of every row's freshness in `lists`, as `leastLive` of them all, without copying them into one array
// first, and giving the loop back while it reads them: for a few hundred thousand bars, copying them out and reading
// the copy in one step held the event loop for 25 to 42 ms.
async function leastLiveOf<T>(
  lists: readonly (readonly T[])[],
  freshnessOf: (row: T) => DataFreshness,
  slice: LoopSlice,
): Promise<DataFreshness> {
  let least: DataFreshness | null = null;
  for (const list of lists) {
    for (const row of list) {
      const freshness = freshnessOf(row);
      if (least === null || freshnessOrder[freshness] > freshnessOrder[least]) {
        least = freshness;
      }
      if (slice.due()) {
        await slice.yield();
      }
    }
  }
  return least ?? DataFreshness.simulated;
}

// (Date, Expiry, Right, Strike), with Put before Call as the .NET enum orders them.
function compareBars(a: BacktestOptionBar, b: BacktestOptionBar): number {
  return (
    a.date.dayNumber - b.date.dayNumber ||
    a.expiry.dayNumber - b.expiry.dayNumber ||
    rightOrder(a.right) - rightOrder(b.right) ||
    compareDecimal(a.strike, b.strike)
  );
}

function rightOrder(right: OptionRight): number {
  return right === "put" ? 0 : 1;
}

function compareDecimal(a: Decimal, b: Decimal): number {
  return a.lessThan(b) ? -1 : b.lessThan(a) ? 1 : 0;
}

function contractName(key: ContractKey): string {
  return `${key.expiry.toString()}|${key.right}|${key.strike.toString()}`;
}

function barKey(key: ContractKey, date: DateOnly): string {
  return `${contractName(key)}|${date.toString()}`;
}

function contractKeyOf(contract: OptionSymbol): ContractKey {
  return { expiry: contract.expiry, right: contract.right, strike: toDecimal(contract.strike) };
}

// Sessions in the span that have a close and no stored bar, as contiguous ranges.
function missingBarRanges(
  first: DateOnly,
  last: DateOnly,
  closeOn: ReadonlyMap<number, Decimal>,
  stored: ReadonlySet<string>,
  contract: ContractKey,
): Span[] {
  const ranges: Span[] = [];
  let start: DateOnly | null = null;
  let previous = first;
  for (let day = first; day.dayNumber <= last.dayNumber; day = day.addDays(1)) {
    const missing = closeOn.has(day.dayNumber) && !stored.has(barKey(contract, day));
    if (missing && start === null) {
      start = day;
    } else if (!missing && start !== null) {
      ranges.push({ first: start, last: previous });
      start = null;
    }
    previous = day;
  }
  if (start !== null) {
    ranges.push({ first: start, last: previous });
  }
  return ranges;
}

// The request plus every matching load that touches that block, walked out in both directions.
function coverageBlock(from: DateOnly, through: DateOnly, loads: readonly StoredDataLoad[]): Span {
  let first = from;
  let last = through;
  let changed = true;
  while (changed) {
    changed = false;
    for (const load of loads) {
      if (
        load.lastDate.dayNumber < first.addDays(-1).dayNumber ||
        load.firstDate.dayNumber > last.addDays(1).dayNumber
      ) {
        continue;
      }
      if (load.firstDate.dayNumber < first.dayNumber) {
        first = load.firstDate;
        changed = true;
      }
      if (load.lastDate.dayNumber > last.dayNumber) {
        last = load.lastDate;
        changed = true;
      }
    }
  }
  return { first, last };
}

// The dates in [from, through] that no covered range includes. Covered ranges are inclusive.
function missingIntervals(from: DateOnly, through: DateOnly, covered: readonly Span[]): Span[] {
  const merged = mergeSpans(
    covered
      .filter((range) => range.last.dayNumber >= from.dayNumber && range.first.dayNumber <= through.dayNumber)
      .map((range) => ({
        first: maxDate(range.first, from),
        last: minDate(range.last, through),
        contracts: 0,
        bars: 0,
        unknown: 0,
        freshness: DataFreshness.simulated,
      })),
  );
  const gaps: Span[] = [];
  let cursor = from;
  for (const range of merged) {
    if (cursor.dayNumber < range.first.dayNumber) {
      gaps.push({ first: cursor, last: range.first.addDays(-1) });
    }
    const next = range.last.addDays(1);
    if (next.dayNumber > cursor.dayNumber) {
      cursor = next;
    }
  }
  if (cursor.dayNumber <= through.dayNumber) {
    gaps.push({ first: cursor, last: through });
  }
  return gaps;
}

function mergeSpans(spans: readonly CoverageSpan[]): CoverageSpan[] {
  const ordered = [...spans].sort(
    (a, b) => a.first.dayNumber - b.first.dayNumber || a.last.dayNumber - b.last.dayNumber,
  );
  const merged: CoverageSpan[] = [];
  for (const span of ordered) {
    if (span.first.dayNumber > span.last.dayNumber) {
      continue;
    }
    const previous = merged.at(-1);
    if (previous === undefined || span.first.dayNumber > previous.last.addDays(1).dayNumber) {
      merged.push(span);
      continue;
    }
    merged[merged.length - 1] = {
      first: previous.first,
      last: maxDate(previous.last, span.last),
      contracts: previous.contracts + span.contracts,
      bars: previous.bars + span.bars,
      unknown: previous.unknown + span.unknown,
      freshness: leastLive([previous.freshness, span.freshness]),
    };
  }
  return merged;
}

// The first session from first to last whose close the strike is within the band of; null when there is none.
function firstInBand(
  closes: readonly Close[],
  strike: Decimal,
  first: DateOnly,
  last: DateOnly,
  band: Decimal,
): DateOnly | null {
  for (const { date, close } of closes) {
    if (date.dayNumber > last.dayNumber) {
      break;
    }
    if (date.dayNumber >= first.dayNumber && abs(strike.subtract(close)).lessThanOrEqual(close.multiply(band))) {
      return date;
    }
  }
  return null;
}

function check(from: DateOnly, to: DateOnly, maxDaysToExpiry: number, settings: BacktestDataSettings): void {
  if (from.dayNumber > to.dayNumber) {
    throw new Error("Validation: the first date is after the last. (Parameter 'from')");
  }
  if (!Number.isInteger(maxDaysToExpiry) || maxDaysToExpiry <= 0) {
    throw new RangeError("maxDaysToExpiry must be a non-negative and non-zero value. (Parameter 'maxDaysToExpiry')");
  }
  if (maxDaysToExpiry > maxDaysToExpiryLimit) {
    throw new RangeError(
      `maxDaysToExpiry must be less than or equal to '${String(maxDaysToExpiryLimit)}'. (Parameter 'maxDaysToExpiry')`,
    );
  }
  if (settings.feed.trim().length === 0 || settings.feed.length > 32) {
    throw new Error("Validation: the feed is empty or longer than 32 characters. (Parameter 'settings')");
  }
}

function checkFeed(feed: string): void {
  if (feed.trim().length === 0 || feed.length > 32) {
    throw new Error("Validation: the feed is empty or longer than 32 characters. (Parameter 'feed')");
  }
}

const freshnessOrder: Record<DataFreshness, number> = { Live: 0, Delayed: 1, Simulated: 2 };

// Live < Delayed < Simulated, so the greatest is the least live; none is simulated.
function leastLive(values: readonly DataFreshness[]): DataFreshness {
  let least: DataFreshness | null = null;
  for (const value of values) {
    if (least === null || freshnessOrder[value] > freshnessOrder[least]) {
      least = value;
    }
  }
  return least ?? DataFreshness.simulated;
}

function fromProvider(freshness: Freshness): DataFreshness {
  return freshness === Freshness.live
    ? DataFreshness.live
    : freshness === Freshness.delayed
      ? DataFreshness.delayed
      : DataFreshness.simulated;
}

function toProvider(freshness: DataFreshness): Freshness {
  return freshness === DataFreshness.live
    ? Freshness.live
    : freshness === DataFreshness.delayed
      ? Freshness.delayed
      : Freshness.simulated;
}

// A provider price as the decimal its JSON text names. The provider's numbers are cents or tenths of a cent, so
// the shortest round-trip text is the value the .NET provider's decimal held.
function toDecimal(value: number): Decimal {
  return Decimal.parse(String(value));
}

function abs(value: Decimal): Decimal {
  return value.isNegative() ? ZERO.subtract(value) : value;
}

// One bar per session, the last in the provider's order, as for option bars: a provider that repeats a session must
// not abort the load, and the close the bars are solved with must be the one stored (as in the .NET version). The
// sessions keep the order in which each first appears, as .NET's `GroupBy` keeps it.
function lastPerSession(bars: readonly DailyBar[]): DailyBar[] {
  const byDate = new Map<number, DailyBar>();
  for (const bar of bars) {
    byDate.set(bar.date.dayNumber, bar);
  }
  return [...byDate.values()];
}

function spanOf(load: BacktestDataLoad): Span {
  return { first: load.firstDate, last: load.lastDate };
}

function covers(outer: Span, inner: Span): boolean {
  return outer.first.dayNumber <= inner.first.dayNumber && outer.last.dayNumber >= inner.last.dayNumber;
}

// Whether any day from `first` to `last` is Monday to Friday (`dayOfWeek` 0 is Sunday, 6 Saturday).
function hasWeekday(first: DateOnly, last: DateOnly): boolean {
  for (let day = first; day.dayNumber <= last.dayNumber; day = day.addDays(1)) {
    if (day.dayOfWeek !== 0 && day.dayOfWeek !== 6) {
      return true;
    }
  }
  return false;
}

function within(date: DateOnly, first: DateOnly, last: DateOnly): boolean {
  return date.dayNumber >= first.dayNumber && date.dayNumber <= last.dayNumber;
}

function maxDate(a: DateOnly, b: DateOnly): DateOnly {
  return a.dayNumber > b.dayNumber ? a : b;
}

function minDate(a: DateOnly, b: DateOnly): DateOnly {
  return a.dayNumber < b.dayNumber ? a : b;
}

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
