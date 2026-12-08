import { describe, expect, it } from "vitest";

import { LegKind } from "../ledger/leg-kind.js";
import { DateOnly } from "../market-data/date-only.js";
import { MarketDataError, MarketDataErrorKind, type MarketDataProvider } from "../market-data/types.js";
import { LegInput } from "./leg-input.js";
import { type CandidateRow, type CycleRow, type CycleStore, type LegRow, type RuleRow } from "./cycle-store.js";
import { WheelCycleService, mapBounded, maxLimit, priceReadConcurrency } from "./wheel-cycle-service.js";
import { PositionsException } from "./positions-exception.js";

const clock = new Date("2026-03-10T15:00:00.000Z");
const march = DateOnly.of(2026, 3, 20);

function rule(): RuleRow {
  return {
    id: "1",
    name: "Default",
    createdAt: clock,
    profitTakePercent: "50",
    rollAtDaysToExpiry: 21,
    rollWhenStrikeTested: true,
    stopLossMultiple: "2",
    maxDaysToExpiry: 45,
    maxDelta: "0.3",
    maxSpreadPercent: "10",
    minDaysToExpiry: 30,
    minDelta: "0.2",
    minOpenInterest: 100,
  };
}

function leg(overrides: Partial<LegRow> = {}): LegRow {
  return {
    id: "10",
    kind: LegKind.sellCashSecuredPut,
    right: "put",
    strike: "110",
    expiry: "2026-03-20",
    contracts: 1,
    premiumPerShare: "2.1",
    buyBackPerShare: "0",
    fees: "0.65",
    filledAt: new Date("2026-03-02T15:00:00.000Z"),
    underlying: "ACME",
    replacesLegId: null,
    voidedAt: null,
    voidReason: null,
    revisions: [],
    ...overrides,
  };
}

function cycle(overrides: Partial<CycleRow> = {}): CycleRow {
  return {
    id: "7",
    underlying: "ACME",
    openedAt: new Date("2026-03-02T15:00:00.000Z"),
    closedAt: null,
    voidedAt: null,
    voidReason: null,
    savedRuleSetId: "1",
    scanCandidateId: null,
    ruleSet: rule(),
    scanCandidate: null,
    legs: [leg()],
    revisions: [],
    ...overrides,
  };
}

class FakeStore {
  row = cycle();
  revisionInserts = 0;
  readonly candidate: CandidateRow = {
    id: "4",
    underlying: "OTHER",
    quotedAt: clock,
    underlyingPrice: "100",
    freshness: "simulated",
  };

  transaction<T>(run: (store: FakeStore) => Promise<T>): Promise<T> {
    return run(this);
  }

  lock(): Promise<void> {
    return Promise.resolve();
  }

  load(): Promise<CycleRow | null> {
    return Promise.resolve(this.row);
  }

  updateCycle(row: CycleRow): Promise<void> {
    this.row = row;
    return Promise.resolve();
  }

  updateLeg(updated: LegRow): Promise<void> {
    this.row.legs = this.row.legs.map((item) => (item.id === updated.id ? updated : item));
    return Promise.resolve();
  }

  insertLeg(_cycleId: string, added: LegRow): Promise<string> {
    added.id = "11";
    added.underlying = this.row.underlying;
    this.row.legs = [...this.row.legs.filter((item) => item.id !== "0"), added];
    return Promise.resolve(added.id);
  }

  insertLegRevision(): Promise<void> {
    this.revisionInserts += 1;
    return Promise.resolve();
  }

  insertCycleRevision(): Promise<void> {
    return Promise.resolve();
  }

  candidateById(): Promise<CandidateRow | null> {
    return Promise.resolve(this.candidate);
  }

  listIds(): Promise<string[]> {
    return Promise.resolve(["2", "1"]);
  }
}

function service(store: FakeStore): WheelCycleService {
  const market = {
    getLatestStockQuote: () =>
      Promise.resolve({ last: 100, bid: 1, ask: 1, provenance: { freshness: "Live", asOf: clock } }),
    getOptionChain: () => Promise.resolve([]),
    getDailyBars: () => Promise.resolve([]),
  };
  return new WheelCycleService(store as unknown as CycleStore, market as unknown as MarketDataProvider, () => clock);
}

const put = new LegInput(LegKind.sellCashSecuredPut, new Date("2026-03-02T15:00:00.000Z"), 0.65, 1, 111, march, 2.1);

