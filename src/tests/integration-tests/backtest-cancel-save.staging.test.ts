import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../../options-wheel-dashboard-api/src/app.js";
import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestCoordinator } from "../../options-wheel-dashboard-api/src/backtest/backtest-coordinator.js";
import { BacktestDataLoader } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import {
  readBacktestDataOptions,
  toSettings,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-options.js";
import { runBacktestYielding } from "../../options-wheel-dashboard-api/src/backtest/backtest-engine.js";
import { type BacktestInputs } from "../../options-wheel-dashboard-api/src/backtest/backtest-inputs.js";
import { type BacktestResult } from "../../options-wheel-dashboard-api/src/backtest/backtest-result.js";
import { BacktestRunStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-run-store.js";
import { BacktestService } from "../../options-wheel-dashboard-api/src/backtest/backtest-service.js";
import { type BacktestMarket } from "../../options-wheel-dashboard-api/src/backtest/market-rows.js";
import { finishingConflict } from "../../options-wheel-dashboard-api/src/backtest/routes.js";
import { loadConfig } from "../../options-wheel-dashboard-api/src/config.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { MarketDataError, MarketDataErrorKind } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { RunStatus } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { testApiKey } from "../../options-wheel-dashboard-api/src/test/credentials.js";

// reference: REQUIREMENTS.md FR-15;
// A cancel that lands on either side of the point where a backtest starts storing how it ended, on a throwaway
// migrated Postgres 17 and the synthetic market, through the real routes, coordinator and service. The final save is
// held open inside its transaction, and held before that transaction begins, so a cancel lands in it
// deterministically: it is a 409 and the run still ends complete. A provider failure and an unexpected error are held
// the same way, inside their write and before it starts: a 409 and the run ends failed. A cancel held just before the
// save starts, once the simulation has returned, is a 202 and the run ends cancelled. Either way the answer and the
// stored status agree.

const serverUrl = process.env["DATABASE_URL"];
const key = testApiKey;
const headers = { host: "localhost", "x-api-key": key, "content-type": "application/json" };
const request = '{"tickers":["WHLX"],"from":"2026-06-01","to":"2026-07-31","startingCash":100000}';

type Json = Record<string, unknown>;

interface Gate {
  readonly promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function object(value: unknown): Json {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Json;
  }
  throw new Error("expected a JSON object");
}

/** Delegates every member to `target`, its methods bound to it, except those `overrides` replaces. */
function overriding<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(inner, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof T];
      }
      const value: unknown = Reflect.get(inner, property, inner);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(inner) : value;
    },
  });
}

/** The run store with the final save held inside its transaction: `reached` opens as it starts, `held` lets it on. */
function holdingTheSave(runs: BacktestRunStore, reached: Gate, held: Gate): BacktestRunStore {
  return overriding(runs, {
    transaction: <T>(work: (store: BacktestRunStore) => Promise<T>): Promise<T> =>
      runs.transaction((inner) =>
        work(
          overriding(inner, {
            storeResult: async (...args: Parameters<BacktestRunStore["storeResult"]>): Promise<void> => {
              reached.open();
              await held.promise;
              return inner.storeResult(...args);
            },
          }),
        ),
      ),
  });
}

/**
 * The run store with a run's failed end held: `reached` opens as it is stored, `held` lets it on. Inside, the update
 * runs and the hold is before its transaction commits; otherwise the hold is before the update starts.
 */
function holdingTheFailure(runs: BacktestRunStore, reached: Gate, held: Gate, inside: boolean): BacktestRunStore {
  return overriding(runs, {
    finish: async (...args: Parameters<BacktestRunStore["finish"]>): Promise<void> => {
      if (args[1] !== RunStatus.failed) {
        return runs.finish(...args);
      }
      if (!inside) {
        reached.open();
        await held.promise;
        return runs.finish(...args);
      }
      return runs.transaction(async (inner) => {
        await inner.finish(...args);
        reached.open();
        await held.promise;
      });
    },
  });
}

const providerFailure = (): Promise<BacktestResult> =>
  Promise.reject(new MarketDataError(MarketDataErrorKind.unavailable, "synthetic: the provider is down"));
const unexpectedError = (): Promise<BacktestResult> => Promise.reject(new TypeError("synthetic: a bug"));
const providerReason = "The provider could not be reached; the run stopped before it finished.";
const unexpectedReason = "The run stopped on an error in the API; the log names its type.";

