import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp, silentLogger, type AppDependencies } from "../../options-wheel-dashboard-api/src/app.js";
import { loadConfig } from "../../options-wheel-dashboard-api/src/config.js";
import { openMigratedDatabase } from "../../options-wheel-dashboard-api/src/db/throwaway.js";
import { SyntheticMarketDataProvider } from "../../options-wheel-dashboard-api/src/market-data/synthetic/synthetic-market.js";
import { CycleStore, sql } from "../../options-wheel-dashboard-api/src/positions/cycle-store.js";
import { WheelCycleService } from "../../options-wheel-dashboard-api/src/positions/wheel-cycle-service.js";
import { TYPE_MESSAGE, BODY_JSON_MESSAGE } from "../../options-wheel-dashboard-api/src/positions/problems.js";
import { testApiKey } from "../../options-wheel-dashboard-api/src/test/credentials.js";

const clock = new Date("2026-03-02T15:00:00.000Z");
const put = {
  kind: "sellCashSecuredPut",
  filledAt: "2026-03-02T15:00:00Z",
  strike: 110,
  expiry: "2026-03-20",
  contracts: 1,
  premiumPerShare: 2.1,
  fees: 0.65,
};

function record(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  throw new Error("expected a JSON object");
}

function fieldErrors(value: unknown): Record<string, string[] | undefined> {
  return record(record(value)["errors"]) as Record<string, string[] | undefined>;
}

