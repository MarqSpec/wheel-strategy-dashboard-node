import { type DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "./decimal.js";
import { spreadPercentValue } from "./wheel-math.js";

/**
 * The one rule model, ported from the .NET version's `RuleSet`, `EntryRules` and `Cutoffs`.
 * Entry ranges are inclusive. Cutoffs describe where each level sits and whether it has fired.
 * Nothing here places an order.
 */

export const EntryRule = {
  daysToExpiry: "daysToExpiry",
  delta: "delta",
  openInterest: "openInterest",
  spread: "spread",
} as const;

export type EntryRule = (typeof EntryRule)[keyof typeof EntryRule];

export const CutoffKind = {
  profitTake: "profitTake",
  rollAtDaysToExpiry: "rollAtDaysToExpiry",
  strikeTested: "strikeTested",
  stopLoss: "stopLoss",
} as const;

export type CutoffKind = (typeof CutoffKind)[keyof typeof CutoffKind];

export const cutoffKindOrder: readonly CutoffKind[] = [
  CutoffKind.profitTake,
  CutoffKind.rollAtDaysToExpiry,
  CutoffKind.strikeTested,
  CutoffKind.stopLoss,
];

export interface EntryCandidate {
  readonly daysToExpiry: number;
  readonly delta: number | null | undefined;
  readonly openInterest: number | null | undefined;
  readonly bid: number | null | undefined;
  readonly ask: number | null | undefined;
}

export interface DecimalEntryCandidate {
  readonly daysToExpiry: number;
  readonly delta: Decimal | null;
  readonly openInterest: number | null | undefined;
  readonly bid: Decimal | null;
  readonly ask: Decimal | null;
}

export class EntryCheck {
  readonly failed: readonly EntryRule[];

  constructor(failed: readonly EntryRule[]) {
    this.failed = failed;
  }

  get passes(): boolean {
    return this.failed.length === 0;
  }
}

export interface CutoffLevel {
  readonly kind: CutoffKind;
  readonly level: number | null;
  readonly hit: boolean | null;
}

export class CutoffStatus {
  readonly levels: readonly CutoffLevel[];

  constructor(levels: readonly CutoffLevel[]) {
    this.levels = levels;
  }

  get fired(): readonly CutoffKind[] {
    return this.levels.filter((level) => level.hit === true).map((level) => level.kind);
  }

  for(kind: CutoffKind): CutoffLevel {
    const level = this.levels.find((item) => item.kind === kind);
    if (level === undefined) {
      throw new Error(`The cutoff status has no ${kind} level.`);
    }
    return level;
  }
}

/** The short option a cycle holds open. After a roll it is the option sold in the roll. */
export class OpenOption {
  readonly right: OptionRight;
  readonly strike: number;
  readonly expiry: DateOnly;
  readonly contracts: number;
  readonly premiumPerShare: number;

  constructor(right: OptionRight, strike: number, expiry: DateOnly, contracts: number, premiumPerShare: number) {
    this.right = right;
    this.strike = strike;
    this.expiry = expiry;
    this.contracts = contracts;
    this.premiumPerShare = premiumPerShare;
  }

  /** Calendar days from `asOf` to the expiry. Negative once the expiry has passed. */
  daysToExpiry(asOf: DateOnly): number {
    return this.expiry.dayNumber - asOf.dayNumber;
  }

  with(overrides: Partial<OpenOption>): OpenOption {
    return new OpenOption(
      overrides.right ?? this.right,
      overrides.strike ?? this.strike,
      overrides.expiry ?? this.expiry,
      overrides.contracts ?? this.contracts,
      overrides.premiumPerShare ?? this.premiumPerShare,
    );
  }
}

export class EntryRules {
  readonly minDaysToExpiry: number;
  readonly maxDaysToExpiry: number;
  readonly minDelta: number;
  readonly maxDelta: number;
  readonly minOpenInterest: number;
  readonly maxSpreadPercent: number;

  constructor(
    init: {
      minDaysToExpiry?: number | null;
      maxDaysToExpiry?: number | null;
      minDelta?: number | null;
      maxDelta?: number | null;
      minOpenInterest?: number | null;
      maxSpreadPercent?: number | null;
    } = {},
  ) {
    // An omitted field keeps the default. A JSON null throws, as System.Text.Json does for these value types.
    this.minDaysToExpiry = jsonField(init.minDaysToExpiry, 30, "$.minDaysToExpiry", "System.Int32");
    this.maxDaysToExpiry = jsonField(init.maxDaysToExpiry, 45, "$.maxDaysToExpiry", "System.Int32");
    this.minDelta = jsonField(init.minDelta, 0.2, "$.minDelta", "System.Decimal");
    this.maxDelta = jsonField(init.maxDelta, 0.3, "$.maxDelta", "System.Decimal");
    this.minOpenInterest = jsonField(init.minOpenInterest, 100, "$.minOpenInterest", "System.Int32");
    this.maxSpreadPercent = jsonField(init.maxSpreadPercent, 10, "$.maxSpreadPercent", "System.Decimal");
  }

  check(candidate: EntryCandidate): EntryCheck {
    return this.checkDecimals({
      daysToExpiry: candidate.daysToExpiry,
      delta: finiteDecimal(candidate.delta),
      openInterest: candidate.openInterest,
      bid: finiteDecimal(candidate.bid),
      ask: finiteDecimal(candidate.ask),
    });
  }

  /** The same check as `check`, with bid, ask, delta and the spread limit already parsed as decimals. */
  checkDecimals(candidate: DecimalEntryCandidate, maxSpread = Decimal.from(this.maxSpreadPercent)): EntryCheck {
    const failed: EntryRule[] = [];
    if (
      !Number.isInteger(candidate.daysToExpiry) ||
      candidate.daysToExpiry < this.minDaysToExpiry ||
      candidate.daysToExpiry > this.maxDaysToExpiry
    ) {
      failed.push(EntryRule.daysToExpiry);
    }
    const delta = candidate.delta;
    if (
      delta === null ||
      !Number.isFinite(this.minDelta) ||
      !Number.isFinite(this.maxDelta) ||
      absolute(delta).lessThan(Decimal.from(this.minDelta)) ||
      Decimal.from(this.maxDelta).lessThan(absolute(delta))
    ) {
      failed.push(EntryRule.delta);
    }
    if (
      candidate.openInterest === null ||
      candidate.openInterest === undefined ||
      !Number.isInteger(candidate.openInterest) ||
      candidate.openInterest < this.minOpenInterest
    ) {
      failed.push(EntryRule.openInterest);
    }
    const spread =
      candidate.bid === null || candidate.ask === null ? null : spreadPercentValue(candidate.bid, candidate.ask);
    if (spread === null || !spread.lessThanOrEqual(maxSpread)) {
      failed.push(EntryRule.spread);
    }
    return new EntryCheck(failed);
  }

  errors(): string[] {
    const messages: string[] = [];
    if (!Number.isInteger(this.minDaysToExpiry)) {
      messages.push("The minimum days to expiry must be an integer.");
    } else if (this.minDaysToExpiry < 0) {
      messages.push("The minimum days to expiry cannot be negative.");
    }
    if (!Number.isInteger(this.maxDaysToExpiry)) {
      messages.push("The maximum days to expiry must be an integer.");
    }
    if (
      Number.isInteger(this.minDaysToExpiry) &&
      Number.isInteger(this.maxDaysToExpiry) &&
      this.minDaysToExpiry > this.maxDaysToExpiry
    ) {
      messages.push("The minimum days to expiry cannot exceed the maximum.");
    }
    if (!Number.isFinite(this.minDelta) || !Number.isFinite(this.maxDelta) || this.minDelta <= 0 || this.maxDelta > 1) {
      messages.push("The delta range must lie above 0 and at most 1.");
    }
    if (Number.isFinite(this.minDelta) && Number.isFinite(this.maxDelta) && this.minDelta > this.maxDelta) {
      messages.push("The minimum delta cannot exceed the maximum.");
    }
    if (!Number.isInteger(this.minOpenInterest)) {
      messages.push("The minimum open interest must be an integer.");
    } else if (this.minOpenInterest < 0) {
      messages.push("The minimum open interest cannot be negative.");
    }
    if (!Number.isFinite(this.maxSpreadPercent) || this.maxSpreadPercent < 0) {
      messages.push("The maximum spread cannot be negative.");
    }
    return messages;
  }
}

/** A JSON null for a non-nullable value, carrying the same path System.Text.Json puts on `JsonException`. */
export class JsonConversionError extends Error {
  readonly path: string;

  constructor(clrType: string, path: string) {
    super(`The JSON value could not be converted to ${clrType}. Path: ${path}`);
    this.name = "JsonConversionError";
    this.path = path;
  }
}

function jsonField<T>(value: T | null | undefined, fallback: T, path: string, clrType: string): T {
  if (value === null) {
    throw new JsonConversionError(clrType, path);
  }
  return value ?? fallback;
}

function finiteDecimal(value: number | null | undefined): Decimal | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Decimal.from(value);
}

