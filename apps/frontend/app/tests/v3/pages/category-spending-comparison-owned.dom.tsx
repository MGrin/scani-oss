import { afterEach, expect, test } from 'bun:test';
import type { CategorySpendingComparison, CategorySpendingReport } from '@scani/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import type { AuthContextType } from '@/contexts/AuthContext';
import { AuthContext, type AuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';
import { useCategorySpendingReport } from '@/v3/hooks/useCategorySpendingReport';
import { CategorySpendingPage } from '@/v3/pages/CategorySpendingPage';

let root: Root;
const originalFetch = globalThis.fetch;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  globalThis.fetch = originalFetch;
});
async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test('paired mode, raw selectors, session, owner and account epochs reject late A→B→A work and require a fresh overview', async () => {
  let identity: AuthIdentity = { ownerId: 'A', revision: 1, eligible: true, logoutPending: false };
  let demo = false;
  let selection: Parameters<typeof useCategorySpendingReport>[2];
  const input = { month: '2026-03', budgetContract: 'rollover-v1' as const };
  let result!: ReturnType<typeof useCategorySpendingReport>;
  const waiting: Array<(data: CategorySpendingReport | CategorySpendingComparison) => void> = [];
  const paths: string[] = [];
  globalThis.fetch = ((url: string) =>
    new Promise<Response>((resolve) => {
      paths.push(String(url));
      waiting.push((data) =>
        resolve(
          new Response(JSON.stringify([{ result: { data } }]), {
            headers: { 'Content-Type': 'application/json' },
          })
        )
      );
    })) as unknown as typeof fetch;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30000 } },
  });
  const client = trpc.createClient({
    links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
  });
  function Probe() {
    result = useCategorySpendingReport(input, true, selection);
    return <div>{result.comparisonData?.compareMonth ?? result.data?.month ?? 'waiting'}</div>;
  }
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = async () => {
    const auth = {
      status: 'authenticated',
      user: { id: identity.ownerId },
      session: { user: { id: identity.ownerId } },
      isDemo: demo,
      logoutPending: identity.logoutPending,
      identityRevision: identity.revision,
      getIdentity: () => identity,
    } as unknown as AuthContextType;
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth}>
              <Probe />
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
  };
  const overview = {
    month: input.month,
    currencies: [],
    budgets: null,
    budgetContract: 'rollover-v1',
    budgetState: { status: 'ok', rows: [] },
    accounts: [],
    detail: null,
  } as unknown as CategorySpendingReport;
  const pair = {
    month: input.month,
    compareMonth: '2026-02',
    accountId: null,
    currencies: [],
    accounts: [],
  } as unknown as CategorySpendingComparison;
  const compare = (rawScope = 'A', compareMonth = '2026-02') => ({
    mode: 'comparison' as const,
    input: { month: input.month, compareMonth },
    valid: true,
    rawScope,
  });
  await render();
  expect(waiting).toHaveLength(1);
  const oldRefresh = result.refresh;
  selection = compare();
  await render();
  expect(waiting).toHaveLength(2);
  await act(async () => waiting[0]!(overview));
  await settle();
  expect(result.data).toBeUndefined();
  await expect(oldRefresh(input.month)).rejects.toThrow('Report context changed');
  await act(async () => waiting[1]!(pair));
  await settle();
  expect(result.comparisonData?.compareMonth).toBe('2026-02');
  expect(result.envelope).toBeUndefined();
  selection = undefined;
  await render();
  expect(waiting).toHaveLength(3);
  expect(result.data).toBeUndefined();
  await act(async () => waiting[2]!(overview));
  await settle();
  expect(result.data?.month).toBe(input.month);
  selection = compare('A');
  await render();
  selection = compare('B', '2026-01');
  await render();
  selection = compare('A');
  await render();
  expect(waiting).toHaveLength(6);
  await act(async () => {
    waiting[4]!({ ...pair, compareMonth: '2026-01' });
    waiting[3]!(pair);
  });
  await settle();
  expect(result.comparisonData).toBeUndefined();
  await act(async () => waiting[5]!(pair));
  await settle();
  expect(result.comparisonData?.compareMonth).toBe('2026-02');
  for (const change of [
    () => {
      identity = { ...identity, revision: 2 };
    },
    () => {
      identity = { ...identity, ownerId: 'B', revision: 3 };
    },
    () => {
      selection = {
        ...compare(),
        input: {
          ...input,
          compareMonth: '2026-02',
          accountId: '10000000-0000-4000-8000-000000000001',
        },
      };
    },
  ]) {
    change();
    await render();
    expect(result.comparisonData).toBeUndefined();
  }
  const count = waiting.length;
  identity = { ...identity, eligible: false, revision: 4, logoutPending: true };
  await render();
  for (const resolve of waiting.slice(6)) await act(async () => resolve(pair));
  await settle();
  expect(result.comparisonData).toBeUndefined();
  expect(waiting).toHaveLength(count);
  identity = { ownerId: 'A', revision: 5, eligible: true, logoutPending: false };
  demo = true;
  selection = compare();
  await render();
  expect(waiting).toHaveLength(count);
  demo = false;
  selection = { ...compare(), valid: false, rawScope: 'duplicate-comparison' };
  await render();
  expect(waiting).toHaveLength(count);
  expect(paths.some((path) => path.includes('spendingComparison'))).toBe(true);
});

