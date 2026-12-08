import { useCallback, useState } from "react";
import { useLoaderData } from "react-router";

import type { Cycle, CycleLeg } from "../api/positions.ts";
import { ApiKeyForm } from "../components/ApiKeyForm.tsx";
import { ClosedCycles } from "../components/ClosedCycles.tsx";
import { CycleCard } from "../components/CycleCard.tsx";
import { LegForm } from "../components/LegForm.tsx";
import { VoidCycles } from "../components/VoidCycles.tsx";
import { marketTime } from "../format.ts";
import { useShellFreshness } from "../useShellFreshness.tsx";
import "./Positions.css";
import type { LoaderData } from "./positionsData.ts";

// The Positions tab (UC-2): the open cycles with their figures, price strip and cutoffs, the form that records a
// leg, the closed cycles with their realized return, and the cycles marked void.

/** Shown while the tab's first load runs. */
export function PositionsLoading() {
  return <p>Loading positions…</p>;
}

type FormState = { mode: "closed" } | { mode: "record" } | { mode: "edit"; cycle: Cycle; leg: CycleLeg };

export function Positions() {
  const data = useLoaderData<LoaderData>();
  const [form, setForm] = useState<FormState>({ mode: "closed" });
  const closeForm = useCallback(() => setForm({ mode: "closed" }), []);
  const editLegOf = useCallback((cycle: Cycle, leg: CycleLeg) => setForm({ mode: "edit", cycle, leg }), []);

  const openCycles = data.kind === "cycles" ? data.open : [];
  const freshest = openCycles
    .map((cycle) => cycle.prices.underlying)
    .filter((quote) => quote !== null)
    .reduce<(typeof openCycles)[number]["prices"]["underlying"]>(
      (newest, quote) => (newest === null || Date.parse(quote.asOf) > Date.parse(newest.asOf) ? quote : newest),
      null,
    );
  const freshness = useShellFreshness(
    freshest === null ? [] : [freshest.freshness],
    freshest === null ? null : `prices as of ${marketTime(freshest.asOf)}`,
  );

  if (data.kind === "needs-key") {
    return (
      <main className="positions">
        <h1 className="page-title">Positions</h1>
        <ApiKeyForm message={data.message} />
      </main>
    );
  }

  return (
    <main className="positions">
      <h1 className="page-title">Positions</h1>
      {freshness}

      <section aria-labelledby="open-heading">
        <h2 id="open-heading">Open cycles · {data.open.length}</h2>
        <p className="note">Each cycle is the legs you recorded by hand, with its levels from its rule set.</p>
        {data.open.length === 0 && data.closed.length === 0 && data.voided.length === 0 && (
          <div className="empty">
            <p>
              <strong>No cycles recorded yet</strong>
            </p>
            <p>A cycle opens with the first cash-secured put you record.</p>
          </div>
        )}
        {data.open.map((cycle) => (
          <CycleCard key={cycle.id} cycle={cycle} onEditLeg={editLegOf} />
        ))}
        {data.moreOpen && <p className="note">Showing the newest 50 open cycles.</p>}
      </section>

      <div className="split">
        <section className="panel" aria-label="Record">
          {form.mode === "closed" ? (
            <>
              <h2>Record a leg</h2>
              <button type="button" onClick={() => setForm({ mode: "record" })}>
                Record a leg
              </button>
            </>
          ) : (
            <LegForm
              key={form.mode === "edit" ? `edit-${form.leg.id}` : "record"}
              openCycles={data.open}
              editing={form.mode === "edit" ? { cycle: form.cycle, leg: form.leg } : undefined}
              onDone={closeForm}
            />
          )}
        </section>

        <ClosedCycles cycles={data.closed} />
      </div>
      {data.moreClosed && <p className="note">Showing the newest 50 closed cycles.</p>}

      <VoidCycles cycles={data.voided} />
      {data.moreVoided && <p className="note">Showing the newest 50 void cycles.</p>}
    </main>
  );
}
