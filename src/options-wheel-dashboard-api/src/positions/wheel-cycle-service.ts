import { LegKind } from "../ledger/leg-kind.js";
import { Ticker } from "../market-data/ticker.js";
import { Decimal } from "../rules/decimal.js";
import { readCyclePrices, type CyclePriceRequest } from "./cycle-prices.js";
import { CycleStore, type CycleFilterName, type CycleRow, type LegRow, type RevisionRow } from "./cycle-store.js";
import { buildCycleView, emptyPrices, legRevisionJson, revisionJson, ruleJson, storedLegInput } from "./cycle-view.js";
import { LegInput } from "./leg-input.js";
import { resolveLegSequence, type ResolvedLeg } from "./leg-sequence.js";
import { marketDate } from "./market-date.js";
import { PositionsException } from "./positions-exception.js";
import { type MarketDataProvider } from "../market-data/types.js";

const maxReason = 200;
const defaultName = "Default";
const maxLimit = 200;
const defaultLimit = 50;
const newLegId = "0";
/** At most this many cycles read their prices at once, so a full page does not fan out up to 600 provider calls. */
const priceReadConcurrency = 8;
/**
 * One deadline for a request's price reads, however many cycles it shows: a read not back by then is null and its
 * cycle is still shown, so a page of 200 answers within this budget rather than 200 budgets.
 */
const priceBudgetMs = 5_000;

export interface OpenCycle {
  readonly underlying: string;
  readonly ruleSetId: string | null;
  readonly scanCandidateId: string | null;
  readonly firstLeg: LegInput;
}

/** The positions service over the Kysely store. Writes record trades already made. */
export class WheelCycleService {
  constructor(
    private readonly store: CycleStore,
    private readonly market: MarketDataProvider,
    private readonly now: () => Date = () => new Date(),
    /** The request's price deadline; tests shorten it. */
    private readonly priceBudget: number = priceBudgetMs,
  ) {}

  close(): Promise<void> {
    return this.store.close();
  }

  async list(filter: CycleFilterName, limit: number, cursor: string | null): Promise<Record<string, unknown>> {
    if (limit < 1 || limit > maxLimit) {
      throw PositionsException.validation("limit", `The limit must be between 1 and ${String(maxLimit)}.`);
    }
    const ids = await this.store.listIds(filter, limit + 1, cursor);
    const page = ids.slice(0, limit);
    const cycles: CycleRow[] = [];
    for (const id of page) {
      const cycle = await this.store.load(id);
      if (cycle !== null) {
        cycles.push(cycle);
      }
    }
    // The page is read from the database one cycle at a time; the prices are read a few cycles at a time, all
    // against one deadline, which starts once the page is loaded.
    const deadline = AbortSignal.timeout(this.priceBudget);
    const items = await mapBounded(cycles, priceReadConcurrency, (cycle) => this.view(cycle, deadline));
    return { items, nextCursor: ids.length > limit ? Number(page[page.length - 1]) : null };
  }

  async get(cycleId: string): Promise<Record<string, unknown>> {
    return this.view(await this.find(cycleId));
  }

  async open(request: OpenCycle): Promise<Record<string, unknown>> {
    const underlying = request.underlying.trim().toUpperCase();
    if (underlying.length === 0 || underlying.length > 16 || Ticker.tryParse(underlying) === undefined) {
      throw PositionsException.validation("underlying", "Enter the ticker.");
    }
    resolveLegSequence([request.firstLeg], 0);
    const rule = request.ruleSetId === null ? await this.defaultRule() : await this.ruleOrThrow(request.ruleSetId);
    const candidate =
      request.scanCandidateId === null ? null : await this.candidateOrThrow(request.scanCandidateId, underlying);
    const cycle = await this.store.transaction(async (store) => {
      const id = await store.insertCycle({
        underlying,
        openedAt: request.firstLeg.filledAt,
        savedRuleSetId: rule.id,
        scanCandidateId: candidate?.id ?? null,
      });
      const leg = blankLeg(underlying);
      const sequence = resolveLegSequence([request.firstLeg], 0);
      const resolved = sequence.legs[0];
      if (resolved === undefined) {
        throw new Error("The opening leg did not resolve.");
      }
      applyResolved(leg, resolved, null);
      leg.id = await store.insertLeg(id, leg);
      const remembered = [moneyOf(leg)];
      const loaded = await store.load(id);
      if (loaded === null) {
        throw new Error("The cycle was not stored.");
      }
      restoreMoney(loaded, remembered);
      return loaded;
    });
    return this.view(cycle);
  }

