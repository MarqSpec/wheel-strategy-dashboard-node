import { z } from "zod";

import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { BacktestDataSettings, BacktestFeeds } from "./backtest-data-request.js";

// reference: REQUIREMENTS.md FR-13, D-10;
// Ported from the .NET version's src/MarqSpec.WheelStrategyDashboard.Core/Backtest/BacktestDataOptions.cs,
// with the feed choice of Api/Backtest/BacktestServiceCollectionExtensions.cs `AddBacktestApi`.

/**
 * The backtest's market-data settings, bound from the `Backtest` section (`Backtest__RiskFreeRate` and so on). A value
 * out of range stops the host at start-up. A run takes them as `BacktestDataSettings`.
 */
export interface BacktestDataOptions {
  /** The continuous annual risk-free rate the IVs are solved at, as a fraction. Default 0.04 (4%); 0 to 0.2. */
  readonly riskFreeRate: Decimal;
  /** The bid-ask spread applied around each bar's close, in percent of the close. Default 5; 0 to 50. */
  readonly spreadPercent: Decimal;
  /**
   * How far from the underlying's close a strike may be, at some session in its contract's days, for the contract to
   * be loaded, in percent. Default 30; 5 to 100.
   */
  readonly strikeBandPercent: Decimal;
  /**
   * How many years of cached bars, option bars and dividends are kept. Default 3, the longest range one backtest may
   * cover (`BacktestService.MaxDays`), so a run's early sessions are not purged and fetched again. A session dated
   * before today's New York date minus this many years is purged. 1 to 10.
   */
  readonly retentionYears: number;
}

/** The `Backtest` section's name, shared with the purge job's settings. */
export const backtestSectionName = "Backtest";

/** The defaults: 4%, 5%, 30% and three years. */
export const defaultBacktestDataOptions: BacktestDataOptions = Object.freeze({
  riskFreeRate: Decimal.parse("0.04"),
  spreadPercent: Decimal.parse("5"),
  strikeBandPercent: Decimal.parse("30"),
  retentionYears: 3,
});

const decimalRanges = {
  RiskFreeRate: { key: "riskFreeRate", min: Decimal.parse("0"), max: Decimal.parse("0.2") },
  SpreadPercent: { key: "spreadPercent", min: Decimal.parse("0"), max: Decimal.parse("50") },
  StrikeBandPercent: { key: "strikeBandPercent", min: Decimal.parse("5"), max: Decimal.parse("100") },
} as const;

/**
 * The members out of range, by their .NET names, as `Validator.TryValidateObject` names them: one entry per member
 * that fails its `[Range]`. Empty when every setting is in range.
 */
export function validateBacktestDataOptions(options: BacktestDataOptions): readonly string[] {
  const errors: string[] = [];
  for (const [member, range] of Object.entries(decimalRanges)) {
    const value = options[range.key];
    if (value.lessThan(range.min) || range.max.lessThan(value)) {
      errors.push(member);
    }
  }
  if (!Number.isInteger(options.retentionYears) || options.retentionYears < 1 || options.retentionYears > 10) {
    errors.push("RetentionYears");
  }
  return errors;
}

/** The first session that is still kept when `today` is the New York date: `today.AddYears(-RetentionYears)`. */
export function retentionCutoff(options: BacktestDataOptions, today: DateOnly): DateOnly {
  return addYears(today, -options.retentionYears);
}

/** The settings a run is loaded and priced with. A blank `feed` is the synthetic one. */
export function toSettings(options: BacktestDataOptions, feed?: string | null): BacktestDataSettings {
  return new BacktestDataSettings({
    riskFreeRate: options.riskFreeRate,
    spreadPercent: options.spreadPercent,
    strikeBandPercent: options.strikeBandPercent,
    feed: feed === undefined || feed === null || feed.trim().length === 0 ? BacktestFeeds.synthetic : feed,
  });
}

/**
 * The feed the backtest caches under, as `AddBacktestApi` chooses it: the same choice `createMarketDataProvider`
 * makes, so with no Alpaca keys the synthetic provider serves and its bars are not stored under an Alpaca feed
 */
