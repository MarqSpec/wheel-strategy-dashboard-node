import { Form, isRouteErrorResponse, useLoaderData, useRouteError } from "react-router";

import { ApiError } from "../api/client.ts";
import type { CutoffKind, CutoffRate, HistoryQuery, HistoryView, LinkedCycle, PutOutcome } from "../api/history.ts";
import { ApiKeyForm } from "../components/ApiKeyForm.tsx";
import { ScoreInputs } from "../components/ScoreInputs.tsx";
import { RateChart } from "../charts/RateChart.tsx";
import { dollars, marketDate, marketDateTime, percent, price, signedDollars, signedPercent } from "../format.ts";
import { useShellFreshness } from "../useShellFreshness.tsx";
import "./History.css";
import type { HistoryData } from "./historyData.ts";

// The History tab (UC-3): how accurate the dashboard's own figures have been, per ticker or overall, from the History
// route. Every figure shows its sample size and is marked THIN under the API's threshold (FR-20); copy says
// what a figure is, never what to do, and nothing here is called an edge, a grade or a forecast but in the one sentence
// that says none is (FR-19). The tab reads and shows; nothing here opens or places a trade (D-8).

/** The tab says once what its figures are not (FR-12, the maintainer's ruling of 2026-12-01). */
export const DISCLAIMER = "No figure on this tab is an edge, a grade or a forecast.";

const count = new Intl.NumberFormat("en-US");

const OUTCOME_LABELS: Record<PutOutcome, string> = {
  expiredWorthless: "Expired worthless",
  assigned: "Assigned",
  cutoffFirst: "Would have hit a cutoff first",
};

const CUTOFF_LABELS: Record<CutoffKind, string> = {
  profitTake: "Profit-take",
  rollAtDaysToExpiry: "Roll at N DTE",
  strikeTested: "Strike tested",
  stopLoss: "Stop",
};

/** Shown while the tab's first load runs. */
export function HistoryLoading() {
  return <p>Loading History…</p>;
}

/** The tab's error state: the measures could not be read, and nothing older is shown in their place. */
export function HistoryError() {
  const error = useRouteError();
  const detail =
    error instanceof ApiError
      ? error.message
      : isRouteErrorResponse(error)
        ? `${error.status} ${error.statusText}`
        : "Something went wrong.";
  return (
    <main className="history">
      <h1 className="page-title">History</h1>
      <div className="error" role="alert">
        <p>
          <strong>The measures couldn&apos;t be loaded</strong>
        </p>
        <p>{detail}</p>
      </div>
    </main>
  );
}

/** The THIN mark of a sample under the threshold (FR-20); nothing when the sample is not thin. */
function Thin({ thin }: { thin: boolean }) {
  return thin ? (
    <>
      {" "}
      <strong className="thin">THIN</strong>
    </>
  ) : null;
}

/** The filter and the measures it scopes, said in a sentence. */
function scopeLine({ ticker, from, to }: HistoryQuery): string {
  const who = ticker === "" ? "every ticker" : ticker;
  if (from === "" && to === "") {
    return ticker === "" ? "Measured over every ticker and date." : `Measured for ${ticker} over every date.`;
  }
  const when = from !== "" && to !== "" ? `${from} to ${to}` : from !== "" ? `from ${from}` : `up to ${to}`;
  return ticker === "" ? `Measured over ${who}, ${when}.` : `Measured for ${who}, ${when}.`;
}

function FieldError({ errors }: { errors: readonly string[] | undefined }) {
  return errors?.map((error) => (
    <span key={error} className="field-error">
      {error}
    </span>
  ));
}