describe("a backtest cancel against the storing of how it ended on Postgres 17", () => {
  let store: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  let connectionString = "";
  const opened: { app: Awaited<ReturnType<typeof buildApp>>; coordinator: BacktestCoordinator }[] = [];

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    const database = await openMigratedDatabase(serverUrl ?? "");
    closeDatabase = database.close;
    connectionString = database.connectionString;
    store = CycleStore.open(database.connectionString);
  });

  afterEach(async () => {
    for (const { app, coordinator } of opened.splice(0)) {
      await app.close();
      await coordinator.stop();
    }
  });

  afterAll(async () => {
    await store?.close();
    await closeDatabase?.();
  });

  async function appOver(
    runs: (stored: BacktestRunStore) => BacktestRunStore,
    simulate?: (inputs: BacktestInputs, market: BacktestMarket, signal: AbortSignal) => Promise<BacktestResult>,
    coordinated: (service: BacktestService) => BacktestService = (service) => service,
  ) {
    if (store === undefined) {
      throw new Error("the database did not start");
    }
    const now = (): Date => new Date();
    const settings = toSettings(readBacktestDataOptions({ Backtest__StrikeBandPercent: "10" }));
    const loader = new BacktestDataLoader(BacktestCacheStore.over(store), new SyntheticMarketDataProvider(), now);
    const backtests = new BacktestService(
      runs(BacktestRunStore.over(store)),
      loader,
      settings,
      now,
      undefined,
      simulate,
    );
    const coordinator = new BacktestCoordinator(coordinated(backtests));
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: key, DATABASE_URL: connectionString }),
      logger: silentLogger(),
      backtest: { backtests, coordinator },
    });
    opened.push({ app, coordinator });
    const send = async (method: "GET" | "POST", url: string, payload?: string) => {
      const answer = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
      return { status: answer.statusCode, json: object(answer.json()) };
    };
    return { coordinator, send };
  }

  it("should answer 409 to a cancel once the final save has started, and store the run complete", async () => {
    const reached = gate();
    const held = gate();
    const { coordinator, send } = await appOver((runs) => holdingTheSave(runs, reached, held));
    const started = await send("POST", "/api/backtest/runs", request);
    expect(started.status).toBe(202);
    const id = String(object(started.json["summary"])["id"]);

    await reached.promise;
    const cancel = await send("POST", `/api/backtest/runs/${id}/cancel`);
    const meanwhile = await send("GET", `/api/backtest/runs/${id}`);
    held.open();
    await coordinator.current;
    const ended = await send("GET", `/api/backtest/runs/${id}`);

    expect(cancel.status, "the save had started, so the cancel is refused").toBe(409);
    expect(cancel.json).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.10",
      title: "Conflict",
      status: 409,
      detail: finishingConflict,
    });
    expect(object(meanwhile.json["summary"])["status"], "it is stored running until the save commits").toBe("running");
    expect(meanwhile.json["progress"]).toEqual({ step: "simulating", done: 1, total: 1 });
    const summary = object(ended.json["summary"]);
    expect(summary["status"], String(summary["stopReason"])).toBe("complete");
    expect(summary["stopReason"]).toBeNull();
    expect(object(summary["statistics"])["tradingDays"]).toBeGreaterThan(0);
  });

  // The mark must come before the save's first await: set inside the transaction, after BEGIN, a cancel held here
  // would be a 202 and the run would still end complete.
  it("should answer 409 to a cancel held before the save transaction begins, and store it complete", async () => {
    const reached = gate();
    const held = gate();
    let transactions = 0;
    const { coordinator, send } = await appOver((runs) =>
      overriding(runs, {
        transaction: async <T>(work: (store: BacktestRunStore) => Promise<T>): Promise<T> => {
          transactions += 1;
          // The first is the start's; the second is the final save's.
          if (transactions === 2) {
            reached.open();
            await held.promise;
          }
          return runs.transaction(work);
        },
      }),
    );
    const started = await send("POST", "/api/backtest/runs", request);
    expect(started.status).toBe(202);
    const id = String(object(started.json["summary"])["id"]);

    await reached.promise;
    const cancel = await send("POST", `/api/backtest/runs/${id}/cancel`);
    held.open();
    await coordinator.current;
    const ended = await send("GET", `/api/backtest/runs/${id}`);

    expect(cancel.status, "the save had started, though its transaction had not begun").toBe(409);
    expect(cancel.json["detail"]).toBe(finishingConflict);
    const summary = object(ended.json["summary"]);
    expect(summary["status"], String(summary["stopReason"])).toBe("complete");
    expect(object(summary["statistics"])["tradingDays"]).toBeGreaterThan(0);
  });

  it("should answer 202 to a cancel just before the final save starts, and store the run cancelled", async () => {
    const reached = gate();
    const held = gate();
    let saved = 0;
    const { coordinator, send } = await appOver(
      (runs) =>
        overriding(runs, {
          transaction: <T>(work: (store: BacktestRunStore) => Promise<T>): Promise<T> => {
            saved += 1;
            return runs.transaction(work);
          },
        }),
      // The simulation runs to its end whatever the signal says, then waits: the cancel lands after it and before
      // the save, where only the run's own last look at its signal can stop it.
      async (inputs, market) => {
        const result = await runBacktestYielding(inputs, market, new AbortController().signal);
        reached.open();
        await held.promise;
        return result;
      },
    );
    const started = await send("POST", "/api/backtest/runs", request);
    expect(started.status).toBe(202);
    const id = String(object(started.json["summary"])["id"]);

    await reached.promise;
    const cancel = await send("POST", `/api/backtest/runs/${id}/cancel`);
    held.open();
    await coordinator.current;
    const ended = await send("GET", `/api/backtest/runs/${id}`);

    expect(cancel.status, JSON.stringify(cancel.json)).toBe(202);
    expect(object(cancel.json["summary"])["status"]).toBe("running");
    const summary = object(ended.json["summary"]);
    expect(summary["status"]).toBe("cancelled");
    expect(summary["stopReason"]).toBe("The run was cancelled before it finished.");
    expect(summary["statistics"], "a cancelled run keeps no partial result").toBeNull();
    expect(ended.json["cycles"]).toEqual([]);
    expect(saved, "only the start's transaction ran; the final save never started").toBe(1);
  });

  /** Starts a run, waits for `reached`, cancels it there, lets it on, and reads how it ended. */
  async function cancelAt(
    reached: Gate,
    held: Gate,
    app: { coordinator: BacktestCoordinator; send: Awaited<ReturnType<typeof appOver>>["send"] },
  ) {
    const started = await app.send("POST", "/api/backtest/runs", request);
    expect(started.status).toBe(202);
    const id = String(object(started.json["summary"])["id"]);
    await reached.promise;
    const cancel = await app.send("POST", `/api/backtest/runs/${id}/cancel`);
    held.open();
    await app.coordinator.current;
    const ended = await app.send("GET", `/api/backtest/runs/${id}`);
    return { cancel, summary: object(ended.json["summary"]) };
  }

  it.each([
    { kind: "a provider failure", simulate: providerFailure, reason: providerReason, held: "inside its write" },
    { kind: "a provider failure", simulate: providerFailure, reason: providerReason, held: "before its write" },
    { kind: "an unexpected error", simulate: unexpectedError, reason: unexpectedReason, held: "inside its write" },
  ])(
    "should answer 409 to a cancel while $kind is stored, held $held, and store the run failed",
    async ({ simulate, reason, held: where }) => {
      const reached = gate();
      const held = gate();
      const inside = where === "inside its write";
      const app = await appOver((runs) => holdingTheFailure(runs, reached, held, inside), simulate);

      const { cancel, summary } = await cancelAt(reached, held, app);

      expect(cancel.status, "the run was storing its failure, so the cancel is refused").toBe(409);
      expect(cancel.json["detail"]).toBe(finishingConflict);
      expect(summary["status"]).toBe("failed");
      expect(summary["stopReason"]).toBe(reason);
      expect(summary["statistics"]).toBeNull();
    },
  );

  // The coordinator marks a run that threw before it starts storing the failure: held there, a cancel is a 409.
  it("should answer 409 to a cancel held before a thrown run is stored failed, and store it failed", async () => {
    const reached = gate();
    const held = gate();
    const app = await appOver(
      (runs) => runs,
      unexpectedError,
      (service) =>
        overriding(service, {
          fail: async (...args: Parameters<BacktestService["fail"]>): Promise<void> => {
            reached.open();
            await held.promise;
            return service.fail(...args);
          },
        }),
    );

    const { cancel, summary } = await cancelAt(reached, held, app);

    expect(cancel.status, "the run had thrown, so the cancel is refused").toBe(409);
    expect(cancel.json["detail"]).toBe(finishingConflict);
    expect(summary["status"]).toBe("failed");
    expect(summary["stopReason"]).toBe(unexpectedReason);
  });
});