  async recordLeg(cycleId: string, input: LegInput): Promise<Record<string, unknown>> {
    return this.write(cycleId, async (store, cycle) => {
      const added = blankLeg(cycle.underlying);
      cycle.legs.push(added);
      await this.replace(store, cycle, added, input);
    });
  }

  async editLeg(cycleId: string, legId: string, input: LegInput): Promise<Record<string, unknown>> {
    return this.write(cycleId, async (store, cycle) => {
      const edited = legOf(cycle, legId);
      if (edited.voidedAt !== null) {
        throw PositionsException.validation("leg", "The leg is void; restore it before editing it.");
      }
      const prior = snapshot(edited, "edited", this.now(), null);
      this.preview(cycle, edited, input);
      await store.insertLegRevision(edited.id, prior);
      await this.replace(store, cycle, edited, input);
    });
  }

  async voidLeg(cycleId: string, legId: string, reason: string | null): Promise<Record<string, unknown>> {
    const why = cleanReason(reason);
    return this.write(cycleId, async (store, cycle) => {
      const voided = legOf(cycle, legId);
      if (voided.voidedAt !== null) {
        return;
      }
      const counted = cycle.legs.filter((leg) => leg !== voided && leg.voidedAt === null);
      if (counted.length === 0) {
        throw PositionsException.validation("legs", "A cycle keeps at least one leg; void the cycle instead.");
      }
      resolveLegSequence(counted.map(storedLegInput));
      const prior = snapshot(voided, "voided", this.now(), why);
      await this.settle(store, cycle, counted, null);
      await store.insertLegRevision(voided.id, prior);
      voided.voidedAt = this.now();
      voided.voidReason = why;
      await store.updateLeg(voided);
    });
  }

  async restoreLeg(cycleId: string, legId: string): Promise<Record<string, unknown>> {
    return this.write(cycleId, async (store, cycle) => {
      const restored = legOf(cycle, legId);
      if (restored.voidedAt === null) {
        return;
      }
      const counted = cycle.legs.filter((leg) => leg === restored || leg.voidedAt === null).sort(byFill);
      const focus = counted.indexOf(restored);
      await store.insertLegRevision(restored.id, snapshot(restored, "restored", this.now(), null));
      const sequence = resolveLegSequence(counted.map(storedLegInput), focus);
      await this.storeResolved(store, cycle, counted, sequence.legs, sequence.summary.isClosed, restored);
      restored.voidedAt = null;
      restored.voidReason = null;
      await store.updateLeg(restored);
    });
  }

  async voidCycle(cycleId: string, reason: string | null): Promise<Record<string, unknown>> {
    const why = cleanReason(reason);
    return this.write(
      cycleId,
      async (store, cycle) => {
        if (cycle.voidedAt === null) {
          const changedAt = this.now();
          await store.insertCycleRevision(cycle.id, "voided", changedAt, why);
          cycle.voidedAt = changedAt;
          cycle.voidReason = why;
          await store.updateCycle(cycle);
        }
      },
      true,
    );
  }

  async restoreCycle(cycleId: string): Promise<Record<string, unknown>> {
    return this.write(
      cycleId,
      async (store, cycle) => {
        if (cycle.voidedAt !== null) {
          await store.insertCycleRevision(cycle.id, "restored", this.now(), cycle.voidReason);
          cycle.voidedAt = null;
          cycle.voidReason = null;
          await store.updateCycle(cycle);
        }
      },
      true,
    );
  }

