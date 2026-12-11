import { afterEach, expect, test } from 'bun:test';
import type { CategorySpendingReport } from '@scani/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import type { AuthContextType } from '@/contexts/AuthContext';
import { AuthContext, type AuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';
import { useCategorySpendingReport } from '@/v3/hooks/useCategorySpendingReport';
import { CategorySpendingPage } from '@/v3/pages/CategorySpendingPage';

let root: Root;
const fetchBefore = globalThis.fetch;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  globalThis.fetch = fetchBefore;
});
const report = (month: string): CategorySpendingReport => ({
  month,
  generatedAt: '2026-12-07T00:00:00Z',
  from: '2026-01-01T00:00:00Z',
  to: '2026-02-01T00:00:00Z',
  effectiveTo: '2026-02-01T00:00:00Z',
  accounts: [],
  currencies: [],
  budgets: [],
  excludedSplitCount: 0,
  excludedUnclassifiedCount: 0,
  detail: null,
});
async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test('page query ignores ownerless cache, stamps delayed requests, isolates A→B→A and owns budget refresh', async () => {
  let identity: AuthIdentity = { ownerId: 'A', revision: 1, eligible: true, logoutPending: false };
  const auth = (): AuthContextType => ({
    user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
    session: {
      user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
      token: 'never-in-query-key',
    },
    status: 'authenticated',
    isDemo: false,
    loading: false,
    signupUrl: null,
    lastKnownUser: null,
    identityRevision: identity.revision,
    logoutPending: false,
    getIdentity: () => identity,
    retrySession: async () => {},
    authenticate: async () => ({}),
    verifyCode: async () => ({}),
    sendCode: async () => ({}),
    verifyTwoFactor: async () => ({}),
    signInWithPasskey: async () => ({}),
    signOut: async () => {},
    resetPassword: async () => ({}),
  });
  const waiting: Array<(data: CategorySpendingReport) => void> = [];
  const fail: Array<(error: Error) => void> = [];
  globalThis.fetch = (() =>
    new Promise<Response>((resolve, reject) => {
      fail.push(reject);
      waiting.push((data) =>
        resolve(
          new Response(JSON.stringify([{ result: { data } }]), {
            headers: { 'Content-Type': 'application/json' },
          })
        )
      );
    })) as unknown as typeof fetch;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000, cacheTime: 30_000 } },
  });
  const ownerless = [['transactions', 'spending'], { input: { month: '2026-01' }, type: 'query' }];
  cache.setQueryData(ownerless, report('2026-01'));
  cache.setQueryData(['unrelated'], 'preserved');
  const client = trpc.createClient({
    links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
  });
  let selected = { month: '2026-01' };
  let result!: ReturnType<typeof useCategorySpendingReport>;
  function Probe() {
    result = useCategorySpendingReport(selected, true);
    return <div>{result.envelope?.ownerId ?? 'waiting'}</div>;
  }
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = async () => {
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth()}>
              <Probe />
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
  };
  await render();
  expect(result.envelope).toBeUndefined();
  expect(waiting).toHaveLength(1);
  identity = { ...identity, ownerId: 'B', revision: 2 };
  await render();
  expect(waiting).toHaveLength(2);
  await act(async () => waiting[0]!(report('2026-01')));
  await settle();
  expect(result.envelope).toBeUndefined();
  await act(async () => waiting[1]!(report('2026-01')));
  await settle();
  expect(result.envelope?.ownerId).toBe('B');
  identity = { ...identity, ownerId: 'A', revision: 3 };
  await render();
  expect(result.envelope).toBeUndefined();
  expect(waiting).toHaveLength(3);
  await act(async () => waiting[2]!(report('2026-01')));
  await settle();
  expect(result.envelope?.authRevision).toBe(3);
  const keys = JSON.stringify(
    cache
      .getQueryCache()
      .getAll()
      .map((entry) => entry.queryKey)
  );
  expect(keys).not.toContain('never-in-query-key');
  expect(cache.getQueryData<string>(['unrelated'])).toBe('preserved');
  let refreshed!: Promise<void>;
  act(() => {
    refreshed = result.refresh('2026-01');
  });
  await settle();
  expect(waiting).toHaveLength(4);
  await act(async () => {
    waiting[3]!(report('2026-01'));
    await refreshed;
  });
  act(() => {
    void cache.invalidateQueries({ queryKey: [['transactions', 'spending']] });
  });
  await settle();
  expect(waiting).toHaveLength(5);
  await act(async () => waiting[4]!(report('2026-01')));
  await settle();
  let failedRefresh!: Promise<void>;
  act(() => {
    failedRefresh = result.refresh('2026-01');
  });
  const rejected = failedRefresh.then(
    () => false,
    () => true
  );
  await settle();
  await act(async () => {
    fail[5]!(new Error('Synthetic lost response'));
    expect(await rejected).toBe(true);
  });
  await settle();
  expect(result.isError).toBe(true);
  let recovered!: Promise<void>;
  act(() => {
    recovered = result.refresh('2026-01');
  });
  await settle();
  await act(async () => {
    waiting[6]!(report('2026-01'));
    await recovered;
  });
  await settle();
  expect(result.isError).toBe(false);
  const oldRefresh = result.refresh;
  selected = { month: '2026-02' };
  await render();
  await expect(oldRefresh('2026-01')).rejects.toThrow('Report context changed');
  identity = { ...identity, eligible: false, revision: 4, logoutPending: true };
  await act(async () => waiting[7]!(report('2026-02')));
  await settle();
  expect(result.envelope).toBeUndefined();
});

