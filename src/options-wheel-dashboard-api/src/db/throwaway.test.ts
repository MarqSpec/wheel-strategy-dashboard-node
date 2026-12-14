import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { waitForBackendsToLeave } from "./throwaway.js";

describe("waitForBackendsToLeave", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function clientReporting(...counts: number[]): pg.Client {
    const query = vi.fn(() => Promise.resolve({ rows: [{ connected: counts.shift() ?? 0 }] }));
    return { query } as unknown as pg.Client;
  }

  it("should return without a warning once the database has no connections", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await waitForBackendsToLeave(clientReporting(2, 0), "wheel_it_left", 10_000);

    expect(warn).not.toHaveBeenCalled();
  });

  it("should warn naming the database and the time it took when the connections leave slowly", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // Two polls 25 ms apart before the count reaches 0: past a 20 ms threshold, well inside the deadline.
    await waitForBackendsToLeave(clientReporting(1, 1, 0), "wheel_it_slow", 10_000, 20);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("wheel_it_slow");
    expect(warn.mock.calls[0]?.[0]).toMatch(/took \d+ ms for its connections to leave/);
  });

  it("should not warn when the connections leave within the threshold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await waitForBackendsToLeave(clientReporting(1, 0), "wheel_it_quick", 10_000, 5_000);

    expect(warn).not.toHaveBeenCalled();
  });

  it("should warn by default once the connections took longer than a second to leave", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1_001);

    await waitForBackendsToLeave(clientReporting(0), "wheel_it_default_slow");

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("took 1001 ms");
  });

  it("should not warn by default when the connections took exactly a second to leave", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(1_000);

    await waitForBackendsToLeave(clientReporting(0), "wheel_it_default_quick");

    expect(warn).not.toHaveBeenCalled();
  });

  it("should warn naming the database and the connections left when the wait runs out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await waitForBackendsToLeave(clientReporting(3, 3, 3), "wheel_it_stuck", 0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("wheel_it_stuck");
    expect(warn.mock.calls[0]?.[0]).toContain("3 connection(s)");
  });
});
