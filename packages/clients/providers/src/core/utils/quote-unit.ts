/**
 * The unit a price source says its figure is in.
 *
 * An exchange does not name one: London quotes most shares in pence, and
 * others in pounds, dollars or euros. So the unit is the one sent with the
 * price, never one derived from the symbol.
 */
export interface QuoteUnit {
  /** ISO 4217 code of the whole currency. */
  currency: string;
  /** How many of the quoted unit make one of `currency`. */
  perCurrency: 1 | 100;
}

/**
 * Hundredths, in the spellings Yahoo (`GBp`, `ZAc`, `ILA`) and GOOGLEFINANCE
 * (`GBX`, capitals) use. Case matters: `GBp` is a penny and `GBP` a pound.
 */
const HUNDREDTHS: ReadonlyMap<string, string> = new Map([
  ['GBp', 'GBP'],
  ['GBX', 'GBP'],
  ['ZAc', 'ZAR'],
  ['ZAC', 'ZAR'],
  ['ILA', 'ILS'],
]);

const ISO_CURRENCIES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

/** Null for a code that is absent or unknown: such a price has no known value. */
export function readQuoteUnit(code: unknown): QuoteUnit | null {
  if (typeof code !== 'string') return null;
  const whole = HUNDREDTHS.get(code);
  if (whole) return { currency: whole, perCurrency: 100 };
  return ISO_CURRENCIES.has(code) ? { currency: code, perCurrency: 1 } : null;
}
