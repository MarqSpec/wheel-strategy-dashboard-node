import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { CutoffKind, type Cutoffs, EntryRule, type EntryRules } from "../rules/rule-set.js";
import {
  cashSecuredPutAnnualizedReturnValue,
  collateralValue,
  coveredCallAnnualizedReturnValue,
  sharesPerContract,
} from "../rules/wheel-math.js";
import { type BacktestInputs } from "./backtest-inputs.js";
import { type BacktestResult, type EquityPoint, type SimulatedCycle, type SimulatedLeg } from "./backtest-result.js";
import { type FillModel } from "./fill-model.js";
import { type BacktestDividend, type BacktestMarket, type BacktestOptionBar } from "./market-rows.js";

// reference: REQUIREMENTS.md FR-11, FR-14, NFR-5, D-11, D-12;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestEngine.cs:
// the same steps in the same order, in `Decimal` throughout, so the same inputs give the same figures there
// and here. Where JavaScript has no counterpart (the decimal rounding, the double conversions around the annualized
// return, the assumptions' number formats), the helpers at the end of this file do what .NET does.

/**
 * Replays the whole Wheel over cached daily bars under one rule set (D-11): a cash-secured put sold under the entry
 * rules, its cutoffs read at each session's close (profit-take, roll at N DTE, roll when the strike is tested, stop),
 * assignment at expiry when in the money, covered calls on the shares, dividends, and called away. It is a pure
 * function of its inputs: the same inputs, in any order, give the same result (NFR-5). It never places an order (D-8);
 * every trade is simulated.
 */

/** The contracts each trade is for: one per ticker at a time. */
export const backtestContracts = 1;

/** The decimal places a return or drawdown is rounded to: those of the `numeric(18,6)` it is stored as (NFR-4). */
export const ratioDecimals = 6;

const zero = Decimal.from(0);
const one = Decimal.from(1);
const two = Decimal.from(2);
const hundred = Decimal.from(100);
const shares = Decimal.from(sharesPerContract);
const contracts = Decimal.from(backtestContracts);

// When more than one cutoff fires, the first of these wins.
const priority: readonly CutoffKind[] = [
  CutoffKind.stopLoss,
  CutoffKind.profitTake,
  CutoffKind.strikeTested,
  CutoffKind.rollAtDaysToExpiry,
];

/** Rounds a return or drawdown to `ratioDecimals` places, half to even (.NET `MidpointRounding.ToEven`). */
export function roundRatio(value: Decimal): Decimal {
  return roundHalfEven(value, ratioDecimals);
}

/** Runs the simulation. Inputs that are not valid are a `RangeError` naming each fault, as .NET's `ArgumentException`. */
export function runBacktest(inputs: BacktestInputs, market: BacktestMarket): BacktestResult {
  const sessions = simulation(inputs, market);
  for (;;) {
    const step = sessions.next();
    if (step.done === true) {
      return step.value;
    }
  }
}

/** How long the simulation holds the event loop before it lets other work run, in milliseconds. */
export const simulationSliceMs = 10;

/**
 * Runs the same simulation as `runBacktest`, with the same result (NFR-5), but gives the event loop back after each
 * slice of work, the setup that reads and orders the market included, so the API answers other requests while a run
 * simulates: `/health`, a progress poll, the cancel route. The .NET API runs the simulation on the thread pool for the
 * same reason (its `BacktestCoordinator.cs`). A cancel is read at each slice's end and stops the run with `signal`'s
 * reason; nothing is kept.
 */
export async function runBacktestYielding(
  inputs: BacktestInputs,
  market: BacktestMarket,
  signal: AbortSignal,
  sliceMs: number = simulationSliceMs,
): Promise<BacktestResult> {
  signal.throwIfAborted();
  const sessions = simulation(inputs, market);
  let sliceStart = performance.now();
  for (;;) {
    const step = sessions.next();
    if (step.done === true) {
      return step.value;
    }
    if (performance.now() - sliceStart >= sliceMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
      sliceStart = performance.now();
    }
  }
}

/**
 * The simulation in small steps: it yields every few hundred bars of setup and after each session, and returns the
 * result.
 */
