import { type FastifyInstance } from "fastify";

import { DateOnly } from "../market-data/date-only.js";
import { Ticker } from "../market-data/ticker.js";
import { validationProblem } from "../positions/problems.js";

import { type HistorySettings } from "./history-config.js";
import { type HistoryQuery, type HistoryService } from "./history-service.js";

// reference: REQUIREMENTS.md UC-3, FR-12, FR-20;

/** What the History route is built from. */
export interface HistoryDependencies {
  readonly history: Pick<HistoryService, "measure">;
  readonly settings: Pick<HistorySettings, "followingDays">;
}

const tickerMessage = "Enter a ticker such as SPY, or leave it out for every ticker.";
const dateMessage = "Enter a date as yyyy-MM-dd, or leave it out.";

// A repeated key arrives as an array; it is no single value, so it is refused by name.
function single(value: unknown): string | undefined | null {
  if (value === undefined || typeof value === "string") {
    return value;
  }
  return null;
}

/**
 * The History route, `GET /api/history`: how accurate the dashboard's own figures have been, per ticker or overall,
 * over New York dates `from` to `to` (both inclusive). It reads the store and nothing else; the market is read by the
 * put-path job, and nothing places an order (D-8). The API key guards it like every other route.
 */
export function registerHistory(app: FastifyInstance, deps: HistoryDependencies): void {
  app.get("/api/history", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const errors: Record<string, string[]> = {};

    let ticker: string | null = null;
    const tickerText = single(query["ticker"]);
    if (tickerText === null) {
      errors["ticker"] = [tickerMessage];
    } else if (tickerText !== undefined && tickerText.trim().length > 0) {
      const parsed = Ticker.tryParse(tickerText);
      if (parsed === undefined) {
        errors["ticker"] = [tickerMessage];
      } else {
        ticker = parsed.value;
      }
    }

    const date = (name: "from" | "to"): DateOnly | null => {
      const text = single(query[name]);
      if (text === undefined || (text !== null && text.trim().length === 0)) {
        return null;
      }
      try {
        if (text === null) {
          throw new Error(dateMessage);
        }
        return DateOnly.parse(text.trim());
      } catch {
        errors[name] = [dateMessage];
        return null;
      }
    };
    const from = date("from");
    const to = date("to");
    if (from !== null && to !== null && from.dayNumber > to.dayNumber) {
      errors["to"] = ["The last date is before the first."];
    }

    if (Object.keys(errors).length > 0) {
      return reply.code(400).type("application/problem+json").send(validationProblem(errors));
    }
    const historyQuery: HistoryQuery = { ticker, from, to };
    return deps.history.measure(historyQuery, deps.settings.followingDays);
  });
}
