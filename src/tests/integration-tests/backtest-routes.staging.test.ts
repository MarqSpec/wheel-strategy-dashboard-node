import { request as httpRequest } from "node:http";
import { type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../../options-wheel-dashboard-api/src/app.js";
import { BacktestCacheStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-cache-store.js";
import { BacktestCoordinator } from "../../options-wheel-dashboard-api/src/backtest/backtest-coordinator.js";
import { BacktestDataLoader } from "../../options-wheel-dashboard-api/src/backtest/backtest-data-loader.js";
import {
  readBacktestDataOptions,
  toSettings,
} from "../../options-wheel-dashboard-api/src/backtest/backtest-data-options.js";
import { BacktestRunStore } from "../../options-wheel-dashboard-api/src/backtest/backtest-run-store.js";
import { BacktestService } from "../../options-wheel-dashboard-api/src/backtest/backtest-service.js";
import { loadConfig } from "../../options-wheel-dashboard-api/src/config.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { testApiKey } from "../../options-wheel-dashboard-api/src/test/credentials.js";

// reference: REQUIREMENTS.md UC-4, FR-13–FR-15;
// Ports the .NET version's BacktestRoutesTests: the Backtest routes end to end on a throwaway migrated Postgres 17 and
// the synthetic market, listening on a loopback port, with the strike band narrowed to 10% so a run loads a few
// contracts a day. A run starts as 202 and is followed to complete with its statistics, cycles and equity curve; a
// second start while one runs is 409, and a cancel stores it cancelled; a field it breaks is a 400 naming it, as is a
// body that is not a request; an id with no run is 404. The wheel's 403 for a key without backtest:run has no
// counterpart: this port has one key with every permission (NFR-1), so the 401 with no key is ported instead.

const serverUrl = process.env["DATABASE_URL"];
const key = testApiKey;
const runTimeoutMs = 180_000;
const request = '{"tickers":["WHLX"],"from":"2026-06-01","to":"2026-07-31","startingCash":100000}';

interface Answer {
  readonly status: number;
  readonly location: string | undefined;
  readonly text: string;
}

type Json = Record<string, unknown>;

function object(value: unknown): Json {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Json;
  }
  throw new Error("expected a JSON object");
}

function json(answer: Answer): Json {
  return object(JSON.parse(answer.text));
}

function refused(answer: Answer): string[] {
  return Object.keys(object(json(answer)["errors"]));
}

describe("backtest routes on Postgres 17", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let store: CycleStore | undefined;
  let coordinator: BacktestCoordinator | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  let base = "";

  async function send(method: string, path: string, body?: string, withKey = true): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (withKey) {
        headers["x-api-key"] = key;
      }
      if (body !== undefined) {
        headers["content-type"] = "application/json; charset=utf-8";
        headers["content-length"] = String(Buffer.byteLength(body));
      }
      const outgoing = httpRequest(`${base}${path}`, { method, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });
      outgoing.on("error", reject);
      if (body !== undefined) {
        outgoing.write(body);
      }
      outgoing.end();
    });
  }

  async function start(body: string): Promise<Json> {
    const answer = await send("POST", "/api/backtest/runs", body);
    expect(answer.status, answer.text).toBe(202);
    const run = json(answer);
    expect(answer.location).toBe(`/api/backtest/runs/${String(object(run["summary"])["id"])}`);
    return run;
  }

  /** Reads the run until it has stopped. */
  async function follow(id: number): Promise<Json> {
    const deadline = Date.now() + runTimeoutMs;
    for (;;) {
      const answer = await send("GET", `/api/backtest/runs/${String(id)}`);
      expect(answer.status).toBe(200);
      const run = json(answer);
      if (object(run["summary"])["status"] !== "running") {
        return run;
      }
      expect(run["progress"], "a running backtest shows how far it has got").toEqual(expect.any(Object));
      expect(Date.now(), "the run should stop well within the timeout").toBeLessThan(deadline);
      await new Promise((done) => setTimeout(done, 250));
    }
  }

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    const database = await openMigratedDatabase(serverUrl ?? "");
    closeDatabase = database.close;
    store = CycleStore.open(database.connectionString);
    const now = (): Date => new Date();
    // As compose.ts builds them with no Alpaca keys: the synthetic market, its bars cached under the synthetic feed.
    const settings = toSettings(readBacktestDataOptions({ Backtest__StrikeBandPercent: "10" }));
    const loader = new BacktestDataLoader(BacktestCacheStore.over(store), new SyntheticMarketDataProvider(), now);
    const backtests = new BacktestService(BacktestRunStore.over(store), loader, settings, now);
    coordinator = new BacktestCoordinator(backtests);
    app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: key, DATABASE_URL: database.connectionString }),
      logger: silentLogger(),
      backtest: { backtests, coordinator },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    base = `http://localhost:${String((app.server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await app?.close();
    await coordinator?.stop();
    await store?.close();
    await closeDatabase?.();
  });

  it("StartBacktest should run to complete with its statistics, cycles and equity, and list it", async () => {
    const started = await start(request);

    expect(object(started["summary"])["status"]).toBe("running");
    expect(object(started["progress"])["step"]).toBe("loading");
    const id = object(started["summary"])["id"] as number;

    const run = await follow(id);

    const summary = object(run["summary"]);
    expect(summary["status"], String(summary["stopReason"])).toBe("complete");
    expect(summary["tickers"]).toEqual(["WHLX"]);
    const statistics = object(summary["statistics"]);
    expect(statistics["tradingDays"]).toBeGreaterThan(0);
    expect(statistics["cycleCount"], "the default rules sell a put on WHLX in two months").toBeGreaterThan(0);
    expect((run["equity"] as unknown[]).length).toBe(statistics["tradingDays"]);
    expect((run["cycles"] as unknown[]).length).toBe(statistics["cycleCount"]);
    expect(run["progress"]).toBeNull();
    expect(run["thinBelow"]).toBe(20);
    expect(object(run["data"])["strikeBandPercent"]).toBe(10);
    expect((run["assumptions"] as string[]).some((a) => a.startsWith("Today's session is not used"))).toBe(true);

    const list = await send("GET", "/api/backtest/runs?limit=5");
    expect(list.status).toBe(200);
    const first = (JSON.parse(list.text) as Json[]).find((r) => r["id"] === id);
    expect(object(first?.["statistics"])["tradingDays"]).toBe(statistics["tradingDays"]);
    expect(first, "the list leaves each run's cycles and equity out").not.toHaveProperty("cycles");

    const late = await send("POST", `/api/backtest/runs/${String(id)}/cancel`);
    expect(late.status, "a complete run is not running").toBe(409);
  });

  it("StartBacktest should refuse a second run, and cancel the first, when one is running", async () => {
    // Eight tickers over nearly three years: loading alone outlasts the two requests that follow by far.
    const started = await start(
      '{"tickers":["ACME","GLBX","INIT","STRK","TYRL","UMBR","WAYN","WHLX"],"from":"2023-12-04","to":"2026-11-27",' +
        '"startingCash":500000}',
    );
    const id = object(started["summary"])["id"] as number;

    const second = await send("POST", "/api/backtest/runs", request);
    const cancel = await send("POST", `/api/backtest/runs/${String(id)}/cancel`);

    expect(second.status).toBe(409);
    expect(cancel.status).toBe(202);
    const run = await follow(id);
    expect(object(run["summary"])["status"]).toBe("cancelled");
    expect(object(run["summary"])["statistics"], "a cancelled run keeps no partial result").toBeNull();
    expect(run["cycles"]).toEqual([]);
  });

  it("StartBacktest should refuse each field by name when it breaks one", async () => {
    const answer = await send(
      "POST",
      "/api/backtest/runs",
      '{"tickers":[],"from":"2026-06-01","to":"2026-05-01","startingCash":0,"spreadFraction":0.9,' +
        '"commissionPerContract":-1,"ruleSetId":999999}',
    );

    expect(answer.status).toBe(400);
    expect(refused(answer).sort()).toEqual(
      ["tickers", "to", "startingCash", "spreadFraction", "commissionPerContract", "ruleSetId"].sort(),
    );
  });

  it("StartBacktest should refuse the last date when it is after today", async () => {
    const answer = await send(
      "POST",
      "/api/backtest/runs",
      '{"tickers":["WHLX"],"from":"2026-01-02","to":"2099-01-02","startingCash":100000}',
    );

    expect(answer.status).toBe(400);
    expect(refused(answer)).toEqual(["to"]);
  });

  it.each(["not json", "[1,2]"])("StartBacktest should refuse the body %s when it is not a request", async (body) => {
    const answer = await send("POST", "/api/backtest/runs", body);

    expect(answer.status).toBe(400);
    expect(refused(answer)).toEqual(["body"]);
  });

  it("StartBacktest should refuse the body when it is over 16 KiB", async () => {
    const body = `{"tickers":["WHLX"],"from":"2026-06-01","to":"2026-07-31","startingCash":100000,"pad":"${"x".repeat(16 * 1024)}"}`;

    const answer = await send("POST", "/api/backtest/runs", body);

    expect(answer.status).toBe(400);
    expect(refused(answer)).toEqual(["body"]);
  });

  it("ListBacktests should refuse the limit by name when it is out of range", async () => {
    const answer = await send("GET", "/api/backtest/runs?limit=0");

    expect(answer.status).toBe(400);
    expect(refused(answer)).toEqual(["limit"]);
  });

  it.each([
    ["GET", "/api/backtest/runs/999999"],
    ["POST", "/api/backtest/runs/999999/cancel"],
  ])("Routes should answer 404 when no run has the id (%s %s)", async (method, path) => {
    const answer = await send(method, path);

    expect(answer.status).toBe(404);
  });

  it("ListBacktests should be unauthorized when there is no key", async () => {
    const answer = await send("GET", "/api/backtest/runs", undefined, false);

    expect(answer.status).toBe(401);
  });
});
