import '../../i18n-preload';

import { describe, expect, test } from 'bun:test';
import * as dbSchema from '@scani/db/schema';
import { CategoryBudgetService, CategorySpendingService } from '@scani/domain/services';
import type { CategorySpendingReport } from '@scani/shared';
import { addUiLocale, setUiLanguage, uiI18n } from '@scani/ui/i18n';
import { toExportBlob } from '@scani/ui/v3/lib/export/format';
import { eq } from 'drizzle-orm';
import i18n, { createInstance } from 'i18next';
import { withRolloverFixture } from '../../../../../../packages/business/domain/test/helpers/rollover';
import shellar from '../../../src/i18n/locales/ar.json';
import shellen from '../../../src/i18n/locales/en.json';
import shelles from '../../../src/i18n/locales/es.json';
import shellfr from '../../../src/i18n/locales/fr.json';
import shellid from '../../../src/i18n/locales/id.json';
import shellja from '../../../src/i18n/locales/ja.json';
import shellpt from '../../../src/i18n/locales/pt.json';
import shellru from '../../../src/i18n/locales/ru.json';
import shellzh from '../../../src/i18n/locales/zh.json';
import v3ar from '../../../src/v3/i18n/locales/ar.json';
import v3en from '../../../src/v3/i18n/locales/en.json';
import v3es from '../../../src/v3/i18n/locales/es.json';
import v3fr from '../../../src/v3/i18n/locales/fr.json';
import v3id from '../../../src/v3/i18n/locales/id.json';
import v3ja from '../../../src/v3/i18n/locales/ja.json';
import v3pt from '../../../src/v3/i18n/locales/pt.json';
import v3ru from '../../../src/v3/i18n/locales/ru.json';
import v3zh from '../../../src/v3/i18n/locales/zh.json';
import {
  categorySpendingExportRows,
  categorySpendingExportWorkbook,
} from '../../../src/v3/lib/category-spending-export';

const TOKEN = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const ROOT = '20000000-0000-4000-8000-000000000001';
const SECOND = '20000000-0000-4000-8000-000000000002';
const input = { month: '2026-01' };
const t = i18n.getFixedT('en');
const actual = '123.000000000000000001';
const remaining = '-23.000000000000000001';

function report(): CategorySpendingReport {
  return {
    month: input.month,
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-02-01T00:00:00.000Z',
    effectiveTo: '2026-02-01T00:00:00.000Z',
    generatedAt: '2026-12-07T00:00:00.000Z',
    accounts: [{ id: ROOT, name: 'PRIVATE ACCOUNT MUST NOT EXPORT', isActive: true }],
    currencies: [
      {
        tokenId: TOKEN,
        symbol: 'USD',
        name: 'Dollar',
        total: actual,
        count: 2,
        unreviewedCount: 0,
        categories: [{ categoryId: ROOT, name: '-1+1', color: null, total: actual, count: 2 }],
      },
    ],
    budgets: [
      {
        categoryId: ROOT,
        categoryName: '-1+1',
        categoryColor: null,
        tokenId: TOKEN,
        symbol: 'USD',
        tokenName: 'Dollar',
        tokenActive: false,
        limit: '100',
        actual,
        remaining,
        count: 2,
      },
    ],
    excludedSplitCount: 3,
    excludedUnclassifiedCount: 4,
    detail: null,
  };
}
const workbook = (data = report(), format: 'csv' | 'xlsx' = 'csv', hideAmounts = false) =>
  categorySpendingExportWorkbook(input, data, t, { format, hideAmounts });

async function xmlEntries(blob: Blob): Promise<Map<string, string>> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  expect(end).toBeGreaterThanOrEqual(0);
  let offset = view.getUint32(end + 16, true);
  const entries = new Map<string, string>();
  for (let i = 0; i < view.getUint16(end + 10, true); i += 1) {
    expect(view.getUint32(offset, true)).toBe(0x02014b50);
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.slice(offset + 46, offset + 46 + nameLength));
    const local = view.getUint32(offset + 42, true);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const payload = new Blob([bytes.slice(start, start + size)]);
    expect([0, 8]).toContain(method);
    const text =
      method === 0
        ? await payload.text()
        : await new Response(
            payload.stream().pipeThrough(new DecompressionStream('deflate-raw'))
          ).text();
    entries.set(name, text);
    offset +=
      46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
  }
  return entries;
}

