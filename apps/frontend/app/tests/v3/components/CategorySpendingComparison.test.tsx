import '../../i18n-preload';
import { expect, test } from 'bun:test';
import type { CategorySpendingComparison as Comparison } from '@scani/shared';
import { createInstance } from 'i18next';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { CategorySpendingComparison } from '../../../src/v3/components/categories/CategorySpendingComparison';
import ar from '../../../src/v3/i18n/locales/ar.json';
import en from '../../../src/v3/i18n/locales/en.json';
import es from '../../../src/v3/i18n/locales/es.json';
import fr from '../../../src/v3/i18n/locales/fr.json';
import id from '../../../src/v3/i18n/locales/id.json';
import ja from '../../../src/v3/i18n/locales/ja.json';
import pt from '../../../src/v3/i18n/locales/pt.json';
import ru from '../../../src/v3/i18n/locales/ru.json';
import zh from '../../../src/v3/i18n/locales/zh.json';

const window = {
  fromInclusive: '2026-03-01T00:00:00.000Z',
  monthEndExclusive: '2026-04-01T00:00:00.000Z',
  effectiveTo: '2026-03-31T12:00:00.000Z',
  effectiveToInclusive: true,
  durationMs: 2635200000,
};
const pair = {
  primaryTotal: '123456789012345678901234567890.004',
  comparisonTotal: '0.000000000000000001',
  delta: '123456789012345678901234567890.003999999999999999',
  primaryCount: 2,
  comparisonCount: 1,
  primaryUnreviewedCount: 1,
  comparisonUnreviewedCount: 0,
};
const report: Comparison = {
  month: '2026-03',
  compareMonth: '2026-02',
  accountId: null,
  generatedAt: window.effectiveTo,
  windowMode: 'month-to-date',
  comparisonCapped: true,
  unequalDurations: true,
  primaryWindow: window,
  comparisonWindow: {
    ...window,
    fromInclusive: '2026-02-01T00:00:00.000Z',
    monthEndExclusive: '2026-03-01T00:00:00.000Z',
    effectiveTo: '2026-03-01T00:00:00.000Z',
    effectiveToInclusive: false,
    durationMs: 2419200000,
  },
  accounts: [],
  currencies: [
    {
      ...pair,
      tokenId: 'native',
      symbol: 'EUR',
      name: 'Euro',
      categories: [
        { ...pair, categoryId: null, name: null, color: null },
        { ...pair, categoryId: 'root', name: 'Food', color: null, delta: '-0.000000000000000001' },
        { ...pair, categoryId: 'zero', name: 'Zero', color: null, delta: '0' },
      ],
    },
  ],
  primaryExclusions: { splitCount: 0, unclassifiedCount: 0 },
  comparisonExclusions: { splitCount: 0, unclassifiedCount: 0 },
};
function render(data = report) {
  return renderToStaticMarkup(
    <CategorySpendingComparison
      input={{ month: '2026-03', compareMonth: '2026-02' }}
      data={data}
      loading={false}
      onChange={() => {}}
      onOverview={() => {}}
      onRetry={() => {}}
    />
  );
}
test('comparison renders every canonical digit with neutral signed changes and both actual windows', () => {
  const html = render();
  for (const value of [
    pair.primaryTotal,
    pair.comparisonTotal,
    `+${pair.delta}`,
    '−0.000000000000000001',
    '2026-03-31T12:00:00.000Z',
    '2026-03-01T00:00:00.000Z',
    '2635200000',
    '2419200000',
  ])
    expect(html).toContain(value);
  expect(html).toContain('dir="ltr"');
  expect(html).toContain('break-all');
  expect(html).toContain('max="2026-02"');
  expect(html).toContain('Export is available for All accounts in the monthly overview.');
  expect(html).not.toContain('text-success');
  expect(html).not.toContain('+0<');
  expect(html).not.toContain('href=');
});
test('noncanonical financial values fail the whole pair instead of rendering zero', () => {
  for (const bad of ['1e-18', '+1', '-0', '00', '1.0', '', 'NaN']) {
    const html = render({ ...report, currencies: [{ ...report.currencies[0]!, delta: bad }] });
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(pair.primaryTotal);
  }
});

test('loading and a failed whole-pair refresh suppress every stale financial value', () => {
  for (const state of [{ loading: true }, { loading: false, error: 'Synthetic pair failed' }]) {
    const html = renderToStaticMarkup(
      <CategorySpendingComparison
        input={{ month: report.month, compareMonth: report.compareMonth }}
        data={report}
        {...state}
        onChange={() => {}}
        onOverview={() => {}}
        onRetry={() => {}}
      />
    );
    expect(html).not.toContain(pair.primaryTotal);
    expect(html).not.toContain(pair.comparisonTotal);
    expect(html).not.toContain(pair.delta);
  }
});

test('all nine locale labels preserve every financial digit without mutating shared locale state', async () => {
  for (const [language, resource] of Object.entries({ ar, en, es, fr, id, ja, pt, ru, zh })) {
    const instance = createInstance();
    await instance.init({
      lng: language,
      fallbackLng: false,
      resources: { [language]: { translation: resource } },
      interpolation: { escapeValue: false },
    });
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={instance}>
        <div dir={language === 'ar' ? 'rtl' : 'ltr'}>
          <CategorySpendingComparison
            input={{ month: report.month, compareMonth: report.compareMonth }}
            data={report}
            loading={false}
            onChange={() => {}}
            onOverview={() => {}}
            onRetry={() => {}}
          />
        </div>
      </I18nextProvider>
    );
    for (const text of [
      resource.v3.spending.compare.title,
      resource.v3.spending.compare.primary,
      resource.v3.spending.compare.comparison,
      resource.v3.spending.compare.change,
      pair.primaryTotal,
      pair.comparisonTotal,
      `+${pair.delta}`,
      '−0.000000000000000001',
      '2635200000',
      '2419200000',
    ])
      expect(html).toContain(text);
    if (language === 'ar') expect(html).toContain('dir="rtl"');
  }
});
