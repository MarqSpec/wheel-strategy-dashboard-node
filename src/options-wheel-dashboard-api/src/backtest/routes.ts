import { type FastifyInstance, type FastifyReply } from "fastify";

import { BODY_JSON_MESSAGE, notFoundProblem, problemType, validationProblem } from "../positions/problems.js";
import { RunStatus } from "../scanner/scan-store.js";
import { addTextBodyParser, routeLong, tooLarge } from "../text-body.js";
import { type BacktestCoordinator, CancelOutcome } from "./backtest-coordinator.js";
import { parseBacktestRequest } from "./backtest-request.js";
import { backtestRunJson, backtestSummaryJson } from "./backtest-run-view.js";
import { type BacktestService, maxList } from "./backtest-service.js";

// reference: REQUIREMENTS.md UC-4, FR-14, FR-15 (D-12); CONVENTIONS.md §4.2;
// Ported from the .NET version: Api/Backtest/BacktestEndpoints.cs.

/** What the backtest routes are built from; present when the API has a database. */
export interface BacktestDependencies {
  readonly backtests: BacktestService;
  readonly coordinator: BacktestCoordinator;
}

/** How many runs the list returns when it is not told. */
export const defaultListLimit = 20;

// A request is a few hundred bytes; anything far larger is not one.
const maxBodyChars = 16 * 1024;

const integerToken = /^[+-]?\d+$/;

/**
 * The 409 a cancel gets once the run has started storing how it ended, its result or a failure; the
 * dashboard reads its opening words.
 */
export const finishingConflict =
  "Conflict: that backtest is already finishing, so it can no longer be cancelled; its outcome is being stored.";

/**
 * The Backtest routes: start a run, follow it, cancel it, and read the stored runs. A run reads the market and
 * simulates every trade; no route places, changes or cancels an order (D-8).
 */
export async function registerBacktest(app: FastifyInstance, deps: BacktestDependencies): Promise<void> {
  await app.register((scope) => {
    // The wheel reads the body as text whatever its content type, then parses the request itself.
    addTextBodyParser(scope, maxBodyChars);

    scope.post("/api/backtest/runs", async (request, reply) => {
      const body = request.body;
      if (body === tooLarge) {
        return refuse(reply, { body: ["The body is larger than a backtest request can be."] });
      }
      const requested = parseBacktestRequest(typeof body === "string" ? body : "");
      if (requested === null) {
        return refuse(reply, { body: ["The body is not a backtest request: send a JSON object of its fields."] });
      }
      const refusals = await deps.backtests.validate(requested);
      if (Object.keys(refusals).length > 0) {
        return refuse(reply, refusals);
      }
      const started = await deps.coordinator.tryStart(requested);
      if (started === null) {
        return conflict(reply, "Conflict: a backtest is already running; start another once it ends.");
      }
      return reply
        .code(202)
        .header("location", `/api/backtest/runs/${started.summary.id}`)
        .send(backtestRunJson(started));
    });

    scope.get("/api/backtest/runs", async (request, reply) => {
      const token = queryString((request.query as Record<string, unknown>)["limit"]);
      if (token === null) {
        return refuse(reply, { body: [BODY_JSON_MESSAGE] });
      }
      let limit = defaultListLimit;
      if (token !== undefined) {
        const value = readInt(token);
        if (value === undefined) {
          return refuse(reply, { body: [BODY_JSON_MESSAGE] });
        }
        if (value < 1 || value > maxList) {
          return refuse(reply, { limit: [`The limit must be from 1 to ${String(maxList)}.`] });
        }
        limit = value;
      }
      return (await deps.backtests.list(limit)).map(backtestSummaryJson);
    });

    scope.get("/api/backtest/runs/:runId", async (request, reply) => {
      const id = routeLong((request.params as Record<string, string | undefined>)["runId"] ?? "");
      if (id === undefined) {
        // The wheel's `{runId:long}` constraint does not match, so it answers an empty 404.
        return reply.code(404).send();
      }
      const run = await deps.backtests.get(id, deps.coordinator.progressOf(id));
      return run === null ? notFound(reply) : backtestRunJson(run);
    });

    scope.post("/api/backtest/runs/:runId/cancel", async (request, reply) => {
      const id = routeLong((request.params as Record<string, string | undefined>)["runId"] ?? "");
      if (id === undefined) {
        return reply.code(404).send();
      }
      const run = await deps.backtests.get(id, deps.coordinator.progressOf(id));
      if (run === null) {
        return notFound(reply);
      }
      // The coordinator decides against the state the run sets as it starts storing how it ended, its result or a
      // failure, so a cancel it accepts ends cancelled and one that lands later is a 409. Only a
      // failure the cancel did not cause, surfacing after it was accepted, still ends a 202 failed.
      const outcome =
        run.summary.status === RunStatus.running ? deps.coordinator.tryCancel(id) : CancelOutcome.notRunning;
      if (outcome === CancelOutcome.finishing) {
        return conflict(reply, finishingConflict);
      }
      if (outcome !== CancelOutcome.accepted) {
        return conflict(reply, "Conflict: that backtest is not running.");
      }
      return reply.code(202).header("location", `/api/backtest/runs/${id}`).send(backtestRunJson(run));
    });
  });
}

function refuse(reply: FastifyReply, errors: Record<string, readonly string[]>): FastifyReply {
  return reply.code(400).type("application/problem+json").send(validationProblem(errors));
}

function conflict(reply: FastifyReply, detail: string): FastifyReply {
  return reply
    .code(409)
    .type("application/problem+json")
    .send({ type: problemType(409), title: "Conflict", status: 409, detail });
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).type("application/problem+json").send(notFoundProblem("NotFound: no backtest has that id."));
}

/**
 * The one value of a query key, as the positions routes bind `limit`: undefined when it is left out or blank, null
 * when it holds more than one value (the binder's refusal).
 */
function queryString(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    const kept = value.filter((item) => item.length > 0);
    if (kept.length <= 1) {
      return kept[0];
    }
  }
  return null;
}

/** `int.TryParse` of a query value: `+5`, `05` and ` 5` are 5; undefined when it is not an `int`. */
function readInt(token: string): number | undefined {
  const trimmed = token.trim();
  if (!integerToken.test(trimmed)) {
    return undefined;
  }
  const value = BigInt(trimmed);
  return value < -2_147_483_648n || value > 2_147_483_647n ? undefined : Number(value);
}
