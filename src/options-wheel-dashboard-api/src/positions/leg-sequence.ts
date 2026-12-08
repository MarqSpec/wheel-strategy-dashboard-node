import { CycleLeg } from "../ledger/cycle-leg.js";
import { CycleSummary } from "../ledger/cycle-summary.js";
import { isLegKind, LegKind } from "../ledger/leg-kind.js";
import { type DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { OpenOption } from "../rules/rule-set.js";
import { sharesPerContract } from "../rules/wheel-math.js";
import { LegInput } from "./leg-input.js";
import { marketDate } from "./market-date.js";
import { PositionsException } from "./positions-exception.js";

const shares = Decimal.from(sharesPerContract);

/** A leg with every term it settles filled in from the option it settles. */
export class ResolvedLeg {
  readonly kind: LegKind;
  readonly right: OptionRight;
  readonly strike: Decimal;
  readonly expiry: DateOnly;
  readonly contracts: number;
  readonly premiumPerShare: Decimal;
  readonly buyBackPerShare: Decimal;
  readonly fees: Decimal;
  readonly filledAt: Date;
  readonly replacesIndex: number | null;
  readonly net: Decimal;

  constructor(
    kind: LegKind,
    right: OptionRight,
    strike: Decimal,
    expiry: DateOnly,
    contracts: number,
    premiumPerShare: Decimal,
    buyBackPerShare: Decimal,
    fees: Decimal,
    filledAt: Date,
    replacesIndex: number | null,
    net: Decimal,
  ) {
    this.kind = kind;
    this.right = right;
    this.strike = strike;
    this.expiry = expiry;
    this.contracts = contracts;
    this.premiumPerShare = premiumPerShare;
    this.buyBackPerShare = buyBackPerShare;
    this.fees = fees;
    this.filledAt = filledAt;
    this.replacesIndex = replacesIndex;
    this.net = net;
  }
}

/** Legs that make a legal Wheel cycle, resolved, with the cycle's summary. */
export class ResolvedSequence {
  readonly legs: readonly ResolvedLeg[];
  readonly summary: CycleSummary;

  constructor(legs: readonly ResolvedLeg[], summary: CycleSummary) {
    this.legs = legs;
    this.summary = summary;
  }
}

/**
 * Resolves `legs`, in the order they happened. `focus` is the leg being entered; omit it when no
 * leg is being entered, as when one is voided. A refusal on the focus names that leg's field. A
 * later leg it would make illegal is named under `legs`. Pure: no database and no route.
 */
export function resolveLegSequence(legs: readonly LegInput[] | null, focus?: number): ResolvedSequence {
  if (legs === null) {
    throw new TypeError("Value cannot be null. (Parameter 'legs')");
  }
  // JSON -0 is int 0. A fractional or non-finite focus is the same conversion failure System.Text.Json
  // reports for System.Int32, named on the field, rather than a TypeError from indexing with NaN.
  let entered = focus;
  if (focus !== undefined) {
    if (!Number.isInteger(focus)) {
      throw PositionsException.validation(
        "focus",
        "The JSON value could not be converted to System.Int32. Path: $.focus",
      );
    }
    entered = Object.is(focus, -0) ? 0 : focus;
    if (entered < 0) {
      throw new RangeError(
        `focus ('${String(entered)}') must be a non-negative value. (Parameter 'focus')\nActual value was ${String(entered)}.`,
      );
    }
    const limit = Math.max(legs.length, 1);
    if (entered >= limit) {
      throw new RangeError(
        `focus ('${String(entered)}') must be less than '${String(limit)}'. (Parameter 'focus')\nActual value was ${String(entered)}.`,
      );
    }
  }
  if (legs.length === 0) {
    throw new RangeError("A cycle needs at least one leg. (Parameter 'legs')");
  }

  if (entered !== undefined) {
    const fieldErrors = check(legs[entered] as LegInput);
    if (Object.keys(fieldErrors).length > 0) {
      throw PositionsException.validation(fieldErrors);
    }
  }

  const cycleLegs: CycleLeg[] = [];
  const resolved: ResolvedLeg[] = [];
  let open: OpenOption | null = null;
  let openedBy: number | null = null;
  let summary: CycleSummary | null = null;
  let sharesHeld = 0;
  for (let index = 0; index < legs.length; index += 1) {
    const input = legs[index] as LegInput;
    if (index !== entered && Object.keys(check(input)).length > 0) {
      throw PositionsException.validation(
        "legs",
        `Leg ${String(index + 1)} (${legKindLabel(input.kind)}) has a term that is missing or wrong.`,
      );
    }

    cycleLegs.push(toCycleLeg(input));
    const result = CycleSummary.tryOf(cycleLegs);
    if (!result.ok) {
      const sentence = result.error;
      throw index === entered
        ? PositionsException.validation("kind", sentence)
        : PositionsException.validation("legs", `Leg ${String(index + 1)} (${legKindLabel(input.kind)}): ${sentence}`);
    }

    resolved.push(resolveLeg(input, open, openedBy, sharesHeld));
    summary = result.summary;
    if (summary.openOption !== null && !sameOpen(summary.openOption, open)) {
      openedBy = index;
    }
    open = summary.openOption;
    sharesHeld = summary.sharesHeld;
  }

  return new ResolvedSequence(resolved, summary as CycleSummary);
}

/** How the kind reads in a sentence. */
export function legKindLabel(kind: string): string {
  switch (kind) {
    case LegKind.sellCashSecuredPut:
      return "cash-secured put";
    case LegKind.sellCoveredCall:
      return "covered call";
    case LegKind.buyToClose:
      return "buy to close";
    case LegKind.roll:
      return "roll";
    case LegKind.expire:
      return "expiry";
    case LegKind.assignment:
      return "assignment";
    case LegKind.calledAway:
      return "called away";
    case LegKind.sharesSold:
      return "shares sold";
    default:
      return kind;
  }
}

function check(leg: LegInput): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  const add = (field: string, message: string): void => {
    errors[field] = [message];
  };

  if (!isLegKind(leg.kind)) {
    add("kind", "The leg's kind is not one a Wheel cycle has.");
    return errors;
  }

  const sells =
    leg.kind === LegKind.sellCashSecuredPut || leg.kind === LegKind.sellCoveredCall || leg.kind === LegKind.roll;
  const buysBack = leg.kind === LegKind.buyToClose || leg.kind === LegKind.roll;

  if (sells) {
    if (leg.strike === null) {
      add("strike", "Enter the strike.");
    } else if (leg.strike <= 0) {
      add("strike", "The strike must be above 0.");
    }

    if (leg.expiry === null) {
      add("expiry", "Enter the expiry.");
    } else if (leg.expiry.dayNumber < marketDate(leg.filledAt).dayNumber) {
      add("expiry", "The expiry cannot be before the fill date.");
    }

    if (leg.premiumPerShare === null) {
      add("premiumPerShare", "Enter the premium per share.");
    } else if (leg.premiumPerShare < 0) {
      add("premiumPerShare", "The premium per share cannot be negative.");
    }
  }

  if (sells || buysBack) {
    if (leg.contracts === null) {
      add("contracts", "Enter the contracts.");
    } else if (leg.contracts < 1) {
      add("contracts", "The contracts must be at least 1.");
    }
  }

  if (buysBack) {
    if (leg.buyBackPerShare === null) {
      add("buyBackPerShare", "Enter the buy-back price per share.");
    } else if (leg.buyBackPerShare < 0) {
      add("buyBackPerShare", "The buy-back price per share cannot be negative.");
    }
  }

  if (leg.kind === LegKind.sharesSold) {
    if (leg.salePricePerShare === null) {
      add("salePricePerShare", "Enter the sale price per share.");
    } else if (leg.salePricePerShare <= 0) {
      add("salePricePerShare", "The sale price per share must be above 0.");
    }
  }

  if (leg.fees < 0) {
    add("fees", "The fees cannot be negative.");
  } else if (leg.kind === LegKind.expire && leg.fees !== 0) {
    add("fees", "An expiry has no fees.");
  }

  return errors;
}

