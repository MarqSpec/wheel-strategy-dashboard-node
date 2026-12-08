import type { Cycle } from "../api/positions.ts";
import { marketDate } from "../format.ts";
import { RestoreButton } from "./VoidForm.tsx";

// Cycles the user marked void (FR-8): kept on record with their legs, counted nowhere, and restorable.

export function VoidCycles({ cycles }: { cycles: readonly Cycle[] }) {
  if (cycles.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="void-heading">
      <h2 id="void-heading">Void cycles · {cycles.length}</h2>
      <p className="note">Marked void by you. They keep their legs and count in no figure until restored.</p>
      <table className="void-cycles">
        <thead>
          <tr>
            <th scope="col">Ticker</th>
            <th scope="col">Opened</th>
            <th scope="col">Voided</th>
            <th scope="col">Reason</th>
            <th scope="col">Legs</th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {cycles.map((cycle) => (
            <tr key={cycle.id}>
              <th scope="row">{cycle.underlying}</th>
              <td>{marketDate(cycle.openedAt)}</td>
              <td>{cycle.voidedAt === null ? "—" : marketDate(cycle.voidedAt)}</td>
              <td>{cycle.voidReason ?? "—"}</td>
              <td>{cycle.legs.length}</td>
              <td>
                <RestoreButton
                  label={`Restore the ${cycle.underlying} cycle of ${marketDate(cycle.openedAt)}`}
                  intent="restore-cycle"
                  cycleId={cycle.id}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