export function backtestFeed(alpaca: {
  readonly hasCredentials: boolean;
  readonly stockFeed: string;
  readonly optionFeed: string;
}): string {
  return alpaca.hasCredentials ? BacktestFeeds.alpaca(alpaca.stockFeed, alpaca.optionFeed) : BacktestFeeds.synthetic;
}

/** `DateOnly.AddYears`: the same month and day, the 29th of February becoming the 28th in a common year. */
function addYears(date: DateOnly, years: number): DateOnly {
  const year = date.year + years;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const day = date.month === 2 && date.day === 29 && !leap ? 28 : date.day;
  return DateOnly.of(year, date.month, day);
}

// `Decimal.parse` takes `-?digits[.digits][e±n]`: a leading `+`, a bare `.5` and a trailing `5.` are rewritten to it.
function parseConfigDecimal(text: string): Decimal {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?((?:[eE][+-]?\d+)?)$/.exec(text);
  const whole = match?.[2] ?? "";
  const fraction = match?.[3] ?? "";
  const sign = match?.[1] === "-" ? "-" : "";
  const exponent = match?.[4] ?? "";
  return Decimal.parse(
    `${sign}${whole.length === 0 ? "0" : whole}${fraction.length === 0 ? "" : `.${fraction}`}${exponent}`,
  );
}

const blank = (value: unknown): unknown => (typeof value === "string" && value.trim().length === 0 ? undefined : value);

/** The way .NET binds a `decimal` from configuration: invariant `NumberStyles.Float`, white space around it allowed. */
export const configDecimal = (fallback: Decimal) =>
  z.preprocess(
    blank,
    z
      .string()
      .trim()
      .regex(/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/, "must be a number")
      .transform(parseConfigDecimal)
      .optional()
      .default(fallback),
  );

/** The way .NET binds an `int`: an optional sign and digits, white space around them allowed. */
export const configInteger = (fallback: number) =>
  z.preprocess(
    blank,
    z
      .string()
      .trim()
      .regex(/^[+-]?\d+$/, "must be an integer")
      .transform(Number)
      .pipe(z.number().int())
      .optional()
      .default(fallback),
  );

/** The way .NET binds a `bool`: `true` or `false` in any case. */
export const configBoolean = (fallback: boolean) =>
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

/** Stops the start, naming every setting that is unreadable or out of range. */
export function refuseBacktestSettings(names: readonly string[]): never {
  throw new Error(`The backtest settings are out of range: ${names.join("; ")}. The API does not start.`);
}

const optionsSchema = z.object({
  Backtest__RiskFreeRate: configDecimal(defaultBacktestDataOptions.riskFreeRate),
  Backtest__SpreadPercent: configDecimal(defaultBacktestDataOptions.spreadPercent),
  Backtest__StrikeBandPercent: configDecimal(defaultBacktestDataOptions.strikeBandPercent),
  Backtest__RetentionYears: configInteger(defaultBacktestDataOptions.retentionYears),
});

/**
 * Reads the `Backtest` market-data settings from `Backtest__RiskFreeRate`, `Backtest__SpreadPercent`,
 * `Backtest__StrikeBandPercent` and `Backtest__RetentionYears`. A blank value keeps the default; a value that is not a
 * number, or is out of range, stops the start.
 */
export function readBacktestDataOptions(env: NodeJS.ProcessEnv = process.env): BacktestDataOptions {
  const parsed = optionsSchema.safeParse(env);
  if (!parsed.success) {
    refuseBacktestSettings(parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`));
  }
  const options: BacktestDataOptions = {
    riskFreeRate: parsed.data.Backtest__RiskFreeRate,
    spreadPercent: parsed.data.Backtest__SpreadPercent,
    strikeBandPercent: parsed.data.Backtest__StrikeBandPercent,
    retentionYears: parsed.data.Backtest__RetentionYears,
  };
  const errors = validateBacktestDataOptions(options);
  if (errors.length > 0) {
    refuseBacktestSettings(errors.map((member) => `${backtestSectionName}__${member} is out of range`));
  }
  return options;
}
