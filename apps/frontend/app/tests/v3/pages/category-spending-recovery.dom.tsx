import { afterEach, expect, test } from 'bun:test';
import type { CategorySpendingComparison, CategorySpendingReport } from '@scani/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { AuthContextType } from '@/contexts/AuthContext';
import { AuthContext } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';
import { CategorySpendingPage } from '@/v3/pages/CategorySpendingPage';

const account = '11111111-0000-4000-8000-000000000001';
const otherAccount = '11111111-0000-4000-8000-000000000002';
const originalFetch = globalThis.fetch;
let root: Root;
let cache: QueryClient;
afterEach(async () => {
  await act(async () => root?.unmount());
  cache?.clear();
  document.body.innerHTML = '';
  globalThis.fetch = originalFetch;
});
async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function mount(search: string) {
  const requests: { path: string; input: Record<string, string> }[] = [];
  let location = new URLSearchParams();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const paths = decodeURIComponent(url.pathname.slice(6)).split(',');
    const args = JSON.parse(url.searchParams.get('input') ?? '{}');
    return new Response(
      JSON.stringify(
        paths.map((path, index) => {
          const selected = (url.searchParams.has('batch') ? args[index] : args) ?? {};
          requests.push({ path, input: selected });
          const ordinary: CategorySpendingReport = {
            month: selected.month,
            from: `${selected.month}-01T00:00:00.000Z`,
            to: `${selected.month}-02T00:00:00.000Z`,
            effectiveTo: `${selected.month}-02T00:00:00.000Z`,
            generatedAt: '2026-12-10T00:00:00.000Z',
            accounts: [],
            currencies: [],
            budgets: selected.accountId ? null : [],
            detail: null,
            excludedSplitCount: 0,
            excludedUnclassifiedCount: 0,
          };
          const window = {
            fromInclusive: ordinary.from,
            monthEndExclusive: ordinary.to,
            effectiveTo: ordinary.effectiveTo,
            effectiveToInclusive: false,
            durationMs: 86400000,
          };
          const pair: CategorySpendingComparison = {
            month: selected.month,
            compareMonth: selected.compareMonth,
            accountId: selected.accountId ?? null,
            generatedAt: ordinary.generatedAt,
            windowMode: 'full-months',
            comparisonCapped: false,
            unequalDurations: false,
            primaryWindow: window,
            comparisonWindow: window,
            accounts: [],
            currencies: [],
            primaryExclusions: { splitCount: 0, unclassifiedCount: 0 },
            comparisonExclusions: { splitCount: 0, unclassifiedCount: 0 },
          };
          return {
            result: {
              data:
                path === 'transactions.spending'
                  ? ordinary
                  : path === 'transactions.spendingComparison'
                    ? pair
                    : [],
            },
          };
        })
      ),
      { headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = trpc.createClient({
    links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
  });
  const identity = { ownerId: 'A', revision: 1, eligible: true, logoutPending: false };
  const auth = {
    status: 'authenticated',
    user: { id: 'A' },
    session: { user: { id: 'A' } },
    isDemo: false,
    logoutPending: false,
    identityRevision: 1,
    getIdentity: () => identity,
  } as unknown as AuthContextType;
  function Page() {
    location = new URLSearchParams(useLocation().search);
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
            <MemoryRouter initialEntries={[`/transactions/spending?${search}`]}>
              <Page />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>
      </trpc.Provider>
    )
  );
  await settle();
  return { requests, scope: () => location };
}
function button(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent === label
  );
  if (!button) throw new Error(`Missing ${label}`);
  return button;
}
async function editPrimary(month: string) {
  const field = document.querySelector<HTMLInputElement>('input[type=month]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(field, month);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle();
}

for (const invalid of [
  'month=2026-03&compare=2026-03',
  'month=2026-03&compare=2026-04',
  'month=2026-03&compare=invalid',
  'month=2026-03&compare=9999-12',
  'month=2026-03&compare=2026-02&currency=invalid&category=all&offset=0',
])
  for (const action of ['Monthly overview', 'Retry'])
    test(`${action} preserves independently valid account after ${invalid}`, async () => {
      const app = await mount(`${invalid}&account=${account.toUpperCase()}`);
      expect(app.requests).toHaveLength(0);
      expect(document.querySelector('[role=alert]')).not.toBeNull();
      await act(async () => button(action).click());
      await settle();
      const financial = app.requests.filter((request) =>
        request.path.startsWith('transactions.spending')
      );
      expect(financial).toHaveLength(1);
      expect(financial[0]!.input.accountId).toBe(account);
      expect(app.scope().getAll('account')).toEqual([account]);
      expect(app.scope().has('currency')).toBe(false);
      if (action === 'Monthly overview') {
        expect(financial[0]!.path).toBe('transactions.spending');
        expect(financial[0]!.input.month).toBe('2026-03');
        expect(app.scope().has('compare')).toBe(false);
      } else {
        expect(financial[0]!.path).toBe('transactions.spendingComparison');
        expect(financial[0]!.input.month).toBe(new Date().toISOString().slice(0, 7));
        expect(financial[0]!.input.compareMonth).toBeString();
      }
    });

for (const invalid of [
  'month=2026-03&compare=2026-02&account=invalid',
  'month=2026-03&compare=2026-02&account=',
  `month=2026-03&compare=2026-02&account=${account}&account=${otherAccount}`,
  `month=2026-03&compare=2026-02&account=${account}&account=${account}`,
  `month=2026-03&month=2026-04&compare=2026-02&account=${account}`,
  `month=2026-03&compare=2026-02&compare=2026-01&account=${account}`,
])
  test(`malformed or duplicate scope refuses both recovery actions: ${invalid}`, async () => {
    const app = await mount(invalid);
    expect(app.requests).toHaveLength(0);
    await act(async () => {
      button('Monthly overview').click();
      button('Retry').click();
    });
    await settle();
    expect(app.requests).toHaveLength(0);
    expect(app.scope().toString()).toBe(new URLSearchParams(invalid).toString());
    expect(document.querySelector('[role=alert]')).not.toBeNull();
  });

test('repairing a malformed primary month retains the account; overview refuses that month until repaired', async () => {
  const app = await mount(`month=invalid&compare=2026-02&account=${account}`);
  expect(app.requests).toHaveLength(0);
  await act(async () => button('Monthly overview').click());
  await settle();
  expect(app.requests).toHaveLength(0);
  await act(async () => button('Retry').click());
  await settle();
  expect(
    app.requests
      .filter((request) => request.path === 'transactions.spendingComparison')
      .map((request) => request.input.accountId)
  ).toEqual([account]);
});

for (const badScope of [
  `account=${account}&account=${otherAccount}`,
  'account=invalid',
  `account=${account}&compare=2026-01`,
])
  test(`date edits retain uncorrected scope: ${badScope}`, async () => {
    const app = await mount(`month=2026-03&compare=2026-02&${badScope}`);
    expect(app.requests).toHaveLength(0);
    const accountBefore = app.scope().getAll('account');
    const compareBefore = app.scope().getAll('compare');
    await editPrimary('2026-04');
    expect(app.scope().get('month')).toBe('2026-04');
    expect(app.scope().getAll('account')).toEqual(accountBefore);
    expect(app.scope().getAll('compare')).toEqual(compareBefore);
    expect(app.requests).toHaveLength(0);
  });

test('explicitly selecting All accounts corrects a malformed account without implicit recovery broadening', async () => {
  const app = await mount('month=2026-03&compare=2026-02&account=invalid');
  expect(app.requests).toHaveLength(0);
  await act(async () => document.querySelector<HTMLButtonElement>('[role=combobox]')!.click());
  await act(async () => document.querySelector<HTMLElement>('[role=option]')!.click());
  await settle();
  expect(app.scope().has('account')).toBe(false);
  expect(
    app.requests
      .filter((request) => request.path === 'transactions.spendingComparison')
      .map((request) => request.input.accountId)
  ).toEqual([undefined]);
});

test('a date edit that repairs the pair keeps the independently valid account on transport', async () => {
  const app = await mount(`month=2026-03&compare=2026-03&account=${account}`);
  expect(app.requests).toHaveLength(0);
  await editPrimary('2026-04');
  expect(
    app.requests
      .filter((request) => request.path === 'transactions.spendingComparison')
      .map((request) => request.input)
  ).toEqual([{ month: '2026-04', compareMonth: '2026-03', accountId: account }]);
});

test('an originally absent account remains All accounts after explicit Retry', async () => {
  const app = await mount('month=2026-03&compare=2026-03');
  expect(app.requests).toHaveLength(0);
  await act(async () => button('Retry').click());
  await settle();
  expect(
    app.requests
      .filter((request) => request.path === 'transactions.spendingComparison')
      .map((request) => request.input.accountId)
  ).toEqual([undefined]);
  expect(app.scope().has('account')).toBe(false);
});
