import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";

import { keySubmitHandoff, submitApiKey } from "../api/apiKey.ts";
import { ApiError } from "../api/client.ts";
import {
  editLeg,
  listCycles,
  openCycle,
  recordLeg,
  restoreCycle,
  restoreLeg,
  voidCycle,
  voidLeg,
  type Cycle,
  type LegKind,
  type LegRequest,
} from "../api/positions.ts";
import { fieldsFor, type LegFormResult } from "../components/legs.ts";
import { easternToIso } from "../format.ts";

// The Positions tab's loader and action: the open, closed and void cycles, and the leg, void, restore or key
// the forms send.

export type LoaderData =
  | { kind: "needs-key"; message?: string }
  | {
      kind: "cycles";
      open: Cycle[];
      closed: Cycle[];
      voided: Cycle[];
      moreOpen: boolean;
      moreClosed: boolean;
      moreVoided: boolean;
    };

// A key submitted on this tab marks the loader's next run, which checks it.
export const positionsKeySubmit = keySubmitHandoff();

export async function positionsLoader({ request }: LoaderFunctionArgs): Promise<LoaderData> {
  const submit = positionsKeySubmit.take();
  try {
    const [open, closed, voided] = await Promise.all([
      listCycles("open", undefined, request.signal, submit),
      listCycles("closed", undefined, request.signal),
      listCycles("void", undefined, request.signal),
    ]);
    return {
      kind: "cycles",
      open: open.items,
      closed: closed.items,
      voided: voided.items,
      moreOpen: open.nextCursor !== null,
      moreClosed: closed.nextCursor !== null,
      moreVoided: voided.nextCursor !== null,
    };
  } catch (error) {
    if (error instanceof ApiError && error.category === "Unauthorized") {
      return { kind: "needs-key", message: error.message };
    }
    throw error;
  }
}

function numberOrUndefined(value: FormDataEntryValue | null): number | undefined {
  return typeof value === "string" && value.trim() !== "" ? Number(value) : undefined;
}

function textOrUndefined(value: FormDataEntryValue | null): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The leg the form describes, with only the fields its kind takes; a blank field is left for the API to name. */
export function legFromForm(form: FormData): LegRequest {
  const kind = String(form.get("kind")) as LegKind;
  const shown = fieldsFor(kind);
  const filledAt = easternToIso(String(form.get("filledAt") ?? ""));
  return {
    kind,
    filledAt: filledAt ?? "",
    fees: shown.fees ? numberOrUndefined(form.get("fees")) : undefined,
    contracts: shown.contracts ? numberOrUndefined(form.get("contracts")) : undefined,
    strike: shown.strike ? numberOrUndefined(form.get("strike")) : undefined,
    expiry: shown.expiry ? textOrUndefined(form.get("expiry")) : undefined,
    premiumPerShare: shown.premiumPerShare ? numberOrUndefined(form.get("premiumPerShare")) : undefined,
    buyBackPerShare: shown.buyBackPerShare ? numberOrUndefined(form.get("buyBackPerShare")) : undefined,
    salePricePerShare: shown.salePricePerShare ? numberOrUndefined(form.get("salePricePerShare")) : undefined,
  };
}

/** The answer to a write the API may refuse: its message and the fields it names, or an error for the boundary. */
function refusal(error: unknown): LegFormResult {
  if (error instanceof ApiError && error.category !== "Transient" && error.category !== "Error") {
    return {
      ok: false,
      message: error.message,
      fieldErrors: error.category === "Validation" ? { ...error.fieldErrors } : {},
    };
  }
  throw error;
}

/** The void and restore forms: nothing is deleted, the record is marked (FR-8). */
async function voidOrRestore(intent: string, form: FormData): Promise<LegFormResult> {
  const cycleId = Number(form.get("cycleId"));
  const legId = Number(form.get("legId"));
  const reason = textOrUndefined(form.get("reason"));
  try {
    if (intent === "void-leg") {
      await voidLeg(cycleId, legId, reason);
    } else if (intent === "restore-leg") {
      await restoreLeg(cycleId, legId);
    } else if (intent === "void-cycle") {
      await voidCycle(cycleId, reason);
    } else {
      await restoreCycle(cycleId);
    }
    return { ok: true };
  } catch (error) {
    return refusal(error);
  }
}

const VOID_INTENTS = new Set(["void-leg", "restore-leg", "void-cycle", "restore-cycle"]);

export async function positionsAction({ request }: ActionFunctionArgs): Promise<LegFormResult | { ok: boolean }> {
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "api-key") {
    positionsKeySubmit.give(submitApiKey(textOrUndefined(form.get("apiKey")) ?? null));
    return { ok: true };
  }

  if (typeof intent === "string" && VOID_INTENTS.has(intent)) {
    return voidOrRestore(intent, form);
  }

  const leg = legFromForm(form);
  if (leg.filledAt === "") {
    return { ok: false, fieldErrors: { filledAt: ["Enter the fill time."] } };
  }

  const cycleId = String(form.get("cycleId") ?? "");
  try {
    if (intent === "edit-leg") {
      await editLeg(Number(cycleId), Number(form.get("legId")), leg);
    } else if (cycleId === "new") {
      await openCycle(textOrUndefined(form.get("underlying")) ?? "", leg);
    } else {
      await recordLeg(Number(cycleId), leg);
    }
    return { ok: true };
  } catch (error) {
    return refusal(error);
  }
}