function absolute(value: Decimal): Decimal {
  return value.isNegative() ? value.multiply(Decimal.from(-1)) : value;
}

export class Cutoffs {
  readonly profitTakePercent: number;
  readonly rollAtDaysToExpiry: number;
  readonly rollWhenStrikeTested: boolean;
  readonly stopLossMultiple: number;

  constructor(
    init: {
      profitTakePercent?: number | null;
      rollAtDaysToExpiry?: number | null;
      rollWhenStrikeTested?: boolean | null;
      stopLossMultiple?: number | null;
    } = {},
  ) {
    this.profitTakePercent = jsonField(init.profitTakePercent, 50, "$.profitTakePercent", "System.Decimal");
    this.rollAtDaysToExpiry = jsonField(init.rollAtDaysToExpiry, 21, "$.rollAtDaysToExpiry", "System.Int32");
    this.rollWhenStrikeTested = jsonField(init.rollWhenStrikeTested, true, "$.rollWhenStrikeTested", "System.Boolean");
    this.stopLossMultiple = jsonField(init.stopLossMultiple, 2, "$.stopLossMultiple", "System.Decimal");
  }

  evaluate(
    option: OpenOption,
    asOf: DateOnly,
    underlyingPrice: number | null,
    optionPrice: number | null,
  ): CutoffStatus {
    return new CutoffStatus([
      this.profitTake(option, optionPrice),
      this.rollAtDte(option, asOf),
      this.strikeTested(option, underlyingPrice),
      this.stopLoss(option, optionPrice),
    ]);
  }

