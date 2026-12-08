import { useEffect, useState } from "react";
import { isRouteErrorResponse, useActionData, useLoaderData, useRevalidator, useRouteError } from "react-router";

import { ApiError } from "../api/client.ts";
import type { ScanRun, ScanSchedule } from "../api/scanner.ts";
import { ApiKeyForm } from "../components/ApiKeyForm.tsx";
import { CandidateTable } from "../components/CandidateTable.tsx";
import { ScanFilterForm } from "../components/ScanFilterForm.tsx";
import { dollars, marketDateTime } from "../format.ts";
import { useShellFreshness } from "../useShellFreshness.tsx";
import "./Scanner.css";
import { notLive, POLL_MS, type ScanFormResult, type ScannerData } from "./scannerData.ts";

// The Scanner tab (UC-1): the filter, and the newest scan's tickers whose put the cash can secure, each with the put
// chosen under the rule set, its inputs on hover and its sparklines. Copy says what a figure is, never what to do
// (FR-19), and nothing here opens or places a trade (D-8).

/** Shown while the tab's first load runs. */
export function ScannerLoading() {
  return <p>Loading the scanner…</p>;
}

/** The tab's error state: the scan could not be read, and nothing older is shown in its place. */
export function ScannerError() {
  const error = useRouteError();
  const detail =
    error instanceof ApiError
      ? error.message
      : isRouteErrorResponse(error)
        ? `${error.status} ${error.statusText}`
        : "Something went wrong.";
  return (
    <main className="scanner">
      <h1 className="page-title">Scanner</h1>
      <div className="error" role="alert">
        <p>
          <strong>The scan couldn&apos;t be loaded</strong>
        </p>
        <p>{detail} The last stored scan is not shown until it can be read.</p>
      </div>
    </main>
  );
}

function RunSummary({ run, schedule }: { run: ScanRun; schedule: ScanSchedule }) {
  const listed = run.candidates.length;
  return (
    <>
      <p className="run-line">
        Scan of {marketDateTime(run.startedAt)}
        {run.trigger === "scheduled" ? " (scheduled)" : ""}
        {schedule.nextRunAt !== null && <> · next scan {marketDateTime(schedule.nextRunAt)}</>}
        {!schedule.enabled && <> · scheduled scans are off</>} · {listed} {listed === 1 ? "ticker" : "tickers"} listed.
      </p>
      {run.status === "partial" && (
        <output className="partial">
          <strong>PARTIAL</strong> {run.tickersRead} of {run.universeSize} symbols read
          {run.stopReason ? `: ${run.stopReason}` : "."}
        </output>
      )}
      {run.slices.length > 1 && (
        <output className="note">
          One list from {run.slices.length} scans: each resumed the A to Z list where the one before it stopped short,
          the first at {marketDateTime(run.slices[run.slices.length - 1].startedAt)}. Each ticker is from the newest
          scan that read it.
        </output>
      )}
      {run.status === "cancelled" && (
        <output className="partial">
          <strong>CANCELLED</strong> {run.tickersRead} of {run.universeSize} symbols read
          {run.stopReason ? `: ${run.stopReason}` : "."}
        </output>
      )}
    </>
  );
}

function Results({ run, schedule }: { run: ScanRun | null; schedule: ScanSchedule }) {
  if (run === null) {
    return (
      <section className="panel" aria-labelledby="results-heading">
        <h2 id="results-heading">Candidates</h2>
        <div className="empty">
          <p>
            <strong>No scan has run yet</strong>
          </p>
          <p>Enter the cash available and scan; the newest scan shows here.</p>
        </div>
      </section>
    );
  }

  const cash = dollars(run.filter.cash);
  if (run.status === "failed") {
    return (
      <section className="panel" aria-labelledby="results-heading">
        <h2 id="results-heading">Candidates</h2>
        <div className="error" role="alert">
          <p>
            <strong>The scan of {marketDateTime(run.startedAt)} failed</strong>
          </p>
          <p>{run.stopReason ?? "The API gave no reason."}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="panel" aria-labelledby="results-heading">
      <h2 id="results-heading">Tickers whose put {cash} can secure</h2>
      <RunSummary run={run} schedule={schedule} />
      {run.candidates.length === 0 ? (
        <div className="empty">
          <p>
            <strong>No ticker fits {cash} under these rules</strong>
          </p>
          <p>
            No optionable stock or ETF read had a put with 100 × strike ≤ {cash} that also meets the filter
            {run.status === "complete" ? "." : "; the scan read only part of the list."}
          </p>
        </div>
      ) : (
        <CandidateTable
          candidates={run.candidates}
          caption={`${run.candidates.length} tickers, highest projected annualized return first until a column is sorted`}
          ruleSetName={run.ruleSetName}
          rules={run.entryRules}
        />
      )}
      <p className="note">
        Hovering a score shows the inputs it was computed from. A figure says what it is, not what to do.
      </p>
    </section>
  );
}

export function Scanner() {
  const data = useLoaderData<ScannerData>();
  const result = useActionData<ScanFormResult>();
  const revalidator = useRevalidator();
  const running = data.kind === "scanner" && data.schedule.running;

  // The form is filled afresh only after a scan it started has ended, so a scheduled scan ending, or a scan refused,
  // keeps what is being typed.
  const [formKey, setFormKey] = useState<number | "form">("form");
  if (result?.ok === true && result.runId !== undefined && result.runId !== formKey) {
    setFormKey(result.runId);
  }

  // A scan the schedule started is read again until it ends; one the form started is waited for by the action.
  useEffect(() => {
    if (!running || revalidator.state !== "idle") {
      return;
    }
    const timer = setTimeout(() => void revalidator.revalidate(), POLL_MS);
    return () => clearTimeout(timer);
  }, [running, revalidator]);

  const live = data.kind === "scanner" ? notLive(data.latest) : [];
  const freshness = useShellFreshness(
    live.map((item) => item.freshness),
    live.length === 0 ? null : live.map((item) => `${item.of} as of ${marketDateTime(item.asOf)}`).join(" · "),
  );

  if (data.kind === "needs-key") {
    return (
      <main className="scanner">
        <h1 className="page-title">Scanner</h1>
        <ApiKeyForm message={data.message} />
      </main>
    );
  }

  return (
    <main className="scanner">
      <h1 className="page-title">Scanner</h1>
      {freshness}
      {running && <output className="note">A scan is running; the newest one that has ended is shown.</output>}
      <ScanFilterForm key={formKey} filter={data.filter} ruleSets={data.ruleSets} result={result} />
      <Results run={data.latest} schedule={data.schedule} />
    </main>
  );
}
