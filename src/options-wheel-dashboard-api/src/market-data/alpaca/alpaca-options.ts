import { inspect } from "node:util";

/**
 * Alpaca settings, the `Alpaca` configuration section of the .NET version
 * (`AlpacaOptions`, `AlpacaOptionsValidator`). The key and secret are read from the environment
 * (`Alpaca__KeyId`, `Alpaca__SecretKey`). They are private fields: `toString`, `toJSON` and
 * `util.inspect` name the settings and never the values.
 */

export const STOCK_FEEDS = ["iex", "sip", "delayed_sip"] as const;
export const OPTION_FEEDS = ["indicative", "opra"] as const;

const DEFAULT_DATA_BASE_URL = "https://data.alpaca.markets";
const DEFAULT_TRADING_BASE_URL = "https://paper-api.alpaca.markets";
const DEFAULT_STOCK_FEED = "iex";
const DEFAULT_OPTION_FEED = "indicative";
const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
const MAX_ATTEMPT_TIMEOUT_MS = 120_000;
const MAX_RETRY_DELAY_MS = 30_000;

export interface AlpacaSettings {
  readonly keyId: string;
  readonly secretKey: string;
  readonly dataBaseUrl: string | undefined;
  readonly tradingBaseUrl: string | undefined;
  readonly stockFeed: string | undefined;
  readonly optionFeed: string | undefined;
  readonly attemptTimeout: string | undefined;
  readonly retryDelay: string | undefined;
}

/** A validated Alpaca connection. Printed forms name the settings and never the key or the secret. */
export class AlpacaOptions {
  readonly #keyId: string;
  readonly #secretKey: string;
  readonly dataBaseUrl: URL;
  readonly tradingBaseUrl: URL;
  readonly stockFeed: string;
  readonly optionFeed: string;
  readonly attemptTimeoutMs: number;
  readonly retryDelayMs: number;

  constructor(
    keyId: string,
    secretKey: string,
    dataBaseUrl: URL,
    tradingBaseUrl: URL,
    stockFeed: string,
    optionFeed: string,
    attemptTimeoutMs: number,
    retryDelayMs: number,
  ) {
    this.#keyId = keyId;
    this.#secretKey = secretKey;
    this.dataBaseUrl = dataBaseUrl;
    this.tradingBaseUrl = tradingBaseUrl;
    this.stockFeed = stockFeed;
    this.optionFeed = optionFeed;
    this.attemptTimeoutMs = attemptTimeoutMs;
    this.retryDelayMs = retryDelayMs;
  }

  get keyId(): string {
    return this.#keyId;
  }

  get secretKey(): string {
    return this.#secretKey;
  }

  get hasCredentials(): boolean {
    return this.#keyId.trim().length > 0 && this.#secretKey.trim().length > 0;
  }

  toString(): string {
    return this.describe();
  }

  toJSON(): {
    credentials: string;
    dataBaseUrl: string;
    tradingBaseUrl: string;
    stockFeed: string;
    optionFeed: string;
  } {
    return this.redacted();
  }

  [inspect.custom](): string {
    return this.describe();
  }

  private describe(): string {
    const credentials = this.hasCredentials ? "configured" : "none";
    return (
      `AlpacaOptions { Credentials = ${credentials}, DataBaseUrl = ${this.dataBaseUrl.href}, ` +
      `TradingBaseUrl = ${this.tradingBaseUrl.href}, StockFeed = ${this.stockFeed}, OptionFeed = ${this.optionFeed} }`
    );
  }

  private redacted(): {
    credentials: string;
    dataBaseUrl: string;
    tradingBaseUrl: string;
    stockFeed: string;
    optionFeed: string;
  } {
    return {
      credentials: this.hasCredentials ? "configured" : "none",
      dataBaseUrl: this.dataBaseUrl.href,
      tradingBaseUrl: this.tradingBaseUrl.href,
      stockFeed: this.stockFeed,
      optionFeed: this.optionFeed,
    };
  }
}

/** Reads `Alpaca__*` from the environment. A missing key stays missing so the default can apply. */
export function readAlpacaSettings(env: NodeJS.ProcessEnv): AlpacaSettings {
  return {
    keyId: env["Alpaca__KeyId"] ?? "",
    secretKey: env["Alpaca__SecretKey"] ?? "",
    dataBaseUrl: env["Alpaca__DataBaseUrl"],
    tradingBaseUrl: env["Alpaca__TradingBaseUrl"],
    stockFeed: env["Alpaca__StockFeed"],
    optionFeed: env["Alpaca__OptionFeed"],
    attemptTimeout: env["Alpaca__AttemptTimeout"],
    retryDelay: env["Alpaca__RetryDelay"],
  };
}

