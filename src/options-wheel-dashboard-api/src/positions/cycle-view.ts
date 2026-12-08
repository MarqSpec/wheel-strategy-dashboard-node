import { isLegKind, LegKind } from "../ledger/leg-kind.js";
import { optionRightFromJson } from "./json-boundary.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, Cutoffs, type CutoffKind as CutoffKindName } from "../rules/rule-set.js";
import { annualizedReturnValue, collateralValue } from "../rules/wheel-math.js";
import { type CandidateRow, type CycleRow, type LegRow, type RuleRow } from "./cycle-store.js";
import { LegInput } from "./leg-input.js";
import { resolveLegSequence, type ResolvedLeg } from "./leg-sequence.js";
import { marketDate } from "./market-date.js";
import { utcInstant, utcInstantOrNull } from "../utc-instant.js";

export interface PricePointJson {
  readonly value: number;
  readonly freshness: string;
  readonly asOf: string;
}

export interface CyclePricesJson {
  readonly underlying: PricePointJson | null;
  readonly optionBuyBack: PricePointJson | null;
  readonly entry: PricePointJson | null;
}

export const emptyPrices: CyclePricesJson = { underlying: null, optionBuyBack: null, entry: null };

const shares = 100;

/** The cycle as the positions tab shows it. Money is a JSON number. */
export function buildCycleView(cycle: CycleRow, prices: CyclePricesJson, asOf: DateOnly): Record<string, unknown> {
  const counted = cycle.legs.filter((leg) => leg.voidedAt === null);
  const inputs = counted.map(storedLegInput);
  const sequence = resolveCounted(inputs);
  const summary = sequence.summary;
  const isVoid = cycle.voidedAt !== null;
  const state = isVoid ? "void" : summary.isClosed ? "closed" : "open";
  const open = isVoid ? null : summary.openOption;
  const shown = state === "open" ? withEntry(prices, cycle.scanCandidate) : emptyPrices;
  const rules = ruleJson(cycle.ruleSet);
  const cutoffs = open === null ? [] : cutoffViews(cycle.ruleSet, open, asOf, shown);
  const legs = [
    ...counted.map((leg, index) => legJson(leg, sequence.legs[index], counted)),
    ...cycle.legs.filter((leg) => leg.voidedAt !== null).map((leg) => voidLegJson(leg)),
  ].sort((left, right) => left.filledAt.localeCompare(right.filledAt) || Number(left.id) - Number(right.id));
  return {
    id: Number(cycle.id),
    underlying: cycle.underlying,
    state,
    openedAt: utcInstant(cycle.openedAt),
    closedAt: utcInstantOrNull(cycle.closedAt),
    ruleSet: { id: Number(cycle.ruleSet.id), name: cycle.ruleSet.name, rules },
    scanCandidate:
      cycle.scanCandidate === null
        ? null
        : {
            id: Number(cycle.scanCandidate.id),
            quotedAt: utcInstant(cycle.scanCandidate.quotedAt),
            underlyingPrice: Number(cycle.scanCandidate.underlyingPrice),
          },
    netPremium: money(summary.netPremium),
    sharesHeld: summary.sharesHeld,
    costBasis: summary.costBasis === null ? null : money(summary.costBasis),
    breakeven: summary.breakeven === null ? null : money(summary.breakeven),
    putStrike: putStrike(sequence.legs),
    openOption:
      open === null
        ? null
        : {
            right: open.right,
            strike: open.strike,
            expiry: open.expiry.toString(),
            contracts: open.contracts,
            premiumPerShare: open.premiumPerShare,
            daysToExpiry: open.daysToExpiry(asOf),
          },
    prices: shown,
    cutoffs,
    legs,
    realized: summary.isClosed && !isVoid ? realizedJson(cycle, counted, sequence) : null,
    voidedAt: utcInstantOrNull(cycle.voidedAt),
    voidReason: cycle.voidReason,
  };
}

export function ruleJson(rule: RuleRow): Record<string, unknown> {
  return {
    entry: {
      minDaysToExpiry: rule.minDaysToExpiry,
      maxDaysToExpiry: rule.maxDaysToExpiry,
      minDelta: Number(rule.minDelta),
      maxDelta: Number(rule.maxDelta),
      minOpenInterest: rule.minOpenInterest,
      maxSpreadPercent: Number(rule.maxSpreadPercent),
    },
    cutoffs: {
      profitTakePercent: Number(rule.profitTakePercent),
      rollAtDaysToExpiry: rule.rollAtDaysToExpiry,
      rollWhenStrikeTested: rule.rollWhenStrikeTested,
      stopLossMultiple: Number(rule.stopLossMultiple),
    },
  };
}

