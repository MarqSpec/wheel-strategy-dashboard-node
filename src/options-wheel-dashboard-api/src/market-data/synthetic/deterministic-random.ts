const MASK = (1n << 64n) - 1n;

function u64(value: bigint): bigint {
  return value & MASK;
}

/** SplitMix64's finaliser, as unsigned 64-bit arithmetic. */
function mix(z: bigint): bigint {
  let value = u64(z);
  value = u64(u64(value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n);
  value = u64(u64(value ^ (value >> 27n)) * 0x94d049bb133111ebn);
  return u64(value ^ (value >> 31n));
}

/**
 * Stateless, seed-keyed random numbers. The same seed, key and index give the same draw on every
 * machine, so any date range of the synthetic market can be generated on its own.
 */
/** FNV-1a 64-bit over UTF-16 code units, the same walk as .NET `foreach (char)`. */
export function fnv1aUtf16(name: string): bigint {
  let hash = 14695981039346656037n;
  for (let index = 0; index < name.length; index += 1) {
    hash = u64(u64(hash ^ BigInt(name.charCodeAt(index))) * 1099511628211n);
  }
  return hash;
}

export const DeterministicRandom = {
  key(seed: number, name: string): bigint {
    const seedBits = BigInt.asUintN(32, BigInt(seed));
    return mix(u64(mix(seedBits) ^ fnv1aUtf16(name)));
  },

  /** A uniform draw in [0, 1). */
  uniform(key: bigint, index: number, stream: number): number {
    const mixedIndex = mix(u64(u64(BigInt.asUintN(64, BigInt(index)) * 0x9e3779b97f4a7c15n) + BigInt(stream)));
    const mixed = mix(u64(key ^ mixedIndex));
    return Number(mixed >> 11n) * (1 / 2 ** 53);
  },

  /** A standard normal draw (Box-Muller). */
  normal(key: bigint, index: number, stream: number): number {
    const u1 = Math.max(DeterministicRandom.uniform(key, index, stream), Number.EPSILON);
    const u2 = DeterministicRandom.uniform(key, index, stream + 1);
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  },
};
