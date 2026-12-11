import { z } from 'zod';
import type { CategoryBudgetComparison, CategoryBudgetRolloverState } from './category-budgets';

const selectorId = z.string().uuid().toLowerCase();

const monthPattern = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const spendingInput = (month: z.ZodType<string>) =>
  z
    .object({
      month,
      accountId: selectorId.optional(),
      detail: z
        .object({
          tokenId: selectorId,
          category: z.union([z.literal('all'), z.literal('uncategorized'), selectorId]),
          offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
        })
        .strict()
        .optional(),
      budgetContract: z.literal('rollover-v1').optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
      if (input.budgetContract && (input.accountId !== undefined || input.detail !== undefined))
        ctx.addIssue({
          code: 'custom',
          message: 'The budget contract requires an all-accounts overview.',
        });
    });
const temporalMonth = (clock: () => Date) =>
  monthPattern.refine(
    (month) => month >= '1900-01' && month <= clock().toISOString().slice(0, 7),
    'Choose a month from January 1900 through the current UTC month.'
  );
export const categorySpendingWireInputSchema = spendingInput(monthPattern);
export const categorySpendingInputSchema = spendingInput(temporalMonth(() => new Date()));
export type CategorySpendingInput = z.infer<typeof categorySpendingInputSchema>;
export function parseCategorySpendingInput(input: unknown, at: Date): CategorySpendingInput {
  return spendingInput(temporalMonth(() => at)).parse(input);
}

const comparisonInput = (clock: () => Date) =>
  z
    .object({
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      compareMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
      accountId: selectorId.optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
      const current = clock().toISOString().slice(0, 7);
      if (
        input.compareMonth < '1900-01' ||
        input.month > current ||
        input.compareMonth >= input.month
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Choose an earlier comparison from January 1900 through the current UTC month.',
        });
      }
    });

export const categorySpendingComparisonInputSchema = comparisonInput(() => new Date());
export type CategorySpendingComparisonInput = z.infer<typeof categorySpendingComparisonInputSchema>;
export function parseCategorySpendingComparisonInput(
  input: unknown,
  at: Date
): CategorySpendingComparisonInput {
  return comparisonInput(() => at).parse(input);
}

export interface CategorySpendingWindow {
  fromInclusive: string;
  monthEndExclusive: string;
  effectiveTo: string;
  effectiveToInclusive: boolean;
  durationMs: number;
}

interface SpendingPair {
  primaryTotal: string;
  comparisonTotal: string;
  delta: string;
  primaryCount: number;
  comparisonCount: number;
  primaryUnreviewedCount: number;
  comparisonUnreviewedCount: number;
}

export interface CategorySpendingComparison {
  month: string;
  compareMonth: string;
  accountId: string | null;
  generatedAt: string;
  windowMode: 'full-months' | 'month-to-date';
  comparisonCapped: boolean;
  unequalDurations: boolean;
  primaryWindow: CategorySpendingWindow;
  comparisonWindow: CategorySpendingWindow;
  accounts: CategorySpendingReport['accounts'];
  currencies: (SpendingPair & {
    tokenId: string;
    symbol: string;
    name: string;
    categories: (SpendingPair & {
      categoryId: string | null;
      name: string | null;
      color: string | null;
    })[];
  })[];
  primaryExclusions: { splitCount: number; unclassifiedCount: number };
  comparisonExclusions: { splitCount: number; unclassifiedCount: number };
}
export interface CategorySpendingRow {
  id: string;
  occurredAt: string;
  quantity: string;
  description: string | null;
  counterparty: string | null;
  accountName: string;
  accountInactive: boolean;
  holdingInactive: boolean;
  tokenId: string;
  symbol: string;
  categoryPath: string | null;
  categoryColor: string | null;
  categorySetBy: string | null;
}
export interface CategorySpendingReport {
  month: string;
  from: string;
  to: string;
  effectiveTo: string;
  generatedAt: string;
  accounts: { id: string; name: string; isActive: boolean }[];
  currencies: {
    tokenId: string;
    symbol: string;
    name: string;
    total: string;
    count: number;
    unreviewedCount: number;
    categories: {
      categoryId: string | null;
      name: string | null;
      color: string | null;
      total: string;
      count: number;
    }[];
  }[];
  budgets: CategoryBudgetComparison[] | null;
  budgetContract?: 'rollover-v1';
  budgetState?: CategoryBudgetRolloverState;
  excludedSplitCount: number;
  excludedUnclassifiedCount: number;
  detail: {
    categoryName: string | null;
    total: string;
    count: number;
    rows: CategorySpendingRow[];
    nextOffset: number | null;
  } | null;
}
