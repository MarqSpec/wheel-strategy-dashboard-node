import { useState, type ReactNode } from "react";

import type { EntryRules, ScanCandidate } from "../api/scanner.ts";
import { dollars, marketDateTime, percent, price } from "../format.ts";
import { ScoreInputs } from "./ScoreInputs.tsx";
import { Sparkline } from "./Sparkline.tsx";

// The scan's candidates (FR-3, FR-7): one row per ticker with the put chosen under the rule set, every column
// sortable, each score showing its inputs on hover (FR-19), and the two sparklines. No row opens or places a trade
// (D-8).

const count = new Intl.NumberFormat("en-US");

interface Column {
  key: string;
  header: string;
  /** The value a column sorts on; null (no value) sorts last whichever way the column is sorted. */
  sort: (c: ScanCandidate) => number | string | null;
  cell: (c: ScanCandidate, context: Context) => ReactNode;
}

interface Context {
  ruleSetName: string;
  rules: EntryRules;
}

/** The rules a put was chosen under, in one line. */
function rulesLine({ ruleSetName, rules }: Context): string {
  return (
    `${ruleSetName}: DTE ${rules.minDaysToExpiry}–${rules.maxDaysToExpiry}, ` +
    `Δ ${rules.minDelta.toFixed(2)}–${rules.maxDelta.toFixed(2)}, OI ≥ ${count.format(rules.minOpenInterest)}, ` +
    `spread ≤ ${rules.maxSpreadPercent}% of mid`
  );
}

function returnInputs(c: ScanCandidate, context: Context) {
  const credit = c.premiumPerShare * 100;
  return [
    { label: "Premium credit", value: `${price(c.premiumPerShare)} × 100 = ${dollars(credit)}, at the bid-ask mid` },
    { label: "Collateral", value: `100 × ${price(c.strike)} = ${dollars(c.collateral)}` },
    { label: "DTE", value: String(c.dte) },
    { label: "Formula", value: `${price(credit)} ÷ ${price(c.collateral)} × 365 ÷ ${c.dte}` },
    { label: "Fees", value: "not taken off: the return is before fees" },
    { label: "Chosen under", value: rulesLine(context) },
    { label: "Data", value: `${c.freshness.toUpperCase()}, ${marketDateTime(c.quotedAt)}` },
  ];
}

const COLUMNS: Column[] = [
  { key: "ticker", header: "Ticker", sort: (c) => c.underlying, cell: (c) => <strong>{c.underlying}</strong> },
  { key: "price", header: "Price", sort: (c) => c.underlyingPrice, cell: (c) => price(c.underlyingPrice) },
  { key: "strike", header: "Strike", sort: (c) => c.strike, cell: (c) => price(c.strike) },
  { key: "expiry", header: "Expiry", sort: (c) => c.expiry, cell: (c) => c.expiry },
  { key: "dte", header: "DTE", sort: (c) => c.dte, cell: (c) => c.dte },
  {
    key: "delta",
    header: "Delta",
    sort: (c) => (c.delta === null ? null : Math.abs(c.delta)),
    cell: (c) => (c.delta === null ? "—" : c.delta.toFixed(2)),
  },
  { key: "premium", header: "Premium", sort: (c) => c.premiumPerShare, cell: (c) => price(c.premiumPerShare) },
  {
    key: "collateral",
    header: "Collateral",
    sort: (c) => c.collateral,
    cell: (c) => (
      <ScoreInputs
        title={`${c.underlying} · collateral ${dollars(c.collateral)}`}
        inputs={[{ label: "Collateral", value: `100 × ${price(c.strike)} = ${dollars(c.collateral)}` }]}
      >
        {count.format(c.collateral)}
      </ScoreInputs>
    ),
  },
  {
    key: "return",
    header: "Annualized return",
    sort: (c) => c.projectedAnnualizedReturn,
    cell: (c, context) => (
      <ScoreInputs
        title={`${c.underlying} · annualized return ${percent(c.projectedAnnualizedReturn)}`}
        inputs={returnInputs(c, context)}
      >
        {percent(c.projectedAnnualizedReturn)}
      </ScoreInputs>
    ),
  },
  {
    key: "openInterest",
    header: "Open interest",
    sort: (c) => c.openInterest,
    cell: (c) => (c.openInterest === null ? "—" : count.format(c.openInterest)),
  },
  { key: "spread", header: "Spread %", sort: (c) => c.spreadPercent, cell: (c) => c.spreadPercent.toFixed(1) },
];

