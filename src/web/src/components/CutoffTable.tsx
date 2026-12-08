import type { Cycle, CycleCutoff, CutoffKind } from "../api/positions.ts";
import { marketDate, marketDateTime, price } from "../format.ts";

// The four cutoffs of a cycle's open option: where each fires, its value now, and whether it was hit (FR-9).
// A hit cutoff names the rule that fired and when; nothing here says what to do about it.

const ORDER: readonly CutoffKind[] = ["profitTake", "rollAtDaysToExpiry", "strikeTested", "stopLoss"];

/** The rule's name as the user set it in the cycle's rule set, e.g. "Profit-take at 50% of max profit". */
function ruleName(kind: CutoffKind, rules: Cycle["ruleSet"]["rules"]["cutoffs"]): string {
  switch (kind) {
    case "profitTake":
      return `Profit-take at ${rules.profitTakePercent}% of max profit`;
    case "rollAtDaysToExpiry":
      return `Roll at ${rules.rollAtDaysToExpiry} DTE`;
    case "strikeTested":
      return "Roll when the strike is tested";
    case "stopLoss":
      return `Stop at ${rules.stopLossMultiple} × premium collected`;
  }
}

function firesAt(cutoff: CycleCutoff, right: "put" | "call"): string {
  if (!cutoff.enabled) {
    return "off";
  }
  switch (cutoff.kind) {
    case "profitTake":
      return `buy-back ≤ ${price(cutoff.level)}`;
    case "rollAtDaysToExpiry":
      return cutoff.firesOn ? marketDate(cutoff.firesOn) : `${cutoff.level ?? "—"} DTE`;
    case "strikeTested":
      return `price ${right === "put" ? "≤" : "≥"} ${price(cutoff.level)}`;
    case "stopLoss":
      return `buy-back ≥ ${price(cutoff.level)}`;
  }
}

function now(cutoff: CycleCutoff): string {
  if (cutoff.current === null) {
    return "no price";
  }
  return cutoff.kind === "rollAtDaysToExpiry" ? `${cutoff.current} DTE` : price(cutoff.current);
}

/**
 * The time of the price that decided a hit: the option's buy-back price for the profit-take and the stop, the
 * underlying's for strike tested; null for the roll, which fires on a date.
 */
function hitAsOf(cutoff: CycleCutoff, cycle: Cycle): string | null {
  switch (cutoff.kind) {
    case "profitTake":
    case "stopLoss":
      return cycle.prices.optionBuyBack?.asOf ?? null;
    case "strikeTested":
      return cycle.prices.underlying?.asOf ?? null;
    default:
      return null;
  }
}

/** The cycle's cutoffs as a table beside its price strip; null when no option is open. */
export function CutoffTable({ cycle }: { cycle: Cycle }) {
  const option = cycle.openOption;
  if (option === null) {
    return null;
  }

  const rules = cycle.ruleSet.rules.cutoffs;
  const cutoffs = [...cycle.cutoffs].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const contract = `${option.contracts} × ${option.expiry} ${price(option.strike)} ${option.right === "put" ? "P" : "C"}`;

  return (
    <table className="cutoffs">
      <caption>
        Cutoffs on the open {option.right === "put" ? "put" : "covered call"} ({contract}, sold at{" "}
        {price(option.premiumPerShare)})
      </caption>
      <thead>
        <tr>
          <th scope="col">Cutoff</th>
          <th scope="col">Fires at</th>
          <th scope="col">Now</th>
          <th scope="col">State</th>
        </tr>
      </thead>
      <tbody>
        {cutoffs.map((cutoff) => {
          const name = ruleName(cutoff.kind, rules);
          const at = hitAsOf(cutoff, cycle);
          return (
            <tr key={cutoff.kind} className={cutoff.hit ? "hit" : undefined}>
              <th scope="row">{name}</th>
              <td>{firesAt(cutoff, option.right)}</td>
              <td>{cutoff.enabled ? now(cutoff) : "—"}</td>
              <td>
                {!cutoff.enabled ? (
                  "off"
                ) : cutoff.hit === true ? (
                  <strong>
                    <span className="badge badge--solid">HIT</span>{" "}
                    <span>
                      Hit: {name}
                      {at !== null ? `, as of ${marketDateTime(at)}` : ""}
                    </span>
                  </strong>
                ) : cutoff.hit === false ? (
                  "not hit"
                ) : (
                  "unknown: no price"
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
