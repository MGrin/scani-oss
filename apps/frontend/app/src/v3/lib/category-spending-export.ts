import {
  type CategoryBudgetRolloverComparison,
  type CategorySpendingInput,
  type CategorySpendingReport,
  categoryBudgetSetSchema,
  categorySpendingInputSchema,
} from '@scani/shared';
import { BLANK_CELL, exportCount, exportNumber, exportText } from '@scani/ui/v3/lib/export/cell';
import type { ExportWorkbook } from '@scani/ui/v3/lib/export/format';
import { buildSheet, type ExportField } from '@scani/ui/v3/lib/export/workbook';
import type { TFunction } from 'i18next';

export class CategorySpendingExportError extends Error {
  constructor(readonly code: 'scope' | 'invalid' | 'empty' | 'precision') {
    super(code);
  }
}

interface OverviewRow {
  kind: 'root' | 'uncategorized';
  categoryId: string | null;
  name: string;
  tokenId: string;
  symbol: string;
  tokenName: string;
  actual: string;
  limit: string | null;
  remaining: string | null;
  count: number;
  rolloverEnabled: boolean | null;
  carryIn: string | null;
  available: string | null;
  chainStartMonth: string | null;
  chainMonthCount: number | null;
}

function id(value: string): string {
  const parsed = categoryBudgetSetSchema.shape.tokenId.safeParse(value);
  if (!parsed.success) throw new CategorySpendingExportError('invalid');
  return parsed.data;
}

function amount(value: string, signed = false): string {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) {
    throw new CategorySpendingExportError('invalid');
  }
  const cell = exportNumber(value);
  if (cell.kind !== 'number' || (!signed && cell.value.startsWith('-'))) {
    throw new CategorySpendingExportError('invalid');
  }
  return cell.value;
}

function count(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new CategorySpendingExportError('invalid');
  return value;
}

function compare(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i]!.codePointAt(0)!;
    const y = b[i]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

export function categorySpendingExportRows(
  input: CategorySpendingInput,
  report: CategorySpendingReport
): OverviewRow[] {
  const parsed = categorySpendingInputSchema.safeParse(input);
  if (!parsed.success || parsed.data.accountId || parsed.data.detail) {
    throw new CategorySpendingExportError('scope');
  }
  const supporting = input.budgetContract === 'rollover-v1';
  if (
    report.month !== input.month ||
    report.detail !== null ||
    Boolean(report.budgetContract) !== supporting ||
    (supporting &&
      (report.budgetContract !== 'rollover-v1' ||
        report.budgets !== null ||
        report.budgetState?.status !== 'ok')) ||
    (!supporting && !Array.isArray(report.budgets))
  )
    throw new CategorySpendingExportError('invalid');
  const budgets =
    report.budgetState?.status === 'ok' && supporting ? report.budgetState.rows : report.budgets!;
  const rows = new Map<string, OverviewRow>();
  const tokens = new Set<string>();
  const key = (tokenId: string, categoryId: string | null) =>
    `${tokenId}:${categoryId ?? 'uncategorized'}`;
  for (const currency of report.currencies) {
    const tokenId = id(currency.tokenId);
    if (tokens.has(tokenId)) throw new CategorySpendingExportError('invalid');
    tokens.add(tokenId);
    for (const category of currency.categories) {
      const categoryId = category.categoryId === null ? null : id(category.categoryId);
      const tuple = key(tokenId, categoryId);
      if (rows.has(tuple)) throw new CategorySpendingExportError('invalid');
      rows.set(tuple, {
        kind: categoryId === null ? 'uncategorized' : 'root',
        categoryId,
        name: category.name ?? '',
        tokenId,
        symbol: currency.symbol,
        tokenName: currency.name,
        actual: amount(category.total),
        count: count(category.count),
        limit: null,
        remaining: null,
        rolloverEnabled: null,
        carryIn: null,
        available: null,
        chainStartMonth: null,
        chainMonthCount: null,
      });
    }
  }
  const configured = new Set<string>();
  for (const budget of budgets) {
    const tokenId = id(budget.tokenId);
    const categoryId = id(budget.categoryId);
    const tuple = key(tokenId, categoryId);
    if (configured.has(tuple)) throw new CategorySpendingExportError('invalid');
    configured.add(tuple);
    const actual = amount(budget.actual);
    const total = count(budget.count);
    const bucket = rows.get(tuple);
    if (
      bucket &&
      (bucket.actual !== actual ||
        bucket.count !== total ||
        bucket.name !== budget.categoryName ||
        bucket.symbol !== budget.symbol ||
        bucket.tokenName !== budget.tokenName)
    ) {
      throw new CategorySpendingExportError('invalid');
    }
    const rollover = supporting ? (budget as CategoryBudgetRolloverComparison) : null;
    if (
      rollover &&
      (typeof rollover.rolloverEnabled !== 'boolean' ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(rollover.chainStartMonth) ||
        rollover.chainStartMonth < '1900-01' ||
        rollover.chainStartMonth > input.month ||
        count(rollover.chainMonthCount) < 1)
    )
      throw new CategorySpendingExportError('invalid');
    rows.set(tuple, {
      kind: 'root',
      categoryId,
      name: budget.categoryName,
      tokenId,
      symbol: budget.symbol,
      tokenName: budget.tokenName,
      actual,
      count: total,
      limit: amount(budget.limit),
      remaining: amount(budget.remaining, true),
      rolloverEnabled: rollover?.rolloverEnabled ?? null,
      carryIn: rollover ? amount(rollover.carryIn) : null,
      available: rollover ? amount(rollover.available) : null,
      chainStartMonth: rollover?.chainStartMonth ?? null,
      chainMonthCount: rollover?.chainMonthCount ?? null,
    });
  }
  return [...rows.values()]
    .filter((row) => row.limit !== null || row.actual !== '0')
    .sort(
      (a, b) =>
        compare(a.symbol, b.symbol) ||
        compare(a.tokenId, b.tokenId) ||
        Number(a.kind === 'uncategorized') - Number(b.kind === 'uncategorized') ||
        compare(a.name, b.name) ||
        compare(a.categoryId ?? '', b.categoryId ?? '')
    );
}

