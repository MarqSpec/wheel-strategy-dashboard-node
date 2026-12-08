import { z } from "zod";

// reference: REQUIREMENTS.md FR-4 (D-5), FR-5 (D-6), NFR-3;

/** The scan job's settings: the `Scanner` section the wheel binds (`Scanner__IntervalMinutes` and so on). */
export interface ScannerSettings {
  /** Whether the scheduled scan runs; on by default. A scan on demand runs either way. */
  readonly scheduleEnabled: boolean;
  /** Minutes between scheduled scans in market hours, counted from the 09:30 open (D-5). 5 to 60, default 15. */
  readonly intervalMinutes: number;
  /** How many times one ticker is tried again after the provider's rate limit. 0 to 5, default 2. */
  readonly rateLimitRetries: number;
  /** The first wait after a rate limit with no `Retry-After`, in seconds; each later one doubles. 0 to 60, default 5. */
  readonly rateLimitBackoffSeconds: number;
  /** The longest single wait, in seconds. 0 to 300, default 60. */
  readonly maxBackoffSeconds: number;
}

/** How long stored scans are kept and when the purge runs: the `ScanRetention` section (D-6). */
export interface ScanRetentionSettings {
  /** Days a scan run and its candidates are kept, counted from the run's start. 1 to 36500, default 730. */
  readonly candidateDays: number;
  /** Whether the purge job runs; on by default. */
  readonly purgeEnabled: boolean;
  /** Hours between passes. 1 to 168, default 24. */
  readonly purgeIntervalHours: number;
  /** Most rows of one kind a single delete removes. 1 to 1000, default 100. */
  readonly purgeBatch: number;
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

const scannerSchema = z.object({
  Scanner__ScheduleEnabled: boolean(true),
  Scanner__IntervalMinutes: integer(5, 60, 15),
  Scanner__RateLimitRetries: integer(0, 5, 2),
  Scanner__RateLimitBackoffSeconds: integer(0, 60, 5),
  Scanner__MaxBackoffSeconds: integer(0, 300, 60),
});

const retentionSchema = z.object({
  ScanRetention__CandidateDays: integer(1, 36500, 730),
  ScanRetention__PurgeEnabled: boolean(true),
  ScanRetention__PurgeIntervalHours: integer(1, 168, 24),
  ScanRetention__PurgeBatch: integer(1, 1000, 100),
});

function refuse(error: z.ZodError): never {
  const names = error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ");
  throw new Error(`The scanner settings are out of range: ${names}. The API does not start.`);
}

/** Reads the `Scanner` settings. A blank value keeps the default; a value out of range stops the start. */
export function readScannerSettings(env: NodeJS.ProcessEnv = process.env): ScannerSettings {
  const parsed = scannerSchema.safeParse(env);
  if (!parsed.success) {
    refuse(parsed.error);
  }
  return {
    scheduleEnabled: parsed.data.Scanner__ScheduleEnabled,
    intervalMinutes: parsed.data.Scanner__IntervalMinutes,
    rateLimitRetries: parsed.data.Scanner__RateLimitRetries,
    rateLimitBackoffSeconds: parsed.data.Scanner__RateLimitBackoffSeconds,
    maxBackoffSeconds: parsed.data.Scanner__MaxBackoffSeconds,
  };
}

/** Reads the `ScanRetention` settings. A blank value keeps the default; a value out of range stops the start. */
export function readScanRetentionSettings(env: NodeJS.ProcessEnv = process.env): ScanRetentionSettings {
  const parsed = retentionSchema.safeParse(env);
  if (!parsed.success) {
    refuse(parsed.error);
  }
  return {
    candidateDays: parsed.data.ScanRetention__CandidateDays,
    purgeEnabled: parsed.data.ScanRetention__PurgeEnabled,
    purgeIntervalHours: parsed.data.ScanRetention__PurgeIntervalHours,
    purgeBatch: parsed.data.ScanRetention__PurgeBatch,
  };
}
