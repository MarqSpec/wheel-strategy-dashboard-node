import { ENTRY_RULES, ScanFilter, type EntryRules } from "../api/scanner.ts";

// The Scanner form's ScanFilter document (FR-6, D-7): built from the form's fields, kept in this browser so a reload
// restores the last one used, and read back into the form. The document holds no secret: the API key is never
// stored (D-15).

/** The PRD's default entry rules (FR-3), shown when the rule sets cannot be read. */
export const DEFAULT_ENTRY: EntryRules = {
  minDaysToExpiry: 30,
  maxDaysToExpiry: 45,
  minDelta: 0.2,
  maxDelta: 0.3,
  minOpenInterest: 100,
  maxSpreadPercent: 10,
};

const STORAGE_KEY = "wheel-strategy-dashboard.scanner.filter.v1";

/** The form field each filter value is read from: the API's own field names, so its errors land on the field. */
export const FIELD = {
  cash: "cash",
  minSharePrice: "minSharePrice",
  maxSharePrice: "maxSharePrice",
  ruleSetId: "ruleSetId",
  entry: (rule: (typeof ENTRY_RULES)[number]) => `entry.${rule}`,
} as const;

export type FilterResult =
  { filter: ScanFilter; errors?: undefined } | { filter?: undefined; errors: Record<string, string[]> };

function read(form: FormData, name: string): number | null | "invalid" {
  const value = form.get(name);
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : "invalid";
}

/**
 * The document the form describes; a blank field is left out, so the rule set's own rule applies. Only what the
 * browser can tell is checked here (a number that is not one); the API checks the rest against the schema.
 */
export function filterFromForm(form: FormData): FilterResult {
  const errors: Record<string, string[]> = {};
  const take = (name: string): number | undefined => {
    const value = read(form, name);
    if (value === "invalid") {
      errors[name] = ["Enter a number."];
      return undefined;
    }
    return value ?? undefined;
  };

  const cash = take(FIELD.cash);
  if (cash === undefined && errors[FIELD.cash] === undefined) {
    errors[FIELD.cash] = ["Enter the cash available to secure a put."];
  }

  const entry: Record<string, number> = {};
  for (const rule of ENTRY_RULES) {
    const value = take(FIELD.entry(rule));
    if (value !== undefined) {
      entry[rule] = value;
    }
  }

  const filter: ScanFilter = {
    version: 1,
    cash: cash ?? 0,
    minSharePrice: take(FIELD.minSharePrice),
    maxSharePrice: take(FIELD.maxSharePrice),
    ruleSetId: take(FIELD.ruleSetId),
    entry: Object.keys(entry).length > 0 ? entry : undefined,
  };
  return Object.keys(errors).length > 0 ? { errors } : { filter: withoutEmpty(filter) };
}

// Leaves out the fields with no value, as the API writes the document back.
function withoutEmpty(filter: ScanFilter): ScanFilter {
  return Object.fromEntries(
    Object.entries(filter).filter(([, value]) => value !== undefined && value !== null),
  ) as ScanFilter;
}

/** Keeps the document the last scan was started with; storage that is unavailable is skipped. */
export function saveFilter(filter: ScanFilter): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // Private windows and blocked storage: the form falls back to the newest run's filter.
  }
}

/** The document the last scan in this browser was started with, or null when there is none or it no longer parses. */
export function savedFilter(): ScanFilter | null {
  try {
    const text = localStorage.getItem(STORAGE_KEY);
    if (text === null) {
      return null;
    }
    const parsed = ScanFilter.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The text a field shows for a value; blank when there is none. */
export function fieldText(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}
