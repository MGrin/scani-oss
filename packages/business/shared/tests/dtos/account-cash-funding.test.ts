import { beforeEach, expect, test } from 'bun:test';
import * as dto from '../../src/dtos';

const accountId = '10000000-0000-4000-8000-000000000001';
const currencyId = '10000000-0000-4000-8000-000000000002';
const at = new Date('2026-03-15T12:00:00Z');
const amounts = () => ({
  incoming: '100',
  outgoing: '1',
  net: '99',
  ownedTransferIncoming: '10',
  ownedTransferOutgoing: '0',
  fees: '0.01',
});
const report = () => ({
  accountId,
  currencyId,
  symbol: 'USD',
  name: 'US Dollar',
  month: '2026-03',
  generatedAt: at.toISOString(),
  window: {
    fromInclusive: '2026-03-01T00:00:00.000Z',
    monthEndExclusive: '2026-04-01T00:00:00.000Z',
    effectiveTo: at.toISOString(),
    effectiveToInclusive: true,
    durationMs: at.getTime() - Date.parse('2026-03-01T00:00:00Z'),
  },
  coverage: {
    unresolvedCandidates: 0,
    unresolvedReasons: {
      'unknown-kind': 0,
      'conflicting-facts': 0,
      'missing-link': 0,
      'invalid-quantity': 0,
      'invalid-split': 0,
      'imputed-movement': 0,
      'unsupported-link': 0,
    },
    nonFundingReasons: {
      'internal-movement': 0,
      income: 0,
      opening: 0,
      correction: 0,
      'synthetic-arrival': 0,
      return: 0,
      zero: 0,
    },
    otherCurrencyCostCandidates: 0,
  },
  status: 'complete' as const,
  known: amounts(),
  totals: amounts(),
});

beforeEach(() => {
  expect(dto).toHaveProperty('accountCashFundingInputSchema');
  expect(dto).toHaveProperty('accountCashFundingReportSchema');
  expect(dto).toHaveProperty('parseAccountCashFundingInput');
});
test('strict UUID/month input normalizes only authorized selectors', () => {
  expect(
    dto.parseAccountCashFundingInput(
      { accountId: accountId.toUpperCase(), currencyId, month: '1900-01' },
      at
    )
  ).toEqual({ accountId, currencyId, month: '1900-01' });
  for (const month of ['1899-12', '2026-04', '2026-3', '2026-13', '1900-00'])
    expect(() => dto.parseAccountCashFundingInput({ accountId, currencyId, month }, at)).toThrow();
  for (const extra of [{ userId: accountId }, { hidden: true }, { limit: 100 }])
    expect(
      dto.accountCashFundingInputSchema.safeParse({
        accountId,
        currencyId,
        month: '2026-03',
        ...extra,
      }).success
    ).toBe(false);
});
test('complete/partial envelopes have truthful arithmetic and coverage', () => {
  expect(dto.accountCashFundingReportSchema.parse(report())).toEqual(report());
  const partial = {
    ...report(),
    status: 'partial',
    totals: null,
    coverage: {
      ...report().coverage,
      unresolvedCandidates: 1,
      unresolvedReasons: { ...report().coverage.unresolvedReasons, 'unknown-kind': 1 },
    },
  };
  expect(dto.accountCashFundingReportSchema.parse(partial).totals).toBeNull();
  for (const bad of [
    { ...report(), totals: null },
    { ...partial, totals: amounts() },
    { ...report(), status: 'partial', totals: null },
    { ...report(), known: { ...amounts(), net: '100' } },
    { ...report(), totals: { ...amounts(), fees: '2' } },
    { ...partial, coverage: { ...partial.coverage, unresolvedCandidates: 2 } },
  ])
    expect(dto.accountCashFundingReportSchema.safeParse(bad).success).toBe(false);
});
test('exact large plus tiny identity uses full coefficients', () => {
  const known = {
    incoming: '999999999999999.000000000000000001',
    outgoing: '999999999999999',
    net: '0.000000000000000001',
    ownedTransferIncoming: '0',
    ownedTransferOutgoing: '0',
    fees: '0',
  };
  expect(
    dto.accountCashFundingReportSchema.safeParse({ ...report(), known, totals: known }).success
  ).toBe(true);
  expect(
    dto.accountCashFundingReportSchema.safeParse({
      ...report(),
      known: { ...known, net: '0' },
      totals: { ...known, net: '0' },
    }).success
  ).toBe(false);
});
for (const value of ['NaN', 'Infinity', '-0', '01', '1e2', '+1', '1.0', '-1', '9'.repeat(8193)])
  test(`canonical bounded nonnegative amounts refuse ${value.slice(0, 16)}`, () => {
    const a = { ...amounts(), incoming: value };
    expect(
      dto.accountCashFundingReportSchema.safeParse({ ...report(), known: a, totals: a }).success
    ).toBe(false);
  });
test('subsets cannot exceed their already-counted direction', () => {
  const a = { ...amounts(), ownedTransferIncoming: '101' };
  expect(
    dto.accountCashFundingReportSchema.safeParse({ ...report(), known: a, totals: a }).success
  ).toBe(false);
});
test('evidence identities and arbitrary coverage fields cannot leak', () => {
  expect(
    dto.accountCashFundingReportSchema.safeParse({ ...report(), rows: [{ id: accountId }] }).success
  ).toBe(false);
  expect(
    dto.accountCashFundingReportSchema.safeParse({
      ...report(),
      coverage: { ...report().coverage, hiddenCount: 1 },
    }).success
  ).toBe(false);
});

test('bounded aggregate coefficients can grow beyond one source-fact cap', () => {
  const value = '1' + '0'.repeat(4100);
  const a = {
    incoming: value,
    outgoing: '0',
    net: value,
    ownedTransferIncoming: '0',
    ownedTransferOutgoing: '0',
    fees: '0',
  };
  expect(
    dto.accountCashFundingReportSchema.safeParse({ ...report(), known: a, totals: a }).success
  ).toBe(true);
});
