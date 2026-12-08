import { useEffect } from "react";
import {
  Form,
  isRouteErrorResponse,
  Link,
  useActionData,
  useLoaderData,
  useNavigation,
  useRevalidator,
  useRouteError,
} from "react-router";

import type { BacktestCycle, BacktestLeg, BacktestRunSummary, BacktestRunView, RunStatus } from "../api/backtest.ts";
import { ApiError } from "../api/client.ts";
import type { RuleSetChoice } from "../api/scanner.ts";
import { ApiKeyForm } from "../components/ApiKeyForm.tsx";
import { ScoreInputs } from "../components/ScoreInputs.tsx";
import { equityPaths } from "../charts/scales.ts";
import { freshnessClass } from "../freshnessClass.ts";
import { dollars, marketDateTime, price, signedDollars, signedPercent } from "../format.ts";
import { useShellFreshness } from "../useShellFreshness.tsx";
import "./Backtest.css";
import { FIELD, FORM_DEFAULTS, LIMITS, POLL_MS, type BacktestData, type BacktestFormResult } from "./backtestData.ts";

// The Backtest tab (UC-4): set up a run, follow and cancel it, read what it came to, and reopen a past one, from the
// Backtest routes. Every statistic shows its sample size and is marked THIN under the run's threshold
// (FR-20), and every assumption the run applied is listed with it (FR-14). A run simulates every trade; nothing here
// places, changes or cancels an order (D-8).

const count = new Intl.NumberFormat("en-US");

/**
 * The one sentence on the tab that names an edge, a grade or a forecast, to say that no figure is one: FR-20 forbids
 * calling a figure one and FR-19 keeps the rest of the copy free of advice. History's sentence, word for word (the
 * maintainer's ruling of 2026-12-01).
 */
export const DISCLAIMER = "No figure on this tab is an edge, a grade or a forecast.";

const STATUS_LABELS: Record<RunStatus, string> = {
  running: "running",
  complete: "complete",
  partial: "partial",
  cancelled: "cancelled",
  failed: "failed",
};

const REASON_LABELS: Record<string, string> = {
  profitTake: "profit-take",
  rollAtDaysToExpiry: "roll at N DTE",
  strikeTested: "strike tested",
  stopLoss: "stop",
};

const LEG_LABELS: Record<BacktestLeg["kind"], string> = {
  sellCashSecuredPut: "Sold put",
  buyToClose: "Bought back",
  roll: "Rolled",
  expire: "Expired",
  assignment: "Assigned",
  sellCoveredCall: "Sold call",
  calledAway: "Called away",
  sharesSold: "Shares sold",
};

/** Shown while the tab's first load runs. */
export function BacktestLoading() {
  return <p>Loading Backtest…</p>;
}

/** The tab's error state: the runs could not be read, and nothing older is shown in their place. */
export function BacktestError() {
  const error = useRouteError();
  const detail =
    error instanceof ApiError
      ? error.message
      : isRouteErrorResponse(error)
        ? `${error.status} ${error.statusText}`
        : "Something went wrong.";
  return (
    <main className="backtest">
      <h1 className="page-title">Backtest</h1>
      <div className="error" role="alert">
        <p>
          <strong>The backtests couldn&apos;t be loaded</strong>
        </p>
        <p>{detail}</p>
      </div>
    </main>
  );
}

/** The THIN mark of a sample under the threshold (FR-20); nothing when the sample is not thin. */
function Thin({ size, below }: { size: number; below: number }) {
  return size < below ? (
    <>
      {" "}
      <strong className="thin">THIN</strong>
    </>
  ) : null;
}

function FieldError({ id, errors }: { id: string; errors: readonly string[] | undefined }) {
  return errors && errors.length > 0 ? (
    <span id={id} className="field-error">
      {errors.join(" ")}
    </span>
  ) : null;
}

