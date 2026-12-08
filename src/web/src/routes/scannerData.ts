import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

import { keySubmitHandoff, submitApiKey } from "../api/apiKey.ts";
import { ApiError } from "../api/client.ts";
import {
  getScan,
  latestScan,
  listRuleSets,
  scanSchedule,
  startScan,
  type Freshness,
  type RuleSetChoice,
  type ScanFilter,
  type ScanRun,
  type ScanSchedule,
} from "../api/scanner.ts";
import { filterFromForm, saveFilter, savedFilter } from "./scanFilter.ts";

// The Scanner tab's loader and action: the newest scan with its candidates, the schedule, the saved rule sets
// and the filter to show; the action starts a scan and waits for it to end. Reading the market is all a scan does
// (D-8).

export type ScannerData =
  | { kind: "needs-key"; message?: string }
  | {
      kind: "scanner";
      /** The newest scan that has ended; null before the first one. */
      latest: ScanRun | null;
      schedule: ScanSchedule;
      /** The saved rule sets; empty when the key cannot read them, and the default rule set applies. */
      ruleSets: RuleSetChoice[];
      /** The filter the form shows: the last one started in this browser, else the newest scan's. */
      filter: ScanFilter | null;
    };

/**
 * What the scan form gets back: the scan it started, once that has ended; its field errors; or why the scan was not
 * started or did not end.
 */
export type ScanFormResult =
  | { ok: true; runId?: number }
  | { ok: false; message?: string; fieldErrors: Readonly<Record<string, readonly string[]>> };

/** Wait between reads of a running scan the form started. */
export const POLL_MS = 2_000;

// A key submitted on this tab marks the loader's next run, which checks it.
export const scannerKeySubmit = keySubmitHandoff();

export async function scannerLoader({ request }: LoaderFunctionArgs): Promise<ScannerData> {
  const submit = scannerKeySubmit.take();
  try {
    const [latest, schedule, ruleSets] = await Promise.all([
      latestScan(request.signal, submit).catch(orNullOn("NotFound")),
      scanSchedule(request.signal),
      // The rule sets are a Positions route; a key that holds only scanner permissions scans under the default.
      listRuleSets(request.signal).catch((error: unknown) => {
        if (error instanceof ApiError && error.category === "Forbidden") {
          return [];
        }
        throw error;
      }),
    ]);
    return { kind: "scanner", latest, schedule, ruleSets, filter: savedFilter() ?? latest?.filter ?? null };
  } catch (error) {
    if (error instanceof ApiError && error.category === "Unauthorized") {
      return { kind: "needs-key", message: error.message };
    }
    throw error;
  }
}

function orNullOn(category: ApiError["category"]) {
  return (error: unknown): null => {
    if (error instanceof ApiError && error.category === category) {
      return null;
    }
    throw error;
  };
}

export async function scannerAction({ request }: ActionFunctionArgs): Promise<ScanFormResult> {
  const form = await request.formData();
  if (form.get("intent") === "api-key") {
    const key = form.get("apiKey");
    scannerKeySubmit.give(submitApiKey(typeof key === "string" ? key : null));
    return { ok: true };
  }

  const built = filterFromForm(form);
  if (built.errors) {
    return { ok: false, message: "Correct the fields named and scan again.", fieldErrors: built.errors };
  }

  let run: ScanRun;
  try {
    run = await startScan(built.filter);
  } catch (error) {
    if (error instanceof ApiError && error.category !== "Transient" && error.category !== "Error") {
      return {
        ok: false,
        message: error.message,
        fieldErrors: error.category === "Validation" ? { ...error.fieldErrors } : {},
      };
    }
    throw error;
  }
  saveFilter(built.filter);

  // The scan runs in the API's background; the tab reads it until it ends, then the loader shows it, failed or not.
  while (run.status === "running") {
    run = await getScan(run.id, request.signal);
    if (run.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
  return { ok: true, runId: run.id };
}

/** A freshness badge: what is not live, of what, and as of when (FR-17). */
export interface NotLive {
  freshness: Exclude<Freshness, "live">;
  of: "options" | "market data";
  asOf: string;
}

/**
 * The badge for the values shown when they are not live, with the oldest time read at that freshness (FR-17). It comes
 * from the least live data the scan read, share quotes and option chains alike, so a delayed share quote badges the
 * tab even when every option was live, and a scan that lists nothing still says how fresh its data was. A scan stored
 * before the API kept that falls back to its candidates' options.
 */
export function notLive(run: ScanRun | null): NotLive[] {
  if (run === null) {
    return [];
  }
  if (run.freshness !== null) {
    return run.freshness !== "live" && run.quotedAt !== null
      ? [{ freshness: run.freshness, of: "market data", asOf: run.quotedAt }]
      : [];
  }

  const oldest = new Map<Exclude<Freshness, "live">, string>();
  for (const c of run.candidates) {
    if (c.freshness !== "live") {
      const seen = oldest.get(c.freshness);
      if (seen === undefined || Date.parse(c.quotedAt) < Date.parse(seen)) {
        oldest.set(c.freshness, c.quotedAt);
      }
    }
  }
  return [...oldest].map(([freshness, asOf]) => ({ freshness, of: "options", asOf }));
}