function resolveCounted(inputs: LegInput[]) {
  return resolveLegSequence(inputs, Math.max(inputs.length - 1, 0));
}

export function storedLegInput(leg: LegRow): LegInput {
  const sells =
    leg.kind === LegKind.sellCashSecuredPut || leg.kind === LegKind.sellCoveredCall || leg.kind === LegKind.roll;
  const buysBack = leg.kind === LegKind.buyToClose || leg.kind === LegKind.roll;
  return new LegInput(
    isLegKind(leg.kind) ? leg.kind : LegKind.expire,
    leg.filledAt,
    Number(leg.fees),
    sells || buysBack ? leg.contracts : null,
    sells ? Number(leg.strike) : null,
    sells ? DateOnly.parse(leg.expiry) : null,
    sells ? Number(leg.premiumPerShare) : null,
    buysBack ? Number(leg.buyBackPerShare) : null,
    leg.kind === LegKind.sharesSold ? Number(leg.strike) : null,
  );
}

function withEntry(prices: CyclePricesJson, candidate: CandidateRow | null): CyclePricesJson {
  if (candidate === null) {
    return prices;
  }
  return {
    ...prices,
    entry: {
      value: Number(candidate.underlyingPrice),
      freshness: candidate.freshness.toLowerCase(),
      asOf: utcInstant(candidate.quotedAt),
    },
  };
}

function cutoffViews(
  rule: RuleRow,
  open: NonNullable<ReturnType<typeof resolveCounted>["summary"]["openOption"]>,
  asOf: DateOnly,
  prices: CyclePricesJson,
): Record<string, unknown>[] {
  const cutoffs = new Cutoffs({
    profitTakePercent: Number(rule.profitTakePercent),
    rollAtDaysToExpiry: rule.rollAtDaysToExpiry,
    rollWhenStrikeTested: rule.rollWhenStrikeTested,
    stopLossMultiple: Number(rule.stopLossMultiple),
  });
  const status = cutoffs.evaluate(open, asOf, prices.underlying?.value ?? null, prices.optionBuyBack?.value ?? null);
  return status.levels.map((level) => {
    if (level.kind === CutoffKind.rollAtDaysToExpiry) {
      return view(
        level.kind,
        true,
        level.level,
        open.daysToExpiry(asOf),
        level.hit,
        open.expiry.addDays(-rule.rollAtDaysToExpiry).toString(),
      );
    }
    if (level.kind === CutoffKind.strikeTested) {
      return view(
        level.kind,
        rule.rollWhenStrikeTested,
        level.level,
        prices.underlying?.value ?? null,
        level.hit,
        null,
      );
    }
    return view(level.kind, true, level.level, prices.optionBuyBack?.value ?? null, level.hit, null);
  });
}

function view(
  kind: CutoffKindName,
  enabled: boolean,
  level: number | null,
  current: number | null,
  hit: boolean | null,
  firesOn: string | null,
): Record<string, unknown> {
  return { kind, enabled, level, current, hit, firesOn };
}

function legJson(
  leg: LegRow,
  resolved: ResolvedLeg | undefined,
  counted: readonly LegRow[],
): Record<string, unknown> & { filledAt: string } {
  const replaces =
    resolved?.replacesIndex === null || resolved?.replacesIndex === undefined
      ? null
      : Number(counted[resolved.replacesIndex]?.id);
  return {
    id: Number(leg.id),
    kind: leg.kind,
    filledAt: utcInstant(leg.filledAt),
    right: optionRightFromJson(resolved?.right ?? leg.right, "$.right"),
    strike: resolved === undefined ? Number(leg.strike) : money(resolved.strike),
    expiry: resolved?.expiry.toString() ?? leg.expiry,
    contracts: resolved?.contracts ?? leg.contracts,
    premiumPerShare: resolved === undefined ? Number(leg.premiumPerShare) : money(resolved.premiumPerShare),
    buyBackPerShare: resolved === undefined ? Number(leg.buyBackPerShare) : money(resolved.buyBackPerShare),
    fees: resolved === undefined ? Number(leg.fees) : money(resolved.fees),
    net: resolved === undefined ? 0 : money(resolved.net),
    replacesLegId: replaces,
    voidedAt: null,
    voidReason: null,
  };
}

