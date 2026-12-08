import { DateOnly } from "../market-data/date-only.js";

const newYorkDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The New York calendar date of an instant, matching `MarketDate.Of`. */
export function marketDate(instant: Date): DateOnly {
  if (!Number.isFinite(instant.getTime())) {
    throw new RangeError("The fill time is not a valid instant. (Parameter 'instant')");
  }
  const parts = newYorkDate.formatToParts(instant);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  return DateOnly.of(year, month, day);
}