  async listCycleRevisions(cycleId: string): Promise<Record<string, unknown>[]> {
    const cycle = await this.find(cycleId);
    return cycle.revisions.map(revisionJson);
  }

  async listLegRevisions(cycleId: string, legId: string): Promise<Record<string, unknown>[]> {
    const cycle = await this.store.load(cycleId);
    const leg = cycle?.legs.find((item) => item.id === legId);
    if (cycle === null || leg === undefined) {
      throw PositionsException.notFound("the cycle has no leg with that id.");
    }
    return [...leg.revisions]
      .sort((left, right) => left.changedAt.getTime() - right.changedAt.getTime() || Number(left.id) - Number(right.id))
      .map(legRevisionJson);
  }

  async link(cycleId: string, scanCandidateId: string | null): Promise<Record<string, unknown>> {
    return this.write(
      cycleId,
      async (store, cycle) => {
        if (cycle.voidedAt !== null) {
          throw PositionsException.validation("cycle", "The cycle is void; restore it first.");
        }
        const candidate =
          scanCandidateId === null ? null : await this.candidateOrThrow(scanCandidateId, cycle.underlying);
        cycle.scanCandidate = candidate;
        cycle.scanCandidateId = candidate?.id ?? null;
        await store.updateCycle(cycle);
      },
      true,
    );
  }

  async listRules(): Promise<Record<string, unknown>[]> {
    const rules = await this.store.listRules();
    return rules.map((rule) => ({ id: Number(rule.id), name: rule.name, rules: ruleJson(rule) }));
  }

  private async write(
    cycleId: string,
    change: (store: CycleStore, cycle: CycleRow) => Promise<void>,
    allowVoid = false,
  ): Promise<Record<string, unknown>> {
    const viewed = await this.store.transaction(async (store) => {
      await store.lock(cycleId);
      const cycle = await store.load(cycleId);
      if (cycle === null) {
        throw PositionsException.notFound("no cycle has that id.");
      }
      if (cycle.voidedAt !== null && !allowVoid) {
        throw PositionsException.validation("cycle", "The cycle is void; restore it first.");
      }
      await change(store, cycle);
      const remembered = cycle.legs.map(moneyOf);
      const loaded = (await store.load(cycleId)) ?? cycle;
      restoreMoney(loaded, remembered);
      return loaded;
    });
    return this.view(viewed);
  }

  private async replace(store: CycleStore, cycle: CycleRow, acted: LegRow, input: LegInput): Promise<void> {
    const filled = new LegInput(
      input.kind,
      input.filledAt,
      input.fees,
      input.contracts,
      input.strike,
      input.expiry,
      input.premiumPerShare,
      input.buyBackPerShare,
      input.salePricePerShare,
    );
    this.preview(cycle, acted, input);
    const ranked = cycle.legs.filter((leg) => leg === acted || leg.voidedAt === null).sort(byFill);
    const focus = ranked.indexOf(acted);
    const inputs = ranked.map((leg) => (leg === acted ? filled : storedLegInput(leg)));
    const sequence = resolveLegSequence(inputs, focus);
    await this.storeResolved(store, cycle, ranked, sequence.legs, sequence.summary.isClosed, acted);
  }

  private async settle(store: CycleStore, cycle: CycleRow, legs: LegRow[], acted: LegRow | null): Promise<void> {
    const sequence = resolveLegSequence(legs.map(storedLegInput));
    await this.storeResolved(store, cycle, legs, sequence.legs, sequence.summary.isClosed, acted);
  }