function voidLegJson(leg: LegRow): Record<string, unknown> & { filledAt: string } {
  const strike = Decimal.parse(leg.strike);
  const contracts = Decimal.from(leg.contracts);
  const notional = strike.multiply(Decimal.from(shares)).multiply(contracts);
  const fees = Decimal.parse(leg.fees);
  const premium = Decimal.parse(leg.premiumPerShare);
  const buyBack = Decimal.parse(leg.buyBackPerShare);
  let net = Decimal.from(0).subtract(fees);
  if (leg.kind === LegKind.sellCashSecuredPut || leg.kind === LegKind.sellCoveredCall) {
    net = premium.multiply(Decimal.from(shares)).multiply(contracts).subtract(fees);
  } else if (leg.kind === LegKind.roll) {
    net = premium.subtract(buyBack).multiply(Decimal.from(shares)).multiply(contracts).subtract(fees);
  } else if (leg.kind === LegKind.buyToClose) {
    net = Decimal.from(0)
      .subtract(buyBack.multiply(Decimal.from(shares)).multiply(contracts))
      .subtract(fees);
  } else if (leg.kind === LegKind.assignment) {
    net = Decimal.from(0).subtract(notional).subtract(fees);
  } else if (leg.kind === LegKind.calledAway || leg.kind === LegKind.sharesSold) {
    net = notional.subtract(fees);
  }
  return {
    id: Number(leg.id),
    kind: leg.kind,
    filledAt: utcInstant(leg.filledAt),
    right: optionRightFromJson(leg.right, "$.right"),
    strike: Number(leg.strike),
    expiry: leg.expiry,
    contracts: leg.contracts,
    premiumPerShare: Number(leg.premiumPerShare),
    buyBackPerShare: Number(leg.buyBackPerShare),
    fees: Number(leg.fees),
    net: money(net),
    replacesLegId: leg.replacesLegId === null ? null : Number(leg.replacesLegId),
    voidedAt: utcInstantOrNull(leg.voidedAt),
    voidReason: leg.voidReason,
  };
}

function realizedJson(
  cycle: CycleRow,
  counted: readonly LegRow[],
  sequence: ReturnType<typeof resolveCounted>,
): Record<string, unknown> | null {
  const put = sequence.legs[0];
  const profit = sequence.summary.realizedProfit;
  const last = counted[counted.length - 1];
  if (put === undefined || profit === null || last === undefined) {
    return null;
  }
  const capital = collateralValue(put.strike, put.contracts);
  const days = marketDate(last.filledAt).dayNumber - marketDate(cycle.openedAt).dayNumber;
  return {
    profit: money(profit),
    capital: money(capital),
    return: money(profit.divide(capital)),
    annualizedReturn: annualized(profit, capital, days),
    daysHeld: days,
    closedBy: last.kind,
  };
}

function annualized(profit: Decimal, capital: Decimal, days: number): number | null {
  const value = annualizedReturnValue(profit, capital, days);
  return value === null ? null : money(value);
}

function putStrike(legs: readonly ResolvedLeg[]): number | null {
  let strike: Decimal | null = null;
  for (const leg of legs) {
    if (leg.right === OptionRight.put && (leg.kind === LegKind.sellCashSecuredPut || leg.kind === LegKind.roll)) {
      strike = leg.strike;
    }
  }
  return strike === null ? null : money(strike);
}

function money(value: Decimal): number {
  return Number(value.toString());
}

export function revisionJson(row: CycleRow["revisions"][number]): Record<string, unknown> {
  return {
    id: Number(row.id),
    change: row.change,
    changedAt: utcInstant(row.changedAt),
    reason: row.reason,
  };
}

export function legRevisionJson(row: LegRow["revisions"][number]): Record<string, unknown> {
  return {
    id: Number(row.id),
    change: row.change,
    changedAt: utcInstant(row.changedAt),
    reason: row.reason,
    kind: row.kind,
    filledAt: utcInstant(row.filledAt),
    right: row.right,
    strike: Number(row.strike),
    expiry: row.expiry,
    contracts: row.contracts,
    premiumPerShare: Number(row.premiumPerShare),
    buyBackPerShare: Number(row.buyBackPerShare),
    fees: Number(row.fees),
  };
}
