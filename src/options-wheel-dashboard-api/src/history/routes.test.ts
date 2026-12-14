import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { loadConfig } from "../config.js";
import { testApiKey } from "../test/credentials.js";
import { THIN_BELOW, cutoffHitRate, picks, projectedVsRealized, assignmentCalibration } from "./accuracy-measures.js";
import { type HistoryQuery, type HistoryView } from "./history-service.js";

// reference: REQUIREMENTS.md UC-3, FR-12, FR-20;
// The History route in-process with a faked service: no database, no market, no network. Ports the route-level cases
// of wheel `HistoryRoutesTests`.

function view(query: HistoryQuery, followingDays: number): HistoryView {
  return {
    measuredAt: "2026-12-01T15:31:00Z",
    ticker: query.ticker,
    from: query.from?.toString() ?? null,
    to: query.to?.toString() ?? null,
    thinBelow: THIN_BELOW,
    freshness: [],
    tickers: [],
    projectedVsRealized: projectedVsRealized([]),
    assignment: assignmentCalibration([]),
    picks: picks(0, 0, []),
    cutoffs: cutoffHitRate([], followingDays),
  };
}

async function appWith() {
  const asked: { query: HistoryQuery; followingDays: number }[] = [];
  const history = {
    measure: (query: HistoryQuery, followingDays: number) => {
      asked.push({ query, followingDays });
      return Promise.resolve(view(query, followingDays));
    },
  };
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
    logger: silentLogger(),
    history: { history, settings: { followingDays: 7 } },
  });
  return { app, asked };
}

const headers = { host: "localhost", "x-api-key": testApiKey };
const asText = (query: HistoryQuery) => ({
  ticker: query.ticker,
  from: query.from?.toString() ?? null,
  to: query.to?.toString() ?? null,
});

describe("GET /api/history", () => {
  it("measures every ticker over every date by default, with the configured following days", async () => {
    const { app, asked } = await appWith();
    const response = await app.inject({ method: "GET", url: "/api/history", headers });
    expect(response.statusCode).toBe(200);
    expect(response.json<HistoryView>().cutoffs.followingDays).toBe(7);
    expect(asked.map((item) => [asText(item.query), item.followingDays])).toEqual([
      [{ ticker: null, from: null, to: null }, 7],
    ]);
    await app.close();
  });

  it("narrows to a ticker and a range, uppercasing the ticker", async () => {
    const { app, asked } = await appWith();
    const response = await app.inject({
      method: "GET",
      url: "/api/history?ticker=%20glbx%20&from=2026-03-01&to=2026-04-30",
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(asked.map((item) => asText(item.query))).toEqual([{ ticker: "GLBX", from: "2026-03-01", to: "2026-04-30" }]);
    await app.close();
  });

  it("takes a range of one day and a blank ticker as every ticker", async () => {
    const { app, asked } = await appWith();
    const response = await app.inject({
      method: "GET",
      url: "/api/history/?ticker=&from=2026-03-02&to=2026-03-02",
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(asked.map((item) => asText(item.query))).toEqual([{ ticker: null, from: "2026-03-02", to: "2026-03-02" }]);
    await app.close();
  });

  it.each([
    ["to=2026-03-01&from=2026-03-02", { to: ["The last date is before the first."] }],
    ["ticker=NOT%20A%20TICKER", { ticker: ["Enter a ticker such as SPY, or leave it out for every ticker."] }],
    ["ticker=SPY&ticker=QQQ", { ticker: ["Enter a ticker such as SPY, or leave it out for every ticker."] }],
    ["from=03/02/2026", { from: ["Enter a date as yyyy-MM-dd, or leave it out."] }],
    ["to=2026-02-30", { to: ["Enter a date as yyyy-MM-dd, or leave it out."] }],
  ])("refuses %s with a validation problem and measures nothing", async (query, errors) => {
    const { app, asked } = await appWith();
    const response = await app.inject({ method: "GET", url: `/api/history?${query}`, headers });
    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.json<{ errors: unknown }>().errors).toEqual(errors);
    expect(asked).toEqual([]);
    await app.close();
  });

  it("answers 401 without the API key", async () => {
    const { app, asked } = await appWith();
    const response = await app.inject({ method: "GET", url: "/api/history", headers: { host: "localhost" } });
    expect(response.statusCode).toBe(401);
    expect(asked).toEqual([]);
    await app.close();
  });
});
