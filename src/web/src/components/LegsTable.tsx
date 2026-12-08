import type { Cycle, CycleLeg } from "../api/positions.ts";
import { marketDate, price, signedDollars } from "../format.ts";
import { LEG_LABELS, legName } from "./legs.ts";
import { RestoreButton } from "./VoidForm.tsx";

// A cycle's legs as recorded by hand (FR-8), for an open cycle's card and a closed cycle's row alike. A leg marked
// void stays in the table, flagged and struck through, with a restore; the others offer a void, and an edit where
// the caller takes one.

function contractText(leg: CycleLeg): string {
  switch (leg.kind) {
    case "assignment":
    case "calledAway":
    case "sharesSold":
      // A share sale reads back with its sale price as the strike and its shares as contracts of 100.
      return `${leg.contracts * 100} shares at ${price(leg.strike)}`;
    default:
      return `${leg.expiry} ${price(leg.strike)} ${leg.right === "put" ? "P" : "C"}`;
  }
}

function premiumText(leg: CycleLeg): string {
  switch (leg.kind) {
    case "sellCashSecuredPut":
    case "sellCoveredCall":
      return price(leg.premiumPerShare);
    case "roll":
      return `${price(leg.premiumPerShare)} (bought back at ${price(leg.buyBackPerShare)})`;
    case "buyToClose":
      return `bought back at ${price(leg.buyBackPerShare)}`;
    default:
      return "—";
  }
}

interface Props {
  cycle: Cycle;
  caption: string;
  onVoidLeg: (leg: CycleLeg) => void;
  onEditLeg?: (leg: CycleLeg) => void;
}

export function LegsTable({ cycle, caption, onVoidLeg, onEditLeg }: Props) {
  return (
    <table className="legs">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Filled</th>
          <th scope="col">Leg</th>
          <th scope="col">Contract</th>
          <th scope="col">Contracts</th>
          <th scope="col">Premium / share</th>
          <th scope="col">Fees</th>
          <th scope="col">Net</th>
          <th scope="col">
            <span className="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {cycle.legs.map((leg) =>
          leg.voidedAt === null ? (
            <tr key={leg.id}>
              <td>{marketDate(leg.filledAt)}</td>
              <td>{LEG_LABELS[leg.kind]}</td>
              <td>{contractText(leg)}</td>
              <td>{leg.contracts}</td>
              <td>{premiumText(leg)}</td>
              <td>{price(leg.fees)}</td>
              <td>{signedDollars(leg.net)}</td>
              <td>
                {onEditLeg && (
                  <>
                    <button type="button" aria-label={`Edit ${legName(leg)}`} onClick={() => onEditLeg(leg)}>
                      Edit
                    </button>{" "}
                  </>
                )}
                <button type="button" aria-label={`Void ${legName(leg)}`} onClick={() => onVoidLeg(leg)}>
                  Void
                </button>
              </td>
            </tr>
          ) : (
            <tr key={leg.id} className="void">
              <td>{marketDate(leg.filledAt)}</td>
              <td>
                <del>{LEG_LABELS[leg.kind]}</del> <strong>VOID</strong>
                {leg.voidReason !== null && (
                  <>
                    {" · "}
                    <span className="void-reason">{leg.voidReason}</span>
                  </>
                )}
              </td>
              <td>
                <del>{contractText(leg)}</del>
              </td>
              <td>
                <del>{leg.contracts}</del>
              </td>
              <td>
                <del>{premiumText(leg)}</del>
              </td>
              <td>
                <del>{price(leg.fees)}</del>
              </td>
              <td>
                <del>{signedDollars(leg.net)}</del>
              </td>
              <td>
                <RestoreButton
                  label={`Restore ${legName(leg)}`}
                  intent="restore-leg"
                  cycleId={cycle.id}
                  legId={leg.id}
                />
              </td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
}
