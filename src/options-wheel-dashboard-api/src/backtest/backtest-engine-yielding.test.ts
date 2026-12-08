import { describe, expect, it, vi } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { DateOnly } from "../market-data/date-only.js";
import { OptionRight } from "../market-data/types.js";
import { Decimal } from "../rules/decimal.js";
import { RuleSet } from "../rules/rule-set.js";
import { DataFreshness } from "../scanner/scan-store.js";
import { runBacktest, runBacktestYielding, setupStride } from "./backtest-engine.js";
import { BacktestInputs } from "./backtest-inputs.js";
import { FillModel } from "./fill-model.js";
import { type BacktestMarket, type BacktestOptionBar, type BacktestUnderlyingBar } from "./market-rows.js";

// reference: REQUIREMENTS.md NFR-5;
// The simulation gives the event loop back between slices of work, setup included, so the API answers while a run
// simulates (the wheel runs it on the thread pool), and stops at a cancel without finishing. Its result is
// runBacktest's.

const d = (text: string): Decimal => Decimal.parse(text);
const tickers = ["AAA", "BBB"];
const first = DateOnly.of(2024, 1, 1);
const sessions = 260;

/** A weekday after `first`, `index` sessions on. */
function session(index: number): DateOnly {
  const weeks = Math.floor(index / 5);
  return DateOnly.fromDayNumber(first.dayNumber + weeks * 7 + (index % 5));
}

/** A year of sessions for two tickers, with a put a month out each session, so cycles open, roll and assign. */
function yearOfSessions(): BacktestMarket {
  return marketOf(tickers, sessions, 1);
}

/**
 * `count` sessions for each ticker, with `strikes` puts and calls a month out each session. The first pair trades; the
 * rest are far out of the money and only add bars for setup to read and sort.
 */
function marketOf(names: readonly string[], count: number, strikes: number): BacktestMarket {
  const underlying: BacktestUnderlyingBar[] = [];
  const options: BacktestOptionBar[] = [];
  for (const ticker of names) {
    for (let index = 0; index < count; index += 1) {
      const date = session(index);
      const close = d(String(100 + ((index * 7) % 23) - 11));
      underlying.push({
        underlying: ticker,
        date,
        open: close,
        high: close,
        low: close,
        close,
        freshness: DataFreshness.simulated,
        feed: "synthetic",
      });
      const chain: (readonly [OptionRight, string, string])[] = [
        [OptionRight.put, "95", "-0.25"],
        [OptionRight.call, "105", "0.25"],
      ];
      for (let far = 1; far < strikes; far += 1) {
        chain.push(
          [OptionRight.put, String(50 - far / 100), "-0.01"],
          [OptionRight.call, String(150 + far / 100), "0.01"],
        );
      }
      // Reversed, so setup has the bars to put in order.
      for (const [right, strike, delta] of chain.reverse()) {
        options.push({
          underlying: ticker,
          right,
          date,
          strike: d(strike),
          expiry: session(index + 25),
          close: d(String(1 + ((index * 3) % 7) / 4)),
          volume: 10,
          tradeCount: 5,
          underlyingClose: close,
          riskFreeRate: null,
          impliedVolatility: d("0.30"),
          delta: d(delta),
          freshness: DataFreshness.simulated,
          feed: "synthetic",
          noTrade: false,
        });
      }
    }
  }
  return { underlying, options, dividends: [] };
}

function inputs(names: readonly string[] = tickers, count: number = sessions): BacktestInputs {
  return new BacktestInputs({
    tickers: [...names],
    from: first,
    to: session(count - 1),
    startingCash: d("50000"),
    rules: RuleSet.default,
    fill: new FillModel({ spreadFraction: d("0.25"), commissionPerContract: d("0.65") }),
    spreadPercent: d("5"),
  });
}

const never = new AbortController().signal;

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

// Three tickers over three years with a 60-strike chain each session: about 272,000 option bars, enough that reading
// and sorting one ticker's bars without a break would hold the loop well past a slice.
const largeTickers = ["AAA", "BBB", "CCC"];
const largeSessions = 756;
const largeStrikes = 60;
// A slice is 10 ms; the thread may work a little past it for the step that crosses it. Counted as longestHold counts
// it, in the main thread's CPU time, the longest measured 11 to 21 ms in 20 runs beside the unit suite under coverage
// and 4 copies of the load test on 4 cores, where the clock had read up to 121 ms.
const longestAllowedMs = 75;
// The run does about 2 s of the thread's CPU, 2.8 s under coverage, and took 5 to 6 s on the clock with a share of a
// busy machine's cores, past the unit tier's 5 s. 30 s leaves it room on a machine five times as busy.
const largeMarketTimeoutMs = 30_000;

