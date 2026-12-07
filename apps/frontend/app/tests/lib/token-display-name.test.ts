import '../i18n-preload';
import { expect, test } from 'bun:test';
import i18n from 'i18next';
import { tokenDisplayName } from '../../src/lib/utils';

test('a valid non-ISO fiat keeps its stored name without crashing the currency picker', () => {
  expect(
    tokenDisplayName(i18n.t, { symbol: 'TEST-FIAT', name: 'Synthetic fiat', typeCode: 'fiat' })
  ).toBe('Synthetic fiat');
  expect(
    tokenDisplayName(i18n.t, { symbol: 'USD', name: 'Stored dollar name', typeCode: 'fiat' })
  ).toBe('US Dollar');
});