describe("positions on Postgres 17", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let store: CycleStore | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  const serverUrl = process.env["DATABASE_URL"];

  function started(): { app: Awaited<ReturnType<typeof buildApp>>; store: CycleStore } {
    if (app === undefined || store === undefined) {
      throw new Error("the database did not start");
    }
    return { app, store };
  }

  async function call(method: "GET" | "POST" | "PUT", url: string, body?: unknown) {
    const response = await started().app.inject({
      method,
      url,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    const text = response.body;
    return {
      status: response.statusCode,
      location: response.headers.location,
      json: text.length === 0 ? null : (JSON.parse(text) as unknown),
    };
  }

  beforeAll(async () => {
    expect(serverUrl, "Set DATABASE_URL to the Compose Postgres 17 server").toBeTruthy();
    if (serverUrl === undefined) {
      return;
    }
    const database = await openMigratedDatabase(serverUrl);
    closeDatabase = database.close;
    store = CycleStore.open(database.connectionString);
    const cycles = new WheelCycleService(store, new SyntheticMarketDataProvider(), () => clock);
    const deps: AppDependencies = {
      config: loadConfig({
        NODE_ENV: "development",
        ALLOWED_HOSTS: "localhost",
        WHEEL_API_KEY: testApiKey,
        DATABASE_URL: database.connectionString,
      }),
      logger: silentLogger(),
      cycles,
    };
    app = await buildApp(deps);
  });

  afterAll(async () => {
    if (app !== undefined) {
      await app.close();
    }
    if (store !== undefined) {
      await store.close();
    }
    if (closeDatabase !== undefined) {
      await closeDatabase();
    }
  });

  it("POST /cycles opens a cycle and sends Location", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "acme", leg: put });
    expect(opened.status).toBe(201);
    const cycle = record(opened.json);
    expect(cycle["state"]).toBe("open");
    expect(cycle["underlying"]).toBe("ACME");
    expect(opened.location).toBe(`/api/positions/cycles/${String(cycle["id"])}`);
    expect(record(record(cycle["prices"])["underlying"])["freshness"]).toBe("simulated");
  });

  it("GET /cycles/{id} returns that cycle", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "wayn", leg: put });
    const id = String(record(opened.json)["id"]);
    const got = await call("GET", `/api/positions/cycles/${id}`);
    expect(got.status).toBe(200);
    expect(record(got.json)["id"]).toBe(Number(id));
  });

  it("GET /cycles/{id} is 404 when the id is missing and a problem 404 for -1", async () => {
    const missing = await call("GET", "/api/positions/cycles/999999");
    expect(missing.status).toBe(404);
    expect(record(missing.json)["detail"]).toBe("NotFound: no cycle has that id.");
    const negative = await call("GET", "/api/positions/cycles/-1");
    expect(negative.status).toBe(404);
    expect(record(negative.json)["detail"]).toBe("NotFound: no cycle has that id.");
    const text = await call("GET", "/api/positions/cycles/abc");
    expect(text.status).toBe(404);
    expect(text.json).toBeNull();
  });

  it("GET /cycles pages with limit and cursor", async () => {
    await call("POST", "/api/positions/cycles", { underlying: "tyrl", leg: put });
    await call("POST", "/api/positions/cycles", { underlying: "umbr", leg: put });
    const page = await call("GET", "/api/positions/cycles?limit=1");
    const cursor = record(page.json)["nextCursor"];
    expect(cursor).not.toBeNull();
    const next = await call("GET", `/api/positions/cycles?limit=1&cursor=${String(cursor)}`);
    const first = record((record(page.json)["items"] as unknown[])[0]);
    const second = record((record(next.json)["items"] as unknown[])[0]);
    expect(first["id"]).not.toBe(second["id"]);
    const zero = await call("GET", "/api/positions/cycles?limit=0");
    expect(fieldErrors(zero.json)["limit"]?.[0]).toContain("between 1 and");
    // 3e9, past a 32-bit integer, written as an expression so it is not a digit run in the source.
    const huge = await call("GET", `/api/positions/cycles?limit=${String(3 * 10 ** 9)}`);
    expect(fieldErrors(huge.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const word = await call("GET", "/api/positions/cycles?limit=abc");
    expect(fieldErrors(word.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const cursorWord = await call("GET", "/api/positions/cycles?cursor=abc");
    expect(fieldErrors(cursorWord.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const repeatedLimit = await call("GET", "/api/positions/cycles?limit=1&limit=2");
    expect(repeatedLimit.status).toBe(400);
    expect(fieldErrors(repeatedLimit.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const repeatedCursor = await call("GET", "/api/positions/cycles?cursor=1&cursor=2");
    expect(repeatedCursor.status).toBe(400);
    expect(fieldErrors(repeatedCursor.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const both = await call("GET", "/api/positions/cycles?limit=5&cursor=1&cursor=1");
    expect(both.status).toBe(400);
    expect(fieldErrors(both.json)["body"]).toEqual([BODY_JSON_MESSAGE]);
    const blankRepeat = await call("GET", "/api/positions/cycles?limit=1&limit=");
    expect(blankRepeat.status).toBe(200);
  });

  it("GET /cycles rejects a repeated state", async () => {
    for (const query of [
      "state=open&state=closed",
      "state=bogus&state=open",
      "state=closed&state=closed",
      "state=void&state=open",
    ]) {
      const response = await call("GET", `/api/positions/cycles?${query}`);
      expect(response.status, query).toBe(400);
      expect(fieldErrors(response.json)["state"], query).toEqual(["The state must be open, closed or void."]);
    }
  });

  it("POST /cycles accepts a quoted contract count and a quoted rule set id", async () => {
    const seeded = await call("POST", "/api/positions/cycles", { underlying: "acme", leg: put });
    const ruleSetId = String(record(record(seeded.json)["ruleSet"])["id"]);
    const raw = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: JSON.stringify({
        underlying: "glbx",
        leg: { ...put, contracts: "2" },
        ruleSetId,
      }).replace('"contracts":"2"', '"contracts":"2"'),
    });
    expect(raw.statusCode).toBe(201);
    const legs = record(raw.json())["legs"] as unknown[];
    expect(record(legs[0])["contracts"]).toBe(2);
    const missing = await call("POST", "/api/positions/cycles", {
      underlying: "glbx",
      leg: { ...put, contracts: "1" },
      ruleSetId: "999",
    });
    expect(fieldErrors(missing.json)["ruleSetId"]?.[0]).toContain("No saved rule set");
  });

  it("POST /cycles reports the first bad property in document order", async () => {
    const opened = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"underlying":"ACME","leg":{"strike":1e29,"contracts":0.5,"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","expiry":"2026-03-20","premiumPerShare":1}}',
    });
    expect(Object.keys(fieldErrors(opened.json()))).toEqual(["leg.strike"]);
    expect(fieldErrors(opened.json())["leg.strike"]).toEqual(["The value is not of the type this field takes."]);
  });

  it("POST /cycles treats a null leg as a missing leg and rejects an impossible timestamp", async () => {
    const missing = await call("POST", "/api/positions/cycles", { underlying: "", leg: null });
    expect(fieldErrors(missing.json)["kind"]?.[0]).toContain("sellCashSecuredPut");
    expect(fieldErrors(missing.json)["filledAt"]?.[0]).toContain("fill time");
    const rolled = await call("POST", "/api/positions/cycles", {
      underlying: "ACME",
      leg: { ...put, filledAt: "2026-02-30T15:00:00Z" },
    });
    expect(fieldErrors(rolled.json)["leg.filledAt"]).toEqual([TYPE_MESSAGE]);
    const hour = await call("POST", "/api/positions/cycles", {
      underlying: "ACME",
      leg: { ...put, filledAt: "2026-03-02T24:00:00Z" },
    });
    expect(fieldErrors(hour.json)["leg.filledAt"]).toEqual([TYPE_MESSAGE]);
  });

  it("POST /cycles rounds 1.5e-28 and refuses a text body", async () => {
    const tiny = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"underlying":"STRK","leg":{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":1.5e-28,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1,"fees":0}}',
    });
    expect(tiny.statusCode, tiny.body).toBe(201);
    const legs = record(tiny.json())["legs"] as unknown[];
    expect(record(legs[0])["strike"]).toBe(2e-28);
    const id = String(record(tiny.json())["id"]);
    const again = await call("GET", `/api/positions/cycles/${id}`);
    expect(again.status).toBe(400);
    expect(fieldErrors(again.json)["strike"]).toEqual(["The strike must be above 0."]);
    const plain = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "text/plain" },
      payload: "nope",
    });
    expect(plain.statusCode).toBe(415);
    expect(record(plain.json()).detail).toBe("Validation: send the body as application/json.");
    expect(record(plain.json()).type).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.16");
    const mixedCase = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "Application/json" },
      payload: JSON.stringify({ underlying: "ACME", leg: put }),
    });
    expect(mixedCase.statusCode).toBe(201);
  });

  it("POST /cycles/{id}/legs expire closes the cycle", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "whlx", leg: put });
    const id = String(record(opened.json)["id"]);
    const expired = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "expire",
      filledAt: "2026-03-20T15:00:00Z",
      fees: 0,
    });
    expect(record(expired.json)["state"]).toBe("closed");
    expect(record(expired.json)["closedAt"]).not.toBeNull();
  });

  it("POST /cycles/{id}/legs records a leg and sends Location", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "init", leg: put });
    const id = String(record(opened.json)["id"]);
    const recorded = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "assignment",
      filledAt: "2026-03-18T15:00:00Z",
      fees: 0,
    });
    expect(recorded.status).toBe(201);
    expect(recorded.location).toBe(`/api/positions/cycles/${id}`);
    const legs = record(recorded.json)["legs"] as unknown[];
    expect(record(legs[1])["replacesLegId"]).toBe(record(legs[0])["id"]);
    expect(await started().store.replacesOf(String(record(legs[1])["id"]))).toBe(String(record(legs[0])["id"]));
  });

  it("POST /cycles/{id}/legs refuses a null body as broken JSON", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "acme", leg: put });
    const id = String(record(opened.json)["id"]);
    const response = await started().app.inject({
      method: "POST",
      url: `/api/positions/cycles/${id}/legs`,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: "null",
    });
    expect(response.statusCode).toBe(400);
    expect(fieldErrors(response.json()).body).toEqual([BODY_JSON_MESSAGE]);
  });

  it("PUT /cycles/{id}/legs/{legId} edits the named leg and refuses a void one", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "init", leg: put });
    const id = String(record(opened.json)["id"]);
    const added = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "assignment",
      filledAt: "2026-03-18T15:00:00Z",
      fees: 0,
    });
    const legs = record(added.json)["legs"] as unknown[];
    const assignmentId = String(record(legs[1])["id"]);
    const edited = await call("PUT", `/api/positions/cycles/${id}/legs/${assignmentId}`, {
      kind: "assignment",
      filledAt: "2026-03-18T15:00:00Z",
      fees: 1.3,
    });
    expect(edited.status).toBe(200);
    const editedLegs = record(edited.json)["legs"] as unknown[];
    expect(record(editedLegs[1])["fees"]).toBe(1.3);
    await call("POST", `/api/positions/cycles/${id}/legs/${assignmentId}/void`, { reason: "mistake" });
    const again = await call("PUT", `/api/positions/cycles/${id}/legs/${assignmentId}`, {
      kind: "assignment",
      filledAt: "2026-03-18T15:00:00Z",
      fees: 2,
    });
    expect(again.status).toBe(400);
    expect(fieldErrors(again.json)["leg"]?.[0]).toContain("restore it");
  });

  it("POST void and restore a leg, and a null void body keeps the leg", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "init", leg: put });
    const id = String(record(opened.json)["id"]);
    const added = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "assignment",
      filledAt: "2026-03-18T15:00:00Z",
      fees: 0,
    });
    const assignmentId = String(record((record(added.json)["legs"] as unknown[])[1])["id"]);
    const empty = await started().app.inject({
      method: "POST",
      url: `/api/positions/cycles/${id}/legs/${assignmentId}/void`,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: "null",
    });
    expect(empty.statusCode).toBe(200);
    const numberReason = await call("POST", `/api/positions/cycles/${id}/legs/${assignmentId}/void`, { reason: 5 });
    expect(numberReason.status).toBe(400);
    expect(fieldErrors(numberReason.json)["reason"]).toEqual([TYPE_MESSAGE]);
    const restored = await call("POST", `/api/positions/cycles/${id}/legs/${assignmentId}/restore`);
    expect(restored.status).toBe(200);
    const restoredLegs = record(restored.json)["legs"] as unknown[];
    expect(record(restoredLegs[1])["voidedAt"]).toBeNull();
    const missing = await call("POST", `/api/positions/cycles/${id}/legs/999999/restore`);
    expect(missing.status).toBe(404);
  });

  it("GET leg revisions is oldest first and 404 when the leg is missing", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "init", leg: put });
    const id = String(record(opened.json)["id"]);
    const legId = String(record((record(opened.json)["legs"] as unknown[])[0])["id"]);
    await call("PUT", `/api/positions/cycles/${id}/legs/${legId}`, { ...put, strike: 111 });
    const revisions = await call("GET", `/api/positions/cycles/${id}/legs/${legId}/revisions`);
    expect(revisions.status).toBe(200);
    expect(Array.isArray(revisions.json) && record(revisions.json[0])["change"]).toBe("edited");
    const missing = await call("GET", "/api/positions/cycles/999999/legs/1/revisions");
    expect(record(missing.json)["detail"]).toBe("NotFound: the cycle has no leg with that id.");
  });

  it("POST void and restore a cycle, and revisions name the void", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "glbx", leg: put });
    const id = String(record(opened.json)["id"]);
    const voided = await call("POST", `/api/positions/cycles/${id}/void`, { reason: "wrong" });
    expect(record(voided.json)["state"]).toBe("void");
    const recorded = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "expire",
      filledAt: "2026-03-20T15:00:00Z",
      fees: 0,
    });
    expect(recorded.status).toBe(400);
    const revisions = await call("GET", `/api/positions/cycles/${id}/revisions`);
    expect(record((revisions.json as unknown[])[0])["change"]).toBe("voided");
    const missing = await call("GET", "/api/positions/cycles/999999/revisions");
    expect(missing.status).toBe(404);
    const restored = await call("POST", `/api/positions/cycles/${id}/restore`);
    expect(record(restored.json)["state"]).not.toBe("void");
    const missingRestore = await call("POST", "/api/positions/cycles/999999/restore");
    expect(missingRestore.status).toBe(404);
  });

  it("PUT scan-candidate links a candidate and lowercases its freshness", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "glbx", leg: put });
    const id = String(record(opened.json)["id"]);
    const ruleId = String(record(record(opened.json)["ruleSet"])["id"]);
    const planted = await sql<{ Id: string }>`
      WITH run AS (
        INSERT INTO "ScanRun" ("CashBudget", "FilterJson", "SavedRuleSetId", "StartedAt", "Status", "Trigger")
        VALUES (1000, '{}'::jsonb, ${ruleId}, now(), 'complete', 'manual') RETURNING "Id"
      )
      INSERT INTO "ScanCandidate" (
        "ClosesJson", "Collateral", "Dte", "Expiry", "Freshness", "LiquidityJson", "PremiumPerShare",
        "ProjectedAnnualizedReturn", "QuotedAt", "ScanRunId", "SpreadPercent", "Strike", "Underlying", "UnderlyingPrice"
      )
      SELECT '[]'::jsonb, 100, 30, '2026-03-20', 'Live', '[]'::jsonb, 1, 0.1, now(), run."Id", 1, 110, 'GLBX', 100
      FROM run RETURNING "Id"
    `.execute(started().store.db);
    const candidateId = planted.rows[0]?.Id ?? "";
    const quoted = await started().app.inject({
      method: "PUT",
      url: `/api/positions/cycles/${id}/scan-candidate`,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: `{"scanCandidateId":"${candidateId}"}`,
    });
    expect(quoted.statusCode).toBe(200);
    const candidate = record(record(quoted.json())["scanCandidate"]);
    expect(candidate["id"]).toBe(Number(candidateId));
    const entry = record(record(quoted.json())["prices"])["entry"];
    expect(entry === null ? null : record(entry)["freshness"]).toBe("live");
    const other = await call("PUT", `/api/positions/cycles/${id}/scan-candidate`, { scanCandidateId: null });
    expect(other.status).toBe(200);
    const openedWith = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: JSON.stringify({ underlying: "GLBX", leg: put, scanCandidateId: candidateId }),
    });
    expect(openedWith.statusCode).toBe(201);
    expect(record(record(openedWith.json())["scanCandidate"])["id"]).toBe(Number(candidateId));
  });

  it("GET /api/rules lists Default", async () => {
    await call("POST", "/api/positions/cycles", { underlying: "acme", leg: put });
    const rules = await call("GET", "/api/rules");
    expect(rules.status).toBe(200);
    expect(Array.isArray(rules.json) && rules.json.some((item) => record(item)["name"] === "Default")).toBe(true);
  });

  it("POST /cycles refuses broken JSON and a negative tiny fee without a 500", async () => {
    const broken = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: "{",
    });
    expect(fieldErrors(broken.json()).body).toEqual([BODY_JSON_MESSAGE]);
    const negative = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"underlying":"ACME","leg":{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1,"fees":-6e-29}}',
    });
    expect(negative.statusCode, negative.body).toBe(400);
    expect(JSON.stringify(negative.json())).not.toContain("Parameter");
    const signed = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"underlying":"ACME","leg":{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1,"fees":-0}}',
    });
    expect(signed.statusCode).toBe(500);
    expect(record(signed.json()).detail).toBe("Error: the request failed; retry later.");
    expect(record(signed.json()).type).toBe("https://tools.ietf.org/html/rfc9110#section-15.6.1");
  });

  it("POST /cycles accepts an offset, a null fee, and a null strike as missing", async () => {
    const offset = await call("POST", "/api/positions/cycles", {
      underlying: "ACME",
      leg: { ...put, filledAt: "2026-03-02T23:30:00-06:00" },
    });
    expect(offset.status).toBe(201);
    const legs = record(offset.json)["legs"] as unknown[];
    expect(record(legs[0])["filledAt"]).toBe("2026-03-03T05:30:00.000Z");
    const chicago = await call("POST", "/api/positions/cycles", {
      underlying: "ACME",
      leg: { ...put, filledAt: "2026-03-02T15:00:00-05:00", fees: null },
    });
    expect(chicago.status).toBe(201);
    expect(record((record(chicago.json)["legs"] as unknown[])[0])["fees"]).toBe(0);
    const missing = await call("POST", "/api/positions/cycles", {
      underlying: "ACME",
      leg: { ...put, strike: null, contracts: null },
    });
    expect(fieldErrors(missing.json)["strike"]).toEqual(["Enter the strike."]);
    expect(fieldErrors(missing.json)["contracts"]).toEqual(["Enter the contracts."]);
    expect(fieldErrors(missing.json)["leg.strike"]).toBeUndefined();
  });

  it("GET /cycles rejects a bad state and accepts a padded limit and id", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "wayn", leg: put });
    const id = String(record(opened.json)["id"]);
    const bad = await call("GET", "/api/positions/cycles?state=nope");
    expect(bad.status).toBe(400);
    expect(fieldErrors(bad.json)["state"]?.[0]).toBe("The state must be open, closed or void.");
    expect(record(bad.json)["detail"]).toBe("Validation: correct the fields named and send it again.");
    const padded = await call("GET", "/api/positions/cycles?limit=+1&cursor=+0");
    expect(padded.status).toBe(200);
    const zero = await call("GET", "/api/positions/cycles?limit=05");
    expect(zero.status).toBe(200);
    const spaced = await call("GET", "/api/positions/cycles?limit=%205");
    expect(spaced.status).toBe(200);
    const plus = await call("GET", `/api/positions/cycles/+${id}`);
    expect(plus.status).toBe(200);
    expect(record(plus.json)["id"]).toBe(Number(id));
    const leading = await call("GET", `/api/positions/cycles/0${id}`);
    expect(leading.status).toBe(200);
    const huge = await call("GET", "/api/positions/cycles/9223372036854775808");
    expect(huge.status).toBe(404);
    expect(huge.json).toBeNull();
    const missing = await call("GET", "/api/positions/cycles/999999");
    expect(record(missing.json)["title"]).toBe("NotFound");
  });

  it("POST /cycles keeps the last underlying and a blank ticker with the leg errors", async () => {
    const opened = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: '{"underlying":"NOPE","Underlying":"ACME","leg":' + JSON.stringify(put) + "}",
    });
    expect(opened.statusCode).toBe(201);
    expect(record(opened.json())["underlying"]).toBe("ACME");
    const titled = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: '{"Underlying":"GLBX","leg":' + JSON.stringify(put) + "}",
    });
    expect(titled.statusCode).toBe(201);
    const blank = await call("POST", "/api/positions/cycles", { underlying: "", leg: {} });
    expect(fieldErrors(blank.json)["underlying"]?.[0]).toContain("such as SPY");
    expect(fieldErrors(blank.json)["kind"]).toBeDefined();
  });

  it("POST void keeps the reason, and restore of a live leg adds no revision", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "umbr", leg: put });
    const id = String(record(opened.json)["id"]);
    const legId = String(record((record(opened.json)["legs"] as unknown[])[0])["id"]);
    const voided = await call("POST", `/api/positions/cycles/${id}/void`, { reason: "wrong ticker" });
    expect(record(voided.json)["voidReason"]).toBe("wrong ticker");
    const revisions = await call("GET", `/api/positions/cycles/${id}/revisions`);
    expect(record((revisions.json as unknown[])[0])["reason"]).toBe("wrong ticker");
    const live = await call("POST", "/api/positions/cycles", { underlying: "tyrl", leg: put });
    const liveId = String(record(live.json)["id"]);
    const liveLeg = String(record((record(live.json)["legs"] as unknown[])[0])["id"]);
    const restored = await call("POST", `/api/positions/cycles/${liveId}/legs/${liveLeg}/restore`);
    expect(restored.status).toBe(200);
    const legRevisions = await call("GET", `/api/positions/cycles/${liveId}/legs/${liveLeg}/revisions`);
    expect(legRevisions.json).toEqual([]);
    const array = await started().app.inject({
      method: "POST",
      url: `/api/positions/cycles/${id}/void`,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload: "[]",
    });
    expect(array.statusCode).toBe(400);
    expect(fieldErrors(array.json()).body).toEqual([BODY_JSON_MESSAGE]);
    expect(legId).not.toBe("");
  });

  it("GET /api/rules returns a numeric id and a missing candidate is a field error", async () => {
    const rules = await call("GET", "/api/rules");
    expect(typeof record((rules.json as unknown[])[0])["id"]).toBe("number");
    const opened = await call("POST", "/api/positions/cycles", { underlying: "init", leg: put });
    const id = String(record(opened.json)["id"]);
    const missing = await call("PUT", `/api/positions/cycles/${id}/scan-candidate`, { scanCandidateId: "424242" });
    expect(missing.status).toBe(400);
    expect(fieldErrors(missing.json)["scanCandidateId"]?.[0]).toContain("No scan candidate");
  });

  it("POST /cycles/{id}/legs does not keep an expire on a strike that stored as zero", async () => {
    const opened = await started().app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"underlying":"STRK","leg":{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":1e-7,"expiry":"2026-03-20","contracts":1,"premiumPerShare":0,"fees":0}}',
    });
    expect(opened.statusCode).toBe(201);
    expect(record((record(opened.json())["legs"] as unknown[])[0])["premiumPerShare"]).toBe(0);
    const id = String(record(opened.json())["id"]);
    const expired = await call("POST", `/api/positions/cycles/${id}/legs`, {
      kind: "expire",
      filledAt: "2026-03-20T15:00:00Z",
      fees: 0,
    });
    expect(expired.status).toBe(400);
    const count = await sql<{ n: string }>`SELECT COUNT(*)::text AS n FROM "Leg" WHERE "WheelCycleId" = ${id}`.execute(
      started().store.db,
    );
    expect(count.rows[0]?.n).toBe("1");
  });

  it("POST a buy-to-close echoes the pre-round buy-back and fee", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "acme", leg: put });
    const id = String(record(opened.json)["id"]);
    const recorded = await started().app.inject({
      method: "POST",
      url: `/api/positions/cycles/${id}/legs`,
      headers: { host: "localhost", "x-api-key": testApiKey, "content-type": "application/json" },
      payload:
        '{"kind":"buyToClose","filledAt":"2026-03-10T15:00:00Z","contracts":1,"buyBackPerShare":4e-7,"fees":4e-7}',
    });
    expect(recorded.statusCode).toBe(201);
    const legs = record(recorded.json())["legs"] as unknown[];
    const closed = record(legs[1]);
    expect(closed["buyBackPerShare"]).toBe(4e-7);
    expect(closed["fees"]).toBe(4e-7);
  });

  it("POST restore does not require a content type", async () => {
    const opened = await call("POST", "/api/positions/cycles", { underlying: "whlx", leg: put });
    const id = String(record(opened.json)["id"]);
    const response = await started().app.inject({
      method: "POST",
      url: `/api/positions/cycles/${id}/restore`,
      headers: { host: "localhost", "x-api-key": testApiKey },
    });
    expect(response.statusCode).toBe(200);
  });
});
