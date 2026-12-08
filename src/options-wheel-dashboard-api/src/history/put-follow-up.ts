import { type DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, type Cutoffs, cutoffKindOrder, OpenOption } from "../rules/rule-set.js";

// reference: REQUIREMENTS.md FR-12;
// Ported from wheel `PutFollowUp`.

/** How live a followed put's path was. Least live last, as `DataFreshness` orders it. */
export const PathFreshness = {
  live: "live",
  delayed: "delayed",
  simulated: "simulated",
} as const;

export type PathFreshness = (typeof PathFreshness)[keyof typeof PathFreshness];

export const pathFreshnessOrder: readonly PathFreshness[] = [
  PathFreshness.live,
  PathFreshness.delayed,
  PathFreshness.simulated,
];

/** One trading day of a followed put: the underlying's close and the put's own close (null when it did not trade). */
export interface PathDay {
  readonly date: DateOnly;
  readonly close: number;
  readonly optionClose: number | null;
}

/** A put a scan showed, as the first scan of all showed it, with its path after. */
export interface FollowedPut {
  readonly underlying: string;
  readonly strike: number;
  readonly expiry: DateOnly;
  /** The New York date of the first scan that showed it. */
  readonly enteredOn: DateOnly;
  /** The vendor's delta then (negative); null when none was known. */
  readonly deltaAtEntry: number | null;
  /** The premium it was priced at then: its max profit. */
  readonly premiumPerShare: number;
  /** The cutoffs of the rule set that scan chose it under. */
  readonly cutoffs: Cutoffs;
  /** Its path, oldest first; empty when none was read. */
  readonly days: readonly PathDay[];
  readonly freshness: PathFreshness;
}

/** How a followed put ended, had it been held as the scan showed it. */
export const PutOutcome = {
  unknown: "unknown",
  expiredWorthless: "expiredWorthless",
  assigned: "assigned",
  cutoffFirst: "cutoffFirst",
} as const;

export type PutOutcome = (typeof PutOutcome)[keyof typeof PutOutcome];

/** When one cutoff first fired, and the underlying's change over the following trading days (null past the path). */
export interface CutoffFiring {
  readonly kind: CutoffKind;
  readonly firedOn: DateOnly;
  readonly priceChangeAfter: number | null;
}

/**
 * A followed put's end and every cutoff that fired on the way. `measured` is every cutoff that fired and, when the
 * path reaches expiry, every one the rule set uses whose level had a price on some day; a path that ends before
 * expiry is measured on none, so counting only what fired cannot push a hit rate toward 100%.
 */
export interface PutFollowUpResult {
  readonly heldToExpiry: PutOutcome;
  readonly outcome: PutOutcome;
  readonly firstCutoff: CutoffKind | null;
  readonly firings: readonly CutoffFiring[];
  readonly measured: readonly CutoffKind[];
}

/** How far before expiry the last close may be and still stand for the close at expiry (a holiday). */
export const EXPIRY_CLOSE_DAYS = 4;

// Roll at N DTE fires on a known date for every put held that long, so it is not a price cutoff that can come first.
const priceCutoffs: readonly CutoffKind[] = [CutoffKind.profitTake, CutoffKind.strikeTested, CutoffKind.stopLoss];

/**
 * Follows one scanned put from the day after it was first shown to the day before its expiry under its rule set's
 * cutoffs, on daily closes: the underlying's close for strike tested, the put's own close as its buy-back price for
 * the profit-take and the stop. Assignment is read from the last close on or before expiry: below the strike is
 * assigned. It says what the path did, never what to do.
 */
export function followPut(put: FollowedPut, followingDays: number): PutFollowUpResult {
  if (!Number.isInteger(followingDays) || followingDays <= 0) {
    throw new RangeError("followingDays must be a positive integer. (Parameter 'followingDays')");
  }
  const option = new OpenOption(OptionRight.put, put.strike, put.expiry, 1, put.premiumPerShare);
  const days = [...put.days].sort((left, right) => left.date.dayNumber - right.date.dayNumber);
  const fired = new Map<CutoffKind, number>();
  const known = new Set<CutoffKind>();
  days.forEach((day, index) => {
    if (day.date.dayNumber <= put.enteredOn.dayNumber || day.date.dayNumber >= put.expiry.dayNumber) {
      return;
    }
    const status = put.cutoffs.evaluate(option, day.date, day.close, day.optionClose);
    for (const level of status.levels) {
      // A cutoff the rule set does not use has no level; one whose price is unknown that day has no hit.
      if (level.level !== null && level.hit !== null) {
        known.add(level.kind);
      }
      if (level.hit === true && !fired.has(level.kind)) {
        fired.set(level.kind, index);
      }
    }
  });

  const firings: CutoffFiring[] = cutoffKindOrder
    .filter((kind) => fired.has(kind))
    .map((kind) => {
      const index = fired.get(kind) ?? 0;
      return {
        kind,
        firedOn: days[index]?.date ?? put.expiry,
        priceChangeAfter: changeAfter(days, index, followingDays),
      };
    });

  const earliestClose = put.expiry.dayNumber - EXPIRY_CLOSE_DAYS;
  const expiryClose = days.findLast(
    (day) => day.date.dayNumber <= put.expiry.dayNumber && day.date.dayNumber >= earliestClose,
  );
  const held =
    expiryClose === undefined
      ? PutOutcome.unknown
      : expiryClose.close < put.strike
        ? PutOutcome.assigned
        : PutOutcome.expiredWorthless;

  const first = firings
    .filter((firing) => priceCutoffs.includes(firing.kind))
    .sort(
      (left, right) =>
        left.firedOn.dayNumber - right.firedOn.dayNumber ||
        cutoffKindOrder.indexOf(left.kind) - cutoffKindOrder.indexOf(right.kind),
    )[0];

  // Only a path that reaches expiry is measured: one that stops early could still have fired after it.
  const measured =
    held === PutOutcome.unknown ? [] : cutoffKindOrder.filter((kind) => fired.has(kind) || known.has(kind));

  return first === undefined
    ? { heldToExpiry: held, outcome: held, firstCutoff: null, firings, measured }
    : { heldToExpiry: held, outcome: PutOutcome.cutoffFirst, firstCutoff: first.kind, firings, measured };
}

// The underlying's change from the close at `index` to the close `followingDays` trading days later, as a fraction,
// in decimal arithmetic so it matches the wheel's figure.
function changeAfter(days: readonly PathDay[], index: number, followingDays: number): number | null {
  const from = days[index];
  const later = days[index + followingDays];
  if (from === undefined || later === undefined || from.close <= 0) {
    return null;
  }
  return Decimal.from(later.close).divide(Decimal.from(from.close)).subtract(Decimal.from(1)).toNumber();
}
