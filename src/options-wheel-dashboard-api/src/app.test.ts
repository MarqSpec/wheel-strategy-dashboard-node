import { describe, expect, it } from "vitest";

import { type Logger } from "pino";

import { buildApp, processLogger, silentLogger } from "./app.js";
import { assertCanStart, loadConfig, type AppConfig } from "./config.js";
import { type WheelCycleService } from "./positions/wheel-cycle-service.js";
import { boot } from "./startup.js";
import { testApiKey } from "./test/credentials.js";
import { utcInstantPattern } from "./utc-instant.js";

function capturingLogger(messages: string[]): Logger {
  const record = (first: unknown, second?: unknown): void => {
    messages.push(typeof first === "string" ? first : typeof second === "string" ? second : "");
  };
  return {
    warn: record,
    fatal: record,
    info: record,
    error: record,
    debug: record,
    trace: record,
    silent: record,
    level: "info",
  } as unknown as Logger;
}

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

async function appFor(overrides: Partial<AppConfig> = {}) {
  return buildApp({ config: config(overrides), logger: silentLogger() });
}

describe("GET /health", () => {
  it("should return ok when no API key is configured", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("should refuse the request when a key is configured and not presented", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("should return ok when the configured key is presented", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-api-key": testApiKey },
    });

    expect(response.statusCode).toBe(200);
    await app.close();
  });
});

describe("GET /metrics", () => {
  it("should answer without a key when a key is configured", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("http_server_request_duration_seconds");
    await app.close();
  });
});

describe("trailing slash", () => {
  // ASP.NET Core matches both; the dashboard calls GET /api/rules/ with one.
  it("should route a path with a trailing slash to the route without one", async () => {
    const app = await appFor();
    const bare = await app.inject({ method: "GET", url: "/health" });
    const slashed = await app.inject({ method: "GET", url: "/health/" });

    expect(slashed.statusCode).toBe(200);
    expect(slashed.json()).toEqual(bare.json());
    await app.close();
  });

  it("should serve /metrics/ without a key, as /metrics is", async () => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: "/metrics/" });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("http_server_request_duration_seconds");
    await app.close();
  });

  it("should take a bodiless restore with a trailing slash, as it takes one without", async () => {
    const cycles = {
      restoreCycle: (id: unknown) => Promise.resolve({ id: String(id) }),
    } as unknown as WheelCycleService;
    const app = await buildApp({ config: config(), logger: silentLogger(), cycles });
    const headers = { "x-correlation-id": "corr-1" };
    const bare = await app.inject({ method: "POST", url: "/api/positions/cycles/7/restore", headers });
    const slashed = await app.inject({ method: "POST", url: "/api/positions/cycles/7/restore/", headers });

    expect(bare.statusCode).toBe(200);
    expect(slashed.statusCode).toBe(200);
    expect(slashed.json()).toEqual(bare.json());
    await app.close();
  });
});

describe("keyless writes", () => {
  it("should forbid a write that has no X-Correlation-Id", async () => {
    const app = await appFor();
    const response = await app.inject({ method: "POST", url: "/health" });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ detail: string }>().detail).toContain("X-Correlation-Id");
    await app.close();
  });

  it("should forbid a write from an origin that is not allowed", async () => {
    const app = await appFor({ corsOrigins: ["http://localhost:5174"] });
    const response = await app.inject({
      method: "POST",
      url: "/health",
      headers: { "x-correlation-id": "corr-1", origin: "http://evil.example" },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json<{ detail: string }>().detail).toContain("origin");
    await app.close();
  });

  it("should echo one correlation id", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-correlation-id": "corr-1" },
    });

    expect(response.headers["x-correlation-id"]).toBe("corr-1");
    await app.close();
  });
});

