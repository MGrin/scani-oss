import { describe, expect, test } from 'bun:test';
import { invalidateAfterCurrencyChange } from '../../src/hooks/invalidatePortfolioQueries';

/**
 * The Home hero kept the old currency's total after a base-currency switch
 * until a reload, because it reads `portfolio.*` and the switch refetched
 * everything but that (SC-1530).
 */

type Utils = Parameters<typeof invalidateAfterCurrencyChange>[0];

function recordingUtils() {
  const calls: string[] = [];
  const fundingCalls: { input: unknown; options: { refetchType?: string } | undefined }[] = [];
  const router = (name: string) => ({
    invalidate: async (input: unknown, opts?: { refetchType?: string }) => {
      calls.push(`${name}:${opts?.refetchType ?? 'active'}`);
      if (name === 'portfolio.getCashFunding') fundingCalls.push({ input, options: opts });
    },
  });
  const names = [
    'accounts',
    'holdings',
    'institutions',
    'dashboard',
    'vaults',
    'groups',
    'portfolio',
    'transactions',
    'liabilities',
  ];
  const utils = {
    ...Object.fromEntries(names.map((n) => [n, router(n)])),
    portfolio: {
      ...router('portfolio'),
      getCashFunding: router('portfolio.getCashFunding'),
    },
  } as unknown as Utils;
  return { utils, calls, fundingCalls };
}

describe('invalidateAfterCurrencyChange (SC-1530)', () => {
  test('refetches the portfolio series the Home hero reads', async () => {
    const { utils, calls, fundingCalls } = recordingUtils();
    await invalidateAfterCurrencyChange(utils);
    expect(calls).toContain('portfolio:all');
    expect(fundingCalls).toEqual([{ input: undefined, options: { refetchType: 'all' } }]);
  });

  test('still refetches the dashboard and holdings', async () => {
    const { utils, calls } = recordingUtils();
    await invalidateAfterCurrencyChange(utils);
    expect(calls).toContain('dashboard:all');
    expect(calls).toContain('holdings:all');
  });
});