  private async storeResolved(
    store: CycleStore,
    cycle: CycleRow,
    legs: LegRow[],
    resolved: readonly ResolvedLeg[],
    closed: boolean,
    acted: LegRow | null,
  ): Promise<void> {
    const now = this.now();
    for (let index = 0; index < legs.length; index += 1) {
      const leg = legs[index];
      const next = resolved[index];
      if (leg === undefined || next === undefined) {
        continue;
      }
      if (leg !== acted && leg.id !== newLegId && differs(leg, next)) {
        await store.insertLegRevision(leg.id, snapshot(leg, "adjusted", now, null));
      }
      applyResolved(leg, next, null);
      if (leg.id === newLegId) {
        leg.id = await store.insertLeg(cycle.id, leg);
      }
    }
    for (let index = 0; index < legs.length; index += 1) {
      const leg = legs[index];
      const next = resolved[index];
      if (leg === undefined || next === undefined) {
        continue;
      }
      leg.replacesLegId = next.replacesIndex === null ? null : (legs[next.replacesIndex]?.id ?? null);
      await store.updateLeg(leg);
    }
    const first = legs[0];
    const last = legs[legs.length - 1];
    if (first !== undefined) {
      cycle.openedAt = first.filledAt;
    }
    cycle.closedAt = closed && last !== undefined ? last.filledAt : null;
    await store.updateCycle(cycle);
  }

  /** The cycle's view; its prices are read before `deadline`, which is the request's own when none is given. */
  private async view(
    cycle: CycleRow,
    deadline: AbortSignal = AbortSignal.timeout(this.priceBudget),
  ): Promise<Record<string, unknown>> {
    const asOf = marketDate(this.now());
    let prices = emptyPrices;
    if (cycle.closedAt === null && cycle.voidedAt === null) {
      const counted = cycle.legs.filter((leg) => leg.voidedAt === null);
      const summary = resolveLegSequence(counted.map(storedLegInput), Math.max(counted.length - 1, 0)).summary;
      const request: CyclePriceRequest = {
        underlying: cycle.underlying,
        openedOn: marketDate(cycle.openedAt),
        openOption: summary.openOption,
        needsEntry: cycle.scanCandidate === null,
      };
      prices = await readCyclePrices(this.market, request, deadline);
    }
    return buildCycleView(cycle, prices, asOf);
  }

  private preview(cycle: CycleRow, acted: LegRow, input: LegInput): void {
    acted.filledAt = input.filledAt;
    const ranked = cycle.legs.filter((leg) => leg === acted || leg.voidedAt === null).sort(byFill);
    const inputs = ranked.map((leg) => (leg === acted ? input : storedLegInput(leg)));
    resolveLegSequence(inputs, ranked.indexOf(acted));
  }

  private async find(cycleId: string): Promise<CycleRow> {
    const cycle = await this.store.load(cycleId);
    if (cycle === null) {
      throw PositionsException.notFound("no cycle has that id.");
    }
    return cycle;
  }

  private async defaultRule() {
    return (await this.store.ruleByName(defaultName)) ?? (await this.store.insertDefaultRule(this.now()));
  }

  private async ruleOrThrow(id: string) {
    const rule = await this.store.ruleById(id);
    if (rule === null) {
      throw PositionsException.validation("ruleSetId", "No saved rule set has that id.");
    }
    return rule;
  }

  private async candidateOrThrow(id: string, underlying: string) {
    const candidate = await this.store.candidateById(id);
    if (candidate === null) {
      throw PositionsException.validation("scanCandidateId", "No scan candidate has that id.");
    }
    if (candidate.underlying !== underlying) {
      throw PositionsException.validation("scanCandidateId", "The scan candidate is for another ticker.");
    }
    return candidate;
  }
}

export { defaultLimit, maxLimit, priceBudgetMs, priceReadConcurrency };

/** `items.map(read)`, in order, with no more than `bound` reads pending at once. */
export async function mapBounded<T, R>(
  items: readonly T[],
  bound: number,
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const queue = items.map((item, index) => ({ item, index }));
  const worker = async (): Promise<void> => {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
      results[job.index] = await read(job.item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(bound, items.length) }, worker));
  return results;
}

function moneyOf(leg: LegRow): Pick<LegRow, "id" | "strike" | "premiumPerShare" | "buyBackPerShare" | "fees"> {
  return {
    id: leg.id,
    strike: leg.strike,
    premiumPerShare: leg.premiumPerShare,
    buyBackPerShare: leg.buyBackPerShare,
    fees: leg.fees,
  };
}

