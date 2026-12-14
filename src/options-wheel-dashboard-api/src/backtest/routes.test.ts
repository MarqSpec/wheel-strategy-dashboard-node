import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { loadConfig } from "../config.js";
import { DateOnly } from "../market-data/date-only.js";
import { BODY_JSON_MESSAGE } from "../positions/problems.js";
import { Decimal } from "../rules/decimal.js";
import { RuleSet } from "../rules/rule-set.js";
import { RunStatus } from "../scanner/scan-store.js";
import { testApiKey } from "../test/credentials.js";
import { type BacktestCoordinator, CancelOutcome } from "./backtest-coordinator.js";
import { BacktestDataSettings } from "./backtest-data-request.js";
import {
  type BacktestProgress,
  type BacktestRequest,
  type BacktestRunSummary,
  type BacktestRunView,
  BacktestStep,
  thinBelow,
} from "./backtest-run-view.js";
import { type BacktestService } from "./backtest-service.js";
import { FillModel } from "./fill-model.js";

// The backtest routes in-process with a faked service and coordinator, as `BacktestEndpoints` answers:
// no database, no market, no network.

const summary: BacktestRunSummary = {
  id: "7",
  startedAt: new Date("2026-12-01T15:31:00.000Z"),
  completedAt: null,
  status: RunStatus.running,
  stopReason: null,
  ruleSetId: "1",
  ruleSetName: "Default",
  tickers: ["WHLX"],
  from: DateOnly.of(2026, 6, 1),
  to: DateOnly.of(2026, 7, 31),
  startingCash: Decimal.parse("100000"),
  freshness: null,
  statistics: null,
};

function viewOf(status: RunStatus, progress: BacktestProgress | null): BacktestRunView {
  return {
    summary: { ...summary, status },
    rules: RuleSet.default,
    fill: FillModel.default,
    data: new BacktestDataSettings(),
    dataFrom: null,
    dataTo: null,
    assumptions: [],
    thinBelow,
    progress,
    cycles: [],
    equity: [],
  };
}

interface Fakes {
  refusals?: Record<string, string[]>;
  busy?: boolean;
  run?: BacktestRunView | null;
  cancels?: CancelOutcome;
}

const progress: BacktestProgress = { step: BacktestStep.loading, done: 0, total: 1 };

async function appWith(fakes: Fakes = {}) {
  const started: BacktestRequest[] = [];
  const asked: string[] = [];
  const listed: number[] = [];
  const cancelled: string[] = [];
  const backtests = {
    validate: () => Promise.resolve(fakes.refusals ?? {}),
    get: (id: string, given: BacktestProgress | null) => {
      asked.push(id);
      const run = fakes.run === undefined ? viewOf(RunStatus.complete, null) : fakes.run;
      return Promise.resolve(run === null ? null : { ...run, progress: given });
    },
    list: (limit: number) => {
      listed.push(limit);
      return Promise.resolve([{ ...summary, status: RunStatus.complete }]);
    },
  } as unknown as BacktestService;
  const coordinator = {
    tryStart: (request: BacktestRequest) => {
      started.push(request);
      return Promise.resolve(fakes.busy === true ? null : viewOf(RunStatus.running, progress));
    },
    progressOf: (id: string) => (id === "7" ? progress : null),
    tryCancel: (id: string) => {
      cancelled.push(id);
      return fakes.cancels ?? CancelOutcome.accepted;
    },
  } as unknown as BacktestCoordinator;
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
    logger: silentLogger(),
    backtest: { backtests, coordinator },
  });
  return { app, started, asked, listed, cancelled };
}