describe("wheel cycle service guards", () => {
  it("should refuse to edit a void leg and should not write a revision", async () => {
    const store = new FakeStore();
    if (store.row.legs[0] !== undefined) {
      store.row.legs[0].voidedAt = clock;
    }
    await expect(service(store).editLeg("7", "10", put)).rejects.toBeInstanceOf(PositionsException);
    expect(store.revisionInserts).toBe(0);
  });

  it("should keep the last leg and ignore a second void", async () => {
    const store = new FakeStore();
    await expect(service(store).voidLeg("7", "10", "no")).rejects.toBeInstanceOf(PositionsException);
    if (store.row.legs[0] !== undefined) {
      store.row.legs.push(leg({ id: "12", kind: LegKind.expire, filledAt: new Date("2026-03-20T15:00:00.000Z") }));
    }
    await service(store).voidLeg("7", "12", "once");
    const inserts = store.revisionInserts;
    await service(store).voidLeg("7", "12", "twice");
    expect(store.revisionInserts).toBe(inserts);
  });

  it("should refuse a leg on a void cycle and a candidate for another ticker", async () => {
    const store = new FakeStore();
    store.row.voidedAt = clock;
    await expect(
      service(store).recordLeg("7", new LegInput(LegKind.expire, new Date("2026-03-20T15:00:00.000Z"), 0)),
    ).rejects.toMatchObject({ errors: { cycle: ["The cycle is void; restore it first."] } });
    await expect(service(store).link("7", null)).rejects.toMatchObject({
      errors: { cycle: ["The cycle is void; restore it first."] },
    });
    store.row.voidedAt = null;
    store.candidate.underlying = "ACME";
    await service(store).link("7", "4");
    expect(store.row.scanCandidateId).toBe("4");
    store.candidate.underlying = "OTHER";
    await expect(service(store).link("7", "4")).rejects.toMatchObject({
      errors: { scanCandidateId: ["The scan candidate is for another ticker."] },
    });
  });

  it("should ask for an entry price only when no scan candidate is linked", async () => {
    const store = new FakeStore();
    let needsEntry: boolean | undefined;
    const market = {
      getLatestStockQuote: () =>
        Promise.resolve({ last: 100, bid: null, ask: null, provenance: { freshness: "Live", asOf: clock } }),
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => {
        needsEntry = true;
        return Promise.resolve([]);
      },
    };
    const cycles = new WheelCycleService(
      store as unknown as CycleStore,
      market as unknown as MarketDataProvider,
      () => clock,
    );
    const viewed = await cycles.get("7");
    expect(needsEntry).toBe(true);
    const prices = viewed["prices"] as { underlying: { freshness: string } | null };
    expect(prices.underlying?.freshness).toBe("live");
    store.row.scanCandidate = {
      id: "4",
      underlying: "ACME",
      quotedAt: clock,
      underlyingPrice: "100",
      freshness: "simulated",
    };
    needsEntry = false;
    await cycles.get("7");
    expect(needsEntry).toBe(false);
  });

  it("should refuse a limit outside 1 to 200", async () => {
    const store = new FakeStore();
    await expect(service(store).list("all", 0, null)).rejects.toMatchObject({
      errors: { limit: ["The limit must be between 1 and 200."] },
    });
    await expect(service(store).list("all", 201, null)).rejects.toMatchObject({
      errors: { limit: ["The limit must be between 1 and 200."] },
    });
    const exact = await service(store).list("all", 2, null);
    expect(exact["nextCursor"]).toBeNull();
  });

  it("should list leg revisions oldest first", async () => {
    const store = new FakeStore();
    const first = store.row.legs[0];
    if (first !== undefined) {
      first.revisions = [
        {
          id: "2",
          change: "edited",
          changedAt: new Date("2026-03-04T00:00:00.000Z"),
          reason: null,
          kind: "sellCashSecuredPut",
          filledAt: first.filledAt,
          right: "put",
          strike: "110",
          expiry: "2026-03-20",
          contracts: 1,
          premiumPerShare: "2",
          buyBackPerShare: "0",
          fees: "0",
        },
        {
          id: "1",
          change: "edited",
          changedAt: new Date("2026-03-03T00:00:00.000Z"),
          reason: null,
          kind: "sellCashSecuredPut",
          filledAt: first.filledAt,
          right: "put",
          strike: "100",
          expiry: "2026-03-20",
          contracts: 1,
          premiumPerShare: "2",
          buyBackPerShare: "0",
          fees: "0",
        },
      ];
    }
    const listed = await service(store).listLegRevisions("7", "10");
    expect(listed.map((item) => item["id"])).toEqual([1, 2]);
  });
});

/** The ticker of the cycle at `n` (from 0): AAA, AAB, …, AAZ, ABA, … */
function tickerAt(n: number): string {
  return `A${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n % 26))}`;
}

/** A store of `count` open cycles, ids 1 to count, each on its own ticker. */
class ListStore {
  constructor(private readonly count: number) {}

  listIds(_filter: string, take: number): Promise<string[]> {
    return Promise.resolve(Array.from({ length: Math.min(take, this.count) }, (_, index) => String(index + 1)));
  }

