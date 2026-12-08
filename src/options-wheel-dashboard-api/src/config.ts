/** Runtime settings. A blank WHEEL_API_KEY is the same as unset (D-18). */
export interface AppConfig {
  readonly apiKey: string | undefined;
  readonly nodeEnv: string;
  /** Semicolon-separated host list, ASP.NET AllowedHosts shape. Undefined means unset. */
  readonly allowedHosts: string | undefined;
  readonly corsOrigins: readonly string[];
  readonly databaseUrl: string | undefined;
}

const DEVELOPMENT_HOSTS = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  "wheelstrategydashboard.api",
  "host.docker.internal",
] as const;

/** True when the process is the Development environment, case-insensitively. */
export function isDevelopment(nodeEnv: string): boolean {
  return nodeEnv.toLowerCase() === "development";
}

/** True when a caller must present X-Api-Key. */
export function keyIsRequired(config: AppConfig): boolean {
  return config.apiKey !== undefined && config.apiKey.length > 0;
}

/** True when the list is missing or contains `*`, so every host would be accepted. */
export function isWildcard(allowedHosts: string | undefined): boolean {
  if (allowedHosts === undefined || allowedHosts.trim().length === 0) {
    return true;
  }
  return allowedHosts
    .split(";")
    .map((host) => host.trim())
    .filter((host) => host.length > 0)
    .includes("*");
}

/**
 * Hosts the API will answer. Development uses the loopback names and the wheel's Compose names
 * (`wheelstrategydashboard.api`, `host.docker.internal`); this repository's Prometheus target, `api`, is not one of
 * them. They apply always when keyless, and when keyed unless ALLOWED_HOSTS is set, which replaces them, as the
 * wheel's AllowedHosts variable replaces its appsettings.Development.json list. A blank ALLOWED_HOSTS is unset, so
 * keyed Development keeps the list, where the wheel takes an empty AllowedHosts as any host. Outside Development an
 * unset list accepts every host.
 */
export function effectiveHosts(config: AppConfig): readonly string[] | "any" {
  if (isDevelopment(config.nodeEnv) && (!keyIsRequired(config) || config.allowedHosts === undefined)) {
    return DEVELOPMENT_HOSTS;
  }
  if (isWildcard(config.allowedHosts)) {
    return "any";
  }
  return (
    config.allowedHosts
      ?.split(";")
      .map((host) => host.trim())
      .filter((host) => host.length > 0) ?? []
  );
}

/**
 * Refuses to start a keyless API outside Development when every host would be accepted.
 * A configured key does not take this path.
 */
export function assertCanStart(config: AppConfig): void {
  if (keyIsRequired(config) || isDevelopment(config.nodeEnv)) {
    return;
  }
  if (isWildcard(config.allowedHosts)) {
    throw new Error(
      "The API is keyless outside Development and AllowedHosts is '*' or unset. " +
        "Set ALLOWED_HOSTS to an explicit list with no '*', or configure WHEEL_API_KEY. " +
        "A keyless API must not answer every Host.",
    );
  }
}

function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  return value;
}

/** Reads process environment. WHEEL_API_KEY is the single configured key for this port. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const origins = env["CORS_ALLOWED_ORIGINS"] ?? "";
  return {
    apiKey: blankToUndefined(env["WHEEL_API_KEY"]),
    // Unset matches ASP.NET: the environment is Production, not Development.
    nodeEnv: blankToUndefined(env["NODE_ENV"]) ?? "production",
    allowedHosts: blankToUndefined(env["ALLOWED_HOSTS"]),
    corsOrigins: origins
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    databaseUrl: blankToUndefined(env["DATABASE_URL"]),
  };
}
