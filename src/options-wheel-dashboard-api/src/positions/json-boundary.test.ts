import { describe, expect, it } from "vitest";

import { OptionRight } from "../market-data/types.js";
import { JsonConversionError } from "../rules/rule-set.js";
import { optionRightFromJson, rawValue, readLeg, readLong } from "./json-boundary.js";
import { TYPE_MESSAGE } from "./problems.js";
import { PositionsException } from "./positions-exception.js";

const rights = [
  ['"put"', OptionRight.put],
  ['"Put"', OptionRight.put],
  ['"PUT"', OptionRight.put],
  ['" put"', OptionRight.put],
  ['"put "', OptionRight.put],
  ['"put\\n"', OptionRight.put],
  ['"\\tput"', OptionRight.put],
  ['"call"', OptionRight.call],
  ['"Call"', OptionRight.call],
  ['"CALL"', OptionRight.call],
  ['" call"', OptionRight.call],
  ['"put,call"', OptionRight.call],
  ['"call,put"', OptionRight.call],
] as const;

const refused = ['"0"', '"1"', "0", "1", '"strangle"', '"p ut"'];

function refusal(act: () => void): PositionsException {
  let caught: unknown;
  try {
    act();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PositionsException);
  return caught as PositionsException;
}

describe("the option-right JSON boundary", () => {
  it.each(rights)("should accept %s the way the enum converter does", (json, expected) => {
    expect(optionRightFromJson(JSON.parse(json), "$")).toBe(expected);
  });

  it.each(refused)("should reject %s", (json) => {
    expect(() => optionRightFromJson(JSON.parse(json), "$.right")).toThrow(JsonConversionError);
  });
});