const headers = { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" };
const body = '{"tickers":["WHLX"],"from":"2026-06-01","to":"2026-07-31","startingCash":100000}';

function errors(json: unknown): Record<string, string[]> {
  return (json as { errors: Record<string, string[]> }).errors;
}

describe("POST /api/backtest/runs", () => {
  it("should answer 202 with the running run and its Location when the request is valid", async () => {
    const { app, started } = await appWith();

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload: body });

    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe("/api/backtest/runs/7");
    const json = response.json<Record<string, Record<string, unknown>>>();
    expect(json["summary"]?.["status"]).toBe("running");
    expect(json["progress"]).toEqual({ step: "loading", done: 0, total: 1 });
    expect(started[0]?.startingCash?.toJson()).toBe("100000");
    await app.close();
  });

  it.each([
    ["utf-8", 1, "to"],
    ["utf-8", 2, "body"],
    ["utf-16", 1, "body"],
  ] as const)(
    "should read a %s body with %i byte order marks or refuse it under %s",
    async (encoding, marks, field) => {
      const { app, started } = await appWith({ refusals: { to: ["x"] } });
      const text =
        "\uFEFF".repeat(marks) + '{"tickers":["WHLX"],"from":"2026-01-02","to":"2099-01-02","startingCash":100000}';

      const response = await app.inject({
        method: "POST",
        url: "/api/backtest/runs",
        headers,
        payload: Buffer.from(text, encoding === "utf-8" ? "utf8" : "utf16le"),
      });

      expect(response.statusCode).toBe(400);
      expect(Object.keys(errors(response.json()))).toEqual([field]);
      expect(started).toEqual([]);
      await app.close();
    },
  );

  it("should read the request whatever its content type, one leading byte order mark ignored", async () => {
    const { app, started } = await appWith();

    const response = await app.inject({
      method: "POST",
      url: "/api/backtest/runs",
      headers: { ...headers, "content-type": "text/plain" },
      payload: `\uFEFF${body}`,
    });

    expect(response.statusCode).toBe(202);
    expect(started).toHaveLength(1);
    await app.close();
  });

  it("should answer 409 when a backtest is already running", async () => {
    const { app } = await appWith({ busy: true });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload: body });

    expect(response.statusCode).toBe(409);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.10",
      title: "Conflict",
      status: 409,
      detail: "Conflict: a backtest is already running; start another once it ends.",
    });
    await app.close();
  });

  it("should answer 400 naming each field the service refuses", async () => {
    const { app, started } = await appWith({ refusals: { tickers: ["Enter 1 to 10 tickers."], to: ["x"] } });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload: body });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      title: "Validation",
      status: 400,
      detail: "Validation: correct the fields named and send it again.",
      errors: { tickers: ["Enter 1 to 10 tickers."], to: ["x"] },
    });
    expect(started).toHaveLength(0);
    await app.close();
  });

  it.each(["not json", "[1,2]", "null", ""])("should refuse the body %j as not a request", async (payload) => {
    const { app } = await appWith();

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload });

    expect(response.statusCode).toBe(400);
    expect(errors(response.json())).toEqual({
      body: ["The body is not a backtest request: send a JSON object of its fields."],
    });
    await app.close();
  });

  it("should refuse a body over 16 KiB, and take one of exactly 16 KiB", async () => {
    const { app } = await appWith();
    const fill = (size: number): string => {
      const head = '{"tickers":["WHLX"],"from":"2026-06-01","to":"2026-07-31","startingCash":100000,"pad":"';
      return `${head}${"x".repeat(size - head.length - 2)}"}`;
    };

    const over = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload: fill(16 * 1024 + 1) });
    const exact = await app.inject({ method: "POST", url: "/api/backtest/runs", headers, payload: fill(16 * 1024) });

    expect(over.statusCode).toBe(400);
    expect(errors(over.json())).toEqual({ body: ["The body is larger than a backtest request can be."] });
    expect(exact.statusCode).toBe(202);
    await app.close();
  });
});

describe("GET /api/backtest/runs", () => {
  it("should list 20 runs when the limit is left out, and the limit asked for otherwise", async () => {
    const { app, listed } = await appWith();

    const all = await app.inject({ method: "GET", url: "/api/backtest/runs", headers });
    const five = await app.inject({ method: "GET", url: "/api/backtest/runs?limit=+05", headers });
    const hundred = await app.inject({ method: "GET", url: "/api/backtest/runs?limit=100", headers });

    expect(all.statusCode).toBe(200);
    expect(all.json<Record<string, unknown>[]>()[0]?.["status"]).toBe("complete");
    expect(five.statusCode).toBe(200);
    expect(hundred.statusCode).toBe(200);
    expect(listed).toEqual([20, 5, 100]);
    await app.close();
  });

  it.each(["0", "101", "-1"])("should refuse the limit %s by name", async (limit) => {
    const { app } = await appWith();

    const response = await app.inject({ method: "GET", url: `/api/backtest/runs?limit=${limit}`, headers });

    expect(response.statusCode).toBe(400);
    expect(errors(response.json())).toEqual({ limit: ["The limit must be from 1 to 100."] });
    await app.close();
  });

  it.each(["abc", String(3_000_000_000), "1.5", "1&limit=2"])(
    "should refuse the limit %s as the binder does, under body",
    async (limit) => {
      const { app } = await appWith();

      const response = await app.inject({ method: "GET", url: `/api/backtest/runs?limit=${limit}`, headers });

      expect(response.statusCode).toBe(400);
      expect(errors(response.json())).toEqual({ body: [BODY_JSON_MESSAGE] });
      await app.close();
    },
  );
});

