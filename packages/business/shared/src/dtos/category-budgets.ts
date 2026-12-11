import { z } from 'zod';

export const budgetMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .refine(
    (month) => month >= '1900-01' && month <= new Date().toISOString().slice(0, 7),
    'Choose a month from January 1900 through the current UTC month.'
  );
export const budgetLimitSchema = z
  .string()
  .regex(/^[0-9]{1,15}(\.[0-9]{1,18})?$/)
  .transform((value) => {
    const [whole, fraction] = value.split('.');
    const integer = whole!.replace(/^0+(?=\d)/, '');
    const decimal = fraction?.replace(/0+$/, '');
    return decimal ? `${integer}.${decimal}` : integer;
  });
export const categoryBudgetSetSchema = z
  .object({
    month: budgetMonthSchema,
    categoryId: z.string().uuid().toLowerCase(),
    tokenId: z.string().uuid().toLowerCase(),
    limit: budgetLimitSchema.nullable(),
    rolloverEnabled: z.boolean().optional(),
  })
  .strict();
export const categoryBudgetCopySchema = z
  .object({
    month: budgetMonthSchema.refine(
      (month) => month > '1900-01',
      'January 1900 has no supported previous month.'
    ),
  })
  .strict();
export type CategoryBudgetSet = z.input<typeof categoryBudgetSetSchema>;
export interface CategoryBudgetPreview {
  count: number;
  months: string[];
  fingerprint: string;
}
export interface CategoryBudgetComparison {
  categoryId: string;
  categoryName: string;
  categoryColor: string | null;
  tokenId: string;
  symbol: string;
  tokenName: string;
  tokenActive: boolean;
  limit: string;
  actual: string;
  remaining: string;
  count: number;
}

export type CategoryBudgetBase = Pick<
  CategoryBudgetComparison,
  | 'categoryId'
  | 'categoryName'
  | 'categoryColor'
  | 'tokenId'
  | 'symbol'
  | 'tokenName'
  | 'tokenActive'
  | 'limit'
> & { rolloverEnabled: boolean };

export interface CategoryBudgetRolloverComparison extends CategoryBudgetComparison {
  rolloverEnabled: boolean;
  carryIn: string;
  available: string;
  chainStartMonth: string;
  chainMonthCount: number;
}

export type CategoryBudgetRolloverState =
  | { status: 'ok'; rows: CategoryBudgetRolloverComparison[] }
  | { status: 'work-limit'; bases: CategoryBudgetBase[]; workLimit: number };
