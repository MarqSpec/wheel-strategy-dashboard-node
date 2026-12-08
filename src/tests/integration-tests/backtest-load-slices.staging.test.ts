import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../../options-wheel-dashboard-api/src/app.js";
import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestDataLoader } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import { BacktestDataSettings } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-request.js";
import { runBacktestYielding } from "../../options-wheel-dashboard-api/src/backtest/backtest-engine.js";
import { BacktestRunStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-run-store.js";
import {
  type BacktestProgress,
  BacktestStep,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-run-view.js";
import { BacktestService } from "../../options-wheel-dashboard-api/src/backtest/backtest-service.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { DateOnly } from "../../options-wheel-dashboard-api/src/market-data/date-only.js";
import { OptionSymbol } from "../../options-wheel-dashboard-api/src/market-data/option-symbol.js";
import { type Ticker } from "../../options-wheel-dashboard-api/src/market-data/ticker.js";
import {
  type CorporateActions,
  type DailyBar,
  Freshness,
  type MarketDataProvider,
  type OptionableAsset,
  type OptionBar,
  type OptionChainEntry,
  type OptionContract,
  OptionRight,
  Provenance,
  type StockQuote,
} from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { Decimal } from "../../options-wheel-dashboard-api/src/rules/decimal.js";
import { RunStatus } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";

// reference: REQUIREMENTS.md NFR-5;
// A run's load gives the event loop back as its simulation does, so the API answers /health, a progress poll
// and the cancel route while a run loads a large market for the first time, and while it reads it back from the cache.
// The market is a fake that answers at once, on a microtask, as the synthetic provider does: a provider that never
// waits on the network gives the loop no turn, so the load has to give it back itself. Synthetic data only, on a real,
// migrated Postgres 17.

const now = new Date("2026-07-01T15:30:00.000Z");
const from = DateOnly.of(2025, 7, 1);
const to = DateOnly.of(2026, 6, 30);
const settings = new BacktestDataSettings();
// Strikes from 75 to 125 around a close near 100: every one is in the default 30% band, so each contract is loaded.
const strikes = Array.from({ length: 51 }, (_, index) => 75 + index);
// A slice is about 10 ms (simulationSliceMs); the main thread may work a little past it for the step that crosses it.
// A hold is counted in the main thread's own CPU time (longestHold), so a machine that other test runs share does not
// stretch it. The longest measured 19 to 37 ms in 10 runs on their own, as CI runs this file, against 1.4 to 3.1 s
// . With 4 copies at once beside the unit suite under coverage on 4 cores, it measured 17 to 54 ms in 79 of
// 80, and one read back from the cache held the thread 119.6 ms, which that much load can cause. Before a separate change one step could grow a map of a
// few hundred thousand keys, copy or scan every bar, or parse 5,000 rows at once, and held the thread 40 to 68 ms.
const longestAllowedMs = 100;
// A caller's wait is counted on the clock, which a shared machine does stretch: /health and a cancel waited 8 to 125 ms
// here alone, and /health up to 316 ms in those 20 runs, against 1.4 to 3.1 s.
const waitAllowedMs = 500;

/** A weekday close near 100, so the strikes stay in the band and some puts are sold, assigned and called away. */
function closeOn(day: DateOnly): number {
  return 100 + ((day.dayNumber * 7) % 23) / 2 - 5.5;
}

function weekdays(first: DateOnly, last: DateOnly): DateOnly[] {
  const days: DateOnly[] = [];
  for (let day = first; day.dayNumber <= last.dayNumber; day = day.addDays(1)) {
    if (day.dayOfWeek !== 0 && day.dayOfWeek !== 6) {
      days.push(day);
    }
  }
  return days;
}

/**
 * A large market that answers every call at once: weekly expiries, 51 strikes each way, and a bar for every session of
 * the 45 days before each expiry. About 170,000 option bars a year for one ticker.
 */
class LargeMarket implements MarketDataProvider {
  private readonly provenance = new Provenance("large", Freshness.simulated, now);

  async getOptionableAssets(): Promise<readonly OptionableAsset[]> {
    await Promise.resolve();
    return [];
  }

  getLatestStockQuote(): Promise<StockQuote> {
    return Promise.reject(new Error("A backtest load asks for no quote."));
  }

  getOptionChain(): Promise<readonly OptionChainEntry[]> {
    return Promise.reject(new Error("A backtest load asks for no chain."));
  }

  async getDailyBars(ticker: Ticker, first: DateOnly, last: DateOnly): Promise<readonly DailyBar[]> {
    await Promise.resolve();
    return weekdays(first, last).map((date) => {
      const close = closeOn(date);
      return { ticker, date, open: close, high: close, low: close, close, volume: 1000, provenance: this.provenance };
    });
  }

  async getCorporateActions(): Promise<CorporateActions> {
    await Promise.resolve();
    return { dividends: [], splits: [] };
  }

  async getOptionContracts(underlying: Ticker, first: DateOnly, last: DateOnly): Promise<readonly OptionContract[]> {
    await Promise.resolve();
    const contracts: OptionContract[] = [];
    for (const expiry of weekdays(first, last).filter((day) => day.dayOfWeek === 5)) {
      for (const strike of strikes) {
        for (const right of [OptionRight.put, OptionRight.call]) {
          const symbol = OptionSymbol.create(underlying, expiry, right, strike);
          contracts.push({ symbol, underlying, expiry, right, strike, provenance: this.provenance });
        }
      }
    }
    return contracts;
  }

  async getOptionBars(contract: OptionSymbol, first: DateOnly, last: DateOnly): Promise<readonly OptionBar[]> {
    await Promise.resolve();
    return weekdays(first, last).map((date) => {
      const intrinsic =
        contract.right === OptionRight.put
          ? Math.max(0, contract.strike - closeOn(date))
          : Math.max(0, closeOn(date) - contract.strike);
      const close = Math.round((intrinsic + 0.5 + (contract.expiry.dayNumber - date.dayNumber) / 20) * 100) / 100;
      return {
        symbol: contract,
        date,
        open: close,
        high: close,
        low: close,
        close,
        volume: 20,
        tradeCount: 4,
        provenance: this.provenance,
      };
    });
  }
}

/** The main thread's CPU time so far, in milliseconds. */
function threadMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

/**
 * The longest the event loop goes without a turn while `work` runs, in milliseconds of the main thread's CPU time in
 * that stretch. CPU time leaves out the time other processes on the machine take the thread off the CPU, so a busy
 * machine does not lengthen it, but it counts everything the thread itself does in that time: every step that does
 * not yield, and the garbage collector's work on the thread.
 */
async function longestHold<T>(work: () => Promise<T>): Promise<{ longest: number; result: T }> {
  let longest = 0;
  let lastCpu = threadMs();
  let done = false;
  const mark = (): void => {
    const cpu = threadMs();
    longest = Math.max(longest, cpu - lastCpu);
    lastCpu = cpu;
  };
  const turn = (): void => {
    mark();
    if (!done) {
      setImmediate(turn);
    }
  };
  setImmediate(turn);
  try {
    const result = await work();
    done = true;
    mark();
    return { longest, result };
  } finally {
    done = true;
  }
}

describe("BacktestService's load of a large market on Postgres 17", () => {
  let cycles: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    cycles = CycleStore.open(database.connectionString);
  });

  afterAll(async () => {
    await cycles?.close();
    await closeDatabase?.();
  });

  function store(): CycleStore {
    if (cycles === undefined) {
      throw new Error("the database did not start");
    }
    return cycles;
  }

  interface Watched {
    readonly runId: string;
    readonly status: RunStatus;
    /** The longest the event loop went without a turn while the run ran, in the main thread's CPU ms (longestHold). */
    readonly longest: number;
    /** The longest a caller polling /health all through the run waited for an answer, in milliseconds. */
    readonly health: number;
    /** What happened, in order: each progress step, each load's end and the simulation's start. */
    readonly events: readonly string[];
  }

  /**
   * Runs a year of `ticker` through a service over the large market, watching the event loop while it runs.
   * `readingSolved` is told when the load starts to read the solved option bars back from the cache, and again with
   * false once that read has ended.
   */
  async function watchRun(
    ticker: string,
    signal: AbortSignal = new AbortController().signal,
    readingSolved?: (reading: boolean) => void,
  ): Promise<Watched> {
    const events: string[] = [];
    const cache = BacktestCacheStore.over(store());
    const solvedOptionBars = cache.solvedOptionBars.bind(cache);
    cache.solvedOptionBars = async (...args) => {
      readingSolved?.(true);
      try {
        return await solvedOptionBars(...args);
      } finally {
        readingSolved?.(false);
      }
    };
    const loader = new BacktestDataLoader(cache, new LargeMarket(), () => now);
    const load = loader.load.bind(loader);
    loader.load = async (...args) => {
      const loaded = await load(...args);
      events.push("loaded");
      return loaded;
    };
    const service = new BacktestService(
      BacktestRunStore.over(store()),
      loader,
      settings,
      () => now,
      undefined,
      (inputs, market, simulationSignal) => {
        events.push("simulation starts");
        return runBacktestYielding(inputs, market, simulationSignal);
      },
    );
    const started = await service.start({
      tickers: [ticker],
      from,
      to,
      startingCash: Decimal.parse("1000000"),
      ruleSetId: null,
      spreadFraction: null,
      commissionPerContract: null,
    });
    const app = await buildApp({
      config: {
        apiKey: undefined,
        nodeEnv: "development",
        allowedHosts: undefined,
        corsOrigins: [],
        databaseUrl: undefined,
      },
      logger: silentLogger(),
    });
    try {
      const run = { going: true };
      const polling = (async () => {
        let longest = 0;
        while (run.going) {
          // Each poll arrives on a later turn of the loop, as a request does on a socket, and waits for that turn.
          const asked = performance.now();
          await new Promise<void>((resolve) => setImmediate(resolve));
          await app.inject({ method: "GET", url: "/health" });
          longest = Math.max(longest, performance.now() - asked);
        }
        return longest;
      })();
      const { longest, result } = await longestHold(async () => {
        try {
          return await service.run(started.id, signal, (progress: BacktestProgress) => {
            events.push(progress.step);
          });
        } finally {
          run.going = false;
        }
      });
      return { runId: started.id, status: result.status, longest, health: await polling, events };
    } finally {
      await app.close();
    }
  }

  async function resultOf(runId: string): Promise<unknown> {
    const service = new BacktestService(
      BacktestRunStore.over(store()),
      new BacktestDataLoader(BacktestCacheStore.over(store()), new LargeMarket(), () => now),
      settings,
      () => now,
    );
    const view = await service.get(runId, null);
    return { statistics: view?.summary.statistics, cycles: view?.cycles, equity: view?.equity };
  }

  it("Run should hold the event loop no longer than about a slice at a time while it loads a large market, then while it reads it from the cache", async () => {
    const first = await watchRun("ACME");

    expect(first.status).toBe(RunStatus.complete);
    expect(first.longest, "the longest hold during the first load").toBeLessThan(longestAllowedMs);
    expect(first.health, "the longest wait for /health during the first load").toBeLessThan(waitAllowedMs);
    expect(first.events, "simulating is said only once the load has read its bars, as the simulation starts").toEqual([
      BacktestStep.loading,
      "loaded",
      BacktestStep.simulating,
      "simulation starts",
    ]);

    const cached = await watchRun("ACME");

    expect(cached.status).toBe(RunStatus.complete);
    expect(cached.longest, "the longest hold while the cache is read back").toBeLessThan(longestAllowedMs);
    expect(cached.health, "the longest wait for /health while the cache is read back").toBeLessThan(waitAllowedMs);
    expect(cached.events).toEqual([BacktestStep.loading, "loaded", BacktestStep.simulating, "simulation starts"]);
    const result = await resultOf(first.runId);
    expect((result as { cycles: unknown[] }).cycles.length, "the market trades").toBeGreaterThan(0);
    expect(await resultOf(cached.runId), "the same result from the cache as from the first load (NFR-5)").toEqual(
      result,
    );
  });

  // A cancel asked while a large first load runs is heard at the load's next turn of the event loop, so the run stops
  // there, and the load it stopped is not cached.
  it("Run should stop soon after a cancel asked while it loads a large market, and cache nothing", async () => {
    const cancel = new AbortController();
    const askedAfterMs = 250;
    let asked = Number.NaN;
    setTimeout(() => {
      asked = performance.now();
      cancel.abort();
    }, askedAfterMs);
    const started = performance.now();

    const stopped = await watchRun("GLBX", cancel.signal);

    expect(stopped.status).toBe(RunStatus.cancelled);
    expect(asked - started, "the cancel is heard while the load runs, not once it ends").toBeLessThan(
      askedAfterMs + waitAllowedMs,
    );
    expect(performance.now() - asked, "the run stops soon after the cancel").toBeLessThan(waitAllowedMs);
    expect(stopped.events).toEqual([BacktestStep.loading]);
    const loads = await BacktestCacheStore.over(store()).loads("GLBX", settings.feed);
    expect(loads, "the load the cancel stopped is not cached").toEqual([]);
  });

  // A cancel asked while a run reads a large market back from the cache is heard at the read's next turn of the event
  // loop, not once the read of a few hundred thousand bars ends, and the run it stopped stores nothing.
  it("Run should stop soon after a cancel asked while it reads a large market from the cache, and store nothing", async () => {
    const warm = await watchRun("CSHD");
    expect(warm.status, "the first run caches the market").toBe(RunStatus.complete);
    const cached = await BacktestCacheStore.over(store()).loads("CSHD", settings.feed);
    const cancel = new AbortController();
    const askedAfterMs = 100;
    let reading = false;
    let askedWhileReading = false;
    let asked = Number.NaN;

    const stopped = await watchRun("CSHD", cancel.signal, (now) => {
      reading = now;
      if (now) {
        setTimeout(() => {
          asked = performance.now();
          askedWhileReading = reading;
          cancel.abort();
        }, askedAfterMs);
      }
    });

    expect(stopped.status).toBe(RunStatus.cancelled);
    expect(askedWhileReading, "the cancel is asked while the cache is read back").toBe(true);
    expect(performance.now() - asked, "the run stops soon after the cancel").toBeLessThan(waitAllowedMs);
    expect(stopped.events).toEqual([BacktestStep.loading]);
    expect(await BacktestCacheStore.over(store()).loads("CSHD", settings.feed), "the cache is as it was").toEqual(
      cached,
    );
    expect(await resultOf(stopped.runId), "the stopped run stores no result").toEqual({
      statistics: null,
      cycles: [],
      equity: [],
    });
  });
});