  errors(): string[] {
    const messages: string[] = [];
    if (!Number.isFinite(this.profitTakePercent) || this.profitTakePercent <= 0 || this.profitTakePercent > 100) {
      messages.push("The profit-take must be above 0% and at most 100% of max profit.");
    }
    if (!Number.isInteger(this.rollAtDaysToExpiry)) {
      messages.push("The roll days to expiry must be an integer.");
    } else if (this.rollAtDaysToExpiry < 0) {
      messages.push("The roll days to expiry cannot be negative.");
    }
    if (!Number.isFinite(this.stopLossMultiple) || this.stopLossMultiple <= 0) {
      messages.push("The stop-loss multiple must be above 0.");
    }
    return messages;
  }

  private profitTake(option: OpenOption, optionPrice: number | null): CutoffLevel {
    const premium = finiteDecimal(option.premiumPerShare);
    if (premium === null || premium.isNegative() || premium.isZero()) {
      return { kind: CutoffKind.profitTake, level: null, hit: null };
    }
    const level = premium.multiply(
      Decimal.from(1).subtract(Decimal.from(this.profitTakePercent).divide(Decimal.from(100))),
    );
    const price = finiteDecimal(optionPrice);
    return {
      kind: CutoffKind.profitTake,
      level: level.toNumber(),
      hit: price === null ? null : price.lessThanOrEqual(level),
    };
  }

  private rollAtDte(option: OpenOption, asOf: DateOnly): CutoffLevel {
    return {
      kind: CutoffKind.rollAtDaysToExpiry,
      level: this.rollAtDaysToExpiry,
      hit: option.daysToExpiry(asOf) <= this.rollAtDaysToExpiry,
    };
  }

  private strikeTested(option: OpenOption, underlyingPrice: number | null): CutoffLevel {
    if (!this.rollWhenStrikeTested) {
      return { kind: CutoffKind.strikeTested, level: null, hit: false };
    }
    if (underlyingPrice === null) {
      return { kind: CutoffKind.strikeTested, level: option.strike, hit: null };
    }
    const price = finiteDecimal(underlyingPrice);
    const strike = finiteDecimal(option.strike);
    if (price === null || strike === null) {
      return { kind: CutoffKind.strikeTested, level: option.strike, hit: null };
    }
    const right: string = option.right;
    if (right === OptionRight.put) {
      return { kind: CutoffKind.strikeTested, level: option.strike, hit: price.lessThanOrEqual(strike) };
    }
    if (right === OptionRight.call) {
      return { kind: CutoffKind.strikeTested, level: option.strike, hit: !price.lessThan(strike) };
    }
    throw new RangeError("Unknown option right. (Parameter 'option')");
  }

  private stopLoss(option: OpenOption, optionPrice: number | null): CutoffLevel {
    const premium = finiteDecimal(option.premiumPerShare);
    if (premium === null || premium.isNegative() || premium.isZero()) {
      return { kind: CutoffKind.stopLoss, level: null, hit: null };
    }
    const level = premium.multiply(Decimal.from(1).add(Decimal.from(this.stopLossMultiple)));
    const price = finiteDecimal(optionPrice);
    return {
      kind: CutoffKind.stopLoss,
      level: level.toNumber(),
      hit: price === null ? null : !price.lessThanOrEqual(level),
    };
  }
}

/** The PRD defaults: 30–45 DTE, delta 0.20–0.30, open interest at least 100, spread at most 10%. */
export class RuleSet {
  static readonly default = new RuleSet();

  readonly entry: EntryRules | null;
  readonly cutoffs: Cutoffs | null;

  constructor(init: { entry?: EntryRules | null; cutoffs?: Cutoffs | null } = {}) {
    this.entry = init.entry === undefined ? new EntryRules() : init.entry;
    this.cutoffs = init.cutoffs === undefined ? new Cutoffs() : init.cutoffs;
  }

  /** Every way the rule set is inconsistent. Empty when it is valid. */
  validate(): readonly string[] {
    if (this.entry === null || this.cutoffs === null) {
      return ["A rule set needs both its entry rules and its cutoffs."];
    }
    return [...this.entry.errors(), ...this.cutoffs.errors()];
  }
}
