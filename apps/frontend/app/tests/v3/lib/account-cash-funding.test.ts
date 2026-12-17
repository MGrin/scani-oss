import '../../i18n-preload';
import { expect, test } from 'bun:test';
import { formatAccountCashFundingAmount } from '../../../src/v3/lib/account-cash-funding';

for (const language of ['en', 'ar', 'es', 'fr', 'id', 'ja', 'pt', 'ru', 'zh'])
  test(`exact ${language} integers/fractions/signs preserve every recorded digit`, () => {
    const value = '999999999999999.000000000000000001';
    const result = formatAccountCashFundingAmount(value, language);
    const digits = Array.from({ length: 10 }, (_, n) =>
      new Intl.NumberFormat(language, { useGrouping: false }).format(n)
    );
    let plain = result;
    for (const [n, glyph] of digits.entries()) plain = plain.replaceAll(glyph, String(n));
    expect(plain.replace(/[^0-9]/g, '')).toBe('999999999999999000000000000000001');
    expect(formatAccountCashFundingAmount('-0.000000000000000001', language)).toContain(digits[1]!);
    expect(formatAccountCashFundingAmount('0', language)).toBe(digits[0]!);
  });
for (const value of ['1e10', 'NaN', 'Infinity', '-0', '00.1', '1.0'])
  test(`malformed amount ${value} refuses`, () =>
    expect(() => formatAccountCashFundingAmount(value, 'en')).toThrow());