function simulation(inputs: BacktestInputs, market: BacktestMarket): Generator<void, BacktestResult> {
  const errors = inputs.errors();
  if (errors.length > 0) {
    throw new RangeError(`Validation: ${errors.join(" ")} (Parameter 'inputs')`);
  }
  return new Simulation(inputs, market).sessions();
}

/** The engine's own assumptions, in plain words, for the run's record (FR-14). */
export function backtestAssumptions(fill: FillModel): string[] {
  const fraction = formatDecimal(fill.spreadFraction.multiply(hundred), 0, 2);
  const commission = formatDecimal(fill.commissionPerContract, 2, 4);
  return [
    "Assignment happens only at expiry, when the option closes in the money at the underlying's close that session; early assignment is not modelled.",
    `A sale fills at mid − ${fraction}% of the spread and a buy-back at mid + ${fraction}% of the spread, each with a commission of ${commission} per contract; an expiry, an assignment and a call-away carry none.`,
    "One contract per ticker at a time. Tickers are visited in alphabetical order at each session's close, and a ticker trades at most once a session: a roll counts as one trade.",
    "The open-interest entry rule is not applied: the historical bars carry no open interest.",
    "A covered call is chosen by the entry rules alone, whatever the shares' cost basis; the highest annualized premium wins, then the nearer expiry, then the lower strike.",
    "The cutoffs are read at each session's close against the buy-back fill. When more than one fires the stop wins, then the profit-take, then the roll when the strike is tested, then the roll at N days to expiry. A roll sells the best option of the same right that meets the entry rules; when none does, the option is bought back and not replaced.",
    "Cash never goes below what the open puts secure. No option is sold, as a new put, a covered call or a roll's new leg, unless its premium is more than its commission. A new put needs its collateral in the cash its puts do not secure, before its premium is counted; a buy-back is paid from that cash, with a bought-back put's own collateral freed, and when it cannot be paid the option is held and its cutoffs are read again at the next close.",
    "An option with no bar on a session is held through it, valued at its last close.",
    "A dividend is credited in cash on its ex-date for the shares held at the close before it.",
    "Equity is cash, plus shares at the session's close, less open options at their last close (mid).",
  ];
}

/**
 * Which cutoffs fire for the held option at a session's close, the buy-back fill as its price: the hits .NET's
 * `Cutoffs.Evaluate` reports, in its order. `rule-set.ts` takes those prices as JavaScript numbers, which round a
 * decimal past 15 significant digits; this reads the same levels in `Decimal`, as .NET compares them, so a fill such a
 * spread fraction and data spread give is not rounded before it is compared.
 */
export function firedCutoffs(
  cutoffs: Cutoffs,
  option: {
    readonly right: OptionRight;
    readonly strike: Decimal;
    readonly expiry: DateOnly;
    readonly premium: Decimal;
  },
  asOf: DateOnly,
  underlyingPrice: Decimal,
  optionPrice: Decimal,
): CutoffKind[] {
  const fired: CutoffKind[] = [];
  const premiumKnown = zero.lessThan(option.premium);
  if (premiumKnown) {
    const level = option.premium.multiply(one.subtract(Decimal.from(cutoffs.profitTakePercent).divide(hundred)));
    if (optionPrice.lessThanOrEqual(level)) {
      fired.push(CutoffKind.profitTake);
    }
  }
  if (option.expiry.dayNumber - asOf.dayNumber <= cutoffs.rollAtDaysToExpiry) {
    fired.push(CutoffKind.rollAtDaysToExpiry);
  }
  if (cutoffs.rollWhenStrikeTested) {
    const tested =
      option.right === OptionRight.put
        ? underlyingPrice.lessThanOrEqual(option.strike)
        : !underlyingPrice.lessThan(option.strike);
    if (tested) {
      fired.push(CutoffKind.strikeTested);
    }
  }
  if (premiumKnown) {
    // The loss is the buy-back price less the premium, so it exceeds M × premium above premium × (1 + M).
    const level = option.premium.multiply(one.add(Decimal.from(cutoffs.stopLossMultiple)));
    if (level.lessThan(optionPrice)) {
      fired.push(CutoffKind.stopLoss);
    }
  }
  return fired;
}

