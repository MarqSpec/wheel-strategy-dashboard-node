/**
 * Appends every item of `source` to the end of `target`, in order, and returns `target`: what `target.push(...source)`
 * does, for a source of any length. A spread call passes one argument per item, and V8 throws `RangeError: Maximum
 * call stack size exceeded` once a source runs to roughly 100,000 items or more. When `source` is `target`, its items
 * are appended once.
 */
export function appendAll<T>(target: T[], source: readonly T[]): T[] {
  const count = source.length;
  for (let index = 0; index < count; index += 1) {
    target.push(source[index] as T);
  }
  return target;
}