type Sort = { key: string; direction: "ascending" | "descending" };

function sorted(candidates: readonly ScanCandidate[], sort: Sort | null): readonly ScanCandidate[] {
  const column = COLUMNS.find((c) => c.key === sort?.key);
  if (sort === null || column === undefined) {
    return candidates;
  }
  const sign = sort.direction === "ascending" ? 1 : -1;
  return [...candidates].sort((a, b) => {
    const x = column.sort(a);
    const y = column.sort(b);
    // A missing value is never read as zero: it goes after every real one, in either direction (FR-17).
    if (x === null || y === null) {
      return x === y ? 0 : x === null ? 1 : -1;
    }
    return sign * (typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y));
  });
}

export function CandidateTable({
  candidates,
  caption,
  ruleSetName,
  rules,
}: {
  candidates: readonly ScanCandidate[];
  caption: string;
  ruleSetName: string;
  rules: EntryRules;
}) {
  // The API lists the highest projected annualized return first; that order stands until a header is pressed.
  const [sort, setSort] = useState<Sort | null>(null);
  const context = { ruleSetName, rules };

  const press = (key: string) =>
    setSort((current) =>
      current?.key === key
        ? { key, direction: current.direction === "ascending" ? "descending" : "ascending" }
        : { key, direction: key === "ticker" || key === "expiry" ? "ascending" : "descending" },
    );

  return (
    <div className="table-wrap">
      <table className="candidates">
        <caption>{caption}</caption>
        <thead>
          <tr>
            {COLUMNS.map((column) => (
              <th key={column.key} scope="col" aria-sort={sort?.key === column.key ? sort.direction : undefined}>
                <button type="button" className="sort" onClick={() => press(column.key)}>
                  {column.header}
                </button>
              </th>
            ))}
            <th scope="col">90-day closes</th>
            <th scope="col">Liquidity</th>
          </tr>
        </thead>
        <tbody>
          {sorted(candidates, sort).map((c) => (
            <tr key={c.id}>
              {COLUMNS.map((column) =>
                column.key === "ticker" ? (
                  <th key={column.key} scope="row">
                    {column.cell(c, context)}
                  </th>
                ) : (
                  <td key={column.key}>{column.cell(c, context)}</td>
                ),
              )}
              <td>
                <Sparkline values={c.closes.map((p) => p.close)} label={closesLabel(c)} />
              </td>
              <td>
                <div className="liquidity">
                  {LIQUIDITY.map((series) => (
                    <div key={series.tag} className="liquidity-line">
                      <span className="spark-tag" aria-hidden="true">
                        {series.tag}
                      </span>
                      <Sparkline
                        values={c.liquidity.map(series.value)}
                        label={liquidityLabel(c, series)}
                        height={LIQUIDITY_HEIGHT}
                      />
                    </div>
                  ))}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function closesLabel(c: ScanCandidate): string {
  const first = c.closes[0];
  const last = c.closes.at(-1);
  return first === undefined || last === undefined
    ? `${c.underlying}: no daily closes`
    : `${c.underlying}: ${c.closes.length} daily closes, ${price(first.close)} on ${first.date} to ${price(last.close)} on ${last.date}`;
}

type LiquidityPoint = ScanCandidate["liquidity"][number];

interface LiquiditySeries {
  tag: string;
  name: string;
  value: (p: LiquidityPoint) => number | null;
  format: (value: number) => string;
}

// FR-7: the put's liquidity is three lines, its option volume, open interest and spread %, one above the other.
const LIQUIDITY: readonly LiquiditySeries[] = [
  { tag: "Vol", name: "daily volume", value: (p) => p.volume, format: (v) => `${count.format(v)} contracts` },
  { tag: "OI", name: "open interest", value: (p) => p.openInterest, format: (v) => `${count.format(v)} contracts` },
  { tag: "Spr", name: "spread", value: (p) => p.spreadPercent, format: (v) => `${v.toFixed(1)}% of mid` },
];

const LIQUIDITY_HEIGHT = 12;

function liquidityLabel(c: ScanCandidate, series: LiquiditySeries): string {
  const known = c.liquidity.map(series.value).filter((v): v is number => v !== null);
  const last = known.at(-1);
  return last === undefined
    ? `${c.underlying} put: no ${series.name}`
    : `${c.underlying} put: ${series.name} over ${known.length} days, last ${series.format(last)}`;
}
