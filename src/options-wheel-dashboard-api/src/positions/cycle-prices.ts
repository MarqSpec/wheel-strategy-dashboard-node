import { Ticker } from "../market-data/ticker.js";
import { MarketDataError, type MarketDataProvider, OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { type OpenOption } from "../rules/rule-set.js";
import { mid } from "../rules/wheel-math.js";
import { type CyclePricesJson, type PricePointJson, emptyPrices } from "./cycle-view.js";
import { type DateOnly } from "../market-data/date-only.js";
import { utcInstant } from "../utc-instant.js";

// reference: REQUIREMENTS.md NFR-3; ARCHITECTURE.md *Market data*

export interface CyclePriceRequest {
  readonly underlying: string;
  readonly openedOn: DateOnly;
  readonly openOption: OpenOption | null;
  readonly needsEntry: boolean;
}

/**
 * Reads cutoff prices: the underlying's quote, the open option's chain and, with no linked scan, the entry bar, all
 * at once, before the caller's `signal` (the request's deadline) fires. A provider failure for one of them, or that
 * read not back by the deadline, leaves that price null and the cycle is still shown; anything else is a bug and is
 * thrown. A read is not started once the deadline has passed.
 */
export async function readCyclePrices(
  market: MarketDataProvider,
  request: CyclePriceRequest,
  signal: AbortSignal,
): Promise<CyclePricesJson> {
  const ticker = Ticker.tryParse(request.underlying);
  if (ticker === undefined) {
    return emptyPrices;
  }
  const open = request.openOption;
  const [underlying, optionBuyBack, entry] = await Promise.all([
    readPrice(signal, async () => {
      const quote = await market.getLatestStockQuote(ticker, signal);
      const value = quote.last ?? mid(quote.bid, quote.ask);
      return value === null ? null : point(value, quote.provenance.freshness, quote.provenance.asOf);
    }),
    open === null
      ? Promise.resolve(null)
      : readPrice(signal, async () => {
          const chain = await market.getOptionChain(ticker, open.expiry, signal);
          const right = open.right === OptionRight.put ? OptionRight.put : OptionRight.call;
          const found = chain.find(
            (item) => item.right === right && Decimal.from(item.strike).equals(Decimal.from(open.strike)),
          );
          if (found === undefined) {
            return null;
          }
          const value = found.ask ?? found.last;
          return value === null ? null : point(value, found.provenance.freshness, found.provenance.asOf);
        }),
    !request.needsEntry
      ? Promise.resolve(null)
      : readPrice(signal, async () => {
          const bars = await market.getDailyBars(ticker, request.openedOn, request.openedOn, signal);
          const bar = bars[0];
          return bar === undefined ? null : point(bar.close, bar.provenance.freshness, bar.provenance.asOf);
        }),
  ]);
  return { underlying, optionBuyBack, entry };
}

function point(value: number, freshness: string, asOf: Date): PricePointJson {
  return { value, freshness: freshness.toLowerCase(), asOf: utcInstant(asOf) };
}

async function readPrice(
  signal: AbortSignal,
  read: () => Promise<PricePointJson | null>,
): Promise<PricePointJson | null> {
  if (signal.aborted) {
    return null;
  }
  // The deadline wins even over a provider that does not watch `signal`: the late read is left to settle unseen.
  const pending = read();
  let stop = (): void => undefined;
  const cutOff = new Promise<null>((resolve) => {
    stop = () => {
      resolve(null);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([pending, cutOff]);
  } catch (error) {
    if (error instanceof MarketDataError) {
      return null;
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    pending.catch(() => undefined);
  }
}
