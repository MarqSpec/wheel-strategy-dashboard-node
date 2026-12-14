import { describe, expect, it } from "vitest";

import { alpacaOptionsFrom, readAlpacaSettings } from "../market-data/alpaca/alpaca-options.js";
import { DateOnly } from "../market-data/date-only.js";
import { Decimal } from "../rules/decimal.js";
import { syntheticAlpacaKeyId, syntheticAlpacaSecret } from "../test/credentials.js";
import { backtestFeed, defaultBacktestDataOptions, retentionCutoff, toSettings } from "./backtest-data-options.js";
import { BacktestDataSettings, BacktestFeeds } from "./backtest-data-request.js";

// Ports the .NET version's BacktestDataRequestTests: the spread and the assumptions a run on cached data records
// (FR-13, FR-14).

// The .NET version's `BacktestService.MaxDays`: the longest range one run may cover. The service is not ported yet.
const maxBacktestDays = 1096;

// The feed `AddBacktestApi` picks: the same choice `createMarketDataProvider` makes from the Alpaca settings.
function feedFor(env: NodeJS.ProcessEnv): string {
  return backtestFeed(alpacaOptionsFrom(readAlpacaSettings(env)));
}

describe("BacktestDataSettings", () => {
  it("SpreadOf should be five percent of mid when the settings are the defaults", () => {
    expect(new BacktestDataSettings().spreadOf(Decimal.parse("2.40")).equals(Decimal.parse("0.12"))).toBe(true);
  });

  it("Assumptions should name the spread, the rate and the window when a run records them", () => {
    const assumptions = new BacktestDataSettings({
      riskFreeRate: Decimal.parse("0.045"),
      spreadPercent: Decimal.parse("7.5"),
    }).assumptions(45);

    expect(assumptions).toContain(
      "No historical option quotes: each bar's close is taken as mid, with a spread of 7.5% of mid applied.",
    );
    expect(assumptions.some((a) => a.includes("at a 4.5% risk-free rate"))).toBe(true);
    expect(
      assumptions.some((a) =>
        a.startsWith(
          "Each contract is used from 45 days before expiry, from the first session its strike was within 30%",
        ),
      ),
    ).toBe(true);
    expect(assumptions.some((a) => a.startsWith("Today's session is not used"))).toBe(true);
    expect(assumptions).toContain("Bars are cached for the synthetic feed; a different feed is loaded on its own.");
  });

  it("RetentionCutoff should keep the session exactly three years ago when the window is the default", () => {
    const today = DateOnly.of(2026, 7, 1);

    expect(defaultBacktestDataOptions.retentionYears).toBe(3);
    expect(retentionCutoff(defaultBacktestDataOptions, today)).toEqual(DateOnly.of(2023, 7, 1));
    expect(retentionCutoff({ ...defaultBacktestDataOptions, retentionYears: 2 }, today)).toEqual(
      DateOnly.of(2024, 7, 1),
    );
  });

  // The default keeps the longest range one run may cover, so a run's first session is not purged under it.
  it("RetentionCutoff should cover a longest run when the window is the default", () => {
    const today = DateOnly.of(2026, 7, 1);

    expect(retentionCutoff(defaultBacktestDataOptions, today).dayNumber).toBeLessThanOrEqual(
      today.addDays(-(maxBacktestDays - 1)).dayNumber,
    );
  });

  it("RetentionCutoff should fall on the twenty-eighth when today is the twenty-ninth of February", () => {
    expect(retentionCutoff(defaultBacktestDataOptions, DateOnly.of(2028, 2, 29))).toEqual(DateOnly.of(2025, 2, 28));
  });

  it("Feed should stay the default when a stored run has no feed", () => {
    const settings = BacktestDataSettings.fromJson('{"riskFreeRate":0.04,"spreadPercent":5,"strikeBandPercent":30}');

    expect(settings.feed).toBe(BacktestFeeds.synthetic);
    expect(toSettings(defaultBacktestDataOptions, BacktestFeeds.synthetic).feed).toBe(BacktestFeeds.synthetic);
    expect(BacktestFeeds.alpaca("delayed_sip", "indicative")).toBe("alpaca:sip/indicative");
  });

  it("AddBacktestApi should use the synthetic key when no Alpaca key is configured", () => {
    expect(feedFor({})).toBe(BacktestFeeds.synthetic);
  });

  it("AddBacktestApi should use the Alpaca key when Alpaca credentials are configured", () => {
    expect(
      feedFor({
        Alpaca__KeyId: syntheticAlpacaKeyId("0007"),
        Alpaca__SecretKey: syntheticAlpacaSecret("0007"),
        Alpaca__StockFeed: "delayed_sip",
        Alpaca__OptionFeed: "opra",
      }),
    ).toBe("alpaca:sip/opra");
  });

  // Not in the .NET suite: the JSON a run stores reads back to the same settings.
  it("should read back the JSON it writes", () => {
    const settings = new BacktestDataSettings({ riskFreeRate: Decimal.parse("0.045"), feed: "alpaca:sip/opra" });

    expect(BacktestDataSettings.fromJson(settings.toJson()).equals(settings)).toBe(true);
    expect(settings.toJson()).toBe(
      '{"riskFreeRate":0.045,"spreadPercent":5,"strikeBandPercent":30,"feed":"alpaca:sip/opra"}',
    );
  });
});
