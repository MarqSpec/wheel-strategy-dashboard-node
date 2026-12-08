import { type Ticker } from "../market-data/ticker.js";

// reference: REQUIREMENTS.md FR-4 (D-5);

/** Ordinal order of two tickers, the way .NET `string.CompareOrdinal` compares UTF-16 code units. */
export function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The order a scan reads the universe in, as the .NET version's `ScanOrder.Of`: A to Z by ticker, each ticker
 * once (the first one listed wins). With `resumeAt`, it begins at the first ticker not before it and wraps round,
 * so every ticker is still read once; a resume point past the last ticker begins at the top.
 */
export function scanOrder<T extends { readonly ticker: Ticker }>(universe: readonly T[], resumeAt: string | null): T[] {
  const seen = new Set<string>();
  const sorted = universe
    .filter((asset) => {
      if (seen.has(asset.ticker.value)) {
        return false;
      }
      seen.add(asset.ticker.value);
      return true;
    })
    .sort((left, right) => compareOrdinal(left.ticker.value, right.ticker.value));
  if (resumeAt === null) {
    return sorted;
  }
  const start = sorted.findIndex((asset) => compareOrdinal(asset.ticker.value, resumeAt) >= 0);
  return start <= 0 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
}

/**
 * Whether a run that began at `startTicker` (null: the top) and stopped before `nextTicker` (null: it went
 * through its whole list) reached `ticker`, listed or not. The .NET version's `ScanSlices.Read`.
 */
export function sliceRead(startTicker: string | null, nextTicker: string | null, ticker: string): boolean {
  if (nextTicker === null) {
    return true;
  }
  const start = startTicker ?? "";
  const fromStart = compareOrdinal(ticker, start) >= 0;
  const beforeNext = compareOrdinal(ticker, nextTicker) < 0;
  return compareOrdinal(start, nextTicker) <= 0 ? fromStart && beforeNext : fromStart || beforeNext;
}
