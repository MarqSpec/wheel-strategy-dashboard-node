import { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

import { Ticker } from "../market-data/ticker.js";
import { bodyJsonError, rawValue, readLeg, readLong, typeError } from "./json-boundary.js";
import { kestrelMaxBodyBytes } from "../http-edges.js";
import { HttpProblem, TYPE_MESSAGE, notFoundProblem, validationProblem } from "./problems.js";
import { PositionsException, PositionsFailure } from "./positions-exception.js";
import { defaultLimit, maxLimit, WheelCycleService, type OpenCycle } from "./wheel-cycle-service.js";

const rawBodies = new WeakMap<FastifyRequest, string>();
const integerToken = /^[+-]?\d+$/;
const maxLong = 9223372036854775807n;

/** Twelve positions routes plus `GET /api/rules`. Nothing here places an order. */
export async function registerPositions(app: FastifyInstance, cycles: WheelCycleService): Promise<void> {
  await app.register((scope) => {
    scope.addHook("onRequest", async (request, reply) => {
      void reply;
      // The matched route, not the raw path: routing ignores a trailing slash, so `…/restore/` is a restore too.
      const route = request.routeOptions.url ?? "";
      const writesBody = request.method === "POST" || request.method === "PUT";
      const optional = route.endsWith("/restore");
      if (!writesBody || optional) {
        return;
      }
      const type = request.headers["content-type"];
      if (typeof type !== "string" || !type.toLowerCase().startsWith("application/json")) {
        const unsupported = new Error("unsupported media type") as Error & { statusCode: number };
        unsupported.statusCode = 415;
        throw unsupported;
      }
    });
    // The wheel reads a positions body up to Kestrel's limit and validates it; past the limit it answers 413. One
    // leading byte order mark is not part of the body, as `System.Text.Json` skips it (the wheel's D-25).
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string", bodyLimit: kestrelMaxBodyBytes },
      (request, body, done) => {
        const read = typeof body === "string" ? body : body.toString("utf8");
        const text = read.startsWith("\uFEFF") ? read.slice(1) : read;
        rawBodies.set(request, text);
        if (text.trim().length === 0) {
          done(null, null);
          return;
        }
        try {
          done(null, JSON.parse(text) as unknown);
        } catch {
          done(new HttpProblem(400, validationProblem({ body: ["The request body is not valid JSON."] })), undefined);
        }
      },
    );

    scope.get("/api/positions/cycles", async (request, reply) => {
      try {
        const query = request.query as Record<string, unknown>;
        const state = queryString(query["state"], "state");
        const filter = state === undefined || state === "" ? "all" : state;
        if (filter !== "all" && filter !== "open" && filter !== "closed" && filter !== "void") {
          throw PositionsException.validation("state", "The state must be open, closed or void.");
        }
        const limitToken = queryString(query["limit"]);
        const cursorToken = queryString(query["cursor"]);
        const limit = limitToken === undefined ? defaultLimit : readLimit(limitToken);
        const cursor = cursorToken === undefined ? null : readCursor(cursorToken);
        return await cycles.list(filter, limit, cursor);
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.get("/api/positions/cycles/:cycleId", async (request, reply) => {
      try {
        return await cycles.get(pathId(request, "cycleId"));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles", async (request, reply) => {
      try {
        const view = await cycles.open(readOpen(request.body, rawBodies.get(request) ?? ""));
        return await reply
          .code(201)
          .header("location", `/api/positions/cycles/${String(view["id"])}`)
          .send(view);
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles/:cycleId/legs", async (request, reply) => {
      try {
        const view = await cycles.recordLeg(
          pathId(request, "cycleId"),
          readLeg(request.body, rawBodies.get(request) ?? ""),
        );
        return await reply
          .code(201)
          .header("location", `/api/positions/cycles/${String(view["id"])}`)
          .send(view);
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.put("/api/positions/cycles/:cycleId/legs/:legId", async (request, reply) => {
      try {
        return await cycles.editLeg(
          pathId(request, "cycleId"),
          pathId(request, "legId"),
          readLeg(request.body, rawBodies.get(request) ?? ""),
        );
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles/:cycleId/legs/:legId/void", async (request, reply) => {
      try {
        return await cycles.voidLeg(pathId(request, "cycleId"), pathId(request, "legId"), reasonOf(request.body));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles/:cycleId/legs/:legId/restore", async (request, reply) => {
      try {
        return await cycles.restoreLeg(pathId(request, "cycleId"), pathId(request, "legId"));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.get("/api/positions/cycles/:cycleId/legs/:legId/revisions", async (request, reply) => {
      try {
        return await cycles.listLegRevisions(pathId(request, "cycleId"), pathId(request, "legId"));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles/:cycleId/void", async (request, reply) => {
      try {
        return await cycles.voidCycle(pathId(request, "cycleId"), reasonOf(request.body));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.post("/api/positions/cycles/:cycleId/restore", async (request, reply) => {
      try {
        return await cycles.restoreCycle(pathId(request, "cycleId"));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.get("/api/positions/cycles/:cycleId/revisions", async (request, reply) => {
      try {
        return await cycles.listCycleRevisions(pathId(request, "cycleId"));
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.put("/api/positions/cycles/:cycleId/scan-candidate", async (request, reply) => {
      try {
        if (request.body === null || typeof request.body !== "object" || Array.isArray(request.body)) {
          throw bodyJsonError();
        }
        const body = request.body as Record<string, unknown>;
        const raw = rawBodies.get(request) ?? "";
        const value = readCase(body, "scanCandidateId");
        const id =
          value === undefined || value === null
            ? null
            : readLong(value, rawValue(raw, "scanCandidateId"), "scanCandidateId");
        return await cycles.link(pathId(request, "cycleId"), id);
      } catch (error) {
        return sendFailure(reply, error);
      }
    });

    scope.get("/api/rules", async (_request, reply) => {
      try {
        return await cycles.listRules();
      } catch (error) {
        return sendFailure(reply, error);
      }
    });
  });
}

function readOpen(value: unknown, raw: string): OpenCycle {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw bodyJsonError();
  }
  const body = value as Record<string, unknown>;
  const errors: Record<string, string[]> = {};
  const underlying = readCase(body, "underlying");
  const ticker = typeof underlying === "string" ? underlying : "";
  if (Ticker.tryParse(ticker) === undefined) {
    errors["underlying"] = ["Enter a ticker such as SPY."];
  }
  const ruleSetId = optionalLong(body, raw, "ruleSetId");
  const scanCandidateId = optionalLong(body, raw, "scanCandidateId");
  const legValue = readCase(body, "leg");
  if (legValue !== undefined && legValue !== null && (typeof legValue !== "object" || Array.isArray(legValue))) {
    throw typeError("leg");
  }
  try {
    const firstLeg = readLeg(legValue === undefined || legValue === null ? {} : legValue, raw, "leg");
    if (Object.keys(errors).length > 0) {
      throw PositionsException.validation(errors);
    }
    return { underlying: ticker, ruleSetId, scanCandidateId, firstLeg };
  } catch (error) {
    if (error instanceof PositionsException && error.failure === PositionsFailure.validation) {
      const bind = Object.values(error.errors).some((messages) => messages.includes(TYPE_MESSAGE));
      if (!bind && errors["underlying"] !== undefined) {
        throw PositionsException.validation({ ...errors, ...error.errors });
      }
    }
    throw error;
  }
}

function optionalLong(body: Record<string, unknown>, raw: string, name: string): string | null {
  const value = readCase(body, name);
  if (value === undefined || value === null) {
    return null;
  }
  return readLong(value, rawValue(raw, name), name);
}

function readCase(body: Record<string, unknown>, name: string): unknown {
  let found: unknown;
  let present = false;
  for (const key of Object.keys(body)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      found = body[key];
      present = true;
    }
  }
  return present ? found : undefined;
}

function reasonOf(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw bodyJsonError();
  }
  const reason = readCase(value as Record<string, unknown>, "reason");
  if (reason === undefined || reason === null) {
    return null;
  }
  if (typeof reason !== "string") {
    throw typeError("reason");
  }
  return reason;
}

/** A path id that is not a long. The wheel's `{id:long}` constraint answers an empty 404. */
class NotALong extends Error {
  constructor() {
    super("not a long");
    this.name = "NotALong";
  }
}

function pathId(request: FastifyRequest, name: string): string {
  const params = request.params as Record<string, string | undefined>;
  const text = canonicalInteger(params[name] ?? "");
  if (text === undefined) {
    throw new NotALong();
  }
  const big = BigInt(text);
  if (big > maxLong || big < -maxLong - 1n) {
    throw new NotALong();
  }
  if (big < 0n) {
    throw PositionsException.notFound("no cycle has that id.");
  }
  return big.toString();
}

/**
 * A repeated query key arrives as an array. ASP.NET drops an empty value, so `limit=1&limit=` is
 * `1`. Two real values are `errors.body`, except `state`, which is the state sentence.
 */
function queryString(value: unknown, field: "body" | "state" = "body"): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (field === "body" && Array.isArray(value) && value.every((item) => typeof item === "string")) {
    const kept = value.filter((item) => item.length > 0);
    if (kept.length <= 1) {
      return kept[0];
    }
  }
  if (field === "state") {
    throw PositionsException.validation("state", "The state must be open, closed or void.");
  }
  throw bodyJsonError();
}

/** `+5`, `05` and ` 5` are the same integer the wheel's binder accepts. */
function canonicalInteger(token: string): string | undefined {
  const trimmed = token.trim();
  if (!integerToken.test(trimmed)) {
    return undefined;
  }
  const negative = trimmed.startsWith("-");
  const digits = trimmed.slice(negative || trimmed.startsWith("+") ? 1 : 0).replace(/^0+/, "") || "0";
  return digits === "0" ? "0" : `${negative ? "-" : ""}${digits}`;
}

function readLimit(token: string): number {
  const text = canonicalInteger(token);
  if (text === undefined) {
    throw bodyJsonError();
  }
  const big = BigInt(text);
  if (big < -2_147_483_648n || big > 2_147_483_647n) {
    throw bodyJsonError();
  }
  const value = Number(big);
  if (value < 1 || value > maxLimit) {
    throw PositionsException.validation("limit", `The limit must be between 1 and ${String(maxLimit)}.`);
  }
  return value;
}

function readCursor(token: string): string {
  const text = canonicalInteger(token);
  if (text === undefined) {
    throw bodyJsonError();
  }
  try {
    return readLong(text, text, "body");
  } catch {
    throw bodyJsonError();
  }
}

function sendFailure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof NotALong) {
    return reply.code(404).send();
  }
  if (!(error instanceof PositionsException)) {
    throw error;
  }
  if (error.failure === PositionsFailure.notFound) {
    return reply.code(404).type("application/problem+json").send(notFoundProblem(error.message));
  }
  return reply.code(400).type("application/problem+json").send(validationProblem(error.errors));
}