describe("AllowedHosts", () => {
  it("should refuse a host outside the Development list", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { host: "rebind.evil.example" },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("should accept a bracketed IPv6 loopback host", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { host: "[::1]:8080" },
    });

    expect(response.statusCode).toBe(200);
    await app.close();
  });

  async function statusFor(overrides: Partial<AppConfig>, host: string): Promise<number> {
    const app = await appFor(overrides);
    const headers: Record<string, string> = { host };
    if (overrides.apiKey !== undefined) {
      headers["x-api-key"] = overrides.apiKey;
    }
    const response = await app.inject({ method: "GET", url: "/health", headers });
    await app.close();
    return response.statusCode;
  }

  it.each(["development", "Development", "DEVELOPMENT"])(
    "should keep the Development list in keyed %s when ALLOWED_HOSTS is unset",
    async (nodeEnv) => {
      const keyed = { apiKey: testApiKey, nodeEnv };
      expect(await statusFor(keyed, "evil.example")).toBe(400);
      expect(await statusFor(keyed, "localhost:5081")).toBe(200);
      expect(await statusFor(keyed, "wheelstrategydashboard.api:8080")).toBe(200);
    },
  );

  it.each(["localhost", "127.0.0.1", "[::1]", "wheelstrategydashboard.api", "host.docker.internal"])(
    "should answer %s in Development, keyless and keyed",
    async (host) => {
      expect(await statusFor({}, host)).toBe(200);
      expect(await statusFor({ apiKey: testApiKey }, `${host}:8080`)).toBe(200);
    },
  );

  it("should keep the Development list in keyed Development when ALLOWED_HOSTS is blank", async () => {
    const loaded = loadConfig({ NODE_ENV: "development", WHEEL_API_KEY: testApiKey, ALLOWED_HOSTS: "  " });
    expect(loaded.allowedHosts).toBeUndefined();
    const keyed = { apiKey: loaded.apiKey, nodeEnv: loaded.nodeEnv, allowedHosts: loaded.allowedHosts };
    expect(await statusFor(keyed, "evil.example")).toBe(400);
    expect(await statusFor(keyed, "localhost")).toBe(200);
  });

  it("should answer only ALLOWED_HOSTS in keyed Development when it is set", async () => {
    const keyed = { apiKey: testApiKey, allowedHosts: "api.example" };
    expect(await statusFor(keyed, "api.example")).toBe(200);
    expect(await statusFor(keyed, "localhost")).toBe(400);
  });

  it("should keep the Development list in keyless Development even when ALLOWED_HOSTS is set", async () => {
    const keyless = { allowedHosts: "api.example" };
    expect(await statusFor(keyless, "api.example")).toBe(400);
    expect(await statusFor(keyless, "localhost")).toBe(200);
  });

  it("should answer every host in keyed production when ALLOWED_HOSTS is unset", async () => {
    expect(await statusFor({ apiKey: testApiKey, nodeEnv: "production" }, "evil.example")).toBe(200);
  });

  it("should refuse to build a keyless production app when every host would be accepted", async () => {
    await expect(appFor({ nodeEnv: "production", allowedHosts: "*" })).rejects.toThrow(/AllowedHosts/);
  });

  it.each(["a;*", "", "   "])("should refuse ALLOWED_HOSTS %j on a keyless production start", (allowedHosts) => {
    const check = (): void => {
      assertCanStart(loadConfig({ NODE_ENV: "production", ALLOWED_HOSTS: allowedHosts }));
    };
    expect(check).toThrow(/AllowedHosts/);
  });
});

describe("a key presented when none is configured", () => {
  it("should return 401", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-api-key": "someone-elses-key" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json<{ type: string }>().type).toBe("https://tools.ietf.org/html/rfc9110#section-15.5.2");
    await app.close();
  });
});

describe("X-Correlation-Id", () => {
  it("should reject a folded value", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-correlation-id": "one, two" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ detail: string }>().detail).toContain("folded or duplicated");
    await app.close();
  });

  it("should reject a duplicated header", async () => {
    const app = await appFor();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-correlation-id": ["one", "two"] },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe("the OPEN log", () => {
  it("should name the environment", async () => {
    const messages: string[] = [];
    const app = await buildApp({
      config: config({ nodeEnv: "production", allowedHosts: "localhost" }),
      logger: capturingLogger(messages),
    });

    expect(messages.some((message) => message.includes("OPEN:") && message.includes("production"))).toBe(true);
    await app.close();
  });
});

describe("startup", () => {
  it("should treat an unset NODE_ENV as production and not migrate before refusing", async () => {
    const calls: string[] = [];
    await expect(
      boot({ DATABASE_URL: "postgres://wheel@127.0.0.1:5433/wheel" }, (url) => {
        calls.push(url);
        return Promise.resolve();
      }),
    ).rejects.toThrow(/AllowedHosts/);
    expect(calls).toEqual([]);
  });
});

describe("processLogger", () => {
  it("should stamp each line's time as ISO 8601 UTC with a Z, not epoch milliseconds", () => {
    const lines: string[] = [];
    processLogger({ write: (line: string) => void lines.push(line) }).info("started");
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(typeof line["time"]).toBe("string");
    expect(utcInstantPattern.test(String(line["time"]))).toBe(true);
  });
});

// A WHEEL_API_KEY of whitespace is no key, as the .NET version holds no blank slot for one, and a
// blank key presented never matches: with a key configured it is refused, and with none it is a key that cannot be
// checked, refused as any presented key is (as in the .NET version). This port already held both; these tests pin it.
describe("a blank API key", () => {
  it.each([" ", "\t", "  \t "])("should configure no key when WHEEL_API_KEY is %j", (blank) => {
    const loaded = loadConfig({ WHEEL_API_KEY: blank, NODE_ENV: "development", ALLOWED_HOSTS: "localhost" });

    expect(loaded.apiKey).toBeUndefined();
  });

  it.each([" ", "\t", "  \t "])("should not match a configured key when %j is presented", async (blank) => {
    const app = await appFor({ apiKey: testApiKey });
    const response = await app.inject({ method: "GET", url: "/health", headers: { "x-api-key": blank } });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it.each([" ", "\t", "  \t "])("should hold no blank slot for %j to match when the key is blank", async (blank) => {
    const app = await buildApp({
      config: loadConfig({ WHEEL_API_KEY: blank, NODE_ENV: "development", ALLOWED_HOSTS: "localhost" }),
      logger: silentLogger(),
    });
    const keyless = await app.inject({ method: "GET", url: "/health", headers: { host: "localhost" } });
    const presented = await app.inject({
      method: "GET",
      url: "/health",
      headers: { host: "localhost", "x-api-key": blank },
    });

    expect(keyless.statusCode).toBe(200);
    expect(presented.statusCode).toBe(401);
    await app.close();
  });
});
