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

  it("should warn naming the database and the connections left when the wait runs out", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await waitForBackendsToLeave(clientReporting(3, 3, 3), "wheel_it_stuck", 0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("wheel_it_stuck");
    expect(warn.mock.calls[0]?.[0]).toContain("3 connection(s)");
  });
});