describe('monthly overview workbook', () => {
  test('exports exact server figures and all eleven columns in the accepted order', () => {
    const book = workbook();
    expect(book.sheets).toHaveLength(1);
    expect(book.sheets[0]!.headers).toEqual([
      'Month',
      'Category kind',
      'Category',
      'Category ID',
      'Currency',
      'Currency name',
      'Currency ID',
      'Recorded spending',
      'Monthly limit',
      'Remaining',
      'Transaction count',
    ]);
    expect(book.sheets[0]!.rows[0]).toMatchObject([
      { kind: 'text', value: '2026-01' },
      { kind: 'text', value: 'root' },
      { kind: 'text', value: '-1+1' },
      { kind: 'text', value: ROOT },
      { kind: 'text', value: 'USD' },
      { kind: 'text', value: 'Dollar' },
      { kind: 'text', value: TOKEN },
      { kind: 'number', value: actual },
      { kind: 'number', value: '100' },
      { kind: 'number', value: remaining },
      { kind: 'number', value: '2' },
    ]);
    expect(book.sheets[0]!.totalColumns?.some(Boolean)).toBe(false);
    expect(JSON.stringify(book.provenance)).not.toContain('PRIVATE ACCOUNT');
    expect(book.provenance.generatedAt.toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });

  test('unions UUIDs rather than labels, retaining uncategorized and budget-only inactive identities', () => {
    const data = report();
    data.currencies[0]!.categories.push({
      categoryId: null,
      name: null,
      color: null,
      total: '1',
      count: 1,
    });
    data.budgets!.push({
      ...data.budgets![0]!,
      categoryId: SECOND,
      tokenId: OTHER,
      actual: '0',
      limit: '0',
      remaining: '0',
      count: 0,
    });
    const sheet = workbook(data).sheets[0]!;
    expect(sheet.rows).toHaveLength(3);
    expect(sheet.rows.map((row) => [row[1], row[3], row[6]])).toMatchObject([
      [{ value: 'root' }, { value: ROOT }, { value: TOKEN }],
      [{ value: 'uncategorized' }, { kind: 'blank' }, { value: TOKEN }],
      [{ value: 'root' }, { value: SECOND }, { value: OTHER }],
    ]);
    expect(sheet.rows[1]![8]).toEqual({ kind: 'blank' });
    expect(sheet.rows[1]![9]).toEqual({ kind: 'blank' });
    expect(sheet.rows[2]![8]).toMatchObject({ kind: 'number', value: '0' });
  });

  test('empty differs from budget-only, and unconfigured zero-spend roots add no rows', () => {
    const data = report();
    data.currencies = [];
    expect(categorySpendingExportRows(input, data)).toHaveLength(1);
    data.budgets = [];
    expect(categorySpendingExportRows(input, data)).toEqual([]);
    expect(() => workbook(data)).toThrow();
    data.currencies = [
      {
        ...report().currencies[0]!,
        categories: [{ categoryId: ROOT, name: 'Empty', color: null, total: '0', count: 7 }],
      },
    ];
    expect(categorySpendingExportRows(input, data)).toEqual([]);
  });

  test('refuses a wider scope, wrong month, absent budget envelope or financial mismatch', () => {
    for (const forged of [
      { ...input, accountId: ROOT },
      { ...input, detail: { tokenId: TOKEN, category: ROOT, offset: 0 } },
      { ...input, unexpected: true },
    ]) {
      expect(() => categorySpendingExportRows(forged, report())).toThrow();
    }
    for (const change of [
      (data: CategorySpendingReport) => {
        data.month = '2026-02';
      },
      (data: CategorySpendingReport) => {
        data.budgets = null;
      },
      (data: CategorySpendingReport) => {
        data.budgets![0]!.actual = '124';
      },
      (data: CategorySpendingReport) => {
        data.budgets![0]!.count = 3;
      },
      (data: CategorySpendingReport) => {
        data.budgets![0]!.remaining = 'NaN';
      },
      (data: CategorySpendingReport) => {
        data.budgets!.push(data.budgets![0]!);
      },
    ]) {
      const data = report();
      change(data);
      expect(() => workbook(data)).toThrow();
    }
  });

  test('actual CSV bytes retain precision, signed numbers, quoting and safe text', async () => {
    for (const separator of [',', ';'] as const) {
      const book = workbook();
      const blob = await toExportBlob(book, 'csv', separator);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([239, 187, 191]);
      const text = await blob.text();
      expect(text).toContain(actual);
      expect(text).toContain(remaining);
      expect(text).toContain("'-1+1");
      expect(text).not.toContain('PRIVATE ACCOUNT');
      expect(text).toContain(`# Rows: 1`);
      expect(text).toContain(['Month', 'Category kind', 'Category'].join(separator));
    }
  });

  test('normalizes user labels as text and quotes Unicode/multiline fields for either separator', async () => {
    const data = report();
    const name = '  =SUM("Гроші";1)\nمرحبا  ';
    data.currencies[0]!.categories[0]!.name = name;
    data.budgets![0]!.categoryName = name;
    for (const separator of [',', ';'] as const) {
      const text = await (await toExportBlob(workbook(data), 'csv', separator)).text();
      expect(text).toContain('"\'=SUM(""Гроші"";1)\nمرحبا"');
    }
  });

  test('sorts identities deterministically by code point without looking at amounts', () => {
    const data = report();
    data.budgets = [];
    data.currencies[0]!.categories = [
      { categoryId: ROOT, name: '\u{10000}', color: null, total: '1', count: 1 },
      { categoryId: SECOND, name: '\ue000', color: null, total: '900', count: 1 },
    ];
    expect(categorySpendingExportRows(input, data).map((row) => row.categoryId)).toEqual([
      SECOND,
      ROOT,
    ]);
  });

  test('XLSX XML retains exact fallback text, numeric nine-place scale and no formulas', async () => {
    const data = report();
    data.budgets![0]!.limit = '0.000000001';
    const entries = await xmlEntries(await toExportBlob(workbook(data, 'xlsx'), 'xlsx', ','));
    const xml = [...entries.values()].join('\n');
    expect(xml).toContain(actual);
    expect(xml).toContain(remaining);
    expect(xml).toContain('0.000000000');
    expect(xml).not.toMatch(/<f(?:[ >])/);
    expect(entries.has('xl/worksheets/sheet2.xml')).toBe(true);
  });

  test('CSV preserves above30-decimal values; unhidden XLSX refuses and masked XLSX omits them', async () => {
    const data = report();
    const precise = '0.1234567890123456789012345678901';
    data.currencies[0]!.categories[0]!.total = precise;
    data.budgets![0]!.actual = precise;
    data.budgets![0]!.limit = '97.654321';
    expect(await (await toExportBlob(workbook(data), 'csv', ',')).text()).toContain(precise);
    expect(() => workbook(data, 'xlsx')).toThrow();
    const hidden = workbook(data, 'xlsx', true);
    const xml = [...(await xmlEntries(await toExportBlob(hidden, 'xlsx', ','))).values()].join(
      '\n'
    );
    expect(xml).not.toContain(precise);
    expect(xml).not.toContain(remaining);
    expect(xml).not.toContain('97.654321');
    expect(hidden.sheets[0]!.rows[0]!.filter((cell) => cell.kind === 'number')).toMatchObject([
      { value: '2' },
    ]);
    expect(hidden.sheets[0]!.headers).not.toContain('Monthly limit');
    expect(hidden.provenance.amountsWithheld).toBe(true);
  });
});

test('all nine locales produce actual CSV bytes and XLSX XML from own resources without fallback', async () => {
  const bundles = {
    ar: { ...shellar, ...v3ar },
    en: { ...shellen, ...v3en },
    es: { ...shelles, ...v3es },
    fr: { ...shellfr, ...v3fr },
    id: { ...shellid, ...v3id },
    ja: { ...shellja, ...v3ja },
    pt: { ...shellpt, ...v3pt },
    ru: { ...shellru, ...v3ru },
    zh: { ...shellzh, ...v3zh },
  };
  const previous = uiI18n.language;
  const fallback = uiI18n.options.fallbackLng;
  uiI18n.options.fallbackLng = false;
  try {
    for (const [language, bundle] of Object.entries(bundles)) {
      const app = createInstance();
      await app.init({
        lng: language,
        fallbackLng: false,
        resources: { [language]: { translation: bundle } },
        interpolation: { escapeValue: false },
      });
      addUiLocale(language, { ui: bundle.ui });
      await setUiLanguage(language);
      const fixed = app.getFixedT(language);
      const data = report();
      data.currencies[0]!.categories.push({
        categoryId: null,
        name: null,
        color: null,
        total: '1',
        count: 1,
      });
      const labels = bundle.v3.spending.export;
      expect(
        app.exists('v3.spending.export.overviewOnly', { lng: language, fallbackLng: false })
      ).toBe(true);
      expect(fixed('v3.spending.export.overviewOnly')).toBe(labels.overviewOnly);
      for (const key of Object.keys(labels.column))
        expect(
          app.exists(`v3.spending.export.column.${key}`, { lng: language, fallbackLng: false })
        ).toBe(true);
      for (const format of ['csv', 'xlsx'] as const) {
        const book = categorySpendingExportWorkbook(input, data, fixed, {
          format,
          hideAmounts: false,
        });
        const modern = categorySpendingExportWorkbook(
          { ...input, budgetContract: 'rollover-v1' },
          rolloverReport(),
          fixed,
          { format, hideAmounts: false }
        );
        expect(modern.sheets[0]!.headers).toContain(labels.column.carry);
        expect(modern.sheets[0]!.headers).toContain(labels.column.available);
        const modernBlob = await toExportBlob(modern, format, ';');
        const modernBytes =
          format === 'csv'
            ? await modernBlob.text()
            : [...(await xmlEntries(modernBlob)).values()].join('');
        expect(modernBytes).toContain(labels.column.carry);
        expect(modernBytes).toContain('20.000000000000000001');
        expect(modernBytes).not.toMatch(/(?:v3\.spending\.|v3\.budgets\.|ui\.export\.|\{\{)/);
        const blob = await toExportBlob(book, format, ';');
        const artifact =
          format === 'csv' ? await blob.text() : [...(await xmlEntries(blob)).values()].join('');
        expect(artifact).toContain(labels.column.actual);
        expect(artifact).toContain(fixed('v3.categories.uncategorized'));
        expect(artifact).toContain(actual);
        expect(artifact).toContain(remaining);
        expect(artifact).not.toMatch(/(?:v3\.spending\.|ui\.export\.|\{\{)/);
        expect(artifact).not.toContain('PRIVATE ACCOUNT');
        expect(book.provenance.scope).toContain(input.month);
        if (format === 'xlsx') expect(artifact).toContain(labels.precisionNote);
      }
    }
  } finally {
    uiI18n.options.fallbackLng = fallback;
    await setUiLanguage(previous);
  }
});

function rolloverReport(): CategorySpendingReport {
  const data = report();
  const budgets = data.budgets!;
  data.budgets = null;
  data.budgetContract = 'rollover-v1';
  data.budgetState = {
    status: 'ok',
    rows: budgets.map((budget) => ({
      ...budget,
      rolloverEnabled: true,
      carryIn: '20.000000000000000001',
      available: '120.000000000000000001',
      remaining: '-3',
      chainStartMonth: '2025-12',
      chainMonthCount: 2,
    })),
  };
  return data;
}
test('rollover-v1 exports captured exact carry availability settings and basis with every financial column withheld together', () => {
  const selected = { ...input, budgetContract: 'rollover-v1' as const };
  const data = rolloverReport();
  const book = categorySpendingExportWorkbook(selected, data, t, {
    format: 'csv',
    hideAmounts: false,
  });
  const sheet = book.sheets[0]!;
  for (const header of [
    'Incoming carry',
    'Available',
    'Rollover enabled',
    'Chain starts',
    'Chain months',
  ])
    expect(sheet.headers).toContain(header);
  const text = JSON.stringify(sheet.rows);
  expect(text).toContain('20.000000000000000001');
  expect(text).toContain('120.000000000000000001');
  expect(text).toContain('2025-12');
  const hidden = categorySpendingExportWorkbook(selected, data, t, {
    format: 'csv',
    hideAmounts: true,
  }).sheets[0]!;
  for (const header of [
    'Recorded spending',
    'Monthly limit',
    'Remaining',
    'Incoming carry',
    'Available',
  ])
    expect(hidden.headers).not.toContain(header);
  expect(JSON.stringify(hidden.rows)).not.toContain('120.000000000000000001');
});
test('v1 refuses legacy cached and blocked rows instead of exporting base-only financial values', () => {
  const selected = { ...input, budgetContract: 'rollover-v1' as const };
  expect(() => categorySpendingExportRows(selected, report())).toThrow();
  const blocked = rolloverReport();
  blocked.budgetState = { status: 'work-limit', bases: [], workLimit: 10000 };
  expect(() => categorySpendingExportRows(selected, blocked)).toThrow();
  const invalid = rolloverReport();
  if (invalid.budgetState?.status === 'ok') invalid.budgetState.rows[0]!.carryIn = 'NaN';
  expect(() => categorySpendingExportRows(selected, invalid)).toThrow();
});

test('carry precision keeps CSV exact, refuses unhidden XLSX beyond its scale, and disappears from hidden XLSX', async () => {
  const data = rolloverReport(),
    selected = { ...input, budgetContract: 'rollover-v1' as const };
  if (data.budgetState?.status !== 'ok') throw new Error('Expected complete snapshot');
  data.budgetState.rows[0]!.carryIn = '0.0000000000000000000000000000001';
  data.budgetState.rows[0]!.available = '100.0000000000000000000000000000001';
  const csv = categorySpendingExportWorkbook(selected, data, t, {
    format: 'csv',
    hideAmounts: false,
  });
  expect(await (await toExportBlob(csv, 'csv', ',')).text()).toContain(
    '100.0000000000000000000000000000001'
  );
  expect(() =>
    categorySpendingExportWorkbook(selected, data, t, { format: 'xlsx', hideAmounts: false })
  ).toThrow();
  const hidden = categorySpendingExportWorkbook(selected, data, t, {
    format: 'xlsx',
    hideAmounts: true,
  });
  const xml = [...(await xmlEntries(await toExportBlob(hidden, 'xlsx', ','))).values()].join('');
  expect(xml).not.toContain('100.0000000000000000000000000000001');
  expect(hidden.sheets[0]!.headers).not.toContain('Incoming carry');
  expect(hidden.sheets[0]!.headers).not.toContain('Available');
});

test('public B settings feed exact captured exports and live history without collapsing native UUIDs', async () => {
  await withRolloverFixture(async (f, db) =>
    withRolloverFixture(async (other) => {
      try {
        const budgets = new CategoryBudgetService(),
          spending = new CategorySpendingService();
        await db
          .update(dbSchema.tokens)
          .set({ symbol: f.token.symbol, marketSegment: 'synthetic-export-other' })
          .where(eq(dbSchema.tokens.id, other.token.id));
        for (const month of ['2026-01', '2026-02', '2026-03'])
          await budgets.set(f.user.id, {
            month,
            categoryId: f.food.id,
            tokenId: f.token.id,
            limit: '100',
            rolloverEnabled: month !== '2026-01',
          });
        await budgets.set(f.user.id, {
          month: '2026-02',
          categoryId: f.food.id,
          tokenId: other.token.id,
          limit: '7',
          rolloverEnabled: true,
        });
        const first = await f.row({ categoryId: f.child.id, quantity: '-80' });
        await f.row({
          categoryId: f.food.id,
          quantity: '-80',
          occurredAt: new Date('2026-02-15T00:00:00Z'),
        });
        await f.row({
          categoryId: f.food.id,
          quantity: '40',
          kind: 'deposit',
          ledgerKind: 'inflow',
        });
        const selected = { month: '2026-02', budgetContract: 'rollover-v1' as const };
        const captured = await spending.read(f.user.id, selected);
        const rows = categorySpendingExportRows(selected, captured);
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((row) => row.tokenId)).size).toBe(2);
        expect(new Set(rows.map((row) => row.symbol)).size).toBe(1);
        expect(rows.find((row) => row.tokenId === f.token.id)).toMatchObject({
          limit: '100',
          actual: '80',
          carryIn: '20',
          available: '120',
          remaining: '40',
          rolloverEnabled: true,
          chainStartMonth: '2026-01',
          chainMonthCount: 2,
        });
        expect(rows.find((row) => row.tokenId === other.token.id)).toMatchObject({
          limit: '7',
          actual: '0',
          carryIn: '0',
          available: '7',
          remaining: '7',
          chainMonthCount: 1,
        });
        expect(
          (await spending.read(f.user.id, { month: '2026-03', budgetContract: 'rollover-v1' }))
            .budgetState
        ).toMatchObject({ status: 'ok', rows: [{ available: '140' }] });
        await db
          .update(dbSchema.holdingTransactions)
          .set({ quantity: '-90' })
          .where(eq(dbSchema.holdingTransactions.id, first.id));
        expect((await spending.read(f.user.id, selected)).budgetState).toMatchObject({
          status: 'ok',
          rows: expect.arrayContaining([
            expect.objectContaining({ tokenId: f.token.id, available: '110' }),
          ]),
        });
        expect(
          (await spending.read(f.user.id, { month: '2026-03', budgetContract: 'rollover-v1' }))
            .budgetState
        ).toMatchObject({ status: 'ok', rows: [{ available: '130' }] });
        const artifacts: Record<string, unknown>[] = [];
        for (const format of ['csv', 'xlsx'] as const) {
          const book = categorySpendingExportWorkbook(selected, captured, t, {
            format,
            hideAmounts: false,
          });
          expect(book.provenance.generatedAt.toISOString()).toBe(
            new Date(captured.generatedAt).toISOString()
          );
          const sheet = book.sheets[0]!,
            record = sheet.rows.find(
              (row) => row[6]?.kind === 'text' && row[6].value === f.token.id
            )!;
          for (const [header, value] of [
            ['Recorded spending', '80'],
            ['Monthly limit', '100'],
            ['Remaining', '40'],
            ['Incoming carry', '20'],
            ['Available', '120'],
          ])
            expect(record[sheet.headers.indexOf(header!)]).toMatchObject({ kind: 'number', value });
          const blob = await toExportBlob(book, format, ',');
          const artifact =
            format === 'csv' ? await blob.text() : [...(await xmlEntries(blob)).values()].join('');
          expect(artifact).toContain(f.token.id);
          expect(artifact).toContain(other.token.id);
          const hidden = categorySpendingExportWorkbook(selected, captured, t, {
            format,
            hideAmounts: true,
          });
          expect(hidden.sheets[0]!.headers).not.toContain('Incoming carry');
          expect(hidden.sheets[0]!.headers).not.toContain('Available');
          artifacts.push({
            format,
            bytes: blob.size,
            sha256: new Bun.CryptoHasher('sha256').update(await blob.arrayBuffer()).digest('hex'),
          });
        }
        await budgets.set(f.user.id, {
          month: '2026-03',
          categoryId: f.food.id,
          tokenId: f.token.id,
          limit: '0',
        });
        expect(
          (await spending.read(f.user.id, { month: '2026-03', budgetContract: 'rollover-v1' }))
            .budgetState
        ).toMatchObject({
          status: 'ok',
          rows: [{ limit: '0', available: '30', rolloverEnabled: true }],
        });
        await budgets.set(f.user.id, {
          month: '2026-03',
          categoryId: f.food.id,
          tokenId: f.token.id,
          limit: null,
        });
        expect(
          (await spending.read(f.user.id, { month: '2026-03', budgetContract: 'rollover-v1' }))
            .budgetState
        ).toMatchObject({ status: 'ok', rows: [] });
        console.info(
          'rollover-B-public-export-evidence',
          JSON.stringify({
            capturedAt: captured.generatedAt,
            rows,
            artifacts,
            fixtureOrigin:
              'invented design100/80, historical90, separate UUID base7; zero versus absence',
          })
        );
      } finally {
        await db
          .delete(dbSchema.monthlyCategoryBudgets)
          .where(eq(dbSchema.monthlyCategoryBudgets.userId, f.user.id));
      }
    })
  );
});
