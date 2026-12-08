import { Fragment, useCallback, useState } from "react";

import type { Cycle, CycleLeg } from "../api/positions.ts";
import { dollars, marketDate, percent, signedDollars } from "../format.ts";
import { LEG_LABELS, legName } from "./legs.ts";
import { LegsTable } from "./LegsTable.tsx";
import { VoidForm } from "./VoidForm.tsx";

// Closed cycles with their realized return. The return's title names the capital and days it was computed
// on (FR-19). A closed cycle, or a leg of one, recorded by mistake is voided from here as from an open cycle's card
// (FR-8): voiding the closing leg reopens the cycle, and a void cycle moves to the void list.

const HOW: Partial<Record<Cycle["legs"][number]["kind"], string>> = {
  expire: "option expired",
  calledAway: "called away",
  sharesSold: "shares sold",
  buyToClose: "bought to close",
};

const COLUMNS = 8;

type Voiding = { cycleId: number; leg: CycleLeg | null } | null;

function cycleName(cycle: Cycle): string {
  return `the ${cycle.underlying} cycle of ${marketDate(cycle.openedAt)}`;
}

export function ClosedCycles({ cycles }: { cycles: readonly Cycle[] }) {
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set());
  const [voiding, setVoiding] = useState<Voiding>(null);
  const stopVoiding = useCallback(() => setVoiding(null), []);
  const toggle = (id: number) =>
    setShown((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  return (
    <section className="panel" aria-labelledby="closed-heading">
      <h2 id="closed-heading">Closed cycles · {cycles.length}</h2>
      {cycles.length === 0 ? (
        <p>No closed cycles yet.</p>
      ) : (
        <table className="closed">
          <thead>
            <tr>
              <th scope="col">Ticker</th>
              <th scope="col">Opened</th>
              <th scope="col">Closed</th>
              <th scope="col">How</th>
              <th scope="col">Realized</th>
              <th scope="col">Return</th>
              <th scope="col">Annualized</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {cycles.map((cycle) => {
              const realized = cycle.realized;
              const basis =
                realized === null
                  ? undefined
                  : `On ${dollars(realized.capital)} of capital over ${realized.daysHeld} days, from ${cycle.legs.filter((leg) => leg.voidedAt === null).length} legs`;
              const name = cycleName(cycle);
              const legsId = `closed-legs-${cycle.id}`;
              const open = shown.has(cycle.id);
              const voidingHere = voiding?.cycleId === cycle.id ? voiding : null;
              return (
                <Fragment key={cycle.id}>
                  <tr>
                    <th scope="row">{cycle.underlying}</th>
                    <td>{marketDate(cycle.openedAt)}</td>
                    <td>{cycle.closedAt === null ? "—" : marketDate(cycle.closedAt)}</td>
                    <td>{realized === null ? "—" : (HOW[realized.closedBy] ?? LEG_LABELS[realized.closedBy])}</td>
                    <td>{realized === null ? "—" : signedDollars(realized.profit)}</td>
                    <td title={basis}>{realized === null ? "—" : percent(realized.return)}</td>
                    <td title={basis}>{realized === null ? "—" : percent(realized.annualizedReturn)}</td>
                    <td>
                      <button
                        type="button"
                        aria-label={`Legs of ${name}`}
                        aria-expanded={open}
                        aria-controls={open ? legsId : undefined}
                        onClick={() => toggle(cycle.id)}
                      >
                        Legs
                      </button>{" "}
                      <button
                        type="button"
                        aria-label={`Void ${name}`}
                        onClick={() => setVoiding({ cycleId: cycle.id, leg: null })}
                      >
                        Void
                      </button>
                    </td>
                  </tr>
                  {(open || voidingHere !== null) && (
                    <tr className="closed-detail">
                      <td colSpan={COLUMNS}>
                        {open && (
                          <div id={legsId}>
                            <LegsTable
                              cycle={cycle}
                              caption={`Legs of ${name}`}
                              onVoidLeg={(leg) => setVoiding({ cycleId: cycle.id, leg })}
                            />
                          </div>
                        )}
                        {voidingHere !== null &&
                          (voidingHere.leg === null ? (
                            <VoidForm
                              key="cycle"
                              label={`Void ${name}`}
                              intent="void-cycle"
                              cycleId={cycle.id}
                              onDone={stopVoiding}
                            />
                          ) : (
                            <VoidForm
                              key={`leg-${voidingHere.leg.id}`}
                              label={`Void ${legName(voidingHere.leg)}`}
                              intent="void-leg"
                              cycleId={cycle.id}
                              legId={voidingHere.leg.id}
                              onDone={stopVoiding}
                            />
                          ))}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
