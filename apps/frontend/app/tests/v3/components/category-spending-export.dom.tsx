import { afterAll, expect, mock, test } from 'bun:test';
import type { CategorySpendingReport } from '@scani/shared';
import { setUiLanguage } from '@scani/ui/i18n';
import * as toastModule from '@scani/ui/ui/use-toast';
import * as formatModule from '@scani/ui/v3/lib/export/format';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import i18n from 'i18next';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import type { AuthContextType } from '@/contexts/AuthContext';
import { AuthContext, type AuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';
import type { OwnedSpendingReport } from '@/v3/hooks/useCategorySpendingReport';

const originalFormat = { ...formatModule };
const originalToast = { ...toastModule };
let write!: (book: formatModule.ExportWorkbook) => Promise<Blob>;
const messages: unknown[][] = [];
mock.module('@scani/ui/v3/lib/export/format', () => ({
  ...originalFormat,
  toExportBlob: (book: formatModule.ExportWorkbook) => write(book),
}));
mock.module('@scani/ui/ui/use-toast', () => ({
  ...originalToast,
  showSuccess: (...args: unknown[]) => messages.push(args),
  showError: (...args: unknown[]) => messages.push(args),
}));
const { CategorySpendingPage } = await import('@/v3/pages/CategorySpendingPage');
const { CategorySpendingExport } = await import(
  '@/v3/components/categories/CategorySpendingExport'
);
afterAll(() => {
  mock.module('@scani/ui/v3/lib/export/format', () => originalFormat);
  mock.module('@scani/ui/ui/use-toast', () => originalToast);
});
const TOKEN = '10000000-0000-4000-8000-000000000001';
const ROOT = '20000000-0000-4000-8000-000000000001';
function report(): CategorySpendingReport {
  return {
    month: '2026-01',
    generatedAt: '2026-12-07T00:00:00Z',
    from: '2026-01-01T00:00:00Z',
    to: '2026-02-01T00:00:00Z',
    effectiveTo: '2026-02-01T00:00:00Z',
    accounts: [],
    currencies: [],
    budgets: [
      {
        categoryId: ROOT,
        categoryName: 'Synthetic category',
        categoryColor: null,
        tokenId: TOKEN,
        symbol: 'USD',
        tokenName: 'Dollar',
        tokenActive: false,
        limit: '0',
        actual: '0',
        remaining: '0',
        count: 0,
      },
    ],
    excludedSplitCount: 0,
    excludedUnclassifiedCount: 0,
    detail: null,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { resolve, promise };
}
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll('button')).find(
    (node) => node.textContent === text || node.getAttribute('aria-label') === text
  );
  if (!found) throw new Error(`Missing ${text}`);
  return found;
};
async function mounted(
  run: (app: {
    start: () => Promise<void>;
    render: () => Promise<void>;
    owner: (id: string) => void;
    route: (value: string) => void;
    refresh: () => void;
    unmount: () => Promise<void>;
    back: () => Promise<void>;
    setReport: (value: CategorySpendingReport) => void;
  }) => Promise<void>
) {
  await i18n.changeLanguage('en');
  await setUiLanguage('en');
  localStorage.clear();
  messages.length = 0;
  let identity: AuthIdentity = { ownerId: 'A', revision: 1, eligible: true, logoutPending: false };
  let routeScope = 'initial';
  let data = report();
  let gone = false;
  let navigate!: ReturnType<typeof useNavigate>;
  function RouterProbe() {
    navigate = useNavigate();
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const auth = (): AuthContextType => ({
    user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
    session: {
      user: { id: identity.ownerId!, email: 'synthetic@test.invalid' },
      token: 'private-session',
    },
    identityRevision: identity.revision,
    logoutPending: identity.logoutPending,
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
  const render = async () => {
    const envelope: OwnedSpendingReport = {
      ownerId: identity.ownerId,
      authRevision: identity.revision,
      input: { month: '2026-01' },
      report: data,
    };
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/transactions/spending?month=2026-01']}>
          <RouterProbe />
          <AuthContext.Provider value={auth()}>
            <CategorySpendingExport
              input={{ month: '2026-01' }}
              envelope={envelope}
              ready
              routeScope={routeScope}
            />
          </AuthContext.Provider>
        </MemoryRouter>
      )
    );
  };
  const unmount = async () => {
    if (!gone) {
      gone = true;
      await act(async () => root.unmount());
    }
  };
  await render();
  try {
    await run({
      render,
      start: async () => {
        await act(async () => button('Export overview').click());
        await act(async () => {
          button('Export 1 rows').click();
          button('Export 1 rows').click();
        });
      },
      owner: (id) => {
        identity = { ...identity, ownerId: id, revision: identity.revision + 1 };
      },
      route: (value) => {
        routeScope = value;
      },
      refresh: () => {
        data = { ...report(), generatedAt: '2026-12-08T00:00:00Z' };
      },
      unmount,
      setReport: (value) => {
        data = value;
      },
      back: async () => {
        await act(async () => navigate(-1));
      },
    });
  } finally {
    await unmount();
    host.remove();
    document.body.innerHTML = '';
    await i18n.changeLanguage('en');
    await setUiLanguage('en');
  }
}

test('captures workbook before waiting; same-scope refresh cannot change its snapshot or duplicate the file', async () => {
  const pending = deferred<Blob>();
  let captured: formatModule.ExportWorkbook | undefined;
  let writes = 0;
  let clicks = 0;
  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    clicks++;
    expect(this.download).toBe('scani-spending-2026-01-all-accounts-2026-12-07.csv');
  };
  write = (book) => {
    captured = book;
    writes++;
    return pending.promise;
  };
  try {
    await mounted(async (app) => {
      await app.start();
      expect(writes).toBe(1);
      expect(captured?.sheets[0]?.rows[0]?.[8]).toMatchObject({ value: '0' });
      app.refresh();
      await app.render();
      await act(async () => pending.resolve(new Blob(['synthetic'])));
      expect(clicks).toBe(1);
      expect(messages).toHaveLength(1);
    });
  } finally {
    HTMLAnchorElement.prototype.click = originalClick;
  }
});
for (const transition of [
  'close',
  'browser-back',
  'owner-cycle',
  'route-cycle',
  'app-language-cycle',
  'ui-language-cycle',
  'unmount',
] as const) {
  test(`delayed workbook is discarded after ${transition}`, async () => {
    const pending = deferred<Blob>();
    let clicks = 0;
    write = () => pending.promise;
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = () => {
      clicks++;
    };
    try {
      await mounted(async (app) => {
        await app.start();
        if (transition === 'browser-back') await app.back();
        if (transition === 'close') await act(async () => button('Cancel').click());
        if (transition === 'owner-cycle') {
          app.owner('B');
          await app.render();
          app.owner('A');
          await app.render();
        }
        if (transition === 'route-cycle') {
          app.route('away');
          await app.render();
          app.route('initial');
          await app.render();
        }
        if (transition === 'app-language-cycle')
          await act(async () => {
            await i18n.changeLanguage('ru');
            await i18n.changeLanguage('en');
          });
        if (transition === 'ui-language-cycle')
          await act(async () => {
            await setUiLanguage('ru');
            await setUiLanguage('en');
          });
        if (transition === 'unmount') await app.unmount();
        await act(async () => pending.resolve(new Blob(['synthetic'])));
        expect(clicks).toBe(0);
        expect(messages).toHaveLength(0);
      });
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });
}
for (const transition of ['close', 'comparison-cycle'] as const)
  test(`cancelled native share rejection after ${transition} produces no fallback, toast, or second payload`, async () => {
    const pending = deferred<Blob>();
    write = () => pending.promise;
    let reject!: (value: unknown) => void;
    let shares = 0;
    let clicks = 0;
    const nav = navigator as Navigator & { standalone?: boolean };
    const oldShare = nav.share;
    const oldCanShare = nav.canShare;
    const originalClick = HTMLAnchorElement.prototype.click;
    nav.standalone = true;
    nav.canShare = () => true;
    nav.share = (data) => {
      expect(Object.keys(data ?? {})).toEqual(['files']);
      shares++;
      return new Promise((_yes, no) => {
        reject = no;
      });
    };
    HTMLAnchorElement.prototype.click = () => {
      clicks++;
    };
    try {
      await mounted(async (app) => {
        await app.start();
        await act(async () => pending.resolve(new Blob(['synthetic'])));
        expect(shares).toBe(1);
        if (transition === 'close') await act(async () => button('Cancel').click());
        else {
          app.route('comparison:2026-01:2025-12');
          await app.render();
          app.route('initial');
          await app.render();
          await act(async () => button('Export overview').click());
        }
        await act(async () =>
          reject(new DOMException('synthetic activation loss', 'NotAllowedError'))
        );
        if (transition === 'comparison-cycle') expect(button('Export 1 rows').disabled).toBe(false);
        expect(clicks).toBe(0);
        expect(messages).toHaveLength(0);
      });
    } finally {
      nav.standalone = undefined;
      nav.share = oldShare;
      nav.canShare = oldCanShare;
      HTMLAnchorElement.prototype.click = originalClick;
    }
  });

test('close/reopen keeps the newer masked run intact while the older unmasked writer completes', async () => {
  const first = deferred<Blob>();
  const second = deferred<Blob>();
  const books: formatModule.ExportWorkbook[] = [];
  let clicks = 0;
  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = () => {
    clicks++;
  };
  write = (book) => {
    books.push(book);
    return books.length === 1 ? first.promise : second.promise;
  };
  try {
    await mounted(async (app) => {
      await app.start();
      await act(async () => button('Cancel').click());
      await act(async () => button('Export overview').click());
      await act(async () => document.querySelector<HTMLButtonElement>('[role=switch]')!.click());
      await act(async () => button('Export 1 rows').click());
      expect(books).toHaveLength(2);
      expect(books[1]!.provenance.amountsWithheld).toBe(true);
      expect(books[1]!.sheets[0]!.headers).not.toContain('Monthly limit');
      await act(async () => first.resolve(new Blob(['old'])));
      expect(clicks).toBe(0);
      expect(document.body.textContent).toContain('Preparing');
      await act(async () => second.resolve(new Blob(['new'])));
      expect(clicks).toBe(1);
      expect(messages).toHaveLength(1);
    });
  } finally {
    HTMLAnchorElement.prototype.click = originalClick;
  }
});
test('precision refusal and writer failures use localized copy without financial diagnostics', async () => {
  await mounted(async (app) => {
    const data = report();
    data.budgets![0]!.actual = '0.' + '1'.repeat(31);
    app.setReport(data);
    await app.render();
    let writes = 0;
    write = async () => {
      writes++;
      throw new Error('PRIVATE financial 123.000000000000000001');
    };
    await act(async () => button('Export overview').click());
    await act(async () =>
      Array.from(document.querySelectorAll('button'))
        .find((node) => node.textContent?.startsWith('Excel (.xlsx)'))!
        .click()
    );
    await act(async () => button('Export 1 rows').click());
    expect(writes).toBe(0);
    expect(JSON.stringify(messages)).toContain('Choose CSV');
    expect(JSON.stringify(messages)).not.toContain('123.000');
    messages.length = 0;
    await act(async () => button('Export overview').click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role=switch]')!.click());
    await act(async () => button('Export 1 rows').click());
    expect(writes).toBe(1);
    expect(JSON.stringify(messages)).toContain('Could not export');
    expect(JSON.stringify(messages)).not.toContain('PRIVATE');
  });
});

for (const invalid of [
  'save-intent',
  'enable-intent',
  'account=invalid',
  'currency=invalid&category=invalid',
  'month=invalid',
  'compare=2026-01',
  'compare=2026-01&compare=2026-02',
  'compare=2026-01&currency=invalid',
] as const) {
  for (const roundTrip of invalid.endsWith('intent') ? [false] : [false, true]) {
    test(`real page cancels delayed current-month export across ${invalid}${roundTrip ? ' and back' : ''}`, async () => {
      await i18n.changeLanguage('en');
      await setUiLanguage('en');
      localStorage.clear();
      messages.length = 0;
      const month = new Date().toISOString().slice(0, 7);
      const pending = deferred<Blob>();
      let writes = 0;
      let handoffs = 0;
      write = () => {
        writes++;
        return pending.promise;
      };
      const oldFetch = globalThis.fetch;
      const oldClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = () => {
        handoffs++;
      };
      const legacy = { ...report(), month };
      let releaseMutation: (() => void) | undefined;
      let spendingReads = 0;
      const mutationBodies: string[] = [];
      const data: CategorySpendingReport = {
        ...legacy,
        budgets: null,
        budgetContract: 'rollover-v1',
        budgetState: {
          status: 'ok',
          rows: legacy.budgets!.map((row) => ({
            ...row,
            rolloverEnabled: false,
            carryIn: '0',
            available: row.limit,
            chainStartMonth: month,
            chainMonthCount: 1,
          })),
        },
      };
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const paths = decodeURIComponent(url.pathname.slice(6)).split(',');
        if (paths.includes('transactions.spending')) spendingReads++;
        if (paths.includes('categories.budgets.set')) mutationBodies.push(String(init?.body));
        if (paths.includes('categories.budgets.set'))
          await new Promise<void>((resolve) => {
            releaseMutation = resolve;
          });
        return new Response(
          JSON.stringify(
            paths.map((path) => ({
              result: { data: path === 'transactions.spending' ? data : [] },
            }))
          ),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }) as unknown as typeof fetch;
      const identity: AuthIdentity = {
        ownerId: 'A',
        revision: 1,
        eligible: true,
        logoutPending: false,
      };
      const auth: AuthContextType = {
        user: { id: 'A', email: 'synthetic@test.invalid' },
        session: { user: { id: 'A', email: 'synthetic@test.invalid' }, token: 'private-session' },
        identityRevision: 1,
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
      };
      const cache = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
      });
      const client = trpc.createClient({
        links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
      });
      let navigate!: ReturnType<typeof useNavigate>;
      function RouteProbe() {
        navigate = useNavigate();
        return null;
      }
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      const settle = async () => {
        await act(async () => {
          for (let i = 0; i < 8; i++) await new Promise((yes) => setTimeout(yes, 0));
        });
      };
      try {
        await act(async () =>
          root.render(
            <trpc.Provider client={client} queryClient={cache}>
              <QueryClientProvider client={cache}>
                <AuthContext.Provider value={auth}>
                  <MemoryRouter initialEntries={[`/transactions/spending?month=${month}`]}>
                    <RouteProbe />
                    <CategorySpendingPage />
                  </MemoryRouter>
                </AuthContext.Provider>
              </QueryClientProvider>
            </trpc.Provider>
          )
        );
        await settle();
        await act(async () => button('Export overview').click());
        if (invalid.startsWith('compare='))
          await act(async () =>
            Array.from(document.querySelectorAll('button'))
              .find((node) => node.textContent?.startsWith('Excel (.xlsx)'))!
              .click()
          );
        await act(async () => button('Export 1 rows').click());
        expect(writes).toBe(1);
        if (invalid.endsWith('intent')) {
          await act(async () => button('Edit monthly limit').click());
          if (invalid === 'enable-intent')
            await act(async () =>
              document.querySelector<HTMLButtonElement>('#budget-rollover')!.click()
            );
          await act(async () => button('Save').click());
          await settle();
          expect(releaseMutation).toBeFunction();
          if (invalid === 'enable-intent') {
            expect(mutationBodies).toHaveLength(1);
            expect(mutationBodies[0]).toContain('"rolloverEnabled":true');
          }
          expect(spendingReads).toBe(1);
          expect(button('Export overview').disabled).toBe(true);
        } else {
          const params = new URLSearchParams({ month, sheet: 'export:category-spending' });
          for (const [key, value] of new URLSearchParams(invalid)) {
            if (key === 'compare') params.append(key, value);
            else params.set(key, value);
          }
          await act(async () => navigate(`/transactions/spending?${params}`));
          await settle();
          if (roundTrip) {
            await act(async () =>
              navigate(`/transactions/spending?month=${month}&sheet=export%3Acategory-spending`)
            );
            await settle();
          }
        }
        await act(async () => pending.resolve(new Blob(['old source snapshot'])));
        await settle();
        expect(handoffs).toBe(0);
        expect(messages).toHaveLength(0);
        expect(writes).toBe(1);
        if (invalid.endsWith('intent')) {
          await act(async () => releaseMutation?.());
          await settle();
          expect(spendingReads).toBe(2);
          expect(button('Export overview').disabled).toBe(false);
        }
      } finally {
        await act(async () => root.unmount());
        cache.clear();
        host.remove();
        document.body.innerHTML = '';
        globalThis.fetch = oldFetch;
        HTMLAnchorElement.prototype.click = oldClick;
      }
    });
  }
}
