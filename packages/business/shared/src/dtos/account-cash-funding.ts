import { z } from 'zod';

const id = z.string().uuid().toLowerCase();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const input = z.object({ accountId: id, currencyId: id, month }).strict();
export const accountCashFundingInputSchema = input;
export type AccountCashFundingInput = z.infer<typeof input>;
export function parseAccountCashFundingInput(value: unknown, at: Date): AccountCashFundingInput {
  return input
    .refine(
      (v) => v.month >= '1900-01' && v.month <= at.toISOString().slice(0, 7),
      'Choose a month from January 1900 through the current UTC month.'
    )
    .parse(value);
}
const decimal = z
  .string()
  .max(8192)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/)
  .refine((v) => v !== '-0');
const positive = decimal.refine((v) => !v.startsWith('-'));
const amounts = z
  .object({
    incoming: positive,
    outgoing: positive,
    net: decimal,
    ownedTransferIncoming: positive,
    ownedTransferOutgoing: positive,
    fees: positive,
  })
  .strict();
export type CashFundingAmounts = z.infer<typeof amounts>;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const unresolvedReasons = z
  .object({
    'unknown-kind': count,
    'conflicting-facts': count,
    'missing-link': count,
    'invalid-quantity': count,
    'invalid-split': count,
    'imputed-movement': count,
    'unsupported-link': count,
  })
  .strict();
const nonFundingReasons = z
  .object({
    'internal-movement': count,
    income: count,
    opening: count,
    correction: count,
    'synthetic-arrival': count,
    return: count,
    zero: count,
  })
  .strict();
const envelope = z.object({
  accountId: id,
  currencyId: id,
  symbol: z.string().max(256),
  name: z.string().max(256),
  month,
  generatedAt: z.string().datetime(),
  window: z
    .object({
      fromInclusive: z.string().datetime(),
      monthEndExclusive: z.string().datetime(),
      effectiveTo: z.string().datetime(),
      effectiveToInclusive: z.boolean(),
      durationMs: count,
    })
    .strict(),
  coverage: z
    .object({
      unresolvedCandidates: count,
      unresolvedReasons,
      nonFundingReasons,
      otherCurrencyCostCandidates: count,
    })
    .strict(),
});

// Align bounded coefficients so validation keeps digits beyond Decimal's shared precision.
function coefficients(values: string[]): bigint[] {
  const scale = Math.max(...values.map((v) => v.split('.')[1]?.length ?? 0));
  return values.map((v) => {
    const [whole = '0', fraction = ''] = v.replace('-', '').split('.');
    const magnitude = BigInt(whole + fraction.padEnd(scale, '0'));
    return v.startsWith('-') ? -magnitude : magnitude;
  });
}
export const accountCashFundingReportSchema = z
  .discriminatedUnion('status', [
    envelope.extend({ status: z.literal('complete'), known: amounts, totals: amounts }).strict(),
    envelope.extend({ status: z.literal('partial'), known: amounts, totals: z.null() }).strict(),
  ])
  .superRefine((v, ctx) => {
    const bad = () => ctx.addIssue({ code: 'custom', message: 'Invalid recorded funding report.' });
    if (
      !amounts.safeParse(v.known).success ||
      !month.safeParse(v.month).success ||
      !z.string().datetime().safeParse(v.generatedAt).success
    )
      return;
    const [incoming, outgoing, net, ownIn, ownOut] = coefficients([
      v.known.incoming,
      v.known.outgoing,
      v.known.net,
      v.known.ownedTransferIncoming,
      v.known.ownedTransferOutgoing,
    ]);
    if (incoming! - outgoing! !== net || ownIn! > incoming! || ownOut! > outgoing!) bad();
    const unresolved = Object.values(v.coverage.unresolvedReasons).reduce((a, b) => a + b, 0);
    if (
      unresolved !== v.coverage.unresolvedCandidates ||
      (v.status === 'complete') !== (unresolved === 0)
    )
      bad();
    if (
      v.totals &&
      Object.keys(v.known).some(
        (k) => v.known[k as keyof CashFundingAmounts] !== v.totals![k as keyof CashFundingAmounts]
      )
    )
      bad();
    const at = new Date(v.generatedAt);
    if (v.month < '1900-01' || v.month > v.generatedAt.slice(0, 7)) bad();
    const start = new Date(`${v.month}-01T00:00:00.000Z`);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const effective = Math.min(at.getTime(), end.getTime());
    if (
      v.window.fromInclusive !== start.toISOString() ||
      v.window.monthEndExclusive !== end.toISOString() ||
      Date.parse(v.window.effectiveTo) !== effective ||
      v.window.effectiveToInclusive !== effective < end.getTime() ||
      v.window.durationMs !== effective - start.getTime()
    )
      bad();
  });
export type AccountCashFundingReport = z.infer<typeof accountCashFundingReportSchema>;
