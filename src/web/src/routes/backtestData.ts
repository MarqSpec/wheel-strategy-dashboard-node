import { redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";

import {
  cancelBacktest,
  getBacktest,
  isFinishingConflict,
  listBacktests,
  startBacktest,
  type BacktestRequest,
  type BacktestRunSummary,
  type BacktestRunView,
} from "../api/backtest.ts";
import { keySubmitHandoff, submitApiKey } from "../api/apiKey.ts";
import { ApiError } from "../api/client.ts";
import { listRuleSets, type RuleSetChoice } from "../api/scanner.ts";

// The Backtest tab's loader and action: the run in the address (`?run=`), else the newest, with the past runs
// and the saved rule sets; the action starts a run or cancels the running one. A run simulates every trade and places
// nothing (D-8).

export type BacktestData =
  | { kind: "needs-key"; message?: string }
  | {
      kind: "backtest";
      /** The run shown: the one in the address, else the newest; null before the first or when the address names none. */
      run: BacktestRunView | null;
      /** The id in the address that no run has; null when it named one, or none. */
      missing: number | null;
      /** The stored runs, newest first. */
      runs: BacktestRunSummary[];
      /** The saved rule sets; empty when the key cannot read them, and the default rule set applies. */
      ruleSets: RuleSetChoice[];
    };

/** The form's fields by name; each is the API's field it is refused under, so a refusal lands beside its input. */
export const FIELD = {
  tickers: "tickers",
  from: "from",
  to: "to",
  startingCash: "startingCash",
  ruleSetId: "ruleSetId",
  spreadPercent: "spreadFraction",
  commission: "commissionPerContract",
} as const;

/** What the form shows before anything is typed: the API's own fill defaults, 25% of the spread and no commission (D-12). */
export const FORM_DEFAULTS = { spreadPercent: "25", commission: "0" } as const;

/** The limits the API refuses past; the tab checks them first so most mistakes never leave the page. */
export const LIMITS = { maxTickers: 10, maxDays: 1096, maxCash: 100_000_000, maxSpreadPercent: 50 } as const;

/** What the form sends back: why the run did not start, and what was typed so the form keeps it. */
export interface BacktestFormResult {
  message?: string;
  fieldErrors: Readonly<Record<string, readonly string[]>>;
  values: Readonly<Record<string, string>>;
}

/** Wait between reads of the run shown while it runs. */
export const POLL_MS = 1_500;

const TICKER = /^[A-Z][A-Z0-9.]{0,9}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^\d+(\.\d+)?$/;

/** Today as the API counts it: the UTC date. */
export function utcToday(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / 86_400_000;
}

/** The form as a request, or the field errors this tab can find before asking the API; the API checks the same and more. */
export function readForm(
  form: FormData,
  today: string = utcToday(),
): { request: BacktestRequest; errors?: undefined } | { request?: undefined; errors: Record<string, string[]> } {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const errors: Record<string, string[]> = {};

  const tickers = [
    ...new Set(
      text(FIELD.tickers)
        .toUpperCase()
        .split(/[\s,]+/)
        .filter((t) => t !== ""),
    ),
  ];
  if (tickers.length === 0 || tickers.length > LIMITS.maxTickers) {
    errors[FIELD.tickers] = [`Enter 1 to ${LIMITS.maxTickers} tickers, separated by commas.`];
  } else if (tickers.some((t) => !TICKER.test(t))) {
    errors[FIELD.tickers] = ["Enter tickers such as SPY, separated by commas."];
  }

  const from = text(FIELD.from);
  const to = text(FIELD.to);
  if (!DATE.test(from)) {
    errors[FIELD.from] = ["Enter the first date."];
  }
  if (!DATE.test(to)) {
    errors[FIELD.to] = ["Enter the last date."];
  } else if (to > today) {
    errors[FIELD.to] = ["The last date cannot be after today."];
  } else if (DATE.test(from) && to < from) {
    errors[FIELD.to] = ["The end date must be on or after the start date."];
  } else if (DATE.test(from) && dayNumber(to) - dayNumber(from) >= LIMITS.maxDays) {
    errors[FIELD.to] = [`A run covers at most ${LIMITS.maxDays.toLocaleString("en-US")} days.`];
  }

  const cashText = text(FIELD.startingCash).replace(/[$,]/g, "");
  const cash = Number(cashText);
  if (!NUMBER.test(cashText) || cash <= 0 || cash > LIMITS.maxCash) {
    errors[FIELD.startingCash] = ["Enter cash above $0 and at most $100,000,000."];
  }

  const spreadText = text(FIELD.spreadPercent);
  const spread = Number(spreadText);
  if (!NUMBER.test(spreadText) || spread > LIMITS.maxSpreadPercent) {
    errors[FIELD.spreadPercent] = [`Enter a percent from 0 to ${LIMITS.maxSpreadPercent}.`];
  }

  const commissionText = text(FIELD.commission).replace(/^\$/, "");
  if (!NUMBER.test(commissionText)) {
    errors[FIELD.commission] = ["Enter a commission of $0 or more."];
  }

  if (Object.keys(errors).length > 0) {
    return { errors };
  }

  const ruleSet = text(FIELD.ruleSetId);
  return {
    request: {
      tickers,
      from,
      to,
      startingCash: cash,
      ...(ruleSet === "" ? {} : { ruleSetId: Number(ruleSet) }),
      // The form takes a percent of the spread; the API takes the fraction (D-12).
      spreadFraction: Number((spread / 100).toFixed(6)),
      commissionPerContract: Number(commissionText),
    },
  };
}

/** The run id in the address, or null when it names none or is not an id. */
export function runIdOf(url: URL): number | null {
  const raw = url.searchParams.get("run")?.trim() ?? "";
  return /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : null;
}

// A key submitted on this tab marks the loader's next run, which checks it.
export const backtestKeySubmit = keySubmitHandoff();

export async function backtestLoader({ request }: LoaderFunctionArgs): Promise<BacktestData> {
  const asked = runIdOf(new URL(request.url));
  const submit = backtestKeySubmit.take();
  try {
    const [runs, ruleSets] = await Promise.all([
      listBacktests(request.signal, submit),
      // The rule sets are a Positions route; a key that holds only backtest permissions runs the default.
      listRuleSets(request.signal).catch((error: unknown) => {
        if (error instanceof ApiError && error.category === "Forbidden") {
          return [];
        }
        throw error;
      }),
    ]);
    const id = asked ?? runs[0]?.id ?? null;
    let run: BacktestRunView | null = null;
    let missing: number | null = null;
    if (id !== null) {
      try {
        run = await getBacktest(id, request.signal);
      } catch (error) {
        if (!(error instanceof ApiError && error.category === "NotFound")) {
          throw error;
        }
        missing = id;
      }
    }
    return { kind: "backtest", run, missing, runs, ruleSets };
  } catch (error) {
    if (error instanceof ApiError && error.category === "Unauthorized") {
      return { kind: "needs-key", message: error.message };
    }
    throw error;
  }
}

function valuesOf(form: FormData): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of Object.values(FIELD)) {
    const value = form.get(name);
    values[name] = typeof value === "string" ? value : "";
  }
  return values;
}

