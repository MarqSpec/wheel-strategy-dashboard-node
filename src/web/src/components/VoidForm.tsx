import { useEffect, useId } from "react";
import { useFetcher } from "react-router";

import { MAX_VOID_REASON } from "../api/positions.ts";
import type { LegFormResult } from "./legs.ts";

// Marks a mistaken leg or cycle void (FR-8). Nothing is deleted: the record stays listed, flagged, and can be
// restored. The reason is optional; the API names any refusal, such as a later leg that needs this one.

interface Props {
  /** What the form voids, as its heading and button read: "Void Sell cash-secured put of Oct 20". */
  label: string;
  intent: "void-leg" | "void-cycle";
  cycleId: number;
  legId?: number;
  onDone: () => void;
}

export function VoidForm({ label, intent, cycleId, legId, onDone }: Props) {
  const fetcher = useFetcher<LegFormResult>();
  const id = useId();
  const result = fetcher.state === "idle" ? fetcher.data : undefined;
  useEffect(() => {
    if (result?.ok) {
      onDone();
    }
  }, [result, onDone]);

  const messages = result?.ok === false ? Object.values(result.fieldErrors ?? {}).flat() : [];
  const error = messages.length > 0 ? messages.join(" ") : result?.ok === false ? result.message : undefined;

  return (
    <fetcher.Form method="post" className="void-form" aria-label={label}>
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="cycleId" value={cycleId} />
      {legId !== undefined && <input type="hidden" name="legId" value={legId} />}
      <p className="note">It stays on record, marked void, and leaves the cycle&apos;s numbers. You can restore it.</p>
      <p className="field">
        <label htmlFor={`${id}-reason`}>Reason (optional)</label>
        <input
          id={`${id}-reason`}
          name="reason"
          maxLength={MAX_VOID_REASON}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
        />
      </p>
      {error && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {error}
        </p>
      )}
      <p>
        <button type="submit" disabled={fetcher.state !== "idle"}>
          {label}
        </button>{" "}
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </p>
    </fetcher.Form>
  );
}

/** Counts a void leg or cycle again; a refusal is shown beside the button. */
export function RestoreButton({
  label,
  intent,
  cycleId,
  legId,
}: {
  label: string;
  intent: "restore-leg" | "restore-cycle";
  cycleId: number;
  legId?: number;
}) {
  const fetcher = useFetcher<LegFormResult>();
  const result = fetcher.state === "idle" ? fetcher.data : undefined;
  const messages = result?.ok === false ? Object.values(result.fieldErrors ?? {}).flat() : [];
  const error = messages.length > 0 ? messages.join(" ") : result?.ok === false ? result.message : undefined;
  return (
    <fetcher.Form method="post" className="inline-form">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="cycleId" value={cycleId} />
      {legId !== undefined && <input type="hidden" name="legId" value={legId} />}
      <button type="submit" aria-label={label} disabled={fetcher.state !== "idle"}>
        Restore
      </button>
      {error && (
        <span className="field-error" role="alert">
          {" "}
          {error}
        </span>
      )}
    </fetcher.Form>
  );
}
