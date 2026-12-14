import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "../app.js";
import { type AppConfig } from "../config.js";
import { testApiKey } from "../test/credentials.js";
import { componentSchemas, schemaNames } from "./components.js";
import { openApiDocument, openApiPath } from "./document.js";
import { operations } from "./operations.js";
import { tagNames } from "./schema.js";

// The OpenAPI document the wheel serves at /openapi/v1.json in Development. Its shapes are
// checked against the wheel's own document by a parity tool kept outside this package; these tests hold the
// document to this API's routes and serve it as the wheel does.

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiKey: undefined,
    nodeEnv: "development",
    allowedHosts: undefined,
    corsOrigins: [],
    databaseUrl: undefined,
    ...overrides,
  };
}

/** The app with every route mounted, on services no test here reaches. */
async function appFor(overrides: Partial<AppConfig> = {}) {
  const unused = {} as never;
  return buildApp({
    config: config(overrides),
    logger: silentLogger(),
    cycles: unused,
    scanner: { scans: unused, coordinator: unused, settings: unused, now: () => new Date(0) },
    backtest: { backtests: unused, coordinator: unused },
    history: { history: unused, settings: unused },
  });
}

/** Every `METHOD /path` the app serves, read from Fastify's route tree, with `{name}` for a parameter. */
function servedRoutes(tree: string): string[] {
  const routes: string[] = [];
  const prefixes: string[] = [];
  for (const line of tree.split("\n")) {
    const match = /^((?:│ {3}| {4})*)[├└]── (\S+) \(([^)]+)\)$/u.exec(line);
    if (match === null) {
      continue;
    }
    const depth = (match[1] ?? "").length / 4;
    const path = (prefixes[depth - 1] ?? "") + (match[2] ?? "");
    prefixes[depth] = path;
    prefixes.length = depth + 1;
    for (const method of (match[3] ?? "").split(", ")) {
      routes.push(`${method} ${path.replace(/:(\w+)/gu, "{$1}")}`);
    }
  }
  return routes;
}

/** Every `$ref` in a value, as the component name it points at. */
function refs(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(refs);
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) =>
      key === "$ref" && typeof item === "string" ? [item.replace("#/components/schemas/", "")] : refs(item),
    );
  }
  return [];
}

describe("the OpenAPI document", () => {
  it("should describe exactly the routes the API serves, but its own, /health and /metrics", async () => {
    const app = await appFor();
    await app.ready();
    const served = servedRoutes(app.printRoutes({ commonPrefix: false }))
      .filter((route) => !/ (\/health|\/metrics|\/openapi\/v1\.json|\*)$/u.test(route))
      .sort();
    await app.close();
    const documented = operations.map((operation) => `${operation.method.toUpperCase()} ${operation.path}`).sort();

    expect(served.length).toBeGreaterThan(0);
    expect(documented).toEqual(served);
  });

  it("should give each operation its own id and a tag the document lists", () => {
    const ids = operations.map((operation) => operation.operationId);

    expect(new Set(ids).size).toBe(ids.length);
    for (const operation of operations) {
      expect(tagNames).toContain(operation.tag);
    }
  });

  it("should point every reference at a component schema, and use every component schema", () => {
    const document = openApiDocument("http://localhost/");
    const referenced = new Set(refs(document));

    for (const name of referenced) {
      expect(schemaNames).toContain(name);
    }
    for (const name of schemaNames) {
      expect(referenced.has(name)).toBe(true);
    }
  });

  it("should write numbers, nullables, instants and dates in the wheel's dialect", () => {
    const cycle = componentSchemas.CycleView as { properties: Record<string, unknown> };

    expect(cycle.properties["id"]).toEqual({
      pattern: "^-?(?:0|[1-9]\\d*)$",
      type: ["integer", "string"],
      format: "int64",
    });
    expect(cycle.properties["costBasis"]).toEqual({
      pattern: "^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$",
      type: ["null", "number", "string"],
      format: "double",
    });
    expect(cycle.properties["openedAt"]).toEqual({ format: "date-time" });
    expect(cycle.properties["scanCandidate"]).toEqual({
      oneOf: [{ type: "null" }, { $ref: "#/components/schemas/ScanLinkView" }],
    });
    expect(componentSchemas.DataFreshness).toEqual({ enum: ["live", "delayed", "simulated", null] });
  });
});

describe(`GET ${openApiPath}`, () => {
  it("should serve the document in Development, naming the host the request reached as its server", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: openApiPath, headers: { host: "localhost:18081" } });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/json;charset=utf-8");
    expect(response.json()).toEqual(openApiDocument("http://localhost:18081/"));
    expect(response.json()).toMatchObject({ openapi: "3.1.1", servers: [{ url: "http://localhost:18081/" }] });
    await app.close();
  });

  it("should not serve it outside Development: the path is an empty 404 as any path no route has", async () => {
    const app = await appFor({ nodeEnv: "production", apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: openApiPath, headers: { "x-api-key": testApiKey } });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    await app.close();
  });

  it("should ask for the key when one is configured, as every route but /metrics does", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const refused = await app.inject({ method: "GET", url: openApiPath });
    const served = await app.inject({ method: "GET", url: openApiPath, headers: { "x-api-key": testApiKey } });

    expect(refused.statusCode).toBe(401);
    expect(served.statusCode).toBe(200);
    await app.close();
  });

  it("should answer a method the path does not take with an empty 405 naming GET", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "HEAD", url: openApiPath });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET");
    expect(response.body).toBe("");
    await app.close();
  });
});
