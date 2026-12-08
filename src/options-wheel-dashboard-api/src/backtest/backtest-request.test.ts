import { describe, expect, it } from "vitest";

import { parseBacktestRequest } from "./backtest-request.js";

// The backtest request body read as the wheel's `JsonSerializer.Deserialize<BacktestRequest>` reads it with web
// defaults. Synthetic values only.

describe("parseBacktestRequest", () => {
  it("should read every field when the body names each", () => {
    const request = parseBacktestRequest(
      '{"tickers":["spy","QQQ"],"from":"2026-01-05","to":"2026-04-30","startingCash":100000.50,"ruleSetId":7,' +
        '"spreadFraction":0.4,"commissionPerContract":0.65}',
    );

    expect(request?.tickers).toEqual(["spy", "QQQ"]);
    expect(request?.from?.toString()).toBe("2026-01-05");
    expect(request?.to?.toString()).toBe("2026-04-30");
    expect(request?.startingCash?.toJson()).toBe("100000.50");
    expect(request?.ruleSetId).toBe("7");
    expect(request?.spreadFraction?.toJson()).toBe("0.4");
    expect(request?.commissionPerContract?.toJson()).toBe("0.65");
  });

  it("should leave a field null when the body leaves it out or sends null", () => {
    const request = parseBacktestRequest('{"tickers":null,"ruleSetId":null}');

    expect(request).toEqual({
      tickers: null,
      from: null,
      to: null,
      startingCash: null,
      ruleSetId: null,
      spreadFraction: null,
      commissionPerContract: null,
    });
  });

  it("should match names whatever their case, keep the last of a repeated name and skip unknown ones", () => {
    const request = parseBacktestRequest(
      '{"TICKERS":["ACME"],"StartingCash":5,"startingcash":6,"pad":{"deep":[1,2,3]},"FROM":"2026-02-02"}',
    );

    expect(request?.tickers).toEqual(["ACME"]);
    expect(request?.startingCash?.toJson()).toBe("6");
    expect(request?.from?.toString()).toBe("2026-02-02");
  });

  it("should read a number sent as a string, as AllowReadingFromString does", () => {
    const request = parseBacktestRequest('{"startingCash":"2500.25","ruleSetId":"12","spreadFraction":"1e-1"}');

    expect(request?.startingCash?.toJson()).toBe("2500.25");
    expect(request?.ruleSetId).toBe("12");
    expect(request?.spreadFraction?.toNumber()).toBe(0.1);
  });

  // One leading byte order mark is not part of the request; a second one, or a mark alone, is not a request (the
  // .NET version's D-25).
  it("should ignore one leading byte order mark and read the request as without it", () => {
    expect(parseBacktestRequest('\uFEFF{"tickers":["ACME"],"startingCash":5}')).toEqual(
      parseBacktestRequest('{"tickers":["ACME"],"startingCash":5}'),
    );
  });

  it.each(['\uFEFF\uFEFF{"tickers":["ACME"]}', ' \uFEFF{"tickers":["ACME"]}', "\uFEFF", "\uFEFF  "])(
    "should not read a request when a mark is anywhere but first, or is all there is: %j",
    (body) => {
      expect(parseBacktestRequest(body)).toBeNull();
    },
  );

  it("should keep a null ticker for validation to refuse", () => {
    expect(parseBacktestRequest('{"tickers":["ACME",null]}')?.tickers).toEqual(["ACME", null]);
  });

  it.each([
    ["text that is not JSON", "not json"],
    ["an array root", "[1,2]"],
    ["a string root", '"ACME"'],
    ["a literal null", "null"],
    ["an empty body", ""],
    ["a ticker list that is a string", '{"tickers":"ACME"}'],
    ["a ticker that is a number", '{"tickers":[5]}'],
    ["a date that is not yyyy-MM-dd", '{"from":"2026-1-5"}'],
    ["a date with a time", '{"from":"2026-01-05T00:00:00"}'],
    ["a day the month does not have", '{"to":"2026-02-30"}'],
    ["a date that is a number", '{"to":20260105}'],
    ["cash that is a boolean", '{"startingCash":true}'],
    ["cash that is not a number in a string", '{"startingCash":"lots"}'],
    ["cash past the decimal range", '{"startingCash":1e40}'],
    ["a rule set id with a fraction", '{"ruleSetId":1.5}'],
    ["a rule set id with an exponent", '{"ruleSetId":1e2}'],
    ["a rule set id past a long", '{"ruleSetId":9223372036854775808}'],
    ["trailing text", '{"tickers":["ACME"]} x'],
  ])("should not read %s as a request", (_name, body) => {
    expect(parseBacktestRequest(body)).toBeNull();
  });

  it("should read the longest and shortest longs as rule set ids", () => {
    expect(parseBacktestRequest('{"ruleSetId":9223372036854775807}')?.ruleSetId).toBe("9223372036854775807");
    expect(parseBacktestRequest('{"ruleSetId":-9223372036854775808}')?.ruleSetId).toBe("-9223372036854775808");
  });
});
