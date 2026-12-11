import { describe, expect, test } from 'bun:test';
import { categoryBudgetSetSchema } from '../../src/dtos/category-budgets';
import * as spending from '../../src/dtos/category-spending';
import {
  categorySpendingComparisonInputSchema,
  categorySpendingInputSchema,
  parseCategorySpendingComparisonInput,
} from '../../src/dtos/category-spending';

test('paired months use one server instant and accept only an earlier comparison and one account', () => {
  const at = new Date('2026-03-31T12:00:00Z');
  const input = { month: '2026-03', compareMonth: '2026-02' };
  expect(parseCategorySpendingComparisonInput(input, at)).toEqual(input);
  expect(
    parseCategorySpendingComparisonInput({ month: '1900-02', compareMonth: '1900-01' }, at)
  ).toBeDefined();
  for (const override of [
    { compareMonth: '2026-03' },
    { compareMonth: '2026-04' },
    { compareMonth: '1899-12' },
    { month: '2026-04' },
    { month: '2026-3' },
    { userId: crypto.randomUUID() },
    { effectiveTo: at.toISOString() },
    { detail: {} },
    { fx: true },
    { budgets: true },
  ])
    expect(() => parseCategorySpendingComparisonInput({ ...input, ...override }, at)).toThrow();
  const id = crypto.randomUUID().toUpperCase();
  expect(categorySpendingComparisonInputSchema.parse({ ...input, accountId: id }).accountId).toBe(
    id.toLowerCase()
  );
});

describe('category spending input', () => {
  test('accepts bounded UTC months and refuses unknown nested scope', () => {
    expect(categorySpendingInputSchema.parse({ month: '1900-01' })).toEqual({ month: '1900-01' });
    for (const month of ['1899-12', '2026-00', '2026-13', '9999-12', '2026-1']) {
      expect(categorySpendingInputSchema.safeParse({ month }).success).toBe(false);
    }
    const detail = { tokenId: crypto.randomUUID(), category: 'all', offset: 0 };
    expect(categorySpendingInputSchema.safeParse({ month: '2026-01', detail }).success).toBe(true);
    expect(
      categorySpendingInputSchema.safeParse({
        month: '2026-01',
        detail: { ...detail, search: 'x' },
      }).success
    ).toBe(false);
    expect(
      categorySpendingInputSchema.safeParse({ month: '2026-01', detail: { ...detail, offset: -1 } })
        .success
    ).toBe(false);
    expect(
      categorySpendingInputSchema.safeParse({ month: '2026-01', userId: crypto.randomUUID() })
        .success
    ).toBe(false);
  });
  test('normalizes UUID selector case so valid deep links match response identities', () => {
    const upper = `a${crypto.randomUUID().slice(1)}`.toUpperCase();
    const parsed = categorySpendingInputSchema.parse({
      month: '2026-01',
      accountId: upper,
      detail: { tokenId: upper, category: upper, offset: 0 },
    });
    expect(parsed.accountId).toBe(upper.toLowerCase());
    expect(parsed.detail?.tokenId).toBe(upper.toLowerCase());
    expect(parsed.detail?.category).toBe(upper.toLowerCase());
  });
});

test('rollover wire parsing defers temporal eligibility to one captured server instant', () => {
  expect(spending.categorySpendingWireInputSchema).toBeDefined();
  const input = { month: '2026-04', budgetContract: 'rollover-v1' } as const;
  expect(spending.categorySpendingWireInputSchema.parse(input)).toEqual(input);
  expect(() =>
    spending.parseCategorySpendingInput(input, new Date('2026-03-31T23:59:59.999Z'))
  ).toThrow();
  expect(spending.parseCategorySpendingInput(input, new Date('2026-04-01T00:00:00Z'))).toEqual(
    input
  );
  for (const extra of [
    { accountId: crypto.randomUUID() },
    { detail: { tokenId: crypto.randomUUID(), category: 'all' } },
    { budgetContract: 'unknown' },
    { userId: crypto.randomUUID() },
  ]) {
    expect(spending.categorySpendingWireInputSchema.safeParse({ ...input, ...extra }).success).toBe(
      false
    );
  }
  expect(() =>
    spending.parseCategorySpendingInput({ month: '1899-12' }, new Date('2026-04-01T00:00:00Z'))
  ).toThrow();
});

test('setting omission is distinct from explicit false and boolean values stay strict', () => {
  const input = {
    month: '2025-01',
    categoryId: crypto.randomUUID(),
    tokenId: crypto.randomUUID(),
    limit: '0',
  };
  expect(Object.hasOwn(categoryBudgetSetSchema.parse(input), 'rolloverEnabled')).toBe(false);
  expect(categoryBudgetSetSchema.parse({ ...input, rolloverEnabled: false })).toMatchObject({
    rolloverEnabled: false,
  });
  expect(categoryBudgetSetSchema.parse({ ...input, rolloverEnabled: true })).toMatchObject({
    rolloverEnabled: true,
  });
  for (const rolloverEnabled of [null, 'true', 1])
    expect(categoryBudgetSetSchema.safeParse({ ...input, rolloverEnabled }).success).toBe(false);
});
