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
  acmeKey: String(13_917_730_950_228_514_496n),
  surrogateKey: String(4_648_301_235_620_065_343n),
  uniform0: 0.279_569_529_044_346_84,
  uniformNegativeIndex: 0.045_536_627_573_109_39,
  normal: 0.513_484_028_633_333_3,
};
