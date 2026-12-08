import { describe, expect, it } from "vitest";

import { DeterministicRandom } from "./deterministic-random.js";

/**
 * Vectors from the .NET SplitMix64 / FNV-1a implementation. ASCII names hash one code unit per
 * character. A non-BMP character hashes both UTF-16 surrogates, which is what `char` does in C#.
 */
describe("DeterministicRandom", () => {
  it("should match the pinned key, uniform and normal vectors", () => {
    const acme = DeterministicRandom.key(7, "ACME");
    const surrogate = DeterministicRandom.key(7, "A😀");

    expect({
      acmeKey: acme.toString(),
      surrogateKey: surrogate.toString(),
      uniform0: DeterministicRandom.uniform(acme, 0, 0),
      uniformNegativeIndex: DeterministicRandom.uniform(acme, -1, 0),
      normal: DeterministicRandom.normal(acme, 1, 10),
    }).toEqual(VECTORS);
    expect(surrogate).not.toBe(DeterministicRandom.key(7, "A\uD83D"));
  });
});

const VECTORS = {
  acmeKey: "13917730950228514496",
  surrogateKey: "4648301235620065343",
  uniform0: 0.27956952904434684,
  uniformNegativeIndex: 0.04553662757310939,
  normal: 0.5134840286333333,
};