/** The write response shows the value before `numeric(18,6)` rounds it. A later read uses the column. */
function restoreMoney(
  cycle: CycleRow,
  remembered: readonly Pick<LegRow, "id" | "strike" | "premiumPerShare" | "buyBackPerShare" | "fees">[],
): void {
  for (const leg of cycle.legs) {
    const prior = remembered.find((item) => item.id === leg.id);
    if (prior === undefined) {
      continue;
    }
    leg.strike = prior.strike;
    leg.premiumPerShare = prior.premiumPerShare;
    leg.buyBackPerShare = prior.buyBackPerShare;
    leg.fees = prior.fees;
  }
}

function blankLeg(underlying: string): LegRow {
  return {
    id: newLegId,
    kind: LegKind.sellCashSecuredPut,
    right: "put",
    strike: "0",
    expiry: "0001-01-01",
    contracts: 0,
    premiumPerShare: "0",
    buyBackPerShare: "0",
    fees: "0",
    filledAt: new Date(0),
    underlying,
    replacesLegId: null,
    voidedAt: null,
    voidReason: null,
    revisions: [],
  };
}

function applyResolved(leg: LegRow, resolved: ResolvedLeg, replaces: string | null): void {
  leg.kind = resolved.kind;
  leg.right = resolved.right;
  leg.strike = resolved.strike.toString();
  leg.expiry = resolved.expiry.toString();
  leg.contracts = resolved.contracts;
  leg.premiumPerShare = resolved.premiumPerShare.toString();
  leg.buyBackPerShare = resolved.buyBackPerShare.toString();
  leg.fees = resolved.fees.toString();
  leg.filledAt = new Date(resolved.filledAt.getTime());
  leg.replacesLegId = replaces;
}

function differs(leg: LegRow, resolved: ResolvedLeg): boolean {
  return (
    leg.kind !== resolved.kind ||
    leg.right !== resolved.right ||
    !Decimal.parse(leg.strike).equals(resolved.strike) ||
    leg.expiry !== resolved.expiry.toString() ||
    leg.contracts !== resolved.contracts ||
    !Decimal.parse(leg.premiumPerShare).equals(resolved.premiumPerShare) ||
    !Decimal.parse(leg.buyBackPerShare).equals(resolved.buyBackPerShare) ||
    !Decimal.parse(leg.fees).equals(resolved.fees) ||
    leg.filledAt.getTime() !== resolved.filledAt.getTime()
  );
}

function snapshot(leg: LegRow, change: string, changedAt: Date, reason: string | null): RevisionRow {
  return {
    id: "0",
    change,
    changedAt,
    reason,
    kind: leg.kind,
    filledAt: leg.filledAt,
    right: leg.right,
    strike: leg.strike,
    expiry: leg.expiry,
    contracts: leg.contracts,
    premiumPerShare: leg.premiumPerShare,
    buyBackPerShare: leg.buyBackPerShare,
    fees: leg.fees,
  };
}

function legOf(cycle: CycleRow, legId: string): LegRow {
  const leg = cycle.legs.find((item) => item.id === legId);
  if (leg === undefined) {
    throw PositionsException.notFound("the cycle has no leg with that id.");
  }
  return leg;
}

function cleanReason(reason: string | null): string | null {
  const trimmed = reason?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > maxReason) {
    throw PositionsException.validation("reason", `The reason must be ${String(maxReason)} characters or fewer.`);
  }
  return trimmed;
}

function byFill(left: LegRow, right: LegRow): number {
  const time = left.filledAt.getTime() - right.filledAt.getTime();
  if (time !== 0) {
    return time;
  }
  const leftId = left.id === newLegId ? Number.MAX_SAFE_INTEGER : Number(left.id);
  const rightId = right.id === newLegId ? Number.MAX_SAFE_INTEGER : Number(right.id);
  return leftId - rightId;
}
