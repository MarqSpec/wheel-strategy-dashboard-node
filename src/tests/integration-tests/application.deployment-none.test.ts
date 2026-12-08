import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startApp, type StartedApp } from "./support/app-server.js";

let app: StartedApp | undefined;

beforeAll(async () => {
  app = await startApp();
});

afterAll(() => {
  app?.stop();
});

describe("the started application", () => {
  it("should return ok from /health when it is started", async () => {
    const response = await fetch(`${app?.baseUrl ?? ""}/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });
});
