import { timingSafeEqual, createHash } from "node:crypto";

import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { pino, type DestinationStream, type Logger } from "pino";

import { assertCanStart, effectiveHosts, isDevelopment, keyIsRequired, type AppConfig, loadConfig } from "./config.js";
import { type BacktestDependencies, registerBacktest } from "./backtest/routes.js";
import { type HistoryDependencies, registerHistory } from "./history/routes.js";
import { installMetrics, recordDuration, writeMetrics } from "./metrics.js";
import { registerOpenApi } from "./openapi/document.js";
import {
  answerPreflight,
  answerUnmatched,
  caseInsensitiveQuery,
  corsHeaders,
  corsMethods,
  isPreflight,
  RouteTemplates,
} from "./http-edges.js";
import { HttpProblem, problemType, serverProblem } from "./positions/problems.js";
import { registerPositions } from "./positions/routes.js";
import { type WheelCycleService } from "./positions/wheel-cycle-service.js";
import { registerScanner, type ScannerDependencies } from "./scanner/routes.js";

/** What the application is built from; tests pass fakes (CONVENTIONS.md §3). */
export interface AppDependencies {
  readonly config: AppConfig;
  readonly logger: Logger;
  /** Present when DATABASE_URL is set. The positions routes are mounted only then. */
  readonly cycles?: WheelCycleService;
  /** Present when DATABASE_URL is set. The scan run routes are mounted only then; the filter schema always is. */
  readonly scanner?: ScannerDependencies;
  /** Present when DATABASE_URL is set. The backtest routes are mounted only then. */
  readonly backtest?: BacktestDependencies;
  /** Present when DATABASE_URL is set. The History route is mounted only then. */
  readonly history?: HistoryDependencies;
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hostName(header: string | undefined): string {
  if (header === undefined || header.length === 0) {
    return "";
  }
  if (header.startsWith("[")) {
    const end = header.indexOf("]");
    return end === -1 ? header : header.slice(0, end + 1);
  }
  const colon = header.lastIndexOf(":");
  if (colon > -1 && header.indexOf(":") === colon) {
    return header.slice(0, colon);
  }
  return header;
}

/** Header values as they arrived, before Node folds duplicates into one comma-joined string. */
function rawHeaderValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const headerName = rawHeaders[index];
    if (headerName !== undefined && headerName.toLowerCase() === name) {
      values.push(rawHeaders[index + 1] ?? "");
    }
  }
  return values;
}

/** A value Node or an intermediary folded from more than one header line. */
function isFolded(value: string): boolean {
  return value.includes(",") || value.includes("\n") || value.includes("\r");
}

function headerValue(value: string | string[] | undefined): { count: number; text: string } {
  if (value === undefined) {
    return { count: 0, text: "" };
  }
  if (Array.isArray(value)) {
    return { count: value.length, text: value.join(",") };
  }
  return { count: 1, text: value };
}

function keysMatch(configured: string, presented: string): boolean {
  const left = createHash("sha256").update(configured).digest();
  const right = createHash("sha256").update(presented).digest();
  return timingSafeEqual(left, right);
}

function refuse(reply: FastifyReply, status: number, title: string, detail: string): FastifyReply {
  if (status === 401) {
    // The wheel's key scheme challenges with its name, as an authentication handler does (ApiKeyAuthenticationHandler).
    void reply.header("www-authenticate", "ApiKey");
  }
  // Sent as bytes, to which Fastify adds no `; charset=utf-8`: a refusal from frameworkErrors runs no onSend hook to
  // drop it, and the wheel writes a problem's media type without one.
  return reply
    .code(status)
    .type("application/problem+json")
    .send(Buffer.from(JSON.stringify({ type: problemType(status), title, status, detail })));
}

/**
 * Builds the Fastify API. No route places, changes, or cancels an order (D-8).
 * Market data is not called here: main.ts gives the scanner, the positions routes and the backtest one provider
 * (compose.ts), Alpaca when both keys are set and the synthetic market otherwise.
 */
