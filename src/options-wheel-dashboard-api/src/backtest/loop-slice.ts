import { simulationSliceMs } from "./backtest-engine.js";

// A run's load reads the provider, solves and stores its option bars and reads them back, a few hundred thousand
// rows for a large request. A provider that answers without waiting on the network, as the synthetic one does, gives
// the event loop no turn, and mapping or sorting that many rows at once holds it too, so the load gives it back itself
// at the simulation's slice.

/**
 * Times a stretch of synchronous work so it gives the event loop back about every `sliceMs`: call `due()` between
 * steps and, when it is true, `await yield()`. A signal, when one is given, is checked after each turn of the loop, so
 * a cancel stops the work there with the signal's reason.
 */
export class LoopSlice {
  private started = performance.now();

  constructor(
    private readonly signal?: AbortSignal,
    private readonly sliceMs: number = simulationSliceMs,
  ) {}

  /** Whether the slice is up. */
  due(): boolean {
    return performance.now() - this.started >= this.sliceMs;
  }

  /** Lets the event loop run whatever is waiting, checks the signal, and starts the next slice. */
  async yield(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.signal?.throwIfAborted();
    this.started = performance.now();
  }

  /** `items.map(map)`, giving the loop back whenever the slice is up. */
  async map<T, U>(items: readonly T[], map: (item: T) => U): Promise<U[]> {
    const mapped: U[] = [];
    for (const item of items) {
      mapped.push(map(item));
      if (this.due()) {
        await this.yield();
      }
    }
    return mapped;
  }
}
