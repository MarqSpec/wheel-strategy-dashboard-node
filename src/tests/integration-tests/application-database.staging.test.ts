import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type StartedApp } from "./support/app-server.js";

// The started application's database wiring: the positions routes are mounted only when the application
// is given DATABASE_URL, and answer only once that database is migrated. In staging the application is the
// release image, started through APP_SERVER_COMMAND, so this is the one test that fails when the image is not
// passed DATABASE_URL (a 404) or the job's database is not migrated (a 500). It only reads, so the database is
// left as it was found.
let app: StartedApp | undefined;

beforeAll(async () => {
  expect(
    process.env["DATABASE_URL"],
    "Set DATABASE_URL to a Postgres 17 server (docker compose up postgres)",
  ).toBeTruthy();
  app = await startApp();
});

afterAll(() => {
  app?.stop();
});

describe("the started application on Postgres 17", () => {
  it("should list wheel cycles from its database without a key", async () => {
    const response = await fetch(`${app?.baseUrl ?? ""}/api/positions/cycles?limit=1`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Array.isArray(body["items"])).toBe(true);
    expect(body).toHaveProperty("nextCursor");
  });
});
