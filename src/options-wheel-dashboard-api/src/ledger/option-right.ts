import { OptionRight } from "../market-data/types.js";

/**
 * The ledger's input boundary for an option right. `put` and `call` pass.
 * Anything else is refused, as .NET throws for an unknown `OptionRight`.
 */
export function parseOptionRight(value: string): OptionRight {
  if (value === OptionRight.put || value === OptionRight.call) {
    return value;
  }
  throw new RangeError("Unknown option right. (Parameter 'option')");
}
