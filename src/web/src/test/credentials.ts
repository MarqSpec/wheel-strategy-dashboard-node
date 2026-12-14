// Synthetic API keys for the tests, put together at run time so that no line of the public copy assigns a
// credential-shaped literal or spells a run of ten digits. Each is the exact string the tests used to spell out.

/** `synthetic-<label>-key-` and then `hexDigits` hex digits counting up from 0 and wrapping after f. */
export function syntheticKey(label: string, hexDigits: number): string {
  const hex = Array.from({ length: hexDigits }, (_, index) => (index % 16).toString(16)).join("");
  return `synthetic-${label}-key-${hex}`;
}