describe("GET /api/backtest/runs/{id}", () => {
  it("should answer the run with the coordinator's progress for it", async () => {
    const { app, asked } = await appWith({ run: viewOf(RunStatus.running, null) });

    const response = await app.inject({ method: "GET", url: "/api/backtest/runs/07", headers });

    expect(response.statusCode).toBe(200);
    expect(asked).toEqual(["7"]);
    expect(response.json<Record<string, unknown>>()["progress"]).toEqual({ step: "loading", done: 0, total: 1 });
    await app.close();
  });

  it("should answer a problem 404 when no run has the id", async () => {
    const { app } = await appWith({ run: null });

    const response = await app.inject({ method: "GET", url: "/api/backtest/runs/999999", headers });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.5",
      title: "NotFound",
      status: 404,
      detail: "NotFound: no backtest has that id.",
    });
    await app.close();
  });

  it.each(["abc", "9223372036854775808", "1.5"])("should answer an empty 404 when %s is not a long", async (id) => {
    const { app, asked } = await appWith();

    const response = await app.inject({ method: "GET", url: `/api/backtest/runs/${id}`, headers });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(asked).toEqual([]);
    await app.close();
  });
});

describe("POST /api/backtest/runs/{id}/cancel", () => {
  it("should answer 202 with the run as it stands when it is the one running", async () => {
    const { app, cancelled } = await appWith({ run: viewOf(RunStatus.running, null) });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs/7/cancel", headers });

    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe("/api/backtest/runs/7");
    expect(response.json<Record<string, Record<string, unknown>>>()["summary"]?.["status"]).toBe("running");
    expect(cancelled).toEqual(["7"]);
    await app.close();
  });

  it("should answer 409 when the run has ended, without asking the coordinator", async () => {
    const { app, cancelled } = await appWith({ run: viewOf(RunStatus.complete, null) });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs/7/cancel", headers });

    expect(response.statusCode).toBe(409);
    expect(response.json<Record<string, unknown>>()["detail"]).toBe("Conflict: that backtest is not running.");
    expect(cancelled).toEqual([]);
    await app.close();
  });

  it("should answer 409 when the run is stored running but is not the one going", async () => {
    const { app } = await appWith({ run: viewOf(RunStatus.running, null), cancels: CancelOutcome.notRunning });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs/7/cancel", headers });

    expect(response.statusCode).toBe(409);
    expect(response.json<Record<string, unknown>>()["detail"]).toBe("Conflict: that backtest is not running.");
    await app.close();
  });

  it("should answer 409 saying the run is finishing once it has started storing how it ended", async () => {
    const { app, cancelled } = await appWith({
      run: viewOf(RunStatus.running, null),
      cancels: CancelOutcome.finishing,
    });

    const response = await app.inject({ method: "POST", url: "/api/backtest/runs/7/cancel", headers });

    expect(response.statusCode).toBe(409);
    expect(response.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(response.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.10",
      title: "Conflict",
      status: 409,
      detail:
        "Conflict: that backtest is already finishing, so it can no longer be cancelled; its outcome is being stored.",
    });
    expect(response.headers.location).toBeUndefined();
    expect(cancelled).toEqual(["7"]);
    await app.close();
  });

  it("should answer 404 when no run has the id, and an empty 404 when the id is not a long", async () => {
    const { app } = await appWith({ run: null });

    const missing = await app.inject({ method: "POST", url: "/api/backtest/runs/999999/cancel", headers });
    const word = await app.inject({ method: "POST", url: "/api/backtest/runs/abc/cancel", headers });

    expect(missing.statusCode).toBe(404);
    expect(missing.json<Record<string, unknown>>()["detail"]).toBe("NotFound: no backtest has that id.");
    expect(word.statusCode).toBe(404);
    expect(word.body).toBe("");
    await app.close();
  });
});

describe("without a database", () => {
  it("should not mount the backtest routes", async () => {
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
      logger: silentLogger(),
    });

    const response = await app.inject({ method: "GET", url: "/api/backtest/runs", headers });

    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("should answer 401 when there is no key", async () => {
    const { app } = await appWith();

    const response = await app.inject({ method: "GET", url: "/api/backtest/runs", headers: { host: "localhost" } });

    expect(response.statusCode).toBe(401);
    await app.close();
  });
});