export async function backtestAction({ request }: ActionFunctionArgs): Promise<BacktestFormResult | Response | null> {
  const form = await request.formData();
  const intent = form.get("intent");
  if (intent === "api-key") {
    const key = form.get("apiKey");
    backtestKeySubmit.give(submitApiKey(typeof key === "string" ? key : null));
    return null;
  }

  if (intent === "cancel") {
    const runId = Number(form.get("runId"));
    try {
      await cancelBacktest(runId);
    } catch (error) {
      // A run already storing how it ended is not stopped: say so beside the run, which goes on to its end.
      if (isFinishingConflict(error)) {
        return { message: error.message, fieldErrors: {}, values: {} };
      }
      // A run that ended meanwhile is shown as it ended.
      if (!(error instanceof ApiError && error.category === "Conflict")) {
        const refused = refusal(error, {});
        if (refused === null) {
          throw error;
        }
        return refused;
      }
    }
    return redirect(`/backtest?run=${runId}`);
  }

  const values = valuesOf(form);
  const read = readForm(form);
  if (read.errors) {
    return { message: "Correct the fields named and run it again.", fieldErrors: read.errors, values };
  }
  try {
    const started = await startBacktest(read.request);
    return redirect(`/backtest?run=${started.summary.id}`);
  } catch (error) {
    const refused = refusal(error, values);
    if (refused === null) {
      throw error;
    }
    return refused;
  }
}

/**
 * The API's refusal shown beside the form, as the Scanner shows one: a key that may read but not run backtests (a 403)
 * keeps the tab and its past runs. A transient or unknown failure goes to the error state; null when it is one.
 */
function refusal(error: unknown, values: Record<string, string>): BacktestFormResult | null {
  if (!(error instanceof ApiError) || error.category === "Transient" || error.category === "Error") {
    return null;
  }
  return {
    message: error.message,
    fieldErrors: error.category === "Validation" ? { ...error.fieldErrors } : {},
    values,
  };
}
