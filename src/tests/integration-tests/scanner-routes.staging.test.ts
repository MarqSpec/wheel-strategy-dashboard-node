import { request as httpRequest } from "node:http";
import { type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../../options-wheel-dashboard-api/src/app.js";
import { loadConfig } from "../../options-wheel-dashboard-api/src/config.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { type MarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/types.js";
import { CycleStore } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { ScanCoordinator } from "../../options-wheel-dashboard-api/src/scanner/scan-coordinator.js";
import { ScanFilter } from "../../options-wheel-dashboard-api/src/scanner/scan-filter.js";
import { ScanJob } from "../../options-wheel-dashboard-api/src/scanner/scan-job.js";
import { ScanService } from "../../options-wheel-dashboard-api/src/scanner/scan-service.js";
import { ScanStore, ScanTrigger } from "../../options-wheel-dashboard-api/src/scanner/scan-store.js";
import { readScannerSettings } from "../../options-wheel-dashboard-api/src/scanner/scanner-config.js";
import { testApiKey } from "../../options-wheel-dashboard-api/src/test/credentials.js";

// reference: REQUIREMENTS.md FR-1–FR-6;
// Ports the .NET version's ScannerRoutesTests, ScanCoordinatorTests and ScanJobTests: the API on a throwaway migrated
// Postgres 17 and the synthetic market, listening on a loopback port, with the schedule off so only the tests start
// scans. A scan started over HTTP runs in the background, is stored, and reads back by its Location and as the
// latest. The wheel's 403 for a read-only key has no counterpart: this port has one key with every permission (NFR-1).

const serverUrl = process.env["DATABASE_URL"];
const key = testApiKey;

interface Started {
  readonly status: number;
  readonly location: string | undefined;
  readonly json: Record<string, unknown>;
}

async function openDatabase(): Promise<{ connectionString: string; close: () => Promise<void> }> {
  expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
  return openMigratedDatabase(serverUrl ?? "");
}

describe("scanner routes on Postgres 17", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let store: CycleStore | undefined;
  let coordinator: ScanCoordinator | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  let base = "";

  async function send(method: string, path: string, body?: string, chunked = false): Promise<Started> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { "x-api-key": key, "content-type": "application/json" };
      if (body !== undefined && !chunked) {
        headers["content-length"] = String(Buffer.byteLength(body));
      }
      const outgoing = httpRequest(`${base}${path}`, { method, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location,
            json: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
          });
        });
      });
      outgoing.on("error", reject);
      if (body !== undefined) {
        if (chunked) {
          // Two writes with no declared length: Node sends them chunked.
          const half = Math.floor(body.length / 2);
          outgoing.write(body.slice(0, half));
          outgoing.write(body.slice(half));
        } else {
          outgoing.write(body);
        }
      }
      outgoing.end();
    });
  }

  async function untilEnded(location: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 120_000;
    for (;;) {
      const read = await send("GET", location);
      expect(read.status).toBe(200);
      if (read.json["status"] !== "running") {
        return read.json;
      }
      if (Date.now() > deadline) {
        throw new Error(`Run ${location} was still running after two minutes.`);
      }
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  beforeAll(async () => {
    const database = await openDatabase();
    closeDatabase = database.close;
    store = CycleStore.open(database.connectionString);
    const settings = readScannerSettings({ Scanner__ScheduleEnabled: "false" });
    const scans = new ScanService(ScanStore.over(store), new SyntheticMarketDataProvider());
    coordinator = new ScanCoordinator(scans);
    app = await buildApp({
      config: loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: key, DATABASE_URL: database.connectionString }),
      logger: silentLogger(),
      scanner: { scans, coordinator, settings, now: () => new Date() },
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

  it("should answer 202 and store a run that ends complete when the document is valid", async () => {
    const started = await send("POST", "/api/scanner/runs", '{"version":1,"cash":1000000}');

    expect(started.status).toBe(202);
    const id = started.json["id"] as number;
    expect(started.json["status"]).toBe("running");
    expect(started.location).toBe(`/api/scanner/runs/${String(id)}`);

    const ended = await untilEnded(started.location ?? "");
    expect(ended["status"]).toBe("complete");
    expect(ended["tickersRead"]).toBe(ended["universeSize"]);
    expect(ended["tickersRead"]).toBe(8);
    const candidates = ended["candidates"] as Record<string, unknown>[];
    expect(candidates.length).toBeGreaterThan(0);
    expect((candidates[0]?.["closes"] as unknown[]).length).toBeGreaterThan(0);
    expect(candidates[0]?.["freshness"]).toBe("simulated");
    // FR-1: only what the synthetic provider lists as optionable, and no index option.
    for (const candidate of candidates) {
      expect(["ACME", "GLBX", "INIT", "STRK", "TYRL", "UMBR", "WAYN", "WHLX"]).toContain(candidate["underlying"]);
    }

    const latest = await send("GET", "/api/scanner/runs/latest");
    expect(latest.status).toBe(200);
    expect(latest.json["id"]).toBeGreaterThanOrEqual(id);
  });

  it("should refuse the field by name when the document breaks the schema", async () => {
    const response = await send("POST", "/api/scanner/runs", '{"version":1,"cash":-5}');

    expect(response.status).toBe(400);
    expect(Object.keys(response.json["errors"] as object)).toContain("cash");
  });

  // A body of exactly 16 KiB is read and checked; one byte more is refused under `body`, declared or chunked.
  it.each([
    [16 * 1024, false, "ruleSetId"],
    [16 * 1024 + 1, false, "body"],
    [16 * 1024 + 1, true, "body"],
    [64 * 1024, true, "body"],
  ])("should read at most 16 KiB of a %i-byte body (chunked %s)", async (size, chunked, field) => {
    const body = '{"version":1,"cash":1000,"ruleSetId":987654321}'.padEnd(size);

    const response = await send("POST", "/api/scanner/runs", body, chunked);

    expect(response.status).toBe(400);
    const errors = response.json["errors"] as Record<string, string[]>;
    expect(Object.keys(errors)).toEqual([field]);
    if (field === "body") {
      expect(errors["body"]).toEqual(["The body is larger than a ScanFilter document can be."]);
    }
  });

  it("should refuse the rule set when no saved rule set has the id", async () => {
    const response = await send("POST", "/api/scanner/runs", '{"version":1,"cash":1000,"ruleSetId":987654321}');

    expect(response.status).toBe(400);
    expect((response.json["errors"] as Record<string, string[]>)["ruleSetId"]).toEqual([
      "No saved rule set has that id.",
    ]);
  });

  it("should be 404 when no run has the id", async () => {
    const response = await send("GET", "/api/scanner/runs/987654321");

    expect(response.status).toBe(404);
  });

  it("should be off with no next run when the schedule is disabled", async () => {
    const response = await send("GET", "/api/scanner/schedule");

    expect(response.status).toBe(200);
    expect(response.json["enabled"]).toBe(false);
    expect(response.json["intervalMinutes"]).toBe(15);
    expect(response.json["nextRunAt"]).toBeNull();
  });

  it("should serve the ScanFilter schema when asked", async () => {
    const response = await send("GET", "/api/scanner/filter-schema");

    expect(response.status).toBe(200);
    expect(response.json["title"]).toBe("ScanFilter");
  });
});

describe("ScanCoordinator on Postgres 17", () => {
  const document = new ScanFilter({ version: 1, cash: 1_000_000 });

  it("should refuse a second scan while one is running", async () => {
    const database = await openDatabase();
    const store = CycleStore.open(database.connectionString);
    try {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((done) => (reached = done));
      const releasePromise = new Promise<void>((done) => (release = done));
      const inner = new SyntheticMarketDataProvider();
      const held: MarketDataProvider = Object.assign(Object.create(inner) as MarketDataProvider, {
        getOptionableAssets: async (signal: AbortSignal) => {
          reached();
          await releasePromise;
          return inner.getOptionableAssets(signal);
        },
      });
      const scans = new ScanService(ScanStore.over(store), held);
      const coordinator = new ScanCoordinator(scans);

      const first = await coordinator.tryStart(document, ScanTrigger.onDemand);
      await reachedPromise;
      const second = await coordinator.tryStart(document, ScanTrigger.scheduled);
      const runningMeanwhile = coordinator.isRunning;
      release();
      await coordinator.current;

      expect(first?.["status"]).toBe("running");
      expect(second).toBeNull();
      expect(runningMeanwhile).toBe(true);
      expect(coordinator.isRunning).toBe(false);
      expect((await scans.get(String(first?.["id"])))?.["status"]).toBe("complete");
      expect(await coordinator.tryStart(document, ScanTrigger.onDemand)).not.toBeNull();
      await coordinator.current;
    } finally {
      await store.close();
      await database.close();
    }
  });

  it("should store the run as failed when the scan stops on an error the provider does not type", async () => {
    const database = await openDatabase();
    const store = CycleStore.open(database.connectionString);
    try {
      const inner = new SyntheticMarketDataProvider();
      const broken: MarketDataProvider = Object.assign(Object.create(inner) as MarketDataProvider, {
        getLatestStockQuote: () => Promise.reject(new TypeError("synthetic bug")),
      });
      const scans = new ScanService(ScanStore.over(store), broken);
      const coordinator = new ScanCoordinator(scans);

      const started = await coordinator.tryStart(document, ScanTrigger.onDemand);
      await coordinator.current;

      const stored = await scans.get(String(started?.["id"]));
      expect(stored?.["status"]).toBe("failed");
      expect(stored?.["stopReason"]).toBe("The scan stopped on an error in the API; the log names its type.");
      expect(stored?.["completedAt"]).not.toBeNull();
      expect(coordinator.isRunning).toBe(false);
    } finally {
      await store.close();
      await database.close();
    }
  });
});

describe("ScanJob on Postgres 17", () => {
  // Tuesday 2026-12-01, 10:29:50 in New York: the 10:30 slot is ten seconds later. The job's waits move this clock
  // on instead of sleeping, and the wait after the first scheduled scan holds until the job stops.
  const beforeSlot = new Date("2026-12-01T15:29:50.000Z");
  const slot = new Date("2026-12-01T15:30:00.000Z");

  async function withJob(
    seed: (scans: ScanService) => Promise<void>,
    check: (scans: ScanService, store: ScanStore, waits: number[]) => Promise<void>,
  ): Promise<void> {
    const database = await openDatabase();
    const cycles = CycleStore.open(database.connectionString);
    try {
      let offset = 0;
      const now = (): Date => new Date(beforeSlot.getTime() + offset);
      const market = new SyntheticMarketDataProvider({}, { utcNow: now });
      const store = ScanStore.over(cycles);
      const scans = new ScanService(store, market, now, { rateLimitBackoffMs: 0, maxBackoffMs: 0 });
      await seed(scans);
      const coordinator = new ScanCoordinator(scans);
      const waits: number[] = [];
      const settings = readScannerSettings({ Scanner__IntervalMinutes: "15" });
      const job = new ScanJob(coordinator, scans, settings, now, undefined, (ms, signal) => {
        waits.push(ms);
        if (waits.length > 1) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              reject(new Error("stopped"));
            });
          });
        }
        offset += ms;
        return Promise.resolve();
      });
      job.start();
      const deadline = Date.now() + 60_000;
      while (waits.length < 2 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 20));
      }
      await job.stop();
      await coordinator.stop();
      await check(scans, store, waits);
    } finally {
      await cycles.close();
      await database.close();
    }
  }

  it("should scan again with the newest run's filter at the next slot", async () => {
    const newest = new ScanFilter({ version: 1, cash: 222_000, maxSharePrice: 400 });
    let leftRunning = "";
    await withJob(
      async (scans) => {
        leftRunning = (await scans.start(new ScanFilter({ version: 1, cash: 1_000 }), ScanTrigger.onDemand)).id;
        const run = await scans.start(newest, ScanTrigger.onDemand);
        await scans.run(run.id, new AbortController().signal);
      },
      async (_scans, store, waits) => {
        expect(waits[0]).toBe(10_000);
        const latest = await store.latestEndedId();
        const scheduled = latest === null ? null : await store.runById(latest);
        expect(scheduled?.trigger).toBe("Scheduled");
        expect(scheduled?.filterJson).toBe('{"cash": 222000, "version": 1, "maxSharePrice": 400}');
        expect(scheduled?.status).toBe("Complete");
        expect(scheduled?.startedAt.getTime()).toBeGreaterThanOrEqual(slot.getTime());
        expect((await store.runById(leftRunning))?.status).toBe("Failed");
      },
    );
  });

  it("should schedule nothing when no scan has run yet", async () => {
    await withJob(
      () => Promise.resolve(),
      async (scans, store, waits) => {
        expect(waits[0]).toBe(10_000);
        expect(await store.latestEndedId()).toBeNull();
        expect(await scans.lastFilter()).toBeNull();
      },
    );
  });
});
