const PATTERN = /^[A-Z][A-Z0-9.]{0,9}$/;

/** A US stock or ETF symbol: a letter, then up to nine letters, digits or dots, upper-cased. */
export class Ticker {
  readonly value: string;

  private constructor(value: string) {
    this.value = value;
  }

  static parse(raw: string): Ticker {
    const ticker = Ticker.tryParse(raw);
    if (ticker === undefined) {
      throw new Error("Validation: not a valid ticker symbol.");
    }
    return ticker;
  }

  static tryParse(raw: string | undefined): Ticker | undefined {
    const candidate = raw?.trim().toUpperCase();
    if (candidate === undefined || !PATTERN.test(candidate)) {
      return undefined;
    }
    return new Ticker(candidate);
  }

  toString(): string {
    return this.value;
  }
}