function Filter({
  query,
  tickers,
  fieldErrors,
  thinBelow,
}: {
  query: HistoryQuery;
  tickers: string[];
  fieldErrors: Readonly<Record<string, readonly string[]>>;
  thinBelow: number;
}) {
  const choices = query.ticker === "" || tickers.includes(query.ticker) ? tickers : [query.ticker, ...tickers];
  const other = Object.entries(fieldErrors).filter(([name]) => !["ticker", "from", "to"].includes(name));
  return (
    <section className="panel" aria-labelledby="history-filter-heading">
      <h2 id="history-filter-heading">How accurate the dashboard&apos;s figures have been</h2>
      {/* A GET form: the filter is the address, so a filtered view can be linked and reloaded. */}
      <Form method="get" className="history-filter" key={`${query.ticker}|${query.from}|${query.to}`}>
        <p className="field">
          <label htmlFor="history-ticker">Ticker</label>
          <select id="history-ticker" name="ticker" defaultValue={query.ticker}>
            <option value="">All tickers (overall)</option>
            {choices.map((ticker) => (
              <option key={ticker} value={ticker}>
                {ticker}
              </option>
            ))}
          </select>
          <FieldError errors={fieldErrors.ticker} />
        </p>
        <p className="field">
          <label htmlFor="history-from">From</label>
          <input id="history-from" name="from" type="date" defaultValue={query.from} />
          <FieldError errors={fieldErrors.from} />
        </p>
        <p className="field">
          <label htmlFor="history-to">To</label>
          <input id="history-to" name="to" type="date" defaultValue={query.to} />
          <FieldError errors={fieldErrors.to} />
        </p>
        <p className="actions">
          <button type="submit">Apply</button>
        </p>
      </Form>
      {other.map(([name, errors]) => (
        <p key={name} role="alert">
          {errors.join(" ")}
        </p>
      ))}
      <p className="note">
        Every figure shows its sample size, n. A sample under {thinBelow} is marked{" "}
        <strong className="thin">THIN</strong>. Each put is counted once, with its delta, premium and rule set at its
        first scan; From and To keep the puts first scanned and the cycles closed between those dates. {DISCLAIMER}
      </p>
    </section>
  );
}

function ProjectedCell({ cycle }: { cycle: LinkedCycle }) {
  const projected = percent(cycle.projectedAnnualizedReturn);
  // The scan's own inputs, laid out as the Scanner's hover lays them out (FR-19).
  const credit = cycle.projectedPremiumPerShare * 100;
  return (
    <ScoreInputs
      title={`${cycle.underlying} · projected ${projected}`}
      inputs={[
        {
          label: "Premium credit",
          value: `${price(cycle.projectedPremiumPerShare)} × 100 = ${dollars(credit)}, at the bid-ask mid`,
        },
        { label: "Collateral", value: `${dollars(cycle.projectedCollateral)}, 100 × strike` },
        { label: "DTE", value: String(cycle.projectedDte) },
        {
          label: "Formula",
          value: `${price(credit)} ÷ ${price(cycle.projectedCollateral)} × 365 ÷ ${cycle.projectedDte}`,
        },
        { label: "Fees", value: "not taken off: the return is before fees" },
        { label: "Scan", value: `Candidate ${cycle.scanCandidateId}, quoted ${marketDateTime(cycle.quotedAt)}` },
      ]}
    >
      {projected}
    </ScoreInputs>
  );
}

function RealizedCell({ cycle }: { cycle: LinkedCycle }) {
  if (cycle.realizedAnnualizedReturn === null) {
    return <span title="Opened and closed the same day, so no annualized return">—</span>;
  }
  const realized = percent(cycle.realizedAnnualizedReturn);
  return (
    <ScoreInputs
      title={`${cycle.underlying} · realized ${realized}`}
      inputs={[
        { label: "Profit", value: `${signedDollars(cycle.profit)}, net of fees` },
        { label: "Capital", value: `${dollars(cycle.capital)}, the put's collateral` },
        {
          label: "Held",
          value: `${cycle.daysHeld} ${cycle.daysHeld === 1 ? "day" : "days"}, ${marketDate(cycle.openedAt)} to ${marketDate(cycle.closedAt)}`,
        },
        { label: "Formula", value: `${price(cycle.profit)} ÷ ${price(cycle.capital)} × 365 ÷ ${cycle.daysHeld}` },
      ]}
    >
      {realized}
    </ScoreInputs>
  );
}