test('the real page refuses duplicate comparison selectors, detail combinations and manual demo comparison without fetching', async () => {
  const identity: AuthIdentity = {
    ownerId: 'A',
    revision: 1,
    eligible: true,
    logoutPending: false,
  };
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  for (const [search, demo] of [
    ['month=2026-03&compare=2026-02&compare=2026-01', false],
    ['month=2026-03&month=2026-02&compare=2026-01', false],
    ['month=2026-03&compare=2026-02&account=a&account=b', false],
    ['month=2026-03&compare=2026-02&currency=bad', false],
    ['month=2026-03&compare=2026-02', true],
  ] as const) {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = trpc.createClient({
      links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
    });
    const auth = {
      status: 'authenticated',
      user: { id: 'A' },
      session: { user: { id: 'A' } },
      isDemo: demo,
      logoutPending: false,
      identityRevision: 1,
      getIdentity: () => identity,
    } as unknown as AuthContextType;
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth}>
              <MemoryRouter initialEntries={[`/transactions/spending?${search}`]}>
                <CategorySpendingPage />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
    expect(calls).toBe(0);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => root.unmount());
    host.remove();
  }
});

for (const outcome of ['saved', 'copied', 'copy-error'] as const)
  test(`late ${outcome} budget callback cannot refresh or overwrite the paired page`, async () => {
    const month = '2026-03';
    const identity: AuthIdentity = {
      ownerId: 'A',
      revision: 1,
      eligible: true,
      logoutPending: false,
    };
    const auth = {
      status: 'authenticated',
      user: { id: 'A' },
      session: { user: { id: 'A' } },
      isDemo: false,
      logoutPending: false,
      identityRevision: 1,
      getIdentity: () => identity,
    } as unknown as AuthContextType;
    const budget = {
      categoryId: '20000000-0000-4000-8000-000000000001',
      categoryName: 'Synthetic budget',
      categoryColor: null,
      tokenId: '10000000-0000-4000-8000-000000000001',
      symbol: 'USD',
      tokenName: 'Dollar',
      tokenActive: true,
      limit: '100',
      actual: '5',
      remaining: '95',
      count: 1,
    };
    const overview: CategorySpendingReport = {
      month,
      from: '2026-03-01T00:00:00.000Z',
      to: '2026-04-01T00:00:00.000Z',
      effectiveTo: '2026-03-31T12:00:00.000Z',
      generatedAt: '2026-03-31T12:00:00.000Z',
      accounts: [],
      currencies: [],
      budgets: outcome === 'saved' ? [budget] : [],
      detail: null,
      excludedSplitCount: 0,
      excludedUnclassifiedCount: 0,
    };
    const window = {
      fromInclusive: overview.from,
      monthEndExclusive: overview.to,
      effectiveTo: overview.effectiveTo,
      effectiveToInclusive: true,
      durationMs: 2635200000,
    };
    const pair: CategorySpendingComparison = {
      month,
      compareMonth: '2026-02',
      accountId: null,
      generatedAt: overview.generatedAt,
      primaryWindow: window,
      comparisonWindow: {
        ...window,
        fromInclusive: '2026-02-01T00:00:00.000Z',
        monthEndExclusive: '2026-03-01T00:00:00.000Z',
        effectiveTo: '2026-03-01T00:00:00.000Z',
        effectiveToInclusive: false,
        durationMs: 2419200000,
      },
      windowMode: 'month-to-date',
      comparisonCapped: true,
      unequalDurations: true,
      accounts: [],
      currencies: [],
      primaryExclusions: { splitCount: 0, unclassifiedCount: 0 },
      comparisonExclusions: { splitCount: 0, unclassifiedCount: 0 },
    };
    const requests: string[] = [];
    let release!: () => void;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const paths = decodeURIComponent(new URL(String(input)).pathname.slice(6)).split(',');
      requests.push(...paths);
      const mutation = paths.some((path) => path.startsWith('categories.budgets.'));
      if (mutation)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return new Response(
        JSON.stringify(
          paths.map((path) =>
            outcome === 'copy-error' && mutation
              ? {
                  error: {
                    message: 'Synthetic lost response',
                    code: -32009,
                    data: { code: 'CONFLICT', httpStatus: 409 },
                  },
                }
              : {
                  result: {
                    data:
                      path === 'transactions.spending'
                        ? {
                            ...overview,
                            budgets: null,
                            budgetContract: 'rollover-v1',
                            budgetState: {
                              status: 'ok',
                              rows: overview.budgets!.map((row) => ({
                                ...row,
                                rolloverEnabled: false,
                                carryIn: '0',
                                available: row.limit,
                                chainStartMonth: month,
                                chainMonthCount: 1,
                              })),
                            },
                          }
                        : path === 'transactions.spendingComparison'
                          ? pair
                          : path === 'categories.budgets.copyPrevious'
                            ? { month, sourceMonth: '2026-02', copied: 1 }
                            : [],
                  },
                }
          )
        ),
        { headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const client = trpc.createClient({
      links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
    });
    let navigate!: ReturnType<typeof useNavigate>;
    function Route() {
      navigate = useNavigate();
      return <CategorySpendingPage />;
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth}>
              <MemoryRouter initialEntries={[`/transactions/spending?month=${month}`]}>
                <Route />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
    const button = (text: string) =>
      Array.from(document.querySelectorAll('button'))
        .filter((button) => button.textContent === text)
        .at(-1)!;
    if (outcome === 'saved') {
      await act(async () => button('Edit monthly limit').click());
      await act(async () => button('Save').click());
    } else {
      await act(async () => button('Copy previous month').click());
      await act(async () => button('Copy previous month').click());
    }
    await settle();
    expect(release).toBeFunction();
    await act(async () => navigate(`/transactions/spending?month=${month}&compare=2026-02`));
    await settle();
    expect(document.querySelector('h1')?.textContent).toBe('Compare spending');
    await act(async () => release());
    await settle();
    expect(document.querySelector('h1')?.textContent).toBe('Compare spending');
    expect(requests.filter((path) => path === 'transactions.spending')).toHaveLength(1);
    expect(requests.filter((path) => path === 'transactions.spendingComparison')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('95');
  });

for (const outcome of [
  'blocked',
  'legacy',
  'invalid',
  'timeout',
  'duplicate-month',
  'duplicate-account',
  'invalid-month-account',
] as const)
  test(`real overview ${outcome} admits only validated bases and requests the v1 contract`, async () => {
    const month = '2026-03';
    const base = {
      categoryId: '20000000-0000-4000-8000-000000000001',
      categoryName: 'Synthetic blocked root',
      categoryColor: null,
      tokenId: '10000000-0000-4000-8000-000000000001',
      symbol: 'USD',
      tokenName: 'Synthetic dollar',
      tokenActive: true,
      limit: '0',
      rolloverEnabled: true,
    };
    const report: CategorySpendingReport = {
      month,
      from: '2026-03-01T00:00:00Z',
      to: '2026-04-01T00:00:00Z',
      effectiveTo: '2026-04-01T00:00:00Z',
      generatedAt: '2026-12-11T00:00:00Z',
      accounts: [],
      currencies: [],
      budgets: null,
      budgetContract: 'rollover-v1',
      budgetState: { status: 'work-limit', workLimit: 10000, bases: [base] },
      detail: null,
      excludedSplitCount: 0,
      excludedUnclassifiedCount: 0,
    };
    if (outcome === 'legacy') {
      delete report.budgetContract;
      delete report.budgetState;
      report.budgets = [];
    }
    if (outcome === 'invalid') base.limit = 'NaN';
    const inputs: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input)),
        paths = decodeURIComponent(url.pathname.slice(6)).split(',');
      const params = JSON.parse(url.searchParams.get('input') ?? '{}');
      return new Response(
        JSON.stringify(
          paths.map((path, index) => {
            if (path === 'transactions.spending') {
              inputs.push(params[index]?.json ?? params[index]);
              if (outcome === 'timeout')
                return {
                  error: {
                    message: 'Synthetic statement timeout',
                    code: -32603,
                    data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
                  },
                };
              return { result: { data: report } };
            }
            return { result: { data: [] } };
          })
        ),
        { headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;
    const identity: AuthIdentity = {
      ownerId: 'A',
      revision: 1,
      eligible: true,
      logoutPending: false,
    };
    const auth = {
      status: 'authenticated',
      user: { id: 'A' },
      session: { user: { id: 'A' } },
      isDemo: false,
      logoutPending: false,
      identityRevision: 1,
      getIdentity: () => identity,
    } as unknown as AuthContextType;
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = trpc.createClient({
      links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
    });
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <trpc.Provider client={client} queryClient={cache}>
            <QueryClientProvider client={cache}>
              <AuthContext.Provider value={auth}>
                <MemoryRouter
                  initialEntries={[
                    '/transactions/spending?month=' +
                      (outcome === 'invalid-month-account' ? 'invalid' : month) +
                      (outcome === 'duplicate-month'
                        ? '&month=2026-02'
                        : outcome === 'duplicate-account'
                          ? '&account=' + base.categoryId + '&account=' + base.tokenId
                          : outcome === 'invalid-month-account'
                            ? '&account=' + base.tokenId
                            : ''),
                  ]}
                >
                  <CategorySpendingPage />
                </MemoryRouter>
              </AuthContext.Provider>
            </QueryClientProvider>
          </trpc.Provider>
        )
      );
      await settle();
      expect(inputs).toEqual(
        outcome.startsWith('duplicate-') || outcome === 'invalid-month-account'
          ? []
          : [{ month, budgetContract: 'rollover-v1' }]
      );
      const edit = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent === 'Edit monthly limit'
      );
      const download = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Export overview"]'
      );
      expect(download?.disabled).toBe(true);
      if (outcome === 'duplicate-account' || outcome === 'invalid-month-account') {
        await act(async () => {
          const field = document.querySelector<HTMLInputElement>('input[type="month"]')!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            field,
            outcome === 'duplicate-account' ? '2026-04' : '2026-03'
          );
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await settle();
        expect(inputs).toEqual(
          outcome === 'duplicate-account' ? [] : [{ month: '2026-03', accountId: base.tokenId }]
        );
      }

      if (outcome === 'blocked') {
        expect(edit).toBeDefined();
        expect(document.body.textContent).toContain('Derived amounts are unavailable');
        await act(async () => edit!.click());
        expect(document.querySelector<HTMLInputElement>('#budget-limit')?.value).toBe('0');
      } else expect(edit).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      cache.clear();
      await settle();
    }
  });