/** An option the run could sell: its bar, its sale fill and its annualized return at mid. */
interface Choice {
  readonly bar: BacktestOptionBar;
  readonly sell: Decimal;
  readonly annualized: Decimal;
}

/** The short option a ticker holds open, valued at its last close (`mark`). */
class Held {
  readonly right: OptionRight;
  readonly strike: Decimal;
  readonly expiry: DateOnly;
  readonly premium: Decimal;
  mark: Decimal;

  constructor(right: OptionRight, strike: Decimal, expiry: DateOnly, premium: Decimal, mark: Decimal) {
    this.right = right;
    this.strike = strike;
    this.expiry = expiry;
    this.premium = premium;
    this.mark = mark;
  }
}

/** One cycle as it is built, leg by leg. */
class CycleBuilder {
  readonly legs: SimulatedLeg[] = [];
  collateral = zero;
  netPremium = zero;
  dividends = zero;
  shareResult = zero;

  constructor(
    private readonly underlying: string,
    private readonly openedOn: DateOnly,
  ) {}

  build(closedOn: DateOnly | null): SimulatedCycle {
    const pnl = closedOn === null ? null : this.netPremium.add(this.dividends).add(this.shareResult);
    return {
      underlying: this.underlying,
      openedOn: this.openedOn,
      closedOn,
      collateral: this.collateral,
      netPremium: this.netPremium,
      dividends: this.dividends,
      realizedPnl: pnl,
      realizedReturn: pnl === null ? null : roundRatio(pnl.divide(this.collateral)),
      legs: [...this.legs],
    };
  }
}

// .NET's `OptionRight` enum orders Put (0) before Call (1).
const rightOrder: Readonly<Record<OptionRight, number>> = { put: 0, call: 1 };

function barKey(date: DateOnly, right: OptionRight, expiry: DateOnly, strike: Decimal): string {
  // `Decimal` keeps no trailing zeros, so 95 and 95.00 are one key, as equal .NET decimals hash alike.
  return `${String(date.dayNumber)}|${right}|${String(expiry.dayNumber)}|${strike.toString()}`;
}

/**
 * How many bars a ticker's setup reads between yields. Each yield lets `runBacktestYielding` look at the clock, so
 * setup, like the sessions, gives the event loop back about every slice.
 */
export const setupStride = 256;

/** One ticker's market data and its state through the run. */
class Book {
  readonly closes = new Map<number, Decimal>();
  readonly options = new Map<number, BacktestOptionBar[]>();
  dividends: BacktestDividend[] = [];
  // A session's bars by key, a session at a time: one map of a few hundred thousand keys grows by rehashing every key
  // it holds in one step, which no slice can break.
  private readonly bars = new Map<number, Map<string, BacktestOptionBar>>();
  nextDividend = 0;
  held: Held | null = null;
  cycle: CycleBuilder | null = null;
  shares = 0;
  shareCost = zero;
  lastClose: Decimal | null = null;

  constructor(readonly ticker: string) {}