export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  assertCanStart(deps.config);
  if (!keyIsRequired(deps.config)) {
    const environment = deps.config.nodeEnv;
    if (isDevelopment(environment)) {
      deps.logger.warn(
        `The API is not requiring an API key in environment ${environment} because none is configured. NODE_ENV names the environment.`,
      );
    } else {
      deps.logger.fatal(
        `OPEN: the API is not requiring an API key in environment ${environment}. Anyone who reaches a host in ALLOWED_HOSTS can call every route.`,
      );
    }
  }

  // The Host check, the preflight, the keyless write guard and the key, in the wheel's middleware order. It runs on
  // every request, a URL that does not decode included, and answers the refusal, or undefined to go on.
  const gate = (request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined => {
    const correlationValues = rawHeaderValues(request.raw.rawHeaders, "x-correlation-id");
    if (correlationValues.length > 1 || correlationValues.some(isFolded)) {
      return refuse(reply, 400, "Bad Request", "X-Correlation-Id was folded or duplicated.");
    }
    const correlationText = correlationValues[0] ?? "";
    if (correlationValues.length === 1 && correlationText.trim().length > 0) {
      void reply.header("x-correlation-id", correlationText);
    }

    const allowed = effectiveHosts(deps.config);
    if (allowed !== "any") {
      const host = hostName(request.headers.host);
      const named = allowed.some((entry) => entry.toLowerCase() === host.toLowerCase());
      if (!named) {
        return refuse(reply, 400, "Bad Request", "This host is not in ALLOWED_HOSTS.");
      }
    }

    if (isPreflight(request)) {
      return answerPreflight(deps.config.corsOrigins, request, reply);
    }

    if (!keyIsRequired(deps.config) && UNSAFE.has(request.method.toUpperCase())) {
      if (correlationValues.length !== 1 || correlationText.trim().length === 0) {
        return refuse(reply, 403, "Forbidden", "Forbidden: a keyless write needs the X-Correlation-Id header.");
      }
      const origin = headerValue(request.headers.origin).text;
      if (origin.length > 0 && !deps.config.corsOrigins.some((item) => item.toLowerCase() === origin.toLowerCase())) {
        return refuse(
          reply,
          403,
          "Forbidden",
          "Forbidden: this origin may not write while the API is not requiring a key.",
        );
      }
    }

    // The matched route, not the raw path: routing ignores a trailing slash, so `/metrics/` is this route too.
    if (request.routeOptions.url === "/metrics") {
      return undefined;
    }
    const presented = rawHeaderValues(request.raw.rawHeaders, "x-api-key").filter((value) => value.length > 0);
    if (!keyIsRequired(deps.config)) {
      // A presented key cannot be checked when none is configured, so it is rejected.
      if (presented.length > 0) {
        return refuse(reply, 401, "Unauthorized", "Unauthorized: present a valid API key in the X-Api-Key header.");
      }
      return undefined;
    }
    const configured = deps.config.apiKey;
    if (presented.length !== 1 || configured === undefined || !keysMatch(configured, presented[0] ?? "")) {
      return refuse(reply, 401, "Unauthorized", "Unauthorized: present a valid API key in the X-Api-Key header.");
    }
    return undefined;
  };

  const templates = new RouteTemplates();
  const app = Fastify({
    logger: false,
    bodyLimit: 100 * 1024,
    // ASP.NET Core routing matches a path with or without a trailing slash, and the ported dashboard calls
    // `/api/rules/` and `/api/history/` that way, so this API does too: the dashboard ports without changing its
    // calls.
    // ASP.NET Core matches a path whatever its case, binds a query name whatever its case, and answers a `HEAD` to a
    // `GET` route with a 405; so does this API (http-edges.ts).
    routerOptions: { ignoreTrailingSlash: true, caseSensitive: false, querystringParser: caseInsensitiveQuery },
    exposeHeadRoutes: false,
    // A URL whose escapes do not decode matches no route: the wheel answers it as any unmatched path.
    frameworkErrors: (error, request, reply) => {
      if (error.code === "FST_ERR_BAD_URL") {
        // Hooks do not run for it, so the gate runs here: with a key configured the wheel answers 401 first.
        if (gate(request, reply) === undefined) {
          answerUnmatched(templates, request, reply);
        }
        return;
      }
      refuse(reply, 400, "Validation", "Validation: the request cannot be read.");
    },
  });
  app.addHook("onRoute", (route) => {
    templates.add(route.method, route.url);
  });
  app.setNotFoundHandler((request, reply) => answerUnmatched(templates, request, reply));
  // Fastify writes `; charset=utf-8` after a JSON media type it serializes; the wheel writes a problem's without one.
  app.addHook("onSend", async (_request, reply, payload) => {
    const type = reply.getHeader("content-type");
    if (typeof type === "string" && type.startsWith("application/problem+json;")) {
      void reply.header("content-type", "application/problem+json");
    }
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    if (request.is404) {
      // A body that could not be read for a path no route has: the path is still the answer.
      return answerUnmatched(templates, request, reply);
    }
    if (error instanceof HttpProblem) {
      return reply.code(error.statusCode).type("application/problem+json").send(error.payload);
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 415) {
      return reply
        .code(415)
        .type("application/problem+json")
        .send({
          type: problemType(415),
          title: "Validation",
          status: 415,
          detail: "Validation: send the body as application/json.",
        });
    }
    if (statusCode === 413) {
      // Kestrel refuses a body longer than it reads with an empty 413 (http-edges.ts).
      return reply.code(413).send();
    }
    return reply.code(500).type("application/problem+json").send(serverProblem());
  });
  const metrics = installMetrics("api");

  await app.register(helmet);
  await app.register(cors, {
    origin: (origin, callback) => {
      if (origin === undefined || deps.config.corsOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: corsMethods,
    allowedHeaders: corsHeaders,
    // A preflight is answered in the onRequest hook below, as ASP.NET Core's CORS middleware answers it.
    preflight: false,
  });

  app.addHook("onRequest", async (request, reply) => gate(request, reply));

  app.addHook("onResponse", async (request, reply) => {
    const seconds = reply.elapsedTime / 1000;
    const route = request.routeOptions.url ?? "unmatched";
    recordDuration(request.method, reply.statusCode, route, seconds);
  });

  app.get("/metrics", async (request, reply) => {
    reply.hijack();
    writeMetrics(metrics, request.raw, reply.raw);
  });

  app.get("/health", async (_request, reply) => {
    await reply.send({ status: "ok" });
  });

  await registerScanner(app, deps.scanner);
  if (deps.cycles !== undefined) {
    await registerPositions(app, deps.cycles);
  }
  if (deps.backtest !== undefined) {
    await registerBacktest(app, deps.backtest);
  }
  if (deps.history !== undefined) {
    registerHistory(app, deps.history);
  }
  // The OpenAPI document, in Development only, as the wheel maps it (ARCHITECTURE.md *HTTP edges*).
  if (isDevelopment(deps.config.nodeEnv)) {
    registerOpenApi(app);
  }

  return app;
}

/** The process configuration, for main.ts. */
export function configFromEnv(): AppConfig {
  return loadConfig();
}

/**
 * The process logger, for main.ts. Each line's `time` is ISO 8601 UTC (`…T20:54:33.000Z`), the format of every
 * instant the API writes, not pino's default of epoch milliseconds.
 */
export function processLogger(destination?: DestinationStream): Logger {
  const options = { timestamp: pino.stdTimeFunctions.isoTime };
  return destination === undefined ? pino(options) : pino(options, destination);
}

/** A silent logger for tests. */
export function silentLogger(): Logger {
  return pino({ level: "silent" });
}

export type { FastifyRequest };