test('overview raw-route A to B to A requires a new owned read before admitting any late snapshot', async () => {
  const identity: AuthIdentity = {
    ownerId: 'A',
    revision: 1,
    eligible: true,
    logoutPending: false,
  };
  const auth = {
    status: 'authenticated',
    user: { id: 'A' },
    session: { user: { id: 'A' } },
    isDemo: false,
    logoutPending: false,
    identityRevision: 1,
    getIdentity: () => identity,
  } as unknown as AuthContextType;
  let rawScope = 'A';
  let result!: ReturnType<typeof useCategorySpendingReport>;
  const input = { month: '2026-03', budgetContract: 'rollover-v1' as const };
  const pending: ((report: CategorySpendingReport) => void)[] = [];
  globalThis.fetch = ((_url: string) =>
    new Promise<Response>((resolve) => {
      pending.push((report) =>
        resolve(
          new Response(JSON.stringify([{ result: { data: report } }]), {
            headers: { 'Content-Type': 'application/json' },
          })
        )
      );
    })) as typeof fetch;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30000 } },
  });
  const client = trpc.createClient({
    links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
  });
  function Probe() {
    result = useCategorySpendingReport(input, true, undefined, rawScope);
    return <div>{result.data ? 'ready' : 'waiting'}</div>;
  }
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = async () => {
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth}>
              <Probe />
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
  };
  const report: CategorySpendingReport = {
    month: input.month,
    from: '2026-03-01T00:00:00Z',
    to: '2026-04-01T00:00:00Z',
    effectiveTo: '2026-04-01T00:00:00Z',
    generatedAt: '2026-12-11T00:00:00Z',
    budgets: null,
    budgetContract: 'rollover-v1',
    budgetState: { status: 'ok', rows: [] },
    accounts: [],
    currencies: [],
    detail: null,
    excludedSplitCount: 0,
    excludedUnclassifiedCount: 0,
  };
  try {
    await render();
    rawScope = 'B';
    await render();
    rawScope = 'A';
    await render();
    expect(pending).toHaveLength(3);
    await act(async () => pending[0]!(report));
    await settle();
    expect(result.data).toBeUndefined();
    await act(async () => pending[2]!(report));
    await settle();
    expect(result.data?.month).toBe('2026-03');
    rawScope = 'B';
    await render();
    expect(pending).toHaveLength(4);
    await act(async () => pending[1]!(report));
    await settle();
    expect(result.data).toBeUndefined();
    await act(async () => pending[3]!(report));
    await settle();
    expect(result.data?.month).toBe('2026-03');
    console.info(
      'overview-epoch-evidence',
      JSON.stringify({
        requests: pending.length,
        rawScopes: ['A', 'B', 'A', 'B'],
        staleSnapshotsAdmitted: 0,
      })
    );
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    await settle();
  }
});