  /**
   * Reads the ticker's bars out of the market, yielding every `setupStride` bars so a large market does not hold the
   * event loop. The option bars are grouped by session and each session's sorted on its own, which orders them as one
   * sort by session first would, in a few small sorts that the loop can come back between.
   */
  *load(inputs: BacktestInputs, market: BacktestMarket): Generator<void> {
    const inRange = (date: DateOnly): boolean =>
      date.dayNumber >= inputs.from.dayNumber && date.dayNumber <= inputs.to.dayNumber;
    let read = 0;
    // Where the market holds two bars for one key, the lower close, and for an option the higher volume first, is
    // read, so the result does not depend on the order they come in (NFR-5).
    for (const bar of market.underlying) {
      if ((read += 1) % setupStride === 0) {
        yield;
      }
      if (bar.underlying !== this.ticker || !inRange(bar.date)) {
        continue;
      }
      const seen = this.closes.get(bar.date.dayNumber);
      if (seen === undefined || bar.close.lessThan(seen)) {
        this.closes.set(bar.date.dayNumber, bar.close);
      }
    }
    const bySession = new Map<number, BacktestOptionBar[]>();
    for (const bar of market.options) {
      if ((read += 1) % setupStride === 0) {
        yield;
      }
      if (bar.underlying !== this.ticker || !inRange(bar.date)) {
        continue;
      }
      const day = bySession.get(bar.date.dayNumber);
      if (day === undefined) {
        bySession.set(bar.date.dayNumber, [bar]);
      } else {
        day.push(bar);
      }
    }
    for (const dayNumber of [...bySession.keys()].sort((a, b) => a - b)) {
      const ordered = (bySession.get(dayNumber) ?? []).sort(
        (a, b) =>
          rightOrder[a.right] - rightOrder[b.right] ||
          a.expiry.dayNumber - b.expiry.dayNumber ||
          compareDecimal(a.strike, b.strike) ||
          b.volume - a.volume ||
          compareDecimal(a.close, b.close),
      );
      const kept: BacktestOptionBar[] = [];
      const byKey = new Map<string, BacktestOptionBar>();
      for (const bar of ordered) {
        const key = barKey(bar.date, bar.right, bar.expiry, bar.strike);
        if (!byKey.has(key)) {
          byKey.set(key, bar);
          kept.push(bar);
        }
      }
      this.bars.set(dayNumber, byKey);
      this.options.set(dayNumber, kept);
      if ((read += ordered.length) >= setupStride) {
        read = 0;
        yield;
      }
    }
    this.dividends = market.dividends
      .filter((dividend) => dividend.underlying === this.ticker)
      .sort((a, b) => a.exDate.dayNumber - b.exDate.dayNumber);
  }

  bar(day: DateOnly, held: Held): BacktestOptionBar | null {
    return this.bars.get(day.dayNumber)?.get(barKey(day, held.right, held.expiry, held.strike)) ?? null;
  }
}

class Simulation {
  private readonly books: Book[];
  private readonly cycles: SimulatedCycle[] = [];
  private readonly entry: EntryRules;
  private readonly cutoffs: Cutoffs;
  private readonly fill: FillModel;
  private cash: Decimal;
  private assignments = 0;
  private calledAway = 0;

  constructor(
    private readonly inputs: BacktestInputs,
    private readonly market: BacktestMarket,
  ) {
    // `runBacktest` refused inputs with any of these missing; this narrows their types.
    if (
      inputs.tickers === null ||
      inputs.rules?.entry == null ||
      inputs.rules.cutoffs === null ||
      inputs.fill === null
    ) {
      throw new RangeError("Validation: the inputs were not validated. (Parameter 'inputs')");
    }
    this.entry = inputs.rules.entry;
    this.cutoffs = inputs.rules.cutoffs;
    this.fill = inputs.fill;
    this.cash = inputs.startingCash;
    this.books = [...new Set(inputs.tickers)].sort(compareOrdinal).map((ticker) => new Book(ticker));
  }

  private get reserved(): Decimal {
    let sum = zero;
    for (const book of this.books) {
      sum = sum.add(book.held?.right === OptionRight.put ? collateralValue(book.held.strike, backtestContracts) : zero);
    }
    return sum;
  }