describe("runBacktestYielding", () => {
  it("should give the same result as runBacktest, however often it yields", async () => {
    const market = yearOfSessions();
    const expected = runBacktest(inputs(), market);
    expect(expected.cycles.length, "the data trades").toBeGreaterThan(2);

    expect(await runBacktestYielding(inputs(), market, never, 0)).toEqual(expected);
    expect(await runBacktestYielding(inputs(), market, never)).toEqual(expected);
  });

  it(
    "should hold the event loop no longer than about a slice at a time, setup included, on a large market",
    async () => {
      const market = marketOf(largeTickers, largeSessions, largeStrikes);
      const started = threadMs();
      const expected = runBacktest(inputs(largeTickers, largeSessions), market);
      const whole = threadMs() - started;
      expect(whole, "uninterrupted, the run would hold the loop several slices' worth").toBeGreaterThan(
        longestAllowedMs * 2,
      );

      const { longest, result } = await longestHold(() =>
        runBacktestYielding(inputs(largeTickers, largeSessions), market, never),
      );

      expect(longest, "the longest hold, at the default slice").toBeLessThan(longestAllowedMs);
      expect(result).toEqual(expected);
    },
    largeMarketTimeoutMs,
  );

  // The market scans are guarded by count, not by time: a market of other tickers' bars costs each scan little per bar,
  // so a scan that stopped yielding would show here long before it held the loop past a slice on a small machine.
  it("should yield every setupStride bars while it scans the market, whoever's bars they are", async () => {
    const own = yearOfSessions();
    const others = 200_000;
    const [underlyingBar] = own.underlying;
    const [optionBar] = own.options;
    if (underlyingBar === undefined || optionBar === undefined) {
      throw new Error("the year of sessions is empty");
    }
    const market: BacktestMarket = {
      underlying: [
        ...own.underlying,
        ...Array.from({ length: others }, () => ({ ...underlyingBar, underlying: "ZZZ" })),
      ],
      options: [...own.options, ...Array.from({ length: others }, () => ({ ...optionBar, underlying: "ZZZ" }))],
      dividends: [],
    };
    const turns = vi.spyOn(globalThis, "setImmediate");
    try {
      // At a slice of 0 every step of the generator is a turn of the loop, so the turns count its yields.
      await runBacktestYielding(inputs(), market, never, 0);
      const scanned = tickers.length * (market.underlying.length + market.options.length);

      expect(
        turns.mock.calls.length,
        "a yield for each setupStride bars each ticker's scans read",
      ).toBeGreaterThanOrEqual(Math.floor(scanned / setupStride));
    } finally {
      turns.mockRestore();
    }
  });

  it("should let the API answer /health while a run simulates", async () => {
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
    const order: string[] = [];
    const run = runBacktestYielding(inputs(), yearOfSessions(), never, 0).then(() => order.push("run"));
    const health = app.inject({ method: "GET", url: "/health" }).then((response) => {
      order.push("health");
      return response.statusCode;
    });

    expect(await health).toBe(200);
    await run;
    expect(order, "/health is answered before the run ends").toEqual(["health", "run"]);
    await app.close();
  });

  it("should stop at a cancel while it simulates, with the signal's reason", async () => {
    const cancel = new AbortController();
    const run = runBacktestYielding(inputs(), yearOfSessions(), cancel.signal, 0);
    setImmediate(() => {
      cancel.abort();
    });

    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  it("should not start when the run is already cancelled", async () => {
    const cancel = new AbortController();
    cancel.abort();

    await expect(runBacktestYielding(inputs(), yearOfSessions(), cancel.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("should refuse inputs that are not valid as runBacktest does", async () => {
    const invalid = inputs().with({ tickers: [] });

    expect(() => runBacktest(invalid, yearOfSessions())).toThrow(RangeError);
    await expect(runBacktestYielding(invalid, yearOfSessions(), never)).rejects.toThrow(RangeError);
  });
});
