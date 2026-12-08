import { describe, expect, it } from "vitest";

import { DateOnly } from "./date-only.js";
import { OptionSymbol } from "./option-symbol.js";
import { Ticker } from "./ticker.js";
import { OptionRight } from "./types.js";

describe("OptionSymbol", () => {
  it("should read every OCC field of a put", () => {
    const symbol = OptionSymbol.parse("ACME261218P00042500");

    expect(symbol.value).toBe("ACME261218P00042500");
    expect(symbol.root).toBe("ACME");
    expect(symbol.expiry.toString()).toBe("2026-12-18");
    expect(symbol.right).toBe(OptionRight.put);
    expect(symbol.strike).toBe(42.5);
  });

  it("should read a call", () => {
    expect(OptionSymbol.parse("GLBX270115C01250000").right).toBe(OptionRight.call);
  });

  it("should keep the digit of an adjusted root", () => {
    expect(OptionSymbol.parse("ACME1261218P00042500").root).toBe("ACME1");
  });

  it.each([
    "",
    "ACME261218X00042500",
    "ACME261218P0004250",
    "ACME261318P00042500",
    "acme261218P00042500",
    "TOOLONGROOT261218P00042500",
    "ACME261218P00042500 ",
  ])("should reject %j", (raw) => {
    expect(() => OptionSymbol.parse(raw)).toThrow(/OCC/);
  });

  it("should round-trip a strike with cents", () => {
    const created = OptionSymbol.create(Ticker.parse("ACME"), DateOnly.of(2026, 12, 18), OptionRight.put, 42.5);

    expect(created.value).toBe("ACME261218P00042500");
    expect(OptionSymbol.parse(created.value).value).toBe(created.value);
  });

  it.each([0, -5, 100_000, 1.0005])("should reject a strike of %d", (strike) => {
    expect(() => OptionSymbol.create(Ticker.parse("ACME"), DateOnly.of(2026, 12, 18), OptionRight.put, strike)).toThrow(
      /strike/,
    );
  });
});
