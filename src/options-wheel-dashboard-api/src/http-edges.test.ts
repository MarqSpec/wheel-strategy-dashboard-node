import { describe, expect, it } from "vitest";

import { buildApp, silentLogger } from "./app.js";
import { type AppConfig } from "./config.js";
import { RouteTemplates, caseInsensitiveQuery, corsHeaders, corsMethods, kestrelMaxBodyBytes } from "./http-edges.js";
import { problemType } from "./positions/problems.js";
import { type WheelCycleService } from "./positions/wheel-cycle-service.js";
import { testApiKey } from "./test/credentials.js";

// The wheel's answers at the edges of its routes (ARCHITECTURE.md *HTTP edges*).

const dashboard = "http://localhost:5174";

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiKey: undefined,
    nodeEnv: "development",
    allowedHosts: undefined,
    corsOrigins: [dashboard],
    databaseUrl: undefined,
    ...overrides,
  };
}

/** The app with the Positions routes on a service no test here reaches: each refusal comes before it. */
async function appFor(overrides: Partial<AppConfig> = {}) {
  const cycles = {} as unknown as WheelCycleService;
  return buildApp({ config: config(overrides), logger: silentLogger(), cycles });
}

const write = { "content-type": "application/json", "x-correlation-id": "corr-1" };

describe("a request no route matches", () => {
  it("should answer an unknown path with an empty 404 and no content type", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/api/nope" });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    expect(response.headers["content-type"]).toBeUndefined();
    await app.close();
  });

  it("should answer a method the path does not take with an empty 405 naming the methods it takes", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "DELETE", url: "/api/positions/cycles", headers: write });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET, POST");
    expect(response.body).toBe("");
    expect(response.headers["content-type"]).toBeUndefined();
    await app.close();
  });

  it("should answer 405 for a path whose id is not a number, as the wheel's method policy ignores the constraint", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "DELETE", url: "/api/positions/cycles/abc", headers: write });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET");
    await app.close();
  });

  it("should answer HEAD to a GET route with a 405, not the GET's answer", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "HEAD", url: "/api/scanner/filter-schema" });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET");
    await app.close();
  });

  it("should answer an OPTIONS that is not a preflight with a 405", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "OPTIONS", url: "/api/scanner/filter-schema" });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET");
    await app.close();
  });

  it("should ask for the key before answering a path whose escape does not decode, when a key is configured", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const without = await app.inject({ method: "GET", url: "/api/%zz" });
    const withKey = await app.inject({ method: "GET", url: "/api/%zz", headers: { "x-api-key": testApiKey } });

    expect(without.statusCode).toBe(401);
    expect(without.headers["www-authenticate"]).toBe("ApiKey");
    expect(without.headers["content-type"]).toBe("application/problem+json");
    expect(withKey.statusCode).toBe(404);
    expect(withKey.body).toBe("");
    await app.close();
  });

  it("should refuse a host outside the list before answering a path whose escape does not decode", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/api/%zz", headers: { host: "evil.example" } });

    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toBe("application/problem+json");
    await app.close();
  });

  it("should answer a path whose escape does not decode as an unknown path", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/api/%zz" });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("");
    await app.close();
  });
});

describe("case", () => {
  it("should route a path whatever its case", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/API/SCANNER/FILTER-SCHEMA" });

    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("should name the methods of a path in another case in a 405", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "PATCH", url: "/API/Positions/Cycles", headers: write });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("GET, POST");
    await app.close();
  });

  it("should bind a query name whatever its case", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/api/positions/cycles?STATE=bogus" });

    expect(response.statusCode).toBe(400);
    expect(Object.keys(response.json<{ errors: Record<string, unknown> }>().errors)).toEqual(["state"]);
    await app.close();
  });
});

describe("CORS preflight", () => {
  it("should answer an allowed origin with a 204 naming the policy's methods and headers, before the key", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/positions/cycles",
      headers: { origin: dashboard, "access-control-request-method": "POST" },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBe(dashboard);
    expect(response.headers["access-control-allow-methods"]).toBe("GET,POST,PUT");
    expect(response.headers["access-control-allow-headers"]).toBe("X-Api-Key,Content-Type,X-Correlation-Id");
    expect(response.body).toBe("");
    await app.close();
  });

  it("should answer another origin with a bare 204, on any path", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/nope",
      headers: { origin: "http://evil.example", "access-control-request-method": "POST" },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    expect(response.headers["access-control-allow-methods"]).toBeUndefined();
    await app.close();
  });

  it("should write the methods and headers with no spaces, as ASP.NET Core does", () => {
    expect(corsMethods).toBe("GET,POST,PUT");
    expect(corsHeaders).toBe("X-Api-Key,Content-Type,X-Correlation-Id");
  });
});