describe("JSON numbers at the positions boundary", () => {
  it("should read a long past int32 and a quoted integer", () => {
    expect(readLong(3_000_000_000, String(3_000_000_000), "cursor")).toBe(String(3_000_000_000));
    expect(readLong(1, '"1"', "contracts")).toBe("1");
    const raw =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":"1","premiumPerShare":1}';
    expect(readLeg(JSON.parse(raw), raw).contracts).toBe(1);
  });

  it("should keep 1.5e-28 and refuse an impossible date", () => {
    const tiny =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":1.5e-28,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(tiny), tiny).strike).toBeGreaterThan(0);
    const rolled = '{"kind":"expire","filledAt":"2026-02-30T15:00:00Z"}';
    expect(() => readLeg(JSON.parse(rolled), rolled)).toThrow(PositionsException);
    const hour = '{"kind":"expire","filledAt":"2026-03-02T24:00:00Z"}';
    expect(() => readLeg(JSON.parse(hour), hour)).toThrow(PositionsException);
  });

  it("should reject a fractional token and a padded decimal", () => {
    expect(refusal(() => readLong(1, "1.0", "contracts")).errors.contracts).toEqual([TYPE_MESSAGE]);
    const padded = '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":" 110"}';
    expect(refusal(() => readLeg(JSON.parse(padded), padded)).errors.strike).toEqual([TYPE_MESSAGE]);
  });

  it("should round a sub-1e-28 strike to zero", () => {
    const raw =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":1e-30,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(raw), raw).strike).toBe(0);
  });

  it("should read decimal.MaxValue from the raw token when the number has rounded", () => {
    const raw = '{"kind":"expire","filledAt":"2026-03-02T15:00:00Z","fees":79228162514264337593543950335}';
    expect(readLeg(JSON.parse(raw), raw).fees).toBeGreaterThan(0);
  });

  it("should accept decimal.MaxValue as a number token", () => {
    const raw =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":"79228162514264337593543950335","expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(raw), raw).strike).not.toBeNull();
  });

  it("should read a case-insensitive property and ignore a key inside a string", () => {
    const raw = '{"note":"\\"strike\\":1","Strike":110}';
    expect(rawValue(raw, "strike")).toBe("110");
  });

  it("should keep the last case-insensitive key", () => {
    const raw =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":5,"Strike":110,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(raw), raw).strike).toBe(110);
    expect(readLeg(JSON.parse(raw), "").strike).toBe(110);
    const titled =
      '{"Kind":"sellCashSecuredPut","FilledAt":"2026-03-02T15:00:00Z","Strike":110,"Expiry":"2026-03-20","Contracts":1,"PremiumPerShare":1}';
    expect(readLeg(JSON.parse(titled), "").strike).toBe(110);
  });

  it("should keep a negative zero and round 5e-29 to zero", () => {
    const negative =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1,"fees":-0}';
    expect(Object.is(readLeg(JSON.parse(negative), negative).fees, -0)).toBe(true);
    const underflow =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":1,"premiumPerShare":-1e-30,"fees":0}';
    expect(Object.is(readLeg(JSON.parse(underflow), underflow).premiumPerShare, -0)).toBe(true);
    const half =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":5e-29,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(half), half).strike).toBe(0);
    const above =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":6e-29,"expiry":"2026-03-20","contracts":1,"premiumPerShare":1}';
    expect(readLeg(JSON.parse(above), above).strike).toBe(1e-28);
  });

  it("should accept an offset and reject a clock that does not exist", () => {
    const offset = '{"kind":"expire","filledAt":"2026-03-02T23:30:00-06:00"}';
    expect(readLeg(JSON.parse(offset), offset).filledAt.toISOString()).toBe("2026-03-03T05:30:00.000Z");
    const chicago = '{"kind":"expire","filledAt":"2026-03-02T15:00:00-05:00"}';
    expect(readLeg(JSON.parse(chicago), chicago).filledAt.toISOString()).toBe("2026-03-02T20:00:00.000Z");
    const leap = '{"kind":"expire","filledAt":"2026-03-02T15:00:60Z"}';
    expect(() => readLeg(JSON.parse(leap), leap)).toThrow(PositionsException);
  });

  it("should treat an explicit null as an omitted leg field", () => {
    const raw =
      '{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":null,"expiry":"2026-03-20","contracts":null,"premiumPerShare":1,"fees":null}';
    const leg = readLeg(JSON.parse(raw), raw);
    expect(leg.strike).toBeNull();
    expect(leg.contracts).toBeNull();
    expect(leg.fees).toBe(0);
  });

  it("should refuse a contract count past int32 and a non-string kind", () => {
    const huge = `{"kind":"sellCashSecuredPut","filledAt":"2026-03-02T15:00:00Z","strike":110,"expiry":"2026-03-20","contracts":${String(3_000_000_000)},"premiumPerShare":1}`;
    expect(refusal(() => readLeg(JSON.parse(huge), huge)).errors.contracts).toEqual([TYPE_MESSAGE]);
    const numbered = '{"kind":1,"filledAt":"2026-03-02T15:00:00Z"}';
    expect(refusal(() => readLeg(JSON.parse(numbered), "")).errors.kind).toEqual([TYPE_MESSAGE]);
    expect(readLong("9007199254740993", "9007199254740993", "id")).toBe("9007199254740993");
    expect(() => readLong("9223372036854775808", "9223372036854775808", "id")).toThrow(PositionsException);
  });

  it("should accept a filledAt without an offset, without seconds, or as a date", () => {
    const cases: Record<string, string> = {
      "2026-03-02T15:00:00": "2026-03-02T15:00:00.000Z",
      "2026-03-02T15:00Z": "2026-03-02T15:00:00.000Z",
      "2026-03-02": "2026-03-02T00:00:00.000Z",
    };
    for (const [filledAt, instant] of Object.entries(cases)) {
      const raw = `{"kind":"expire","filledAt":"${filledAt}"}`;
      expect(readLeg(JSON.parse(raw), raw).filledAt.toISOString()).toBe(instant);
    }
  });

  it("should accept an offset of 14 hours and refuse one past it", () => {
    const edge = '{"kind":"expire","filledAt":"2026-03-02T15:00:00+14:00"}';
    expect(readLeg(JSON.parse(edge), edge).filledAt.toISOString()).toBe("2026-03-02T01:00:00.000Z");
    const west = '{"kind":"expire","filledAt":"2026-03-02T15:00:00-14:00"}';
    expect(readLeg(JSON.parse(west), west).filledAt.toISOString()).toBe("2026-03-03T05:00:00.000Z");
    for (const filledAt of ["2026-03-02T15:00:00+14:30", "2026-03-02T15:00:00+14:01", "2026-03-02T15:00:00+15:00"]) {
      const raw = `{"kind":"expire","filledAt":"${filledAt}"}`;
      expect(refusal(() => readLeg(JSON.parse(raw), raw)).errors.filledAt).toEqual([TYPE_MESSAGE]);
    }
  });
});