function toCycleLeg(leg: LegInput): CycleLeg {
  switch (leg.kind) {
    case LegKind.sellCashSecuredPut:
      return CycleLeg.sellCashSecuredPut(
        present(leg.strike, "strike"),
        present(leg.expiry, "expiry"),
        present(leg.contracts, "contracts"),
        present(leg.premiumPerShare, "premiumPerShare"),
        leg.fees,
      );
    case LegKind.sellCoveredCall:
      return CycleLeg.sellCoveredCall(
        present(leg.strike, "strike"),
        present(leg.expiry, "expiry"),
        present(leg.contracts, "contracts"),
        present(leg.premiumPerShare, "premiumPerShare"),
        leg.fees,
      );
    case LegKind.buyToClose:
      return CycleLeg.buyToClose(
        present(leg.contracts, "contracts"),
        present(leg.buyBackPerShare, "buyBackPerShare"),
        leg.fees,
      );
    case LegKind.roll:
      return CycleLeg.roll(
        present(leg.contracts, "contracts"),
        present(leg.buyBackPerShare, "buyBackPerShare"),
        present(leg.strike, "strike"),
        present(leg.expiry, "expiry"),
        present(leg.premiumPerShare, "premiumPerShare"),
        leg.fees,
      );
    case LegKind.expire:
      return CycleLeg.expire();
    case LegKind.assignment:
      return CycleLeg.assignment(leg.fees);
    case LegKind.calledAway:
      return CycleLeg.calledAway(leg.fees);
    case LegKind.sharesSold:
      return CycleLeg.sharesSold(present(leg.salePricePerShare, "salePricePerShare"), leg.fees);
    default:
      throw new RangeError(`Unknown leg kind. (Parameter 'leg')`);
  }
}

