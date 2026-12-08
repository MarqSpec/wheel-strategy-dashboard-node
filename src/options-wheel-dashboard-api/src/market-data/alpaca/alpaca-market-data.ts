import { inspect } from "node:util";

import { appendAll } from "../../arrays.js";
import { DateOnly } from "../date-only.js";
import { OptionSymbol } from "../option-symbol.js";
import { Ticker } from "../ticker.js";
import {
  Freshness,
  MarketDataError,
  MarketDataErrorKind,
  Provenance,
  type CorporateActions,
  type DailyBar,
  type Dividend,
  type MarketDataProvider,
  type OptionBar,
  type OptionChainEntry,
  type OptionContract,
  type OptionableAsset,
  type Split,
  type StockQuote,
} from "../types.js";
import { type UtcClock } from "../synthetic/synthetic-market.js";
import { AlpacaCallError } from "./alpaca-errors.js";
import {
  AlpacaCircuitBreaker,
  alpacaGet,
  createCircuitBreaker,
  type AlpacaHttpDeps,
  type AlpacaLogger,
} from "./alpaca-http.js";
import { type AlpacaOptions } from "./alpaca-options.js";

/**
 * `IMarketDataProvider` over Alpaca, ported from the .NET version's `AlpacaMarketDataProvider`.
 * Market data is read from `Alpaca__DataBaseUrl`. `/v2/assets` and `/v2/options/contracts` are read from
 * `Alpaca__TradingBaseUrl` and from nowhere else. A failure on one host is not retried on the other. There is
 * no order method.
 */

const SOURCE_NAME = "alpaca";
const MAX_PAGES = 50;
const BAR_PAGE_SIZE = "10000";
const CHAIN_PAGE_SIZE = "1000";
const CONTRACT_PAGE_SIZE = "10000";
const CORPORATE_ACTION_PAGE_SIZE = "1000";
const DAILY = "1Day";
const PROCESS_DATE_LAG_DAYS = 61;

const NOOP_LOGGER: AlpacaLogger = { warn: () => undefined };

export class AlpacaMarketDataProvider implements MarketDataProvider {
  static readonly sourceName = SOURCE_NAME;

  private readonly breaker: AlpacaCircuitBreaker;

  constructor(
    private readonly options: AlpacaOptions,
    private readonly clock: UtcClock = { utcNow: () => new Date() },
    private readonly logger: AlpacaLogger = NOOP_LOGGER,
    private readonly http: AlpacaHttpDeps = {},
  ) {
    this.breaker = createCircuitBreaker(options, () => Date.now());
  }

  toJSON(): { source: string } {
    return { source: SOURCE_NAME };
  }

  [inspect.custom](): string {
    return `AlpacaMarketDataProvider { source: ${SOURCE_NAME} }`;
  }

  async getOptionableAssets(signal: AbortSignal): Promise<readonly OptionableAsset[]> {
    const body = await this.get(
      this.options.tradingBaseUrl,
      "/v2/assets",
      [
        ["status", "active"],
        ["asset_class", "us_equity"],
        ["attributes", "has_options"],
      ],
      "getOptionableAssets",
      signal,
    );
    const provenance = this.now(Freshness.live);
    return assets(body)
      .filter((asset) => asset.className === "us_equity")
      .flatMap((asset) => {
        const ticker = Ticker.tryParse(asset.symbol);
        return ticker === undefined ? [] : [{ ticker, name: asset.name, exchange: asset.exchange, provenance }];
      })
      .sort((left, right) => compareText(left.ticker.value, right.ticker.value));
  }

