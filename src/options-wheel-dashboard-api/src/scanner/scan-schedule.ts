import { DateOnly } from "../market-data/date-only.js";

// reference: REQUIREMENTS.md FR-4 (D-5);

const minute = 60_000;
const openMs = (9 * 60 + 30) * minute;
const closeMs = 16 * 60 * minute;

const newYorkClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** An instant read on the New York clock: its date and the milliseconds since that day's midnight. */
export interface NewYorkTime {
  readonly date: DateOnly;
  readonly timeOfDayMs: number;
}

/** `instant` on the New York clock, as `MarketDate.ToNewYork` reads it. */
export function toNewYork(instant: Date): NewYorkTime {
  const parts = newYorkClock.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
  const date = DateOnly.of(part("year"), part("month"), part("day"));
  const timeOfDayMs =
    ((part("hour") * 60 + part("minute")) * 60 + part("second")) * 1000 + (((instant.getTime() % 1000) + 1000) % 1000);
  return { date, timeOfDayMs };
}

/** The instant `timeOfDayMs` reads on the New York clock on `date`, as `MarketDate.AtNewYork` computes it. */
export function atNewYork(date: DateOnly, timeOfDayMs: number): Date {
  const local = Date.UTC(date.year, date.month - 1, date.day) + timeOfDayMs;
  // The zone's offset at that wall time: read the clock at the guess and correct once for a change in between.
  let instant = local - offsetAt(local);
  instant = local - offsetAt(instant);
  return new Date(instant);
}

/** The New York clock's offset from UTC, in milliseconds, at `instant`. */
function offsetAt(instant: number): number {
  const read = toNewYork(new Date(instant));
  const wall = Date.UTC(read.date.year, read.date.month - 1, read.date.day) + read.timeOfDayMs;
  return wall - instant;
}

function isTradingDay(day: DateOnly): boolean {
  return day.dayOfWeek !== 0 && day.dayOfWeek !== 6;
}

/**
 * When the scheduled scan runs, as the .NET version's `ScanSchedule`: weekdays from the 09:30 open to the 16:00
 * close, New York time, on slots counted from the open. Exchange holidays are not known here, so a holiday is
 * scanned like any weekday.
 */
export const ScanSchedule = {
  /** Whether `instant` falls in a session, the open and the close included. */
  isOpen(instant: Date): boolean {
    const local = toNewYork(instant);
    return isTradingDay(local.date) && local.timeOfDayMs >= openMs && local.timeOfDayMs <= closeMs;
  },

  /** The first slot at or after `instant`. */
  next(instant: Date, intervalMs: number): Date {
    if (!(intervalMs > 0)) {
      throw new RangeError("The interval must be positive. (Parameter 'interval')");
    }
    let day = toNewYork(instant).date;
    for (let tries = 0; tries < 8; tries += 1, day = day.addDays(1)) {
      if (!isTradingDay(day)) {
        continue;
      }
      const opens = atNewYork(day, openMs).getTime();
      if (instant.getTime() <= opens) {
        return new Date(opens);
      }
      const slots = Math.ceil((instant.getTime() - opens) / intervalMs);
      const slot = opens + slots * intervalMs;
      if (slot <= atNewYork(day, closeMs).getTime()) {
        return new Date(slot);
      }
    }
    throw new Error("No session falls within a week.");
  },
} as const;