function ProjectedVsRealized({ view }: { view: HistoryView["projectedVsRealized"] }) {
  return (
    <section className="panel" aria-labelledby="history-projected-heading">
      <h2 id="history-projected-heading">
        Projected against realized return
        <Thin thin={view.thin} />
      </h2>
      <p className="sub">
        Closed cycles linked to the scan candidate they came from · n = {count.format(view.sampleSize)}
      </p>
      {view.cycles.length === 0 ? (
        <p className="note">No closed cycle in this range is linked to a scan candidate.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Ticker</th>
              <th scope="col">Closed</th>
              <th scope="col">Projected at entry</th>
              <th scope="col">Realized</th>
            </tr>
          </thead>
          <tbody>
            {view.cycles.map((cycle) => (
              <tr key={cycle.cycleId}>
                <th scope="row">{cycle.underlying}</th>
                <td>{marketDate(cycle.closedAt)}</td>
                <td>
                  <ProjectedCell cycle={cycle} />
                </td>
                <td>
                  <RealizedCell cycle={cycle} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="note">
        Both are annualized return on the put&apos;s collateral: projected from the scan&apos;s quote before fees,
        realized from the cycle&apos;s profit net of fees. Hovering one shows its inputs.
      </p>
    </section>
  );
}

function Assignment({ view }: { view: HistoryView["assignment"] }) {
  return (
    <section className="panel" aria-labelledby="history-assignment-heading">
      <h2 id="history-assignment-heading">
        Assignment rate by delta at entry
        <Thin thin={view.thin} />
      </h2>
      <p className="sub">
        Puts followed to expiry, by their absolute delta at entry · n = {count.format(view.sampleSize)}
        {view.withoutDelta > 0 && <> · {count.format(view.withoutDelta)} left out with no delta at entry</>}
      </p>
      {view.buckets.length === 0 ? (
        <p className="note">No put with a delta at entry has reached a known expiry in this range.</p>
      ) : (
        <>
          <RateChart
            title="Assignment rate by delta at entry"
            rows={view.buckets.map((bucket) => ({
              label: `${bucket.from.toFixed(2)}–${bucket.to.toFixed(2)}`,
              rate: bucket.rate,
            }))}
          />
          <table>
            <thead>
              <tr>
                <th scope="col">Delta at entry</th>
                <th scope="col">Assigned</th>
                <th scope="col">Rate</th>
                <th scope="col">n</th>
                <th scope="col">
                  <span className="visually-hidden">Rate as a bar</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {view.buckets.map((bucket) => (
                <tr key={bucket.from}>
                  <th scope="row">
                    {bucket.from.toFixed(2)}–{bucket.to.toFixed(2)}
                  </th>
                  <td>{count.format(bucket.assigned)}</td>
                  <td>{percent(bucket.rate)}</td>
                  <td>
                    {count.format(bucket.sampleSize)}
                    <Thin thin={bucket.thin} />
                  </td>
                  <td aria-hidden="true">
                    <span className="bar" style={{ width: `${Math.round(bucket.rate * 100)}%` }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function Picks({ view }: { view: HistoryView["picks"] }) {
  return (
    <section className="panel" aria-labelledby="history-picks-heading">
      <h2 id="history-picks-heading">
        Scan candidates followed to expiry
        <Thin thin={view.thin} />
      </h2>
      <p className="sub">
        Every stored candidate, traded or not: {count.format(view.candidates)}{" "}
        {view.candidates === 1 ? "candidate" : "candidates"}, {count.format(view.puts)} distinct{" "}
        {view.puts === 1 ? "put" : "puts"} · n = {count.format(view.sampleSize)} reached expiry ·{" "}
        {count.format(view.notYetFollowed)} not yet followed
        {view.unknown > 0 && <> · {count.format(view.unknown)} with no close near expiry</>}
      </p>
      <RateChart
        title="Share of scan candidates followed to expiry"
        rows={view.outcomes.map((row) => ({ label: OUTCOME_LABELS[row.outcome], rate: row.share }))}
      />
      <table>
        <thead>
          <tr>
            <th scope="col">Outcome</th>
            <th scope="col">Count</th>
            <th scope="col">Share</th>
          </tr>
        </thead>
        <tbody>
          {view.outcomes.map((row) => (
            <tr key={row.outcome}>
              <th scope="row">{OUTCOME_LABELS[row.outcome]}</th>
              <td>{count.format(row.count)}</td>
              <td>{view.sampleSize === 0 ? "—" : percent(row.share)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {view.firstCutoffs.length > 0 && (
        <p className="note">
          First cutoff:{" "}
          {view.firstCutoffs.map((row) => `${CUTOFF_LABELS[row.kind]} ${count.format(row.count)}`).join(" · ")}
        </p>
      )}
    </section>
  );
}

function PriceChange({ row }: { row: CutoffRate }) {
  if (row.medianPriceChange === null) {
    return <>—</>;
  }
  return (
    <>
      {signedPercent(row.medianPriceChange)} <span className="n">n = {count.format(row.priceChangeSampleSize)}</span>
      <Thin thin={row.priceChangeThin} />
    </>
  );
}

function Cutoffs({ view }: { view: HistoryView["cutoffs"] }) {
  return (
    <section className="panel" aria-labelledby="history-cutoffs-heading">
      <h2 id="history-cutoffs-heading">
        How often each cutoff fired
        <Thin thin={view.thin} />
      </h2>
      <p className="sub">
        Scanned puts followed under their rule sets · n = {count.format(view.sampleSize)} · price change over the
        following {view.followingDays} trading days
      </p>
      <RateChart
        title="How often each cutoff fired"
        rows={view.cutoffs.map((row) => ({ label: CUTOFF_LABELS[row.kind], rate: row.rate ?? 0 }))}
      />
      <table>
        <thead>
          <tr>
            <th scope="col">Cutoff</th>
            <th scope="col">Fired</th>
            <th scope="col">Rate</th>
            <th scope="col">Price, next {view.followingDays} days (median)</th>
          </tr>
        </thead>
        <tbody>
          {view.cutoffs.map((row) => (
            <tr key={row.kind}>
              <th scope="row">{CUTOFF_LABELS[row.kind]}</th>
              <td>
                {count.format(row.fired)} of {count.format(row.sampleSize)}
                <Thin thin={row.thin} />
              </td>
              <td>{percent(row.rate)}</td>
              <td>
                <PriceChange row={row} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="note">
        Each cutoff&apos;s n counts the puts it could be measured on: every put it fired on, and every put whose rule
        set uses it and whose path priced its level.
      </p>
    </section>
  );
}

/** True when no figure has a sample: no linked cycle has closed and no scanned put has been followed. */
function nothingMeasured(view: HistoryView): boolean {
  return (
    view.projectedVsRealized.sampleSize === 0 &&
    view.assignment.sampleSize === 0 &&
    view.picks.sampleSize === 0 &&
    view.picks.unknown === 0 &&
    view.cutoffs.sampleSize === 0
  );
}

function Empty({ waiting, filtered }: { waiting: number; filtered: boolean }) {
  // A filtered view may never fill (a past range, a ticker never scanned), so it says so rather than "yet".
  return (
    <section className="empty" aria-labelledby="history-empty-heading">
      <h2 id="history-empty-heading">
        {filtered ? "Nothing measured for this ticker and dates" : "Nothing to measure yet"}
      </h2>
      <p>
        {filtered
          ? "Choose another ticker or dates, or clear the filter to see every measure."
          : "History fills as cycles close and scanned puts reach expiry."}
      </p>
      {waiting > 0 && (
        <p>
          {count.format(waiting)} scanned {waiting === 1 ? "put has" : "puts have"} not reached expiry or been read yet.
        </p>
      )}
    </section>
  );
}

export function History() {
  const data = useLoaderData<HistoryData>();
  const view = data.kind === "history" ? data.view : null;
  const badges = view?.freshness.filter((freshness) => freshness !== "live") ?? [];
  const freshness = useShellFreshness(
    badges,
    view === null
      ? null
      : `${badges.length === 0 ? "Measured" : "paths · measured"} ${marketDateTime(view.measuredAt)}`,
  );

  if (data.kind === "needs-key") {
    return (
      <main className="history">
        <h1 className="page-title">History</h1>
        <ApiKeyForm message={data.message} />
      </main>
    );
  }

  return (
    <main className="history">
      <h1 className="page-title">History</h1>
      {freshness}
      <Filter query={data.query} tickers={data.tickers} fieldErrors={data.fieldErrors} thinBelow={data.thinBelow} />
      {view !== null && (
        <>
          <p className="scope">{scopeLine(data.query)}</p>
          {nothingMeasured(view) ? (
            <Empty
              waiting={view.picks.notYetFollowed}
              filtered={data.query.ticker !== "" || data.query.from !== "" || data.query.to !== ""}
            />
          ) : (
            <div className="panels">
              <ProjectedVsRealized view={view.projectedVsRealized} />
              <Assignment view={view.assignment} />
              <Picks view={view.picks} />
              <Cutoffs view={view.cutoffs} />
            </div>
          )}
        </>
      )}
    </main>
  );
}