  async getLatestStockQuote(ticker: Ticker, signal: AbortSignal): Promise<StockQuote> {
    let body: unknown;
    try {
      body = await this.get(
        this.options.dataBaseUrl,
        `/v2/stocks/${encodeURIComponent(ticker.value)}/snapshot`,
        [["feed", this.options.stockFeed]],
        "getLatestStockQuote",
        signal,
      );
    } catch (error) {
      if (error instanceof AlpacaCallError && error.status === 404) {
        return {
          ticker,
          bid: null,
          ask: null,
          last: null,
          lastTradeAt: null,
          provenance: this.now(this.stockFreshness()),
        };
      }
      throw error;
    }
    const snapshot = record(body);
    const quote = quoteOf(snapshot["latestQuote"]);
    const trade = tradeOf(snapshot["latestTrade"]);
    const asOf = quote?.timestamp ?? trade?.timestamp ?? this.clock.utcNow();
    return {
      ticker,
      bid: quote === undefined ? null : positive(quote.bid),
      ask: quote === undefined ? null : positive(quote.ask),
      last: trade === undefined ? null : trade.price,
      lastTradeAt: trade === undefined ? null : trade.timestamp,
      provenance: new Provenance(SOURCE_NAME, this.stockFreshness(), asOf),
    };
  }

