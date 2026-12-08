import { OptionRight } from "../types.js";

export interface BlackScholesPrice {
  readonly price: number;
  readonly delta: number;
}

/** European Black-Scholes-Merton price and delta, used to give the synthetic chain coherent prices. */
export const BlackScholes = {
  price(
    right: OptionRight,
    spot: number,
    strike: number,
    years: number,
    rate: number,
    dividendYield: number,
    volatility: number,
  ): BlackScholesPrice {
    if (years <= 0 || volatility <= 0) {
      const intrinsic = right === OptionRight.call ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
      const atExpiryDelta = intrinsic > 0 ? (right === OptionRight.call ? 1 : -1) : 0;
      return { price: intrinsic, delta: atExpiryDelta };
    }

    const sqrtT = Math.sqrt(years);
    const d1 =
      (Math.log(spot / strike) + (rate - dividendYield + (volatility * volatility) / 2) * years) / (volatility * sqrtT);
    const d2 = d1 - volatility * sqrtT;
    const spotDiscount = Math.exp(-dividendYield * years);
    const strikeDiscount = Math.exp(-rate * years);
    if (right === OptionRight.call) {
      return {
        price: spot * spotDiscount * cdf(d1) - strike * strikeDiscount * cdf(d2),
        delta: spotDiscount * cdf(d1),
      };
    }
    return {
      price: strike * strikeDiscount * cdf(-d2) - spot * spotDiscount * cdf(-d1),
      delta: spotDiscount * (cdf(d1) - 1),
    };
  },
};

/** Standard normal CDF via erf (Abramowitz and Stegun 7.1.26). */
function cdf(x: number): number {
  const z = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}