  *sessions(): Generator<void, BacktestResult> {
    // Setup yields as the sessions do, so a large market does not hold the loop before the first slice.
    for (const book of this.books) {
      yield* book.load(this.inputs, this.market);
    }
    const dayNumbers = [...new Set(this.books.flatMap((book) => [...book.closes.keys()]))].sort((a, b) => a - b);
    const days = dayNumbers.map((dayNumber) => DateOnly.fromDayNumber(dayNumber));
    const equity: EquityPoint[] = [];
    for (const day of days) {
      for (const book of this.books) {
        this.session(book, day);
      }
      equity.push({ date: day, equity: this.equity() });
      yield;
    }

    for (const book of this.books) {
      if (book.cycle !== null) {
        this.cycles.push(book.cycle.build(null));
      }
    }

    const startingCash = this.inputs.startingCash;
    const ending = equity.at(-1)?.equity ?? startingCash;
    // Compounded from the exact return, so the annualized figure is not the rounded one raised to a power.
    const exact = ending.subtract(startingCash).divide(startingCash);
    const cycles = [...this.cycles].sort(
      (a, b) => a.openedOn.dayNumber - b.openedOn.dayNumber || compareOrdinal(a.underlying, b.underlying),
    );
    return {
      cycles,
      equity,
      endingEquity: ending,
      totalReturn: roundRatio(exact),
      annualizedReturn: annualized(exact, days),
      maxDrawdown: this.maxDrawdown(equity),
      assignmentCount: this.assignments,
      calledAwayCount: this.calledAway,
      closedCycleCount: this.cycles.filter((cycle) => cycle.closedOn !== null).length,
      tradingDays: days.length,
      dataFrom: days[0] ?? null,
      dataTo: days.at(-1) ?? null,
      assumptions: backtestAssumptions(this.fill),
    };
  }

  private session(book: Book, day: DateOnly): void {
    const close = book.closes.get(day.dayNumber);
    if (close === undefined) {
      return;
    }

    this.creditDividends(book, day);
    let traded = false;
    const held = book.held;
    if (held !== null) {
      if (day.dayNumber >= held.expiry.dayNumber) {
        // A session missed at expiry settles on the last close at or before it.
        this.settle(book, day, day.dayNumber === held.expiry.dayNumber ? close : required(book.lastClose));
        traded = true;
      } else {
        const bar = book.bar(day, held);
        if (bar !== null) {
          held.mark = bar.close;
          traded = this.manage(book, day, close, bar);
        }
      }
    }

    if (!traded && book.held === null) {
      if (book.shares === 0) {
        this.sellPut(book, day, close);
      } else {
        this.sellCall(book, day, close);
      }
    }

    book.lastClose = close;
  }

  private creditDividends(book: Book, day: DateOnly): void {
    for (
      let dividend = book.dividends[book.nextDividend];
      dividend !== undefined && dividend.exDate.dayNumber <= day.dayNumber;
      dividend = book.dividends[book.nextDividend]
    ) {
      book.nextDividend += 1;
      if (book.shares > 0) {
        const amount = dividend.cash.multiply(Decimal.from(book.shares));
        this.cash = this.cash.add(amount);
        const cycle = required(book.cycle);
        cycle.dividends = cycle.dividends.add(amount);
      }
    }
  }

  private manage(book: Book, day: DateOnly, close: Decimal, bar: BacktestOptionBar): boolean {
    const held = required(book.held);
    const buy = this.fill.buyPrice(bar.close, this.spread(bar.close));
    const fired = firedCutoffs(this.cutoffs, held, day, close, buy);
    const reason = priority.find((kind) => fired.includes(kind));
    if (reason === undefined) {
      return false;
    }

    // Cash never goes below what the puts secure: the buy-back is paid from the cash they do not secure, with the
    // bought-back put's own collateral freed. When that cannot pay for it, the option is held.
    let free = this.cash.subtract(this.reserved);
    if (held.right === OptionRight.put) {
      free = free.add(collateralValue(held.strike, backtestContracts));
    }

    const debit = buy.multiply(shares).multiply(contracts).add(this.fill.commissionPerContract.multiply(contracts));
    if (free.lessThan(debit)) {
      return false;
    }

    if (reason === CutoffKind.strikeTested || reason === CutoffKind.rollAtDaysToExpiry) {
      // A put rolled into needs its collateral in what is left after the buy-back, before its own premium.
      const budget = held.right === OptionRight.put ? free.subtract(debit) : null;
      const next = this.best(book, day, held.right, budget, held);
      if (next !== null) {
        this.roll(book, day, close, buy, reason, next);
        return true;
      }
    }

    this.buyToClose(book, day, close, buy, reason);
    return true;
  }

  private sellPut(book: Book, day: DateOnly, close: Decimal): void {
    const put = this.best(book, day, OptionRight.put, this.cash.subtract(this.reserved), null);
    if (put === null) {
      return;
    }

    const cycle = new CycleBuilder(book.ticker, day);
    cycle.collateral = collateralValue(put.bar.strike, backtestContracts);
    book.cycle = cycle;
    this.sell(book, day, close, put, LegKind.sellCashSecuredPut);
  }