  async getDailyBars(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly DailyBar[]> {
    requireRange(firstDate, lastDate);
    const bars = await this.pages(
      "getDailyBars",
      async (page) => {
        const body = await this.get(
          this.options.dataBaseUrl,
          `/v2/stocks/${encodeURIComponent(ticker.value)}/bars`,
          [
            ["timeframe", DAILY],
            ["start", firstDate.toString()],
            ["end", lastDate.toString()],
            ["adjustment", "raw"],
            ["feed", this.barFeed()],
            ["limit", BAR_PAGE_SIZE],
            ["page_token", page],
          ],
          "getDailyBars",
          signal,
        );
        const payload = record(body);
        return { items: arrayOf(payload["bars"]).map(bar), token: text(payload["next_page_token"]) };
      },
      signal,
    );
    return bars
      .map((bar) => ({
        ticker,
        date: sessionDate(bar.timestamp),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        provenance: this.sessionProvenance(sessionDate(bar.timestamp), this.stockFreshness()),
      }))
      .sort((left, right) => left.date.dayNumber - right.date.dayNumber);
  }

  async getOptionChain(
    underlying: Ticker,
    expiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionChainEntry[]> {
    const snapshots = await this.pages(
      "getOptionChain",
      async (page) => {
        const body = await this.get(
          this.options.dataBaseUrl,
          `/v1beta1/options/snapshots/${encodeURIComponent(underlying.value)}`,
          [
            ["feed", this.options.optionFeed],
            ["expiration_date", expiry.toString()],
            ["limit", CHAIN_PAGE_SIZE],
            ["page_token", page],
          ],
          "getOptionChain",
          signal,
        );
        const payload = record(body);
        return { items: snapshotEntries(payload["snapshots"]), token: text(payload["next_page_token"]) };
      },
      signal,
    );
    const contracts = await this.pages(
      "getOptionChain",
      async (page) => {
        const body = await this.get(
          this.options.tradingBaseUrl,
          "/v2/options/contracts",
          [
            ["underlying_symbols", underlying.value],
            ["expiration_date", expiry.toString()],
            ["limit", CONTRACT_PAGE_SIZE],
            ["page_token", page],
          ],
          "getOptionChain",
          signal,
        );
        const payload = record(body);
        return { items: arrayOf(payload["option_contracts"]).map(contract), token: text(payload["next_page_token"]) };
      },
      signal,
    );
    const snapshotBySymbol = firstBy(snapshots, (entry) => entry.symbol);
    const contractBySymbol = firstBy(contracts, (entry) => entry.symbol);
    const symbols = [...snapshotBySymbol.keys()];
    for (const symbol of contractBySymbol.keys()) {
      if (!snapshotBySymbol.has(symbol)) {
        symbols.push(symbol);
      }
    }
    return symbols
      .flatMap((symbol) => {
        const parsed = tryParseOption(symbol);
        if (parsed === undefined || parsed.expiry.dayNumber !== expiry.dayNumber) {
          return [];
        }
        return [this.entry(parsed, underlying, snapshotBySymbol.get(symbol), contractBySymbol.get(symbol))];
      })
      .sort((left, right) => left.strike - right.strike || compareText(left.right, right.right));
  }

  async getOptionContracts(
    underlying: Ticker,
    firstExpiry: DateOnly,
    lastExpiry: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionContract[]> {
    requireRange(firstExpiry, lastExpiry);
    const listed: OptionContractRow[] = [];
    for (const status of ["active", "inactive"]) {
      const page = await this.pages(
        "getOptionContracts",
        async (token) => {
          const body = await this.get(
            this.options.tradingBaseUrl,
            "/v2/options/contracts",
            [
              ["underlying_symbols", underlying.value],
              ["expiration_date_gte", firstExpiry.toString()],
              ["expiration_date_lte", lastExpiry.toString()],
              ["status", status],
              ["limit", CONTRACT_PAGE_SIZE],
              ["page_token", token],
            ],
            "getOptionContracts",
            signal,
          );
          const payload = record(body);
          return { items: arrayOf(payload["option_contracts"]).map(contract), token: text(payload["next_page_token"]) };
        },
        signal,
      );
      appendAll(listed, page);
    }
    const provenance = this.now(this.optionFreshness());
    const seen = new Set<string>();
    return listed
      .filter((item) => {
        if (seen.has(item.symbol)) {
          return false;
        }
        seen.add(item.symbol);
        return true;
      })
      .flatMap((item) => {
        const parsed = tryParseOption(item.symbol);
        if (
          parsed === undefined ||
          parsed.root !== underlying.value ||
          parsed.expiry.dayNumber < firstExpiry.dayNumber ||
          parsed.expiry.dayNumber > lastExpiry.dayNumber
        ) {
          return [];
        }
        return [
          {
            symbol: parsed,
            underlying,
            expiry: parsed.expiry,
            right: parsed.right,
            strike: parsed.strike,
            provenance,
          },
        ];
      })
      .sort(
        (left, right) =>
          left.expiry.dayNumber - right.expiry.dayNumber ||
          left.strike - right.strike ||
          compareText(left.right, right.right),
      );
  }

  async getOptionBars(
    contract: OptionSymbol,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<readonly OptionBar[]> {
    requireRange(firstDate, lastDate);
    const bars = await this.pages(
      "getOptionBars",
      async (page) => {
        const body = await this.get(
          this.options.dataBaseUrl,
          "/v1beta1/options/bars",
          [
            ["symbols", contract.value],
            ["timeframe", DAILY],
            ["start", firstDate.toString()],
            ["end", lastDate.toString()],
            ["limit", BAR_PAGE_SIZE],
            ["page_token", page],
          ],
          "getOptionBars",
          signal,
        );
        const payload = record(body);
        const bySymbol = record(payload["bars"] ?? {});
        return { items: arrayOf(bySymbol[contract.value]).map(bar), token: text(payload["next_page_token"]) };
      },
      signal,
    );
    return bars
      .map((item) => ({
        symbol: contract,
        date: sessionDate(item.timestamp),
        open: item.open,
        high: item.high,
        low: item.low,
        close: item.close,
        volume: item.volume,
        tradeCount: item.tradeCount,
        provenance: this.sessionProvenance(sessionDate(item.timestamp), this.optionFreshness()),
      }))
      .sort((left, right) => left.date.dayNumber - right.date.dayNumber);
  }

  async getCorporateActions(
    ticker: Ticker,
    firstDate: DateOnly,
    lastDate: DateOnly,
    signal: AbortSignal,
  ): Promise<CorporateActions> {
    requireRange(firstDate, lastDate);
    const pages = await this.pages(
      "getCorporateActions",
      async (page) => {
        const body = await this.get(
          this.options.dataBaseUrl,
          "/v1/corporate-actions",
          [
            ["symbols", ticker.value],
            ["types", "cash_dividend,forward_split,reverse_split"],
            ["start", firstDate.toString()],
            ["end", lastDate.addDays(PROCESS_DATE_LAG_DAYS).toString()],
            ["limit", CORPORATE_ACTION_PAGE_SIZE],
            ["page_token", page],
          ],
          "getCorporateActions",
          signal,
        );
        const payload = record(body);
        const actions =
          payload["corporate_actions"] === undefined || payload["corporate_actions"] === null
            ? []
            : [record(payload["corporate_actions"])];
        return { items: actions, token: text(payload["next_page_token"]) };
      },
      signal,
    );
    const provenance = this.now(Freshness.delayed);
    const inRange = (day: DateOnly): boolean =>
      day.dayNumber >= firstDate.dayNumber && day.dayNumber <= lastDate.dayNumber;
    const dividends: Dividend[] = pages
      .flatMap((page) => arrayOf(page["cash_dividends"]).map(dividend))
      .filter((item) => inRange(item.exDate))
      .map((item) => ({ ...item, ticker, provenance }))
      .sort((left, right) => left.exDate.dayNumber - right.exDate.dayNumber);
    const splits: Split[] = pages
      .flatMap((page) => [...arrayOf(page["forward_splits"]), ...arrayOf(page["reverse_splits"])].map(split))
      .filter((item) => inRange(item.exDate))
      .map((item) => ({ ...item, ticker, provenance }))
      .sort((left, right) => left.exDate.dayNumber - right.exDate.dayNumber);
    return { dividends, splits };
  }

  private entry(
    symbol: OptionSymbol,
    underlying: Ticker,
    snapshot: SnapshotRow | undefined,
    contract: OptionContractRow | undefined,
  ): OptionChainEntry {
    const quote = snapshot?.quote;
    const trade = snapshot?.trade;
    const dailyBar = snapshot?.dailyBar;
    const asOf = quote?.timestamp ?? latest([trade?.timestamp, dailyBar?.timestamp]) ?? this.clock.utcNow();
    const openInterest = contract?.openInterest;
    return {
      symbol,
      underlying,
      expiry: symbol.expiry,
      right: symbol.right,
      strike: symbol.strike,
      bid: quote === undefined ? null : positive(quote.bid),
      ask: quote === undefined ? null : positive(quote.ask),
      last: trade === undefined ? null : trade.price,
      lastTradeAt: trade === undefined ? null : trade.timestamp,
      volume: dailyBar === undefined ? null : dailyBar.volume,
      openInterest: openInterest ?? null,
      openInterestDate: openInterest === undefined ? null : (contract?.openInterestDate ?? null),
      impliedVolatility: snapshot?.impliedVolatility ?? null,
      delta: snapshot?.delta ?? null,
      provenance: new Provenance(SOURCE_NAME, this.optionFreshness(), asOf),
    };
  }

  private async pages<T>(
    operation: string,
    fetchPage: (token: string | undefined) => Promise<{ items: T[]; token: string | undefined }>,
    signal: AbortSignal,
  ): Promise<T[]> {
    const all: T[] = [];
    let token: string | undefined;
    for (let count = 0; count < MAX_PAGES; count += 1) {
      throwIfCancelled(signal);
      const page = await fetchPage(token);
      appendAll(all, page.items);
      if (page.token === undefined) {
        return all;
      }
      token = page.token;
    }
    this.logger.warn(`Alpaca ${operation} failed: InvalidResponse`);
    throw new MarketDataError(
      MarketDataErrorKind.invalidResponse,
      `InvalidResponse: Alpaca returned more than ${String(MAX_PAGES)} pages; narrow the request.`,
    );
  }

  private get(
    base: URL,
    path: string,
    query: readonly (readonly [string, string | undefined])[],
    operation: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    return alpacaGet(
      this.options,
      base,
      path,
      query,
      operation,
      signal,
      () => this.clock.utcNow(),
      this.logger,
      this.breaker,
      this.http,
    );
  }

  private stockFreshness(): Freshness {
    return this.options.stockFeed === "delayed_sip" ? Freshness.delayed : Freshness.live;
  }

  private optionFreshness(): Freshness {
    return this.options.optionFeed === "opra" ? Freshness.live : Freshness.delayed;
  }

  private barFeed(): string {
    return this.options.stockFeed === "delayed_sip" ? "sip" : this.options.stockFeed;
  }

  private now(freshness: Freshness): Provenance {
    return new Provenance(SOURCE_NAME, freshness, this.clock.utcNow());
  }

  private sessionProvenance(day: DateOnly, freshness: Freshness): Provenance {
    const close = Date.parse(`${day.toString()}T21:00:00Z`);
    const now = this.clock.utcNow();
    return new Provenance(SOURCE_NAME, freshness, close < now.getTime() ? new Date(close) : now);
  }
}

interface BarRow {
  readonly timestamp: Date;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly tradeCount: number;
}

interface QuoteRow {
  readonly timestamp: Date;
  readonly bid: number;
  readonly ask: number;
}

interface TradeRow {
  readonly timestamp: Date;
  readonly price: number;
}

interface SnapshotRow {
  readonly symbol: string;
  readonly quote: QuoteRow | undefined;
  readonly trade: TradeRow | undefined;
  readonly dailyBar: BarRow | undefined;
  readonly impliedVolatility: number | null;
  readonly delta: number | null;
}

interface OptionContractRow {
  readonly symbol: string;
  readonly openInterest: number | undefined;
  readonly openInterestDate: DateOnly | undefined;
}

interface AssetRow {
  readonly symbol: string;
  readonly name: string;
  readonly exchange: string;
  readonly className: string;
}

function assets(body: unknown): AssetRow[] {
  return arrayOf(body).map((item) => {
    const asset = record(item);
    return {
      symbol: requiredText(asset["symbol"]),
      name: text(asset["name"]) ?? "",
      exchange: text(asset["exchange"]) ?? "",
      className: text(asset["class"]) ?? "",
    };
  });
}

function snapshotEntries(body: unknown): SnapshotRow[] {
  const snapshots = record(body ?? {});
  return Object.entries(snapshots).map(([symbol, value]) => {
    const snapshot = record(value);
    const greeks = snapshot["greeks"] === undefined ? undefined : record(snapshot["greeks"]);
    const trade = tradeOf(snapshot["latestTrade"]);
    return {
      symbol,
      quote: quoteOf(snapshot["latestQuote"]),
      trade: trade?.price === undefined ? undefined : trade,
      dailyBar: snapshot["dailyBar"] === undefined ? undefined : bar(snapshot["dailyBar"]),
      impliedVolatility: nullableDecimal(snapshot["impliedVolatility"]),
      delta: greeks === undefined ? null : nullableDecimal(greeks["delta"]),
    };
  });
}

function quoteOf(value: unknown): QuoteRow | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const quote = record(value);
  const timestamp = instant(quote["t"]);
  if (timestamp === undefined) {
    return undefined;
  }
  return { timestamp, bid: decimal(quote["bp"]) ?? 0, ask: decimal(quote["ap"]) ?? 0 };
}

function tradeOf(value: unknown): TradeRow | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trade = record(value);
  const timestamp = instant(trade["t"]);
  const price = decimal(trade["p"]);
  if (timestamp === undefined || price === undefined || price <= 0) {
    return undefined;
  }
  return { timestamp, price };
}

function bar(value: unknown): BarRow {
  const item = record(value);
  const timestamp = instant(item["t"]);
  const open = decimal(item["o"]);
  const high = decimal(item["h"]);
  const low = decimal(item["l"]);
  const close = decimal(item["c"]);
  if (timestamp === undefined || open === undefined || high === undefined || low === undefined || close === undefined) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  return {
    timestamp,
    open,
    high,
    low,
    close,
    volume: decimal(item["v"]) ?? 0,
    tradeCount: decimal(item["n"]) ?? 0,
  };
}

function contract(value: unknown): OptionContractRow {
  const item = record(value);
  return {
    symbol: requiredText(item["symbol"]),
    openInterest:
      item["open_interest"] === undefined || item["open_interest"] === null
        ? undefined
        : decimal(item["open_interest"]),
    openInterestDate:
      item["open_interest_date"] === undefined || item["open_interest_date"] === null
        ? undefined
        : dateOnly(item["open_interest_date"]),
  };
}

function dividend(value: unknown): Omit<Dividend, "ticker" | "provenance"> {
  const item = record(value);
  const cash = decimal(item["rate"]);
  if (cash === undefined) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  return {
    exDate: dateOnly(item["ex_date"]),
    payableDate:
      item["payable_date"] === undefined || item["payable_date"] === null ? null : dateOnly(item["payable_date"]),
    cashPerShare: cash,
    special: item["special"] === true,
  };
}

function split(value: unknown): Omit<Split, "ticker" | "provenance"> {
  const item = record(value);
  const oldRate = decimal(item["old_rate"]);
  const newRate = decimal(item["new_rate"]);
  if (oldRate === undefined || newRate === undefined) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  return { exDate: dateOnly(item["ex_date"]), oldRate, newRate };
}

function positive(value: number): number | null {
  return value > 0 ? value : null;
}

function sessionDate(timestamp: Date): DateOnly {
  return DateOnly.of(timestamp.getUTCFullYear(), timestamp.getUTCMonth() + 1, timestamp.getUTCDate());
}

function latest(times: (Date | undefined)[]): Date | undefined {
  let best: Date | undefined;
  for (const time of times) {
    if (time !== undefined && (best === undefined || time.getTime() > best.getTime())) {
      best = time;
    }
  }
  return best;
}

function firstBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    if (!map.has(id)) {
      map.set(id, item);
    }
  }
  return map;
}

