// reference: REQUIREMENTS.md NFR-4; ARCHITECTURE.md *Instants on the wire*

/**
 * How every instant the API writes reads: ISO 8601 in UTC with milliseconds and a `Z`, `2026-12-04T20:54:33.000Z`.
 * One format everywhere, so a client converts it to local time the same way wherever it came from. A calendar date
 * (a trading day, an option's expiry) is not an instant: it stays `YYYY-MM-DD` and does not pass through here.
 */
export const utcInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The instant as the API writes it. An invalid `Date` is a bug, not a value to write. */
export function utcInstant(at: Date): string {
  const text = Number.isNaN(at.getTime()) ? "" : at.toISOString();
  if (!utcInstantPattern.test(text)) {
    throw new RangeError("The instant cannot be written as ISO 8601 UTC between the years 0000 and 9999.");
  }
  return text;
}

/** `utcInstant`, or null for an instant that is not there. */
export function utcInstantOrNull(at: Date | null | undefined): string | null {
  return at === null || at === undefined ? null : utcInstant(at);
}