  private sellCall(book: Book, day: DateOnly, close: Decimal): void {
    const call = this.best(book, day, OptionRight.call, null, null);
    if (call !== null) {
      this.sell(book, day, close, call, LegKind.sellCoveredCall);
    }
  }

  private sell(book: Book, day: DateOnly, close: Decimal, choice: Choice, kind: LegKind): void {
    const fees = this.fill.commissionPerContract.multiply(contracts);
    const credit = choice.sell.multiply(shares).multiply(contracts).subtract(fees);
    this.cash = this.cash.add(credit);
    const cycle = required(book.cycle);
    cycle.netPremium = cycle.netPremium.add(credit);
    const { bar } = choice;
    book.held = new Held(bar.right, bar.strike, bar.expiry, choice.sell, bar.close);
    cycle.legs.push(leg(day, kind, bar.right, bar.strike, bar.expiry, choice.sell, fees, close));
  }

  private buyToClose(book: Book, day: DateOnly, close: Decimal, buy: Decimal, reason: CutoffKind): void {
    const held = required(book.held);
    const fees = this.fill.commissionPerContract.multiply(contracts);
    const debit = buy.multiply(shares).multiply(contracts).add(fees);
    this.cash = this.cash.subtract(debit);
    const cycle = required(book.cycle);
    cycle.netPremium = cycle.netPremium.subtract(debit);
    cycle.legs.push(leg(day, LegKind.buyToClose, held.right, held.strike, held.expiry, buy, fees, close, { reason }));
    book.held = null;
    if (held.right === OptionRight.put) {
      this.close(book, day);
    }
  }

  private roll(book: Book, day: DateOnly, close: Decimal, buy: Decimal, reason: CutoffKind, next: Choice): void {
    const held = required(book.held);
    const fees = two.multiply(this.fill.commissionPerContract).multiply(contracts);
    const net = next.sell.subtract(buy).multiply(shares).multiply(contracts).subtract(fees);
    this.cash = this.cash.add(net);
    const cycle = required(book.cycle);
    cycle.netPremium = cycle.netPremium.add(net);
    if (held.right === OptionRight.put) {
      cycle.collateral = max(cycle.collateral, collateralValue(next.bar.strike, backtestContracts));
    }

    const { bar } = next;
    cycle.legs.push(
      leg(day, LegKind.roll, bar.right, bar.strike, bar.expiry, next.sell, fees, close, {
        reason,
        buyBackPerShare: buy,
        rolledFromStrike: held.strike,
        rolledFromExpiry: held.expiry,
      }),
    );
    book.held = new Held(bar.right, bar.strike, bar.expiry, next.sell, bar.close);
  }

  private settle(book: Book, day: DateOnly, close: Decimal): void {
    const held = required(book.held);
    const cycle = required(book.cycle);
    book.held = null;
    const count = sharesPerContract * backtestContracts;
    const shareCount = Decimal.from(count);
    if (held.right === OptionRight.put && close.lessThan(held.strike)) {
      this.cash = this.cash.subtract(held.strike.multiply(shareCount));
      book.shares = count;
      book.shareCost = held.strike;
      this.assignments += 1;
      cycle.legs.push(leg(day, LegKind.assignment, held.right, held.strike, held.expiry, zero, zero, close));
      return;
    }

    if (held.right === OptionRight.call && held.strike.lessThan(close)) {
      this.cash = this.cash.add(held.strike.multiply(shareCount));
      cycle.shareResult = cycle.shareResult.add(held.strike.subtract(book.shareCost).multiply(shareCount));
      book.shares = 0;
      this.calledAway += 1;
      cycle.legs.push(leg(day, LegKind.calledAway, held.right, held.strike, held.expiry, zero, zero, close));
      this.close(book, day);
      return;
    }

    cycle.legs.push(leg(day, LegKind.expire, held.right, held.strike, held.expiry, zero, zero, close));
    if (held.right === OptionRight.put) {
      this.close(book, day);
    }
  }