function resolveLeg(leg: LegInput, open: OpenOption | null, openedBy: number | null, sharesHeld: number): ResolvedLeg {
  switch (leg.kind) {
    case LegKind.sharesSold: {
      const price = present(leg.salePricePerShare, "salePricePerShare");
      return built(
        leg,
        OptionRight.call,
        Decimal.from(price),
        marketDate(leg.filledAt),
        Math.trunc(sharesHeld / sharesPerContract),
        Decimal.from(0),
        Decimal.from(0),
        null,
        Decimal.from(price).multiply(Decimal.from(sharesHeld)).subtract(Decimal.from(leg.fees)),
      );
    }
    case LegKind.sellCashSecuredPut:
    case LegKind.sellCoveredCall: {
      const contracts = present(leg.contracts, "contracts");
      const premium = present(leg.premiumPerShare, "premiumPerShare");
      const right = leg.kind === LegKind.sellCashSecuredPut ? OptionRight.put : OptionRight.call;
      return built(
        leg,
        right,
        Decimal.from(present(leg.strike, "strike")),
        present(leg.expiry, "expiry"),
        contracts,
        Decimal.from(premium),
        Decimal.from(0),
        null,
        perShare(premium, contracts).subtract(Decimal.from(leg.fees)),
      );
    }
    case LegKind.roll: {
      const settled = demandOpen(open);
      const contracts = present(leg.contracts, "contracts");
      const premium = present(leg.premiumPerShare, "premiumPerShare");
      const buyBack = present(leg.buyBackPerShare, "buyBackPerShare");
      const credit = Decimal.from(premium).subtract(Decimal.from(buyBack));
      return built(
        leg,
        settled.right,
        Decimal.from(present(leg.strike, "strike")),
        present(leg.expiry, "expiry"),
        contracts,
        Decimal.from(premium),
        Decimal.from(buyBack),
        openedBy,
        credit.multiply(shares).multiply(Decimal.from(contracts)).subtract(Decimal.from(leg.fees)),
      );
    }
    default: {
      const settled = demandOpen(open);
      const buyBack = leg.kind === LegKind.buyToClose ? present(leg.buyBackPerShare, "buyBackPerShare") : 0;
      const notional = Decimal.from(settled.strike).multiply(shares).multiply(Decimal.from(settled.contracts));
      const net = netOfSettlement(leg.kind, notional, buyBack, settled.contracts, leg.fees);
      return built(
        leg,
        settled.right,
        Decimal.from(settled.strike),
        settled.expiry,
        settled.contracts,
        Decimal.from(0),
        Decimal.from(buyBack),
        openedBy,
        net,
      );
    }
  }
}

function netOfSettlement(kind: LegKind, notional: Decimal, buyBack: number, contracts: number, fees: number): Decimal {
  const cost = Decimal.from(fees);
  switch (kind) {
    case LegKind.buyToClose:
      return Decimal.from(0).subtract(perShare(buyBack, contracts)).subtract(cost);
    case LegKind.assignment:
      return Decimal.from(0).subtract(notional).subtract(cost);
    case LegKind.calledAway:
      return notional.subtract(cost);
    default:
      return Decimal.from(0).subtract(cost);
  }
}

function built(
  leg: LegInput,
  right: OptionRight,
  strike: Decimal,
  expiry: DateOnly,
  contracts: number,
  premiumPerShare: Decimal,
  buyBackPerShare: Decimal,
  replacesIndex: number | null,
  net: Decimal,
): ResolvedLeg {
  return new ResolvedLeg(
    leg.kind,
    right,
    strike,
    expiry,
    contracts,
    premiumPerShare,
    buyBackPerShare,
    Decimal.from(leg.fees),
    leg.filledAt,
    replacesIndex,
    net,
  );
}

function perShare(price: number, contracts: number): Decimal {
  return Decimal.from(price).multiply(shares).multiply(Decimal.from(contracts));
}

function sameOpen(next: OpenOption, previous: OpenOption | null): boolean {
  if (previous === null) {
    return false;
  }
  return (
    next.right === previous.right &&
    next.strike === previous.strike &&
    next.contracts === previous.contracts &&
    next.premiumPerShare === previous.premiumPerShare &&
    next.expiry.dayNumber === previous.expiry.dayNumber
  );
}

function demandOpen(open: OpenOption | null): OpenOption {
  if (open === null) {
    throw new RangeError("The leg needs an open option and none is open. (Parameter 'open')");
  }
  return open;
}

function present<T>(value: T | null, name: string): T {
  if (value === null) {
    throw new RangeError(`The ${name} is missing. (Parameter '${name}')`);
  }
  return value;
}
