import { assertCanStart, isDevelopment, loadConfig, type AppConfig } from "./config.js";

/**
 * Loads configuration, refuses a keyless non-Development start with no explicit host list,
 * and only then migrates. An unset NODE_ENV is production, so a keyless process with no
 * ALLOWED_HOSTS does not migrate.
 */
export async function boot(
  env: NodeJS.ProcessEnv,
  migrate: (databaseUrl: string) => Promise<void>,
): Promise<AppConfig> {
  const config = loadConfig(env);
  assertCanStart(config);
  if (isDevelopment(config.nodeEnv) && config.databaseUrl !== undefined) {
    await migrate(config.databaseUrl);
  }
  return config;
}