  private close(book: Book, day: DateOnly): void {
    this.cycles.push(required(book.cycle).build(day));
    book.cycle = null;
  }

  /** The best option of one right to sell this session; `budget` null is no limit, as .NET's `decimal.MaxValue`. */
  private best(
    book: Book,
    day: DateOnly,
    right: OptionRight,
    budget: Decimal | null,
    exclude: Held | null,
  ): Choice | null {
    const bars = book.options.get(day.dayNumber);
    if (bars === undefined) {
      return null;
    }

    const choices: Choice[] = [];
    for (const bar of bars) {
      if (bar.right !== right || !zero.lessThan(bar.strike) || !zero.lessThan(bar.close)) {
        continue;
      }
      if (exclude !== null && bar.expiry.dayNumber === exclude.expiry.dayNumber && bar.strike.equals(exclude.strike)) {
        continue;
      }
      const choice = this.choose(book, day, bar, budget);
      if (choice !== null) {
        choices.push(choice);
      }
    }

    choices.sort(
      (a, b) =>
        compareDecimal(b.annualized, a.annualized) ||
        a.bar.expiry.dayNumber - b.bar.expiry.dayNumber ||
        compareDecimal(a.bar.strike, b.bar.strike),
    );
    return choices[0] ?? null;
  }

  private choose(book: Book, day: DateOnly, bar: BacktestOptionBar, budget: Decimal | null): Choice | null {
    const dte = bar.expiry.dayNumber - day.dayNumber;
    const mid = bar.close;
    const spread = this.spread(mid);
    const halfSpread = spread.divide(two);
    const check = this.entry.checkDecimals({
      daysToExpiry: dte,
      delta: bar.delta,
      openInterest: null,
      bid: mid.subtract(halfSpread),
      ask: mid.add(halfSpread),
    });
    if (!check.failed.every((rule) => rule === EntryRule.openInterest)) {
      return null;
    }

    // A sale must bring in more than its commission costs: one that does not would take its fee out of the cash the
    // puts secure, and cash would go below 0 at assignment. That holds for a put, a call and a roll's new leg.
    const sell = this.fill.sellPrice(mid, spread);
    if (sell.multiply(shares).subtract(this.fill.commissionPerContract).multiply(contracts).lessThanOrEqual(zero)) {
      return null;
    }

    let annualizedReturn: Decimal | null;
    if (bar.right === OptionRight.put) {
      if (budget !== null && budget.lessThan(collateralValue(bar.strike, backtestContracts))) {
        return null;
      }
      annualizedReturn = cashSecuredPutAnnualizedReturnValue(mid, bar.strike, backtestContracts, dte, zero);
    } else {
      annualizedReturn = coveredCallAnnualizedReturnValue(mid, book.shareCost, backtestContracts, dte, zero);
    }

    return annualizedReturn === null ? null : { bar, sell, annualized: annualizedReturn };
  }

  private spread(mid: Decimal): Decimal {
    return mid.multiply(this.inputs.spreadPercent).divide(hundred);
  }

  private equity(): Decimal {
    let sum = zero;
    for (const book of this.books) {
      const sharesValue = Decimal.from(book.shares).multiply(book.lastClose ?? zero);
      const optionValue = book.held === null ? zero : book.held.mark.multiply(shares).multiply(contracts);
      sum = sum.add(sharesValue.subtract(optionValue));
    }
    return this.cash.add(sum);
  }

  private maxDrawdown(equity: readonly EquityPoint[]): Decimal {
    let peak = this.inputs.startingCash;
    let worst = zero;
    for (const point of equity) {
      peak = max(peak, point.equity);
      worst = max(worst, peak.subtract(point.equity).divide(peak));
    }
    return roundRatio(worst);
  }
}

function annualized(total: Decimal, days: readonly DateOnly[]): Decimal | null {
  const first = days[0];
  const last = days.at(-1);
  if (days.length < 2 || first === undefined || last === undefined || one.add(total).lessThanOrEqual(zero)) {
    return null;
  }

  const span = last.dayNumber - first.dayNumber;
  // .NET raises (double)(1 + total) to 365 / span in doubles and converts the result back to decimal.
  return roundRatio(decimalFromDouble(Math.pow(Number(one.add(total).toString()), 365 / span) - 1));
}

