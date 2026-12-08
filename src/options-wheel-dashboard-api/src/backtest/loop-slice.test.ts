import { describe, expect, it, vi } from "vitest";

import { simulationSliceMs } from "./backtest-engine.js";
import { LoopSlice } from "./loop-slice.js";

// The load's slices: work that runs between two turns of the event loop for about the simulation's slice at most, so
// the API answers while a run loads.

describe("LoopSlice", () => {
  it("should not be due when its slice has only just started", () => {
    expect(new LoopSlice(undefined, 60_000).due()).toBe(false);
  });

  it("should be due once its slice has run out", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      const slice = new LoopSlice();
      clock.mockReturnValue(1000 + simulationSliceMs - 1);
      expect(slice.due(), "a millisecond before the slice ends").toBe(false);
      clock.mockReturnValue(1000 + simulationSliceMs);
      expect(slice.due(), "at the simulation's slice, the default").toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("should let work waiting on the event loop run when it yields", async () => {
    const slice = new LoopSlice(undefined, 0);
    let ran = false;
    setImmediate(() => {
      ran = true;
    });

    await slice.yield();

    expect(ran, "a turn of the loop came before the work went on").toBe(true);
  });

  it("should start a new slice when it yields", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      const slice = new LoopSlice();
      clock.mockReturnValue(1000 + simulationSliceMs);
      expect(slice.due()).toBe(true);

      await slice.yield();

      expect(slice.due(), "the slice starts again from the turn").toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("should stop with the signal's reason when the signal is aborted by the time it yields", async () => {
    const cancel = new AbortController();
    const slice = new LoopSlice(cancel.signal, 0);
    setImmediate(() => {
      cancel.abort();
    });

    const stopped: unknown = await slice.yield().catch((error: unknown) => error);

    expect(cancel.signal.aborted).toBe(true);
    expect(stopped).toBe(cancel.signal.reason);
  });

  it("should map every item in order, giving the loop a turn whenever the slice is up", async () => {
    const items = Array.from({ length: 50 }, (_, index) => index);
    const turns = vi.spyOn(globalThis, "setImmediate");
    try {
      const mapped = await new LoopSlice(undefined, 0).map(items, (item) => item * 2);

      expect(mapped).toEqual(items.map((item) => item * 2));
      expect(turns.mock.calls.length, "a turn after each item at a slice of 0").toBe(items.length);
    } finally {
      turns.mockRestore();
    }
  });

  it("should map without yielding when the slice is not up", async () => {
    const turns = vi.spyOn(globalThis, "setImmediate");
    try {
      expect(await new LoopSlice(undefined, 60_000).map([1, 2, 3], (item) => item + 1)).toEqual([2, 3, 4]);
      expect(turns).not.toHaveBeenCalled();
    } finally {
      turns.mockRestore();
    }
  });
});