describe("problems", () => {
  it("should challenge a missing key with WWW-Authenticate: ApiKey", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: "/api/scanner/filter-schema" });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("ApiKey");
    await app.close();
  });

  it("should challenge a key presented when none is configured", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/api/scanner/filter-schema",
      headers: { "x-api-key": "someone-elses-key" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("ApiKey");
    await app.close();
  });

  it("should write a route's problem with no charset, as the onSend hook leaves it", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/api/positions/cycles?state=bogus" });

    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toBe("application/problem+json");
    await app.close();
  });

  it("should type a keyless write's 403 as RFC 9110 section 15.5.4", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ type: string }>().type).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.4");
    await app.close();
  });

  it("should name ASP.NET Core's section for each status it lists, and none for another", () => {
    expect(problemType(400)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.1");
    expect(problemType(401)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.2");
    expect(problemType(403)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.4");
    expect(problemType(404)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.5");
    expect(problemType(405)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.6");
    expect(problemType(409)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.10");
    expect(problemType(415)).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.16");
    expect(problemType(500)).toBe("https://tools.ietf.org/html/rfc9110#section-15.6.1");
    expect(problemType(503)).toBe("https://tools.ietf.org/html/rfc9110#section-15.6.4");
    expect(problemType(413)).toBeUndefined();
    expect(problemType(429)).toBeUndefined();
  });
});

describe("body size", () => {
  it("should take Kestrel's default MaxRequestBodySize as the limit", () => {
    expect(kestrelMaxBodyBytes).toBe(30_000_000);
  });

  it("should read a positions body of exactly the limit", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: write,
      payload: " ".repeat(30_000_000),
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("should read a positions body over Fastify's default limit and validate it", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: write,
      payload: JSON.stringify({ note: "x".repeat(200_000) }),
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("should refuse a positions body over Kestrel's limit with an empty 413", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/api/positions/cycles",
      headers: write,
      payload: " ".repeat(30_000_001),
    });

    expect(response.statusCode).toBe(413);
    expect(response.body).toBe("");
    await app.close();
  });
});

// A positions body is UTF-8, and one leading byte order mark is ignored as the wheel ignores it (its D-25); a second
// mark is not JSON.
describe("a byte order mark on a positions body", () => {
  async function recording() {
    const legs: unknown[] = [];
    const cycles = {
      recordLeg: (_cycleId: string, leg: unknown) => {
        legs.push(leg);
        return Promise.resolve({ id: 3 });
      },
    } as unknown as WheelCycleService;
    const app = await buildApp({ config: config(), logger: silentLogger(), cycles });
    return { app, legs };
  }

  it.each([
    [0, 201],
    [1, 201],
    [2, 400],
  ])("should read the leg with %i marks, answering %i", async (marks, status) => {
    const { app, legs } = await recording();

    const response = await app.inject({
      method: "POST",
      url: "/api/positions/cycles/3/legs",
      headers: write,
      payload: "\uFEFF".repeat(marks) + '{"kind":"expire","filledAt":"2026-03-02T15:00:00Z"}',
    });

    expect(response.statusCode).toBe(status);
    expect(legs).toHaveLength(status === 201 ? 1 : 0);
    if (status === 400) {
      expect(response.json<{ errors: object }>().errors).toEqual({ body: ["The request body is not valid JSON."] });
    }
    await app.close();
  });
});

describe("RouteTemplates", () => {
  it("should list the methods at a path sorted, matching a parameter to any one segment", () => {
    const templates = new RouteTemplates();
    templates.add("POST", "/api/positions/cycles/:cycleId/legs");
    templates.add(["PUT", "GET"], "/api/positions/cycles/:cycleId");

    expect(templates.allowed("/api/positions/cycles/7")).toEqual(["GET", "PUT"]);
    expect(templates.allowed("/api/Positions/Cycles/7/legs/?x=1")).toEqual(["POST"]);
    expect(templates.allowed("/api/positions/cycles//legs")).toEqual([]);
    expect(templates.allowed("/api/positions")).toEqual([]);
  });
});

describe("caseInsensitiveQuery", () => {
  it("should lower-case each name and gather a name given twice in two cases", () => {
    expect(caseInsensitiveQuery("TICKER=ACME&From=2026-11-01")).toEqual({ ticker: "ACME", from: "2026-11-01" });
    expect(caseInsensitiveQuery("ticker=ACME&TICKER=WAYN")).toEqual({ ticker: ["ACME", "WAYN"] });
  });
});