function Field({
  name,
  label,
  type = "text",
  defaultValue,
  errors,
  ...rest
}: {
  name: string;
  label: string;
  type?: string;
  defaultValue: string;
  errors: Readonly<Record<string, readonly string[]>>;
  inputMode?: "decimal";
  placeholder?: string;
}) {
  const id = `backtest-${name}`;
  const invalid = (errors[name]?.length ?? 0) > 0;
  return (
    <p className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type={type}
        defaultValue={defaultValue}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        {...rest}
      />
      <FieldError id={`${id}-error`} errors={errors[name]} />
    </p>
  );
}

function SetupForm({
  ruleSets,
  result,
  running,
}: {
  ruleSets: RuleSetChoice[];
  result: BacktestFormResult | undefined;
  running: boolean;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state === "submitting" && navigation.formData?.get("intent") === "start";
  const errors = result?.fieldErrors ?? {};
  const values = result?.values ?? {};
  const value = (name: string, fallback = "") => values[name] ?? fallback;
  const hasDefault = ruleSets.some((r) => r.name === "Default");
  const known = new Set<string>(Object.values(FIELD));
  const other = Object.entries(errors).filter(([name]) => !known.has(name));
  const ruleSetInvalid = (errors[FIELD.ruleSetId]?.length ?? 0) > 0;
  return (
    <section className="panel" aria-labelledby="backtest-setup-heading">
      <h2 id="backtest-setup-heading">Set up a run</h2>
      <Form method="post" noValidate key={JSON.stringify(values)}>
        <input type="hidden" name="intent" value="start" />
        <div className="fields">
          <Field
            name={FIELD.tickers}
            label="Tickers"
            defaultValue={value(FIELD.tickers)}
            placeholder="ACME, GLBX"
            errors={errors}
          />
          <Field name={FIELD.from} label="From" type="date" defaultValue={value(FIELD.from)} errors={errors} />
          <Field name={FIELD.to} label="To" type="date" defaultValue={value(FIELD.to)} errors={errors} />
          <Field
            name={FIELD.startingCash}
            label="Cash"
            inputMode="decimal"
            defaultValue={value(FIELD.startingCash)}
            placeholder="25000"
            errors={errors}
          />
          <p className="field">
            <label htmlFor="backtest-ruleSetId">Rule set</label>
            <select
              id="backtest-ruleSetId"
              name={FIELD.ruleSetId}
              defaultValue={value(FIELD.ruleSetId, String(ruleSets.find((r) => r.name === "Default")?.id ?? ""))}
              aria-invalid={ruleSetInvalid ? true : undefined}
              aria-describedby={ruleSetInvalid ? "backtest-ruleSetId-error" : undefined}
            >
              {!hasDefault && <option value="">Default</option>}
              {ruleSets.map((r) => (
                <option key={r.id} value={String(r.id)}>
                  {r.name}
                </option>
              ))}
            </select>
            <FieldError id="backtest-ruleSetId-error" errors={errors[FIELD.ruleSetId]} />
          </p>
        </div>
        <fieldset className="fields">
          <legend>Fill model</legend>
          <Field
            name={FIELD.spreadPercent}
            label="Fill from mid, % of spread"
            inputMode="decimal"
            defaultValue={value(FIELD.spreadPercent, FORM_DEFAULTS.spreadPercent)}
            errors={errors}
          />
          <Field
            name={FIELD.commission}
            label="Commission per contract, $"
            inputMode="decimal"
            defaultValue={value(FIELD.commission, FORM_DEFAULTS.commission)}
            errors={errors}
          />
        </fieldset>
        <p className="actions">
          <button type="submit" disabled={running || submitting}>
            {submitting ? "Starting…" : "Run backtest"}
          </button>
          {running && <span className="note"> A run is going; start another once it ends.</span>}
        </p>
        {result?.message && <p role="alert">{result.message}</p>}
        {other.map(([name, list]) => (
          <p key={name} role="alert">
            {list.join(" ")}
          </p>
        ))}
      </Form>
      <p className="note">
        1 to {LIMITS.maxTickers} tickers over at most {count.format(LIMITS.maxDays)} days, ending no later than today.
        Sells fill at mid − the set % of the spread and buys at mid + the same %, plus the commission (FR-14, D-12). The
        spread taken when there are no quotes is the API&apos;s setting; every run lists the values it used under its
        assumptions.
      </p>
    </section>
  );
}

function progressText(run: BacktestRunView): string {
  const progress = run.progress;
  if (progress === null) {
    return "Starting";
  }
  const tickers = `${progress.total} ${progress.total === 1 ? "ticker" : "tickers"}`;
  return progress.step === "loading"
    ? `Loading the history: ${progress.done} of ${tickers}`
    : `Simulating the Wheel over ${tickers}`;
}

function Running({ run }: { run: BacktestRunView }) {
  const navigation = useNavigation();
  const cancelling = navigation.state !== "idle" && navigation.formData?.get("intent") === "cancel";
  const progress = run.progress;
  return (
    <section className="panel running" aria-labelledby="backtest-running-heading">
      <h2 id="backtest-running-heading">Running</h2>
      <p>
        <output>{progressText(run)}</output>
      </p>
      {progress !== null && progress.total > 0 && (
        <progress
          max={progress.total}
          value={progress.step === "loading" ? progress.done : progress.total}
          aria-label="Tickers loaded"
        />
      )}
      <Form method="post">
        <input type="hidden" name="intent" value="cancel" />
        <input type="hidden" name="runId" value={String(run.summary.id)} />
        <button type="submit" disabled={cancelling}>
          {cancelling ? "Cancelling…" : "Cancel run"}
        </button>
      </Form>
    </section>
  );
}

function Stopped({ summary }: { summary: BacktestRunSummary }) {
  return (
    <section className="panel" aria-labelledby="backtest-stopped-heading">
      <h2 id="backtest-stopped-heading">
        {summary.status === "cancelled" ? "This run was cancelled" : "This run did not complete"}
      </h2>
      <p>{summary.stopReason ?? "No reason was recorded."} It kept no partial result.</p>
    </section>
  );
}

function runLine(summary: BacktestRunSummary): string {
  return [
    `run of ${marketDateTime(summary.startedAt)}`,
    summary.ruleSetName,
    summary.tickers.join(", "),
    `${summary.from} to ${summary.to}`,
    dollars(summary.startingCash),
  ].join(" · ");
}

function Statistics({ run }: { run: BacktestRunView }) {
  const stats = run.summary.statistics;
  if (stats === null) {
    return null;
  }
  const below = run.thinBelow;
  // Every statistic shows its sample, and each one under the run's threshold is marked THIN (FR-20).
  const days = (
    <>
      n = {count.format(stats.tradingDays)} {stats.tradingDays === 1 ? "session" : "sessions"}
      <Thin size={stats.tradingDays} below={below} />
    </>
  );
  return (
    <dl className="stats">
      <div>
        <dt>Total return</dt>
        <dd>
          {signedPercent(stats.totalReturn)}
          <span className="sub"> {days}</span>
        </dd>
      </div>
      <div>
        <dt>Annualized return</dt>
        <dd>
          {stats.annualizedReturn === null ? (
            <span title="The data spans under a day, so there is no annualized return">—</span>
          ) : (
            signedPercent(stats.annualizedReturn)
          )}
          <span className="sub"> {days}</span>
        </dd>
      </div>
      <div>
        <dt>Max drawdown</dt>
        <dd>
          {signedPercent(-stats.maxDrawdown)}
          <span className="sub"> {days}</span>
        </dd>
      </div>
      <div>
        <dt>Ending equity</dt>
        <dd>{dollars(stats.endingEquity)}</dd>
      </div>
      <div>
        <dt>Assignments</dt>
        <dd>
          {count.format(stats.assignmentCount)} of {count.format(stats.cycleCount)} cycles
          <Thin size={stats.cycleCount} below={below} />
          <span className="sub"> · called away {count.format(stats.calledAwayCount)}</span>
        </dd>
      </div>
      <div>
        <dt>Cycles</dt>
        <dd>
          n = {count.format(stats.cycleCount)}
          <Thin size={stats.cycleCount} below={below} />
          <span className="sub">
            {" "}
            · closed n = {count.format(stats.closedCycleCount)}
            <Thin size={stats.closedCycleCount} below={below} />
          </span>
        </dd>
      </div>
    </dl>
  );
}

const CURVE_WIDTH = 600;
const CURVE_HEIGHT = 120;

/** The equity curve, one point per session, with its first and last values said in words for anyone who cannot see it. */
function EquityCurve({ points }: { points: BacktestRunView["equity"] }) {
  if (points.length === 0) {
    return null;
  }
  const values = points.map((p) => p.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const { stroke, fill, baseline } = equityPaths(values, CURVE_WIDTH, CURVE_HEIGHT);
  const first = points[0];
  const last = points[points.length - 1];
  const label =
    `Equity from ${dollars(first.equity)} on ${first.date} to ${dollars(last.equity)} on ${last.date}; ` +
    `lowest ${dollars(min)}, highest ${dollars(max)}.`;
  return (
    <section className="panel" aria-labelledby="backtest-equity-heading">
      <h3 id="backtest-equity-heading">Equity</h3>
      <div className="equity">
        <div className="equity-scale">
          <span>{dollars(max)}</span>
          <span>{dollars(min)}</span>
        </div>
        <svg role="img" aria-label={label} viewBox={`0 0 ${CURVE_WIDTH} ${CURVE_HEIGHT}`} preserveAspectRatio="none">
          <title>{label}</title>
          <path d={stroke} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          <path className="fill" d={fill} stroke="none" />
          <line className="baseline" x1="0" y1={baseline} x2={CURVE_WIDTH} y2={baseline} />
        </svg>
      </div>
      <p className="sub">{label}</p>
    </section>
  );
}

/** How a cycle ended, from its last trade; "open at the end" when it had not. */
function howItEnded(cycle: BacktestCycle): string {
  const last = cycle.legs[cycle.legs.length - 1];
  if (cycle.closedOn === null || last === undefined) {
    return "open at the end";
  }
  switch (last.kind) {
    case "expire":
      return `${last.right} expired`;
    case "buyToClose":
      return last.reason === null ? "bought back" : (REASON_LABELS[last.reason] ?? "bought back");
    case "calledAway":
      return "called away";
    case "sharesSold":
      return "shares sold";
    default:
      return LEG_LABELS[last.kind].toLowerCase();
  }
}

function legLine(leg: BacktestLeg): string {
  const option = `${leg.strike.toFixed(2)} ${leg.right} expiring ${leg.expiry}`;
  const fill = leg.pricePerShare === 0 ? "" : ` at ${leg.pricePerShare.toFixed(2)}`;
  const why = leg.reason === null ? "" : ` (${REASON_LABELS[leg.reason] ?? leg.reason})`;
  return `${leg.date} · ${LEG_LABELS[leg.kind]} · ${option}${fill}${why}`;
}

function Cycles({ run }: { run: BacktestRunView }) {
  return (
    <section className="panel" aria-labelledby="backtest-cycles-heading">
      <h3 id="backtest-cycles-heading">
        Cycles <span className="sub">n = {count.format(run.cycles.length)}</span>
      </h3>
      {run.cycles.length === 0 ? (
        <p>The rules opened no cycle over this range.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Ticker</th>
              <th scope="col">Opened</th>
              <th scope="col">Closed</th>
              <th scope="col">How</th>
              <th scope="col">Realized P&amp;L</th>
              <th scope="col">Return</th>
              <th scope="col">Trades</th>
            </tr>
          </thead>
          <tbody>
            {run.cycles.map((cycle, i) => (
              <tr key={`${cycle.underlying}-${cycle.openedOn}-${i}`}>
                <th scope="row">{cycle.underlying}</th>
                <td>{cycle.openedOn}</td>
                <td>{cycle.closedOn ?? "—"}</td>
                <td>{howItEnded(cycle)}</td>
                <td>{cycle.realizedPnl === null ? "—" : signedDollars(cycle.realizedPnl)}</td>
                <td>
                  <ReturnCell cycle={cycle} />
                </td>
                <td>
                  <details>
                    <summary
                      aria-label={`${cycle.legs.length} trades of the ${cycle.underlying} cycle opened ${cycle.openedOn}`}
                    >
                      {cycle.legs.length}
                    </summary>
                    <ul>
                      {cycle.legs.map((leg, j) => (
                        <li key={j}>{legLine(leg)}</li>
                      ))}
                    </ul>
                  </details>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="note">
        Return is the realized P&amp;L over the most cash the cycle&apos;s puts secured. A cycle open when the run ended
        has none.
      </p>
    </section>
  );
}

/** A closed cycle's return, with what it was computed from on hover or focus (FR-19). */
function ReturnCell({ cycle }: { cycle: BacktestCycle }) {
  if (cycle.realizedPnl === null || cycle.realizedReturn === null) {
    return <>—</>;
  }
  const shares = Math.round((cycle.realizedPnl - cycle.netPremium - cycle.dividends) * 100) / 100;
  const realized = signedPercent(cycle.realizedReturn);
  return (
    <ScoreInputs
      title={`${cycle.underlying} · return ${realized}`}
      inputs={[
        {
          label: "Net premium",
          value: `${signedDollars(cycle.netPremium)}, premium received less buy-backs and commissions`,
        },
        { label: "Dividends", value: dollars(cycle.dividends) },
        { label: "Shares", value: `${signedDollars(shares)}, the shares' gain or loss` },
        { label: "Realized P&L", value: signedDollars(cycle.realizedPnl) },
        { label: "Collateral", value: `${dollars(cycle.collateral)}, the most cash its puts secured at once` },
        { label: "Formula", value: `${price(cycle.realizedPnl)} ÷ ${price(cycle.collateral)}` },
      ]}
    >
      {realized}
    </ScoreInputs>
  );
}

function Assumptions({ run }: { run: BacktestRunView }) {
  const freshness = run.summary.freshness;
  return (
    <section className="panel" aria-labelledby="backtest-assumptions-heading">
      <h3 id="backtest-assumptions-heading">Assumptions this run applied</h3>
      <ul>
        {run.assumptions.map((assumption) => (
          <li key={assumption}>{assumption}</li>
        ))}
        {run.dataFrom !== null && run.dataTo !== null && (
          <li>
            Data: daily bars {run.dataFrom} to {run.dataTo}
            {freshness !== null && freshness !== "live" && (
              <>
                , <strong className={freshnessClass(freshness)}>{freshness.toUpperCase()}</strong>
              </>
            )}
            .
          </li>
        )}
      </ul>
    </section>
  );
}

function Results({ run }: { run: BacktestRunView }) {
  return (
    <section className="results" aria-labelledby="backtest-results-heading">
      <h2 id="backtest-results-heading">Results</h2>
      <p className="scope">{runLine(run.summary)}</p>
      <Statistics run={run} />
      <EquityCurve points={run.equity} />
      <div className="split">
        <Cycles run={run} />
        <Assumptions run={run} />
      </div>
    </section>
  );
}

function runOutcome(run: BacktestRunSummary, below: number | null) {
  if (run.statistics === null) {
    return <td colSpan={2}>{STATUS_LABELS[run.status]}</td>;
  }
  return (
    <>
      <td>
        {count.format(run.statistics.cycleCount)}
        {below !== null && <Thin size={run.statistics.cycleCount} below={below} />}
      </td>
      <td>{signedPercent(run.statistics.totalReturn)}</td>
    </>
  );
}

function PastRuns({
  runs,
  shown,
  thinBelow,
}: {
  runs: BacktestRunSummary[];
  shown: number | null;
  thinBelow: number | null;
}) {
  return (
    <section className="panel" aria-labelledby="backtest-past-heading">
      <h2 id="backtest-past-heading">Past runs</h2>
      {runs.length === 0 ? (
        <p>No backtest has been run yet. Set one up above.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Tickers</th>
              <th scope="col">Range</th>
              <th scope="col">Rule set</th>
              <th scope="col">Cycles</th>
              <th scope="col">Total return</th>
              <th scope="col">
                <span className="visually-hidden">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id} aria-current={run.id === shown ? "true" : undefined}>
                <th scope="row">{marketDateTime(run.startedAt)}</th>
                <td>{run.tickers.join(", ")}</td>
                <td>
                  {run.from} – {run.to}
                </td>
                <td>{run.ruleSetName}</td>
                {runOutcome(run, thinBelow)}
                <td>
                  {run.id === shown ? (
                    "Shown"
                  ) : (
                    <Link
                      to={`/backtest?run=${run.id}`}
                      aria-label={`Reopen the run of ${marketDateTime(run.startedAt)}`}
                    >
                      Reopen
                    </Link>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function Backtest() {
  const data = useLoaderData<BacktestData>();
  const result = useActionData<BacktestFormResult | null>() ?? undefined;
  const revalidator = useRevalidator();
  const running = data.kind === "backtest" && data.run?.summary.status === "running";
  const shown = data.kind === "backtest" ? data.run : null;
  const freshness = shown?.summary.freshness;
  const freshnessLine = useShellFreshness(
    freshness !== null &&
      freshness !== undefined &&
      freshness !== "live" &&
      shown?.dataTo !== null &&
      shown?.dataTo !== undefined
      ? [freshness]
      : [],
    freshness !== null && freshness !== undefined && freshness !== "live" && shown?.dataTo != null
      ? `bars to ${shown.dataTo}`
      : null,
  );

  // A running backtest is read again until it stops; the loader then shows what it came to.
  useEffect(() => {
    if (!running || revalidator.state !== "idle") {
      return;
    }
    const timer = setTimeout(() => void revalidator.revalidate(), POLL_MS);
    return () => clearTimeout(timer);
  }, [running, revalidator, data]);

  if (data.kind === "needs-key") {
    return (
      <main className="backtest">
        <h1 className="page-title">Backtest</h1>
        <ApiKeyForm message={data.message} />
      </main>
    );
  }

  const { run } = data;
  const anyRunning = data.runs.some((r) => r.status === "running");
  return (
    <main className="backtest">
      <h1 className="page-title">Backtest</h1>
      {freshnessLine}
      <p className="note">
        A backtest replays the rule set over past daily bars and reports what the simulated trades came to. {DISCLAIMER}
      </p>
      <div className="split">
        <SetupForm ruleSets={data.ruleSets} result={result} running={anyRunning} />
        {run !== null && run.summary.status === "running" && <Running run={run} />}
        {run !== null && (run.summary.status === "cancelled" || run.summary.status === "failed") && (
          <Stopped summary={run.summary} />
        )}
      </div>
      {data.missing !== null && (
        <p role="alert">
          No backtest has the id {data.missing}; it may have been removed. Choose one of the past runs.
        </p>
      )}
      {run !== null && run.summary.statistics !== null && <Results run={run} />}
      <PastRuns runs={data.runs} shown={run?.summary.id ?? null} thinBelow={run?.thinBelow ?? null} />
    </main>
  );
}
