// How the dashboard writes numbers, dates and times. Times are shown in US Eastern, the market's clock.

const MARKET_ZONE = "America/New_York";

const usd = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 1234.5 → "1,234.50"; null → "—". */
export function price(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : usd.format(value);
}

/** Dollars with a sign: 189.35 → "+$189.35", −11000 → "−$11,000.00". */
export function signedDollars(value: number): string {
  const sign = value < 0 ? "−" : "+";
  return `${sign}$${usd.format(Math.abs(value))}`;
}

/** Dollars without a plus sign: 468.7 → "$468.70". */
export function dollars(value: number): string {
  return `${value < 0 ? "−" : ""}$${usd.format(Math.abs(value))}`;
}

/** A fraction as a percent: 0.295 → "29.5%"; null → "—". */
export function percent(fraction: number | null): string {
  return fraction === null ? "—" : `${(fraction * 100).toFixed(1)}%`;
}

/** A fraction as a percent with its sign: 0.012 → "+1.2%", −0.004 → "−0.4%"; null → "—". */
export function signedPercent(fraction: number | null): string {
  if (fraction === null) {
    return "—";
  }
  const text = (Math.abs(fraction) * 100).toFixed(1);
  return text === "0.0" ? "0.0%" : `${fraction < 0 ? "−" : "+"}${text}%`;
}

const dateParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: MARKET_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timeParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: MARKET_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** An instant's market date: "2026-10-20". A bare date ("2026-10-20") is returned as it is. */
export function marketDate(isoOrDate: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(isoOrDate) ? isoOrDate : dateParts.format(new Date(isoOrDate));
}

/** An instant's market time: "10:15 ET". */
export function marketTime(iso: string): string {
  return `${timeParts.format(new Date(iso))} ET`;
}

/** An instant as "2026-10-20 10:15 ET". */
export function marketDateTime(iso: string): string {
  return `${marketDate(iso)} ${marketTime(iso)}`;
}

/**
 * A wall-clock time in US Eastern, as a datetime-local input gives it ("2026-12-08T10:12"), as an ISO instant with
 * its offset; null when the text is not such a time.
 */
export function easternToIso(local: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) {
    return null;
  }
  for (const offset of ["-05:00", "-04:00"]) {
    const candidate = `${local}:00${offset}`;
    const instant = new Date(candidate);
    if (!Number.isNaN(instant.getTime()) && isoToEastern(candidate) === local) {
      return candidate;
    }
  }
  return null;
}

/** An instant as the value a datetime-local input takes, in US Eastern: "2026-12-08T10:12". */
export function isoToEastern(iso: string): string {
  return `${marketDate(iso)}T${timeParts.format(new Date(iso))}`;
}