/**
 * Names every invalid setting. The messages name the keys and never their values, so a secret in a bad URL
 * cannot leak through a startup failure.
 */
export function validateAlpacaOptions(options: AlpacaOptions): readonly string[] {
  const failures: string[] = [];
  const keyBlank = options.keyId.trim().length === 0;
  const secretBlank = options.secretKey.trim().length === 0;
  if (keyBlank !== secretBlank) {
    failures.push("Alpaca__KeyId and Alpaca__SecretKey are set together or not at all.");
  }
  if (!isHttpsUrl(options.dataBaseUrl)) {
    failures.push("Alpaca__DataBaseUrl must be an absolute https URL.");
  }
  if (!isHttpsUrl(options.tradingBaseUrl)) {
    failures.push("Alpaca__TradingBaseUrl must be an absolute https URL.");
  }
  if (!STOCK_FEEDS.includes(options.stockFeed as (typeof STOCK_FEEDS)[number])) {
    failures.push("Alpaca__StockFeed must be one of iex, sip or delayed_sip.");
  }
  if (!OPTION_FEEDS.includes(options.optionFeed as (typeof OPTION_FEEDS)[number])) {
    failures.push("Alpaca__OptionFeed must be one of indicative or opra.");
  }
  if (options.attemptTimeoutMs <= 0 || options.attemptTimeoutMs > MAX_ATTEMPT_TIMEOUT_MS) {
    failures.push("Alpaca__AttemptTimeout must be more than 0 and at most 120 seconds.");
  }
  if (options.retryDelayMs <= 0 || options.retryDelayMs > MAX_RETRY_DELAY_MS) {
    failures.push("Alpaca__RetryDelay must be more than 0 and at most 30 seconds.");
  }
  return failures;
}

/** Applies defaults, then validates. Throws when the settings cannot start the process. */
export function alpacaOptionsFrom(settings: AlpacaSettings): AlpacaOptions {
  const dataBaseUrl = parseConfiguredUrl(blankToUndefined(settings.dataBaseUrl)) ?? new URL(DEFAULT_DATA_BASE_URL);
  const tradingBaseUrl =
    parseConfiguredUrl(blankToUndefined(settings.tradingBaseUrl)) ?? new URL(DEFAULT_TRADING_BASE_URL);
  const attemptTimeoutMs =
    parseConfiguredTimeSpan(blankToUndefined(settings.attemptTimeout)) ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const retryDelayMs = parseConfiguredTimeSpan(blankToUndefined(settings.retryDelay)) ?? DEFAULT_RETRY_DELAY_MS;
  const options = new AlpacaOptions(
    settings.keyId,
    settings.secretKey,
    dataBaseUrl,
    tradingBaseUrl,
    blankToUndefined(settings.stockFeed) ?? DEFAULT_STOCK_FEED,
    blankToUndefined(settings.optionFeed) ?? DEFAULT_OPTION_FEED,
    attemptTimeoutMs,
    retryDelayMs,
  );
  const failures = validateAlpacaOptions(options);
  if (failures.length > 0) {
    throw new AlpacaOptionsError(failures);
  }
  return options;
}

/** Startup failure whose message is the validator's text and nothing from the settings' values. */
export class AlpacaOptionsError extends Error {
  readonly failures: readonly string[];

  constructor(failures: readonly string[]) {
    super(failures.join(" "));
    this.name = "AlpacaOptionsError";
    this.failures = failures;
  }
}

function isHttpsUrl(url: URL): boolean {
  return url.protocol === "https:" && url.username.length === 0 && url.password.length === 0;
}

/**
 * A blank or whitespace value is the same as unset, so a copied `.env.example` still starts.
 * .NET fails startup when the value is present and empty. Keeping the default is a deliberate deviation.
 */
function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  return value;
}

/** An unset value keeps the default. A present value that is not a URL becomes an http URL so validation fails. */
function parseConfiguredUrl(value: string | undefined): URL | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return new URL(value);
  } catch {
    return new URL("http://invalid.localhost");
  }
}

/**
 * .NET `TimeSpan` text: `[d.]hh:mm:ss[.fffffff]`. An unset value keeps the default. Anything else becomes 0 so the
 * range check fails without repeating the text.
 */
function parseConfiguredTimeSpan(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const match = /^(?:(\d+)\.)?(\d+):(\d{2}):(\d{2})(\.\d+)?$/.exec(value.trim());
  if (match === null) {
    return 0;
  }
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  const fraction = match[5] === undefined ? 0 : Number(match[5]);
  return ((days * 24 + hours) * 3600 + minutes * 60 + seconds + fraction) * 1000;
}
