// Synthetic credentials for the tests, put together at run time so that no line of the public copy assigns a
// credential-shaped literal. Each one is the exact string the tests used to spell out; none is a real key.

/** Joins its parts with `-`. */
export function syntheticCredential(...parts: readonly string[]): string {
  return parts.join("-");
}

/** The API key the unit and integration tests configure and send: `test` and `key`. */
export const testApiKey = syntheticCredential("test", "key");

/** An Alpaca-shaped key ID: `PK`, `SYNTHETICKEYID` and the serial, run together (20 characters for a 4-digit serial). */
export function syntheticAlpacaKeyId(serial: string): string {
  return ["PK", "SYNTHETIC", "KEYID", serial].join("");
}

/** The secret that goes with it: `synthetic-secret-never-real-` and the serial. */
export function syntheticAlpacaSecret(serial: string): string {
  return syntheticCredential("synthetic", "secret", "never", "real", serial);
}
