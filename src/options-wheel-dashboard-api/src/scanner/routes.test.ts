import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { loadConfig } from "../config.js";
import { testApiKey } from "../test/credentials.js";
import { type ScanCoordinator } from "./scan-coordinator.js";
import { ScanFilter } from "./scan-filter.js";
import { type ScanService } from "./scan-service.js";
import { type ScannerSettings } from "./scanner-config.js";
import { type ScanRunJson } from "./scan-view.js";

// The scanner routes in-process with a faked service and coordinator: no database, no market, no network.
const settings: ScannerSettings = {
  scheduleEnabled: true,
  intervalMinutes: 15,
  rateLimitRetries: 2,
  rateLimitBackoffSeconds: 5,
  maxBackoffSeconds: 60,
};
// Tuesday 2026-12-01, 10:31 in New York.
const now = new Date("2026-12-01T15:31:00.000Z");
const running: ScanRunJson = { id: 7, status: "running" };

interface Fakes {
  refusals?: Record<string, string[]>;
  busy?: boolean;
  latest?: ScanRunJson | null;
  run?: ScanRunJson | null;
  lastFilter?: ScanFilter | null;
  isRunning?: boolean;
}

async function appWith(fakes: Fakes = {}) {
  const started: ScanFilter[] = [];
  const asked: string[] = [];
  const scans = {
    validate: () => Promise.resolve(fakes.refusals ?? {}),
    latest: () => Promise.resolve(fakes.latest ?? null),
    get: (id: string) => {
      asked.push(id);
      return Promise.resolve(fakes.run ?? null);
    },
    lastFilter: () => Promise.resolve(fakes.lastFilter ?? null),
  } as unknown as ScanService;
  const coordinator = {
    get isRunning() {
      return fakes.isRunning ?? false;
    },
    tryStart: (filter: ScanFilter) => {
      started.push(filter);
      return Promise.resolve(fakes.busy === true ? null : running);
    },
  } as unknown as ScanCoordinator;
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
    logger: silentLogger(),
    scanner: { scans, coordinator, settings, now: () => now },
  });
  return { app, started, asked };
}

const headers = { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" };

describe("POST /api/scanner/runs", () => {
  it("should answer 202 with the running run and its Location when the document is valid", async () => {
    const { app, started } = await appWith();

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers,
      payload: '{"version":1,"cash":5000}',
    });

    expect(response.statusCode).toBe(202);
    expect(response.headers.location).toBe("/api/scanner/runs/7");
    expect(response.json()).toEqual(running);
    expect(started.map((filter) => filter.cash.toJson())).toEqual(["5000"]);
    await app.close();
  });

  it("should read the document whatever its content type when it is sent as text", async () => {
    const { app, started } = await appWith();

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers: { ...headers, "content-type": "text/plain" },
      payload: '\uFEFF{"version":1,"cash":5000}',
    });

    expect(response.statusCode).toBe(202);
    expect(started).toHaveLength(1);
    await app.close();
  });

  it("should refuse the field by name when the document breaks the schema", async () => {
    const { app, started } = await appWith();

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers,
      payload: '{"version":1,"cash":-5}',
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(Object.keys(response.json<{ errors: object }>().errors)).toEqual(["cash"]);
    expect(started).toEqual([]);
    await app.close();
  });

  it("should refuse the body when there is none", async () => {
    const { app } = await appWith();

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers: { host: "localhost", "x-api-key": testApiKey },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: object }>().errors).toEqual({
      body: ["The body must be a ScanFilter JSON document."],
    });
    await app.close();
  });

  it.each(['{"\\uD800":1,"version":1,"cash":1000}', '{"version":1,"cash":1000,"entry":{"\\uDC00":1}}'])(
    "should refuse the body when a field name escapes a lone surrogate: %s",
    async (payload) => {
      const { app, started } = await appWith();

      const response = await app.inject({ method: "POST", url: "/api/scanner/runs", headers, payload });

      expect(response.statusCode).toBe(400);
      expect(response.headers["content-type"]).toBe("application/problem+json");
      expect(response.json<{ errors: object }>().errors).toEqual({
        body: ["The body holds a lone surrogate (\\uD800 to \\uDFFF with no pair), which is not text."],
      });
      expect(started).toEqual([]);
      await app.close();
    },
  );

  // The body is read as UTF-8 and the parse ignores one leading byte order mark, as the wheel does (its D-25): a field
  // the service refuses shows that the document was read, and `body` that it was not.
  it.each([
    ["utf-8", 0, "ruleSetId"],
    ["utf-8", 1, "ruleSetId"],
    ["utf-8", 2, "body"],
    ["utf-16", 1, "body"],
  ] as const)(
    "should read a %s body with %i byte order marks or refuse it under %s",
    async (encoding, marks, field) => {
      const { app, started } = await appWith({ refusals: { ruleSetId: ["No saved rule set has that id."] } });
      const text = "\uFEFF".repeat(marks) + '{"version":1,"cash":1000,"ruleSetId":987654321}';

      const response = await app.inject({
        method: "POST",
        url: "/api/scanner/runs",
        headers,
        payload: Buffer.from(text, encoding === "utf-8" ? "utf8" : "utf16le"),
      });

      expect(response.statusCode).toBe(400);
      expect(Object.keys(response.json<{ errors: object }>().errors)).toEqual([field]);
      expect(started).toEqual([]);
      await app.close();
    },
  );

  it.each([
    [16 * 1024, "ruleSetId"],
    [16 * 1024 + 1, "body"],
  ])("should read at most 16 KiB of a %i-byte body", async (size, field) => {
    const { app } = await appWith({ refusals: { ruleSetId: ["No saved rule set has that id."] } });

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers,
      payload: '{"version":1,"cash":1000,"ruleSetId":987654321}'.padEnd(size),
    });

    expect(response.statusCode).toBe(400);
    const errors = response.json<{ errors: Record<string, string[]> }>().errors;
    expect(Object.keys(errors)).toEqual([field]);
    if (field === "body") {
      expect(errors["body"]).toEqual(["The body is larger than a ScanFilter document can be."]);
    }
    await app.close();
  });

  it("should refuse the rule set when the service finds none with the id", async () => {
    const { app, started } = await appWith({ refusals: { ruleSetId: ["No saved rule set has that id."] } });

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers,
      payload: '{"version":1,"cash":1000,"ruleSetId":987654321}',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ errors: object }>().errors).toEqual({ ruleSetId: ["No saved rule set has that id."] });
    expect(started).toEqual([]);
    await app.close();
  });

  it("should answer 409 when a scan is already running", async () => {
    const { app } = await appWith({ busy: true });

    const response = await app.inject({
      method: "POST",
      url: "/api/scanner/runs",
      headers,
      payload: '{"version":1,"cash":5000}',
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.10",
      title: "Conflict",
      status: 409,
      detail: "Conflict: a scan is already running; start another once it ends (GET /api/scanner/schedule).",
    });
    await app.close();
  });
});