function tryParseOption(symbol: string): OptionSymbol | undefined {
  try {
    return OptionSymbol.parse(symbol);
  } catch (error) {
    if (error instanceof Error) {
      return undefined;
    }
    throw error;
  }
}

function requireRange(firstDate: DateOnly, lastDate: DateOnly): void {
  if (firstDate.dayNumber > lastDate.dayNumber) {
    throw new RangeError("Validation: the first date is after the last. Parameter name: firstDate.");
  }
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("The operation was canceled.", "AbortError");
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new AlpacaCallError(MarketDataErrorKind.invalidResponse, "InvalidResponse: Alpaca's answer could not be read.");
}

function arrayOf(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  throw new AlpacaCallError(MarketDataErrorKind.invalidResponse, "InvalidResponse: Alpaca's answer could not be read.");
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredText(value: unknown): string {
  const parsed = text(value);
  if (parsed === undefined) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  return parsed;
}

function decimal(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

function nullableDecimal(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  const parsed = decimal(value);
  if (parsed === undefined) {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  return parsed;
}

function dateOnly(value: unknown): DateOnly {
  if (typeof value !== "string") {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
  try {
    return DateOnly.parse(value);
  } catch {
    throw new AlpacaCallError(
      MarketDataErrorKind.invalidResponse,
      "InvalidResponse: Alpaca's answer could not be read.",
    );
  }
}

/** Keeps the first three fractional digits. The rest of an Alpaca timestamp is cut off, not rounded. */
function instant(value: unknown): Date | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?((?:Z|[+-]\d{2}:\d{2}))$/.exec(value);
  if (match?.[1] === undefined || match[3] === undefined) {
    return undefined;
  }
  const fraction = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const date = new Date(`${match[1]}.${fraction}${match[3]}`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
