import { type FastifyInstance, type FastifyReply } from "fastify";

import { notFoundProblem, problemType, validationProblem } from "../positions/problems.js";
import { type ScanCoordinator } from "./scan-coordinator.js";
import { parseScanFilter } from "./scan-filter.js";
import { nextScheduledRun } from "./scan-job.js";
import { scanFilterSchema } from "./scan-filter.schema.js";
import { type ScanService } from "./scan-service.js";
import { ScanTrigger } from "./scan-store.js";
import { type ScannerSettings } from "./scanner-config.js";
import { addTextBodyParser, routeLong, tooLarge } from "../text-body.js";
import { utcInstantOrNull } from "../utc-instant.js";

// reference: REQUIREMENTS.md UC-1, FR-1–FR-7 (D-4, D-5, D-7);

/** What the scan routes are built from; present when the API has a database. */
export interface ScannerDependencies {
  readonly scans: ScanService;
  readonly coordinator: ScanCoordinator;
  readonly settings: ScannerSettings;
  readonly now: () => Date;
}

// A filter document is a few hundred bytes; anything far larger is not one. The wheel counts the characters it
// reads, after refusing a declared length above the same figure in bytes.
const maxBodyChars = 16 * 1024;
const tooLargeMessage = "The body is larger than a ScanFilter document can be.";

/**
 * The Scanner routes, as the .NET version's `ScannerEndpoints`: the filter schema, and with a database, start a scan
 * with a `ScanFilter` document and read the stored runs. A scan reads the market and nothing else; no route places,
 * changes or cancels an order (D-8).
 */
export async function registerScanner(app: FastifyInstance, deps?: ScannerDependencies): Promise<void> {
  app.get("/api/scanner/filter-schema", async (_request, reply) => {
    await reply.type("application/schema+json").send(scanFilterSchema);
  });
  if (deps === undefined) {
    return;
  }

  await app.register((scope) => {
    // The wheel reads the body as text whatever its content type, then parses the document itself.
    addTextBodyParser(scope, maxBodyChars);

    scope.post("/api/scanner/runs", async (request, reply) => {
      const body = request.body;
      const parsed =
        body === tooLarge
          ? { filter: null, errors: { body: [tooLargeMessage] } }
          : parseScanFilter(typeof body === "string" ? body : "");
      if (parsed.filter === null) {
        return refuse(reply, parsed.errors);
      }
      const refusals = await deps.scans.validate(parsed.filter);
      if (Object.keys(refusals).length > 0) {
        return refuse(reply, refusals);
      }
      const started = await deps.coordinator.tryStart(parsed.filter, ScanTrigger.onDemand);
      if (started === null) {
        return reply
          .code(409)
          .type("application/problem+json")
          .send({
            type: problemType(409),
            title: "Conflict",
            status: 409,
            detail: "Conflict: a scan is already running; start another once it ends (GET /api/scanner/schedule).",
          });
      }
      return reply
        .code(202)
        .header("location", `/api/scanner/runs/${String(started["id"])}`)
        .send(started);
    });

    scope.get("/api/scanner/runs/latest", async (_request, reply) => {
      const latest = await deps.scans.latest();
      return latest === null
        ? reply.code(404).type("application/problem+json").send(notFoundProblem("NotFound: no scan has ended yet."))
        : latest;
    });

    scope.get("/api/scanner/runs/:runId", async (request, reply) => {
      const id = routeLong((request.params as Record<string, string | undefined>)["runId"] ?? "");
      if (id === undefined) {
        // The wheel's `{runId:long}` constraint does not match, so it answers an empty 404.
        return reply.code(404).send();
      }
      const run = await deps.scans.get(id);
      return run === null
        ? reply.code(404).type("application/problem+json").send(notFoundProblem("NotFound: no scan has that id."))
        : run;
    });

    scope.get("/api/scanner/schedule", async () => {
      const hasFilter = (await deps.scans.lastFilter()) !== null;
      const next = nextScheduledRun(deps.settings, hasFilter, deps.now());
      return {
        enabled: deps.settings.scheduleEnabled,
        intervalMinutes: deps.settings.intervalMinutes,
        nextRunAt: utcInstantOrNull(next),
        running: deps.coordinator.isRunning,
      };
    });
  });
}

function refuse(reply: FastifyReply, errors: Record<string, readonly string[]>): FastifyReply {
  return reply.code(400).type("application/problem+json").send(validationProblem(errors));
}
