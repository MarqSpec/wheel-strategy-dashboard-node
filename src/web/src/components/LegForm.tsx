import { useEffect, useId, useState, type ReactNode } from "react";
import { useFetcher } from "react-router";

import { LEG_KINDS, type Cycle, type CycleLeg, type LegKind } from "../api/positions.ts";
import { LEG_LABELS, fieldsFor, type LegFormResult } from "./legs.ts";
import { isoToEastern } from "../format.ts";

// Records a leg the user already traded at their broker, or corrects one (FR-8). Nothing is sent to a broker: the
// form only saves the record (D-8). The API checks the leg against the cycle; its errors are shown on the field
// they name.

const FIELD_NAMES = [
  "kind",
  "cycleId",
  "underlying",
  "strike",
  "expiry",
  "contracts",
  "premiumPerShare",
  "buyBackPerShare",
  "salePricePerShare",
  "fees",
  "filledAt",
] as const;

interface A11y {
  id: string;
  "aria-invalid": true | undefined;
  "aria-describedby": string | undefined;
}

interface Props {
  openCycles: readonly Cycle[];
  /** The leg to correct; absent to record a new one. */
  editing?: { cycle: Cycle; leg: CycleLeg };
  onDone: () => void;
}

export function LegForm({ openCycles, editing, onDone }: Props) {
  const fetcher = useFetcher<LegFormResult>();
  const id = useId();
  const [kind, setKind] = useState<LegKind>(editing?.leg.kind ?? "sellCashSecuredPut");
  const [cycleId, setCycleId] = useState<string>(
    editing ? String(editing.cycle.id) : kind === "sellCashSecuredPut" ? "new" : String(openCycles[0]?.id ?? "new"),
  );

  const result = fetcher.state === "idle" ? fetcher.data : undefined;
  useEffect(() => {
    if (result?.ok) {
      onDone();
    }
  }, [result, onDone]);

  const errors = result?.ok === false ? (result.fieldErrors ?? {}) : {};
  const otherErrors = Object.entries(errors)
    .filter(([field]) => !(FIELD_NAMES as readonly string[]).includes(field))
    .flatMap(([, messages]) => messages);
  const shown = fieldsFor(kind);
  const leg = editing?.leg;

  function field(name: (typeof FIELD_NAMES)[number], label: string, control: (a11y: A11y) => ReactNode) {
    const messages = errors[name];
    const errorId = `${id}-${name}-error`;
    return (
      <p className="field">
        <label htmlFor={`${id}-${name}`}>{label}</label>
        {control({
          id: `${id}-${name}`,
          "aria-invalid": messages ? true : undefined,
          "aria-describedby": messages ? errorId : undefined,
        })}
        {messages && (
          <span id={errorId} className="field-error">
            {messages.join(" ")}
          </span>
        )}
      </p>
    );
  }

  return (
    <fetcher.Form method="post" className="leg-form" aria-label={editing ? "Correct a leg" : "Record a leg"}>
      <h3>{editing ? "Correct a leg" : "Record a leg"}</h3>
      <p className="note">
        Records a trade you already made at your broker. Nothing is sent to your broker: this only saves your record.
      </p>
      <input type="hidden" name="intent" value={editing ? "edit-leg" : "record-leg"} />
      {editing && <input type="hidden" name="legId" value={editing.leg.id} />}

      {field("kind", "Leg", (a) => (
        <select {...a} name="kind" value={kind} onChange={(e) => setKind(e.currentTarget.value as LegKind)}>
          {LEG_KINDS.map((k) => (
            <option key={k} value={k}>
              {LEG_LABELS[k]}
            </option>
          ))}
        </select>
      ))}

      {editing ? (
        <input type="hidden" name="cycleId" value={editing.cycle.id} />
      ) : (
        field("cycleId", "Cycle", (a) => (
          <select {...a} name="cycleId" value={cycleId} onChange={(e) => setCycleId(e.currentTarget.value)}>
            <option value="new">New cycle</option>
            {openCycles.map((c) => (
              <option key={c.id} value={c.id}>
                {c.underlying} (opened {c.openedAt.slice(0, 10)})
              </option>
            ))}
          </select>
        ))
      )}

      {!editing &&
        cycleId === "new" &&
        field("underlying", "Underlying", (a) => <input {...a} name="underlying" autoComplete="off" />)}
      {shown.strike &&
        field("strike", "Strike", (a) => (
          <input {...a} name="strike" type="number" step="0.01" defaultValue={leg?.strike} />
        ))}
      {shown.expiry &&
        field("expiry", "Expiry", (a) => <input {...a} name="expiry" type="date" defaultValue={leg?.expiry} />)}
      {shown.contracts &&
        field("contracts", "Contracts", (a) => (
          <input {...a} name="contracts" type="number" step="1" defaultValue={leg?.contracts ?? 1} />
        ))}
      {shown.premiumPerShare &&
        field("premiumPerShare", "Premium / share", (a) => (
          <input {...a} name="premiumPerShare" type="number" step="0.01" defaultValue={leg?.premiumPerShare} />
        ))}
      {shown.buyBackPerShare &&
        field("buyBackPerShare", "Buy-back / share", (a) => (
          <input {...a} name="buyBackPerShare" type="number" step="0.01" defaultValue={leg?.buyBackPerShare} />
        ))}
      {shown.salePricePerShare &&
        field("salePricePerShare", "Sale price / share", (a) => (
          <input
            {...a}
            name="salePricePerShare"
            type="number"
            step="0.01"
            defaultValue={leg?.kind === "sharesSold" ? leg.strike : undefined}
          />
        ))}
      {shown.fees &&
        field("fees", "Fees", (a) => (
          <input {...a} name="fees" type="number" step="0.01" defaultValue={leg?.fees ?? 0} />
        ))}
      {field("filledAt", "Fill time (ET)", (a) => (
        <input
          {...a}
          name="filledAt"
          type="datetime-local"
          defaultValue={leg ? isoToEastern(leg.filledAt) : undefined}
        />
      ))}

      {(otherErrors.length > 0 || (result?.ok === false && Object.keys(errors).length === 0)) && (
        <p role="alert" className="form-error">
          {otherErrors.length > 0 ? otherErrors.join(" ") : result?.message}
        </p>
      )}

      <p className="actions">
        <button type="submit" disabled={fetcher.state !== "idle"}>
          {editing ? "Save correction" : "Save leg"}
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </p>
    </fetcher.Form>
  );
}
