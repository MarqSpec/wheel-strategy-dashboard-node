/**
 * A calendar date. `dayNumber` counts days since 0001-01-01, the same origin as .NET `DateOnly`.
 * Weekday 0 is Sunday. The conversion is Howard Hinnant's proleptic Gregorian algorithm, so year 1
 * is a real date: `Date.UTC` maps years 0–99 onto 1900–1999 and cannot represent 0001-01-01.
 */
export class DateOnly {
  readonly dayNumber: number;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** 0 is Sunday, matching `Date#getUTCDay` and .NET `DayOfWeek`. */
  readonly dayOfWeek: number;

  private constructor(dayNumber: number, year: number, month: number, day: number, dayOfWeek: number) {
    this.dayNumber = dayNumber;
    this.year = year;
    this.month = month;
    this.day = day;
    this.dayOfWeek = dayOfWeek;
  }

  static of(year: number, month: number, day: number): DateOnly {
    const dayNumber = dayNumberFromCivil(year, month, day);
    const back = civilFromDayNumber(dayNumber);
    if (back.year !== year || back.month !== month || back.day !== day) {
      throw new Error(`Validation: ${String(year)}-${String(month)}-${String(day)} is not a calendar date.`);
    }
    return DateOnly.fromParts(dayNumber, year, month, day);
  }

  static parse(iso: string): DateOnly {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (match === null) {
      throw new Error("Validation: a date is YYYY-MM-DD.");
    }
    return DateOnly.of(Number(match[1]), Number(match[2]), Number(match[3]));
  }

  static fromDayNumber(dayNumber: number): DateOnly {
    const civil = civilFromDayNumber(dayNumber);
    return DateOnly.fromParts(dayNumber, civil.year, civil.month, civil.day);
  }

  addDays(days: number): DateOnly {
    return DateOnly.fromDayNumber(this.dayNumber + days);
  }

  toString(): string {
    const year = String(this.year).padStart(4, "0");
    const month = String(this.month).padStart(2, "0");
    const day = String(this.day).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  private static fromParts(dayNumber: number, year: number, month: number, day: number): DateOnly {
    // 0001-01-01 is Monday. dayNumber 0 → weekday 1.
    const dayOfWeek = (dayNumber + 1) % 7;
    return new DateOnly(dayNumber, year, month, day, dayOfWeek < 0 ? dayOfWeek + 7 : dayOfWeek);
  }
}

/** 1970-01-01 in the .NET `DateOnly` numbering. */
const UNIX_EPOCH_DAY_NUMBER = 719162;

function dayNumberFromCivil(year: number, month: number, day: number): number {
  return daysFromCivil(year, month, day) + UNIX_EPOCH_DAY_NUMBER;
}

function civilFromDayNumber(dayNumber: number): { year: number; month: number; day: number } {
  return civilFromDays(dayNumber - UNIX_EPOCH_DAY_NUMBER);
}

/** Days since 1970-01-01. */
function daysFromCivil(year: number, month: number, day: number): number {
  let shiftedYear = year;
  if (month <= 2) {
    shiftedYear -= 1;
  }
  const era = Math.trunc((shiftedYear >= 0 ? shiftedYear : shiftedYear - 399) / 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.trunc((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.trunc(yearOfEra / 4) - Math.trunc(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(unixDay: number): { year: number; month: number; day: number } {
  const z = unixDay + 719468;
  const era = Math.trunc((z >= 0 ? z : z - 146096) / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.trunc(
    (dayOfEra - Math.trunc(dayOfEra / 1460) + Math.trunc(dayOfEra / 36524) - Math.trunc(dayOfEra / 146096)) / 365,
  );
  let year = yearOfEra + era * 400;
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.trunc(yearOfEra / 4) - Math.trunc(yearOfEra / 100));
  const monthPart = Math.trunc((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.trunc((153 * monthPart + 2) / 5) + 1;
  const month = monthPart + (monthPart < 10 ? 3 : -9);
  if (month <= 2) {
    year += 1;
  }
  return { year, month, day };
}