function leg(
  date: DateOnly,
  kind: LegKind,
  right: OptionRight,
  strike: Decimal,
  expiry: DateOnly,
  pricePerShare: Decimal,
  fees: Decimal,
  underlyingClose: Decimal,
  roll: {
    reason?: CutoffKind;
    buyBackPerShare?: Decimal;
    rolledFromStrike?: Decimal;
    rolledFromExpiry?: DateOnly;
  } = {},
): SimulatedLeg {
  return {
    date,
    kind,
    right,
    strike,
    expiry,
    contracts: backtestContracts,
    pricePerShare,
    fees,
    underlyingClose,
    reason: roll.reason ?? null,
    buyBackPerShare: roll.buyBackPerShare ?? null,
    rolledFromStrike: roll.rolledFromStrike ?? null,
    rolledFromExpiry: roll.rolledFromExpiry ?? null,
  };
}

/** A value the run's own state guarantees; its absence is a bug, not an input fault. */
function required<T>(value: T | null): T {
  if (value === null) {
    throw new Error("The backtest's state is inconsistent.");
  }
  return value;
}

function compareDecimal(a: Decimal, b: Decimal): number {
  return a.lessThan(b) ? -1 : b.lessThan(a) ? 1 : 0;
}

/** .NET's `StringComparer.Ordinal`: UTF-16 code units, as JavaScript's `<` compares them. */
function compareOrdinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function max(a: Decimal, b: Decimal): Decimal {
  return a.lessThan(b) ? b : a;
}

/** .NET `Math.Round(value, places, MidpointRounding.ToEven)`. */
function roundHalfEven(value: Decimal, places: number): Decimal {
  if (value.scale <= places) {
    return value;
  }
  const divisor = 10n ** BigInt(value.scale - places);
  const negative = value.coefficient < 0n;
  const magnitude = negative ? -value.coefficient : value.coefficient;
  let kept = magnitude / divisor;
  const twice = (magnitude % divisor) * 2n;
  if (twice > divisor || (twice === divisor && kept % 2n === 1n)) {
    kept += 1n;
  }
  return Decimal.parse(`${negative ? "-" : ""}${kept.toString()}e-${String(places)}`);
}

/**
 * .NET's `(decimal)double`: at most 15 significant digits, and an overflow for a value that is not finite or is past
 * `decimal.MaxValue`; below 1e-28 it is 0.
 */
function decimalFromDouble(value: number): Decimal {
  if (!Number.isFinite(value) || Math.abs(value) >= 7.9228162514264338e28) {
    throw new RangeError("Value was either too large or too small for a Decimal.");
  }
  if (Math.abs(value) < 1e-28) {
    return zero;
  }
  return Decimal.parse(value.toPrecision(15));
}

/**
 * A decimal as .NET's custom format `0.##` (`minPlaces` 0, `maxPlaces` 2) or `0.00##` (2 and 4) writes it with the
 * invariant culture: rounded half away from zero to `maxPlaces`, then trailing zeros dropped down to `minPlaces`.
 */
function formatDecimal(value: Decimal, minPlaces: number, maxPlaces: number): string {
  const negative = value.coefficient < 0n;
  let magnitude = negative ? -value.coefficient : value.coefficient;
  let scale = value.scale;
  if (scale > maxPlaces) {
    const divisor = 10n ** BigInt(scale - maxPlaces);
    const remainder = magnitude % divisor;
    magnitude /= divisor;
    if (remainder * 2n >= divisor) {
      magnitude += 1n;
    }
    scale = maxPlaces;
  }
  const digits = magnitude.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  let fraction = digits.slice(digits.length - scale);
  while (fraction.length > minPlaces && fraction.endsWith("0")) {
    fraction = fraction.slice(0, -1);
  }
  fraction = fraction.padEnd(minPlaces, "0");
  const sign = negative && magnitude !== 0n ? "-" : "";
  return fraction.length === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}
