import { z } from "zod";

// reference: REQUIREMENTS.md FR-12, NFR-3;

/** The `History` settings the wheel binds (`History__FollowingDays` and so on). */
export interface HistorySettings {
  /**
   * Trading days after a cutoff fired over which the underlying's change is measured. 1 to 10, default 10: a put's
   * path runs 16 calendar days past expiry, about 10 trading days.
   */
  readonly followingDays: number;
  /** Whether the job that reads each expired put's path runs; on by default. */
  readonly readEnabled: boolean;
  /** Minutes between the job's passes. 5 to 1440, default 60. */
  readonly readIntervalMinutes: number;
  /** The most puts one pass reads, so a long backlog never meets the rate limit in one go. 1 to 1000, default 100. */
  readonly readBatch: number;
}

const blank = (value: unknown): unknown => (typeof value === "string" && value.trim().length === 0 ? undefined : value);

// The way .NET binds an `int`: an optional sign and digits, white space around them allowed.
const integer = (min: number, max: number, fallback: number) =>
  z.preprocess(
    blank,
    z
      .string()
      .trim()
      .regex(/^[+-]?\d+$/, "must be an integer")
      .transform(Number)
      .pipe(z.number().int().min(min).max(max))
      .optional()
      .default(fallback),
  );

// The way .NET binds a `bool`: `true` or `false` in any case.
const boolean = (fallback: boolean) =>
  z.preprocess(
    blank,
    z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.enum(["true", "false"]))
      .transform((value) => value === "true")
      .optional()
      .default(fallback),
  );

const historySchema = z.object({
  History__FollowingDays: integer(1, 10, 10),
  History__ReadEnabled: boolean(true),
  History__ReadIntervalMinutes: integer(5, 1440, 60),
  History__ReadBatch: integer(1, 1000, 100),
});

/** Reads the `History` settings. A blank value keeps the default; a value out of range stops the start. */
export function readHistorySettings(env: NodeJS.ProcessEnv = process.env): HistorySettings {
  const parsed = historySchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ");
    throw new Error(`The History settings are out of range: ${names}. The API does not start.`);
  }
  return {
    followingDays: parsed.data.History__FollowingDays,
    readEnabled: parsed.data.History__ReadEnabled,
    readIntervalMinutes: parsed.data.History__ReadIntervalMinutes,
    readBatch: parsed.data.History__ReadBatch,
  };
}