  load(id: string): Promise<CycleRow> {
    const underlying = tickerAt(Number(id) - 1);
    return Promise.resolve(cycle({ id, underlying, legs: [leg({ id: `1${id}`, underlying })] }));
  }
}

function listed(page: Record<string, unknown>): { underlying: string; price: unknown }[] {
  return (page["items"] as Record<string, unknown>[]).map((item) => ({
    underlying: item["underlying"] as string,
    price: (item["prices"] as Record<string, unknown>)["underlying"],
  }));
}

describe("wheel cycle service price reads", () => {
  it("should list the other cycles when one ticker's price read fails, with that price null", async () => {
    const market = {
      getLatestStockQuote: (ticker: { value: string }) =>
        ticker.value === "AAB"
          ? Promise.reject(new MarketDataError(MarketDataErrorKind.unavailable, "Unavailable"))
          : Promise.resolve({ last: 100, bid: null, ask: null, provenance: { freshness: "Live", asOf: clock } }),
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => Promise.resolve([]),
    };
    const cycles = new WheelCycleService(
      new ListStore(3) as unknown as CycleStore,
      market as unknown as MarketDataProvider,
      () => clock,
    );
    const page = await cycles.list("all", 3, null);
    expect(listed(page)).toEqual([
      { underlying: "AAA", price: { value: 100, freshness: "live", asOf: "2026-03-10T15:00:00.000Z" } },
      { underlying: "AAB", price: null },
      { underlying: "AAC", price: { value: 100, freshness: "live", asOf: "2026-03-10T15:00:00.000Z" } },
    ]);
  });

  it("should read a full page's prices a few cycles at a time, in the page's order", async () => {
    let pending = 0;
    let most = 0;
    const market = {
      getLatestStockQuote: async (ticker: { value: string }) => {
        pending += 1;
        most = Math.max(most, pending);
        await new Promise((resolve) => setTimeout(resolve, 2));
        pending -= 1;
        return {
          last: ticker.value.charCodeAt(2),
          bid: null,
          ask: null,
          provenance: { freshness: "Live", asOf: clock },
        };
      },
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => Promise.resolve([]),
    };
    const cycles = new WheelCycleService(
      new ListStore(maxLimit) as unknown as CycleStore,
      market as unknown as MarketDataProvider,
      () => clock,
    );
    const page = await cycles.list("all", maxLimit, null);
    const items = listed(page);
    expect(items).toHaveLength(maxLimit);
    expect(items.map((item) => item.underlying)).toEqual(Array.from({ length: maxLimit }, (_, n) => tickerAt(n)));
    expect(items[27]?.price).toMatchObject({ value: "ABB".charCodeAt(2) });
    expect(most).toBe(priceReadConcurrency);
  });
});

describe("wheel cycle service price deadline", () => {
  it("should answer a 200-cycle page by one deadline, keeping early prices and leaving late ones null", async () => {
    const budget = 300;
    const early = 16;
    const asked: string[] = [];
    const market = {
      // The first sixteen tickers answer at once; the rest never answer and do not watch the signal.
      getLatestStockQuote: (ticker: { value: string }) => {
        asked.push(ticker.value);
        const n = (ticker.value.charCodeAt(1) - 65) * 26 + (ticker.value.charCodeAt(2) - 65);
        return n < early
          ? Promise.resolve({ last: 100, bid: null, ask: null, provenance: { freshness: "Live", asOf: clock } })
          : new Promise(() => undefined);
      },
      getOptionChain: () => Promise.resolve([]),
      getDailyBars: () => Promise.resolve([]),
    };
    const cycles = new WheelCycleService(
      new ListStore(maxLimit) as unknown as CycleStore,
      market as unknown as MarketDataProvider,
      () => clock,
      budget,
    );
    const started = performance.now();
    const items = listed(await cycles.list("all", maxLimit, null));
    const took = performance.now() - started;

    expect(took).toBeGreaterThanOrEqual(budget - 20);
    expect(took).toBeLessThan(budget * 3);
    expect(items).toHaveLength(maxLimit);
    expect(items.slice(0, early).every((item) => item.price !== null)).toBe(true);
    expect(items.slice(early).every((item) => item.price === null)).toBe(true);
    // Once the deadline has passed, the cycles still queued start no read at all.
    expect(asked.length).toBe(early + priceReadConcurrency);
  });
});

describe("mapBounded", () => {
  it("should keep the order and never start more than the bound", async () => {
    let pending = 0;
    let most = 0;
    const out = await mapBounded([5, 1, 4, 2, 3], 2, async (n) => {
      pending += 1;
      most = Math.max(most, pending);
      await new Promise((resolve) => setTimeout(resolve, n));
      pending -= 1;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
    expect(await mapBounded([], 8, () => Promise.resolve(1))).toEqual([]);
  });
});