export function categorySpendingExportWorkbook(
  input: CategorySpendingInput,
  report: CategorySpendingReport,
  t: TFunction,
  options: { format: 'csv' | 'xlsx'; hideAmounts: boolean }
): ExportWorkbook {
  if (options.format !== 'csv' && options.format !== 'xlsx')
    throw new CategorySpendingExportError('scope');
  const rows = categorySpendingExportRows(input, report);
  if (rows.length === 0) throw new CategorySpendingExportError('empty');
  const generatedAt = new Date(report.generatedAt);
  if (
    !Number.isFinite(generatedAt.getTime()) ||
    [report.from, report.to, report.effectiveTo].some(
      (value) => !Number.isFinite(new Date(value).getTime())
    )
  )
    throw new CategorySpendingExportError('invalid');
  count(report.excludedSplitCount);
  count(report.excludedUnclassifiedCount);
  const financial = (value: string | null) => {
    if (value === null) return BLANK_CELL;
    const scale = value.split('.')[1]?.length ?? 0;
    if (options.format === 'xlsx' && !options.hideAmounts && scale > 30) {
      throw new CategorySpendingExportError('precision');
    }
    return exportNumber(
      value,
      options.format === 'xlsx' && !options.hideAmounts ? scale : undefined
    );
  };
  const fields: ExportField<OverviewRow>[] = [
    { header: t('v3.spending.export.column.month'), value: () => exportText(input.month) },
    { header: t('v3.spending.export.column.kind'), value: (row) => exportText(row.kind) },
    {
      header: t('v3.spending.export.column.category'),
      value: (row) =>
        exportText(row.kind === 'uncategorized' ? t('v3.categories.uncategorized') : row.name),
    },
    {
      header: t('v3.spending.export.column.categoryId'),
      value: (row) => exportText(row.categoryId),
    },
    { header: t('v3.spending.export.column.currency'), value: (row) => exportText(row.symbol) },
    {
      header: t('v3.spending.export.column.currencyName'),
      value: (row) => exportText(row.tokenName),
    },
    { header: t('v3.spending.export.column.currencyId'), value: (row) => exportText(row.tokenId) },
    { header: t('v3.spending.export.column.actual'), value: (row) => financial(row.actual) },
    { header: t('v3.spending.export.column.limit'), value: (row) => financial(row.limit) },
    { header: t('v3.spending.export.column.remaining'), value: (row) => financial(row.remaining) },
    ...(input.budgetContract === 'rollover-v1'
      ? [
          {
            header: t('v3.spending.export.column.rollover'),
            value: (row: OverviewRow) =>
              exportText(
                row.rolloverEnabled === null
                  ? null
                  : t(row.rolloverEnabled ? 'v3.budgets.enabled' : 'v3.budgets.disabled')
              ),
          },
          {
            header: t('v3.spending.export.column.carry'),
            value: (row: OverviewRow) => financial(row.carryIn),
          },
          {
            header: t('v3.spending.export.column.available'),
            value: (row: OverviewRow) => financial(row.available),
          },
          {
            header: t('v3.spending.export.column.chainStart'),
            value: (row: OverviewRow) => exportText(row.chainStartMonth),
          },
          {
            header: t('v3.spending.export.column.chainMonths'),
            value: (row: OverviewRow) =>
              row.chainMonthCount === null ? BLANK_CELL : exportCount(row.chainMonthCount),
          },
        ]
      : []),
    { header: t('v3.spending.export.column.count'), value: (row) => exportCount(row.count) },
  ];
  return {
    sheets: [
      buildSheet(t('v3.spending.export.subject'), fields, rows, {
        hideAmounts: options.hideAmounts,
      }),
    ],
    provenance: {
      subject: t('v3.spending.export.subject'),
      scope: t('v3.spending.export.scope', { month: input.month }),
      generatedAt,
      rowCount: rows.length,
      amountsWithheld: options.hideAmounts,
      details: [
        { label: t('v3.spending.export.from'), value: report.from },
        { label: t('v3.spending.export.to'), value: report.to },
        { label: t('v3.spending.export.effectiveTo'), value: report.effectiveTo },
        { label: t('v3.spending.export.splitExcluded'), value: String(report.excludedSplitCount) },
        {
          label: t('v3.spending.export.unclassifiedExcluded'),
          value: String(report.excludedUnclassifiedCount),
        },
        { label: t('v3.spending.export.scopeLabel'), value: t('v3.spending.export.caveat') },
        { label: t('v3.spending.export.liveLabel'), value: t('v3.spending.export.live') },
        ...(options.format === 'xlsx' && !options.hideAmounts
          ? [
              {
                label: t('v3.spending.export.precisionLabel'),
                value: t('v3.spending.export.precisionNote'),
              },
            ]
          : []),
      ],
    },
  };
}