describe("GET /api/scanner/runs/latest", () => {
  it("should be 404 before the first scan ends", async () => {
    const { app } = await appWith();

    const response = await app.inject({ method: "GET", url: "/api/scanner/runs/latest", headers });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.5",
      title: "NotFound",
      status: 404,
      detail: "NotFound: no scan has ended yet.",
    });
    await app.close();
  });

  it("should answer the latest run when one has ended", async () => {
    const { app } = await appWith({ latest: { id: 3, status: "complete" } });

    const response = await app.inject({ method: "GET", url: "/api/scanner/runs/latest", headers });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 3, status: "complete" });
    await app.close();
  });
});

describe("GET /api/scanner/runs/:runId", () => {
  it("should be 404 with a problem when no run has the id", async () => {
    const { app, asked } = await appWith();

    const response = await app.inject({ method: "GET", url: `/api/scanner/runs/0${String(987_654_321)}`, headers });

    expect(response.statusCode).toBe(404);
    expect(response.json<{ detail: string }>().detail).toBe("NotFound: no scan has that id.");
    expect(asked).toEqual(["987654321"]);
    await app.close();
  });

  it.each(["abc", "1.5", "9223372036854775808"])("should be an empty 404 when the id %s is not a long", async (id) => {
    const { app, asked } = await appWith();

    const response = await app.inject({ method: "GET", url: `/api/scanner/runs/${id}`, headers });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(asked).toEqual([]);
    await app.close();
  });

  it("should answer the run when one has the id", async () => {
    const { app } = await appWith({ run: { id: 5, status: "running" } });

    const response = await app.inject({ method: "GET", url: "/api/scanner/runs/5", headers });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 5, status: "running" });
    await app.close();
  });
});

describe("GET /api/scanner/schedule", () => {
  it("should have no next run when no scan has run yet", async () => {
    const { app } = await appWith({ isRunning: true });

    const response = await app.inject({ method: "GET", url: "/api/scanner/schedule", headers });

    expect(response.json()).toEqual({ enabled: true, intervalMinutes: 15, nextRunAt: null, running: true });
    await app.close();
  });

  it("should name the next market-hours slot, in UTC with a Z, when a scan has run", async () => {
    const { app } = await appWith({ lastFilter: new ScanFilter({ version: 1, cash: 1 }) });

    const response = await app.inject({ method: "GET", url: "/api/scanner/schedule", headers });

    expect(response.json()).toEqual({
      enabled: true,
      intervalMinutes: 15,
      nextRunAt: "2026-12-01T15:45:00.000Z",
      running: false,
    });
    await app.close();
  });
});

describe("GET /api/scanner/filter-schema", () => {
  it("should serve the schema when the API has no database", async () => {
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "localhost" }),
      logger: silentLogger(),
    });

    const response = await app.inject({ method: "GET", url: "/api/scanner/filter-schema", headers });
    const runs = await app.inject({ method: "GET", url: "/api/scanner/runs/latest", headers });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/schema+json");
    expect(runs.statusCode).toBe(404);
    await app.close();
  });
});