test('the real report page drops an open budget draft across an owner epoch', async () => {
  let identity: AuthIdentity = { ownerId: 'A', revision: 1, eligible: true, logoutPending: false };
  const auth = (): AuthContextType => ({
    user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
    session: {
      user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
      token: 'private-session',
    },
    identityRevision: identity.revision,
    logoutPending: false,
    getIdentity: () => identity,
    status: 'authenticated',
    isDemo: false,
    loading: false,
    signupUrl: null,
    lastKnownUser: null,
    retrySession: async () => {},
    authenticate: async () => ({}),
    verifyCode: async () => ({}),
    sendCode: async () => ({}),
    verifyTwoFactor: async () => ({}),
    signInWithPasskey: async () => ({}),
    signOut: async () => {},
    resetPassword: async () => ({}),
  });
  const data = (name: string): CategorySpendingReport => ({
    ...report('2026-01'),
    budgets: null,
    budgetContract: 'rollover-v1',
    budgetState: {
      status: 'ok',
      rows: [
        {
          categoryId: '20000000-0000-4000-8000-000000000001',
          categoryName: name,
          categoryColor: null,
          tokenId: '10000000-0000-4000-8000-000000000001',
          symbol: 'USD',
          tokenName: 'Dollar',
          tokenActive: true,
          limit: '100',
          actual: '0',
          remaining: '100',
          count: 0,
          rolloverEnabled: false,
          carryIn: '0',
          available: '100',
          chainStartMonth: '2026-01',
          chainMonthCount: 1,
        },
      ],
    },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const paths = decodeURIComponent(url.pathname.slice(6)).split(',');
    return new Response(
      JSON.stringify(
        paths.map((path) => ({
          result: {
            data:
              path === 'transactions.spending'
                ? data(identity.ownerId === 'A' ? 'PRIVATE A DRAFT' : 'Owner B category')
                : [],
          },
        }))
      ),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  const client = trpc.createClient({
    links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
  });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = async () => {
    await act(async () =>
      root.render(
        <trpc.Provider client={client} queryClient={cache}>
          <QueryClientProvider client={cache}>
            <AuthContext.Provider value={auth()}>
              <MemoryRouter initialEntries={['/transactions/spending?month=2026-01']}>
                <CategorySpendingPage />
              </MemoryRouter>
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
  };
  await render();
  const edit = Array.from(document.querySelectorAll('button')).find(
    (x) => x.textContent === 'Edit monthly limit'
  );
  expect(Boolean(edit)).toBe(true);
  await act(async () => edit!.click());
  expect(document.querySelectorAll('[role=dialog]').length).toBe(1);
  identity = { ...identity, ownerId: 'B', revision: 2 };
  await render();
  expect(document.body.textContent).toContain('Owner B category');
  expect(document.querySelectorAll('[role=dialog]').length).toBe(0);
  expect(document.body.textContent).not.toContain('PRIVATE A DRAFT');
  cache.clear();
});
