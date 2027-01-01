import '../../i18n-preload';
import { afterEach, expect, test } from 'bun:test';
import {
  type AccountCashFundingInput,
  type AccountCashFundingReport,
  accountCashFundingReportSchema,
} from '@scani/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpLink } from '@trpc/client';
import i18n from 'i18next';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { AuthContextType } from '@/contexts/AuthContext';
import { AuthContext, type AuthIdentity } from '@/contexts/auth-context';
import { BaseCurrencyProvider } from '@/contexts/BaseCurrencyContext';
import { invalidatePortfolioQueries } from '@/hooks/invalidatePortfolioQueries';
import { trpc } from '@/lib/trpc';
import { AccountCashFunding } from '@/v3/components/accounts/AccountCashFunding';
import { useAccountActions } from '@/v3/hooks/useAccountActions';
import { useAccountCashFunding } from '@/v3/hooks/useAccountCashFunding';
import { useHoldingActions } from '@/v3/hooks/useHoldingActions';
import ar from '@/v3/i18n/locales/ar.json';
import en from '@/v3/i18n/locales/en.json';
import es from '@/v3/i18n/locales/es.json';
import fr from '@/v3/i18n/locales/fr.json';
import id from '@/v3/i18n/locales/id.json';
import ja from '@/v3/i18n/locales/ja.json';
import pt from '@/v3/i18n/locales/pt.json';
import ru from '@/v3/i18n/locales/ru.json';
import zh from '@/v3/i18n/locales/zh.json';
import { formatAccountCashFundingAmount } from '@/v3/lib/account-cash-funding';
import { AccountsPage } from '@/v3/pages/AccountsPage';

const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const C = '10000000-0000-4000-8000-000000000003';
const D = '10000000-0000-4000-8000-000000000004';
const exact = '999999999999999.000000000000000001';
const originalFetch = globalThis.fetch;
const roots: Root[] = [];
const caches: QueryClient[] = [];
for (const [language, bundle] of Object.entries({ ar, en, es, fr, id, ja, pt, ru, zh }))
  i18n.addResourceBundle(language, 'translation', bundle, true, true);
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const cache of caches.splice(0)) cache.clear();
  document.body.innerHTML = '';
  localStorage.clear();
  globalThis.fetch = originalFetch;
  await i18n.changeLanguage('en');
});
async function settle() {
  await act(async () => {
    for (let n = 0; n < 8; n++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
function report(input: AccountCashFundingInput, partial = false): AccountCashFundingReport {
  const start = new Date(`${input.month}-01T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const at = new Date();
  const to = new Date(Math.min(at.getTime(), end.getTime()));
  const known = {
    incoming: exact,
    outgoing: '0',
    net: exact,
    ownedTransferIncoming: '0',
    ownedTransferOutgoing: '0',
    fees: '0.000000000000000001',
  };
  return accountCashFundingReportSchema.parse({
    ...input,
    symbol: 'USD',
    name: 'US Dollar',
    generatedAt: at.toISOString(),
    window: {
      fromInclusive: start.toISOString(),
      monthEndExclusive: end.toISOString(),
      effectiveTo: to.toISOString(),
      effectiveToInclusive: to < end,
      durationMs: to.getTime() - start.getTime(),
    },
    status: partial ? 'partial' : 'complete',
    known,
    totals: partial ? null : known,
    coverage: {
      unresolvedCandidates: partial ? 1 : 0,
      unresolvedReasons: {
        'unknown-kind': partial ? 1 : 0,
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
  });
}
function harness() {
  let identity: AuthIdentity = { ownerId: A, revision: 1, eligible: true, logoutPending: false };
  let demo = false;
  const pending: Array<{
    input: AccountCashFundingInput;
    signal?: AbortSignal;
    reply: (value: unknown, error?: boolean) => void;
  }> = [];
  const calls: string[] = [];
  let accountClass: string | undefined = 'asset';
  globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname.split('/').pop()!;
    const input = JSON.parse(parsed.searchParams.get('input') ?? 'null');
    calls.push(path);
    if (path === 'portfolio.getCashFunding')
      return new Promise<Response>((resolve) =>
        pending.push({
          input,
          signal: options?.signal ?? undefined,
          reply: (value, error = false) =>
            resolve(
              new Response(
                JSON.stringify(
                  error
                    ? {
                        error: {
                          message: 'Unavailable',
                          code: -32000,
                          data: { code: 'PRECONDITION_FAILED', httpStatus: 412, path },
                        },
                      }
                    : { result: { data: value } }
                ),
                { headers: { 'Content-Type': 'application/json' } }
              )
            ),
        })
      );
    const account = {
      id: A,
      name: 'Synthetic account',
      typeId: D,
      institutionId: B,
      summary: { holdingsCount: 1, totalValue: '0' },
      groups: [],
    };
    const data: Record<string, unknown> = {
      'accounts.getByUserIdWithSummary': [account],
      'groups.getAll': [],
      'institutions.getByUserId': [{ id: B, name: 'Synthetic bank' }],
      'accountTypes.getAll': [{ id: D, name: 'Synthetic type', class: accountClass }],
      'users.getBaseCurrency': { id: C, symbol: 'USD', name: 'US Dollar' },
      'users.getSupportedCurrencies': [
        { id: C, symbol: 'USD', name: 'US Dollar' },
        { id: D, symbol: 'USD', name: 'Duplicate dollar' },
      ],
      'portfolio.hasReturns': { hasReturns: false },
      'accounts.listStatements': null,
      'holdings.delete': { wasHidden: true },
      'tokens.markAsScam': {},
      'accounts.update': { id: A },
    };
    return Promise.resolve(
      new Response(
        JSON.stringify({ result: { data: Object.hasOwn(data, path) ? data[path] : [] } }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    );
  }) as typeof fetch;
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30000 } },
  });
  caches.push(cache);
  const client = trpc.createClient({ links: [httpLink({ url: 'http://synthetic.test/trpc' })] });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  let utils!: ReturnType<typeof trpc.useUtils>;
  function Capture() {
    utils = trpc.useUtils();
    return null;
  }
  const render = async (children: ReactNode) => {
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
              <Capture />
              {children}
            </AuthContext.Provider>
          </QueryClientProvider>
        </trpc.Provider>
      )
    );
    await settle();
  };
  return {
    pending,
    calls,
    cache,
    host,
    render,
    get utils() {
      return utils;
    },
    identity: (value: AuthIdentity) => {
      identity = value;
    },
    demo: (value: boolean) => {
      demo = value;
    },
    accountClass: (value: string | undefined) => {
      accountClass = value;
    },
    root,
  };
}

test('owned query rejects late A-B-A, wrong envelope, session/logout/demo and retired refetch; exact invalidation conceals and recovers once', async () => {
  const h = harness();
  let input: AccountCashFundingInput = { accountId: A, currencyId: C, month: '2026-03' };
  let state!: ReturnType<typeof useAccountCashFunding>;
  function Probe() {
    state = useAccountCashFunding(input, true);
    return <p>{state.data?.known.incoming ?? 'waiting'}</p>;
  }
  const render = () => h.render(<Probe />);
  await render();
  expect(h.pending).toHaveLength(1);
  const old = state.refetch;
  input = { ...input, accountId: B };
  await render();
  input = { ...input, accountId: A };
  await render();
  expect(h.pending).toHaveLength(3);
  expect(h.pending[0]!.signal?.aborted).toBe(true);
  await act(async () => {
    h.pending[0]!.reply(report(h.pending[0]!.input));
    h.pending[1]!.reply(report(h.pending[1]!.input));
  });
  await settle();
  expect(state.data).toBeUndefined();
  await expect(old()).rejects.toThrow('Funding context changed');
  await act(async () => h.pending[2]!.reply(report(input)));
  await settle();
  expect(state.data?.known.incoming).toBe(exact);
  h.cache.setQueryData<{ keep: string }>(['unrelated'], { keep: 'present' });
  await act(async () => {
    void h.cache.invalidateQueries({ queryKey: ['unrelated'] });
  });
  await settle();
  expect(h.pending).toHaveLength(3);
  expect(state.data).toBeDefined();
  await act(async () => {
    void invalidatePortfolioQueries(h.utils);
  });
  await settle();
  expect(state.data).toBeUndefined();
  expect(h.pending).toHaveLength(4);
  await act(async () => h.pending[3]!.reply(report(input, true)));
  await settle();
  expect(state.data?.status).toBe('partial');
  await settle();
  expect(h.pending).toHaveLength(4);
  expect(h.cache.getQueryData<{ keep: string }>(['unrelated'])).toEqual({ keep: 'present' });
  h.identity({ ownerId: A, revision: 2, eligible: true, logoutPending: false });
  await render();
  expect(state.data).toBeUndefined();
  expect(h.pending).toHaveLength(5);
  await act(async () => h.pending[4]!.reply(report({ ...input, currencyId: D })));
  await settle();
  expect(state.data).toBeUndefined();
  expect(state.isError).toBe(true);
  await settle();
  expect(h.pending).toHaveLength(5);
  await act(async () => {
    void state.refetch();
  });
  await settle();
  expect(h.pending).toHaveLength(6);
  h.identity({ ownerId: A, revision: 3, eligible: false, logoutPending: true });
  await render();
  await act(async () => h.pending[5]!.reply(report(input)));
  await settle();
  expect(state.data).toBeUndefined();
  expect(h.pending).toHaveLength(6);
  h.identity({ ownerId: B, revision: 4, eligible: true, logoutPending: false });
  h.demo(true);
  await render();
  expect(h.pending).toHaveLength(6);
});

for (const accountClass of ['asset', 'liability', undefined] as const)
  test(`real account peek permits only exact asset class ${accountClass}`, async () => {
    const h = harness();
    h.accountClass(accountClass);
    await h.render(
      <MemoryRouter initialEntries={[`/accounts/${A}`]}>
        <BaseCurrencyProvider>
          <Routes>
            <Route path="/accounts/:peekId?" element={<AccountsPage />} />
          </Routes>
        </BaseCurrencyProvider>
      </MemoryRouter>
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(h.pending).toHaveLength(0);
    const section = document.querySelector('[data-account-cash-funding]');
    expect(Boolean(section)).toBe(accountClass === 'asset');
    if (accountClass === 'asset') {
      const month = section!.querySelector('input[type="month"]') as HTMLInputElement;
      expect(month.value).toBe(new Date().toISOString().slice(0, 7));
      expect(month.min).toBe('1900-01');
      expect(month.max).toBe(month.value);
      const currency =
        section!.querySelector('input') === month
          ? section!.querySelector('input:not([type="month"])')
          : section!.querySelector('input');
      expect(currency).not.toBeNull();
      await act(async () => {
        (currency as HTMLElement).focus();
        currency!.dispatchEvent(new Event('focusin', { bubbles: true }));
      });
      await settle();
      const buttons = [...document.querySelectorAll('button')].filter(
        (button) => button.textContent?.includes('USD') && button.textContent?.includes('US Dollar')
      );
      expect(buttons.length).toBeGreaterThan(0);
      await act(async () => buttons[0]!.click());
      await settle();
      expect(h.pending).toHaveLength(1);
      expect(h.pending[0]!.input.currencyId).toBe(C);
      await act(async () => h.pending[0]!.reply(report(h.pending[0]!.input, true)));
      await settle();
      expect(section!.textContent).toContain('Classified recorded funding');
      expect(section!.textContent).toContain(formatAccountCashFundingAmount(exact, 'en'));
      const toggle = [...section!.querySelectorAll('button')].find(
        (button) => button.getAttribute('aria-label') === i18n.t('v3.home.hero.hideFigure')
      );
      expect(toggle).toBeDefined();
      await act(async () => toggle!.click());
      await settle();
      expect(section!.innerHTML).not.toContain('999');
      expect(section!.innerHTML).not.toContain('000000000000000001');
      expect(section!.textContent).toContain('Amount hidden');
    }
  });

test('the demo offers no cash funding report, which its server refuses', async () => {
  const h = harness();
  const page = () => (
    <MemoryRouter initialEntries={[`/accounts/${A}`]}>
      <BaseCurrencyProvider>
        <Routes>
          <Route path="/accounts/:peekId?" element={<AccountsPage />} />
        </Routes>
      </BaseCurrencyProvider>
    </MemoryRouter>
  );
  h.demo(true);
  await h.render(page());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Synthetic account');
  expect(Boolean(document.querySelector('[data-account-cash-funding]'))).toBe(false);
  expect(h.calls).not.toContain('portfolio.getCashFunding');
  h.demo(false);
  await h.render(page());
  expect(Boolean(document.querySelector('[data-account-cash-funding]'))).toBe(true);
});

test('actual holding-hide, scam and account-update callbacks conceal and recover the mounted report', async () => {
  const h = harness();
  const input = { accountId: A, currencyId: C, month: '2026-03' };
  let state!: ReturnType<typeof useAccountCashFunding>;
  let holding!: ReturnType<typeof useHoldingActions>;
  let account!: ReturnType<typeof useAccountActions>;
  function Probe() {
    state = useAccountCashFunding(input, true);
    holding = useHoldingActions();
    account = useAccountActions();
    return <p>{state.data?.known.incoming ?? 'waiting'}</p>;
  }
  await h.render(<Probe />);
  await act(async () => h.pending[0]!.reply(report(input)));
  await settle();
  let n = 1;
  for (const action of [
    () => holding.deleteHolding(B),
    () => holding.markScam(C, 'USD'),
    () => account.updateAccount(A, { name: 'Renamed synthetic' }),
  ]) {
    await act(async () => action());
    await settle();
    expect(state.data).toBeUndefined();
    expect(h.pending).toHaveLength(n + 1);
    await act(async () => h.pending[n]!.reply(report(input)));
    await settle();
    expect(state.data?.status).toBe('complete');
    n++;
    await settle();
    expect(h.pending).toHaveLength(n);
  }
});

for (const language of ['ar', 'en', 'es', 'fr', 'id', 'ja', 'pt', 'ru', 'zh'])
  test(`mounted ${language} text preserves digits and hides all amount DOM`, async () => {
    await i18n.changeLanguage(language);
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    const h = harness();
    await h.render(<AccountCashFunding accountId={A} />);
    const section = document.querySelector('[data-account-cash-funding]')!;
    expect(section.textContent).toContain(i18n.getFixedT(language)('v3.accountCashFunding.title'));
    const input = section.querySelector('input:not([type="month"])')!;
    await act(async () => {
      (input as HTMLElement).focus();
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
    });
    await settle();
    const options = [...document.querySelectorAll('button')].filter((button) =>
      button.textContent?.startsWith('USD')
    );
    expect(options).toHaveLength(2);
    await act(async () => options[1]!.click());
    await settle();
    expect(h.pending[0]!.input.currencyId).toBe(D);
    await act(async () => h.pending[0]!.reply(report(h.pending[0]!.input, true)));
    await settle();
    expect(section.textContent).toContain(formatAccountCashFundingAmount(exact, language));
    expect(section.textContent).toContain(
      i18n.getFixedT(language)('v3.accountCashFunding.incomplete')
    );
    const toggle = section.querySelector('button[aria-pressed]') as HTMLButtonElement;
    await act(async () => toggle.click());
    await settle();
    expect(section.querySelector('table')!.textContent).not.toContain(
      formatAccountCashFundingAmount(exact, language)
    );
    expect(section.querySelector('table')!.innerHTML).not.toContain('000000000000000001');
    expect(section.querySelectorAll('td')).toHaveLength(6);
    for (const cell of section.querySelectorAll('td'))
      expect(cell.textContent).toBe(i18n.getFixedT(language)('v3.accountCashFunding.hidden'));
    expect(toggle.getAttribute('aria-label')).toBeTruthy();
    await act(async () => toggle.click());
    await settle();
    expect(section.textContent).toContain(formatAccountCashFundingAmount(exact, language));
  });

test('in-flight repeated invalidation, refusal/manual retry and remount retire every older request without loops', async () => {
  const h = harness();
  const input = { accountId: A, currencyId: C, month: '2026-03' };
  let state!: ReturnType<typeof useAccountCashFunding>;
  function Probe() {
    state = useAccountCashFunding(input, true);
    return <p>{state.data?.status ?? 'waiting'}</p>;
  }
  await h.render(<Probe />);
  for (let index = 0; index < 2; index++) {
    await act(async () => {
      void h.utils.portfolio.getCashFunding.invalidate();
    });
    await settle();
    expect(h.pending).toHaveLength(index + 2);
    expect(h.pending[index]!.signal?.aborted).toBe(true);
  }
  await act(async () => {
    h.pending[0]!.reply(report(input));
    h.pending[1]!.reply(report(input));
    h.pending[2]!.reply(null, true);
  });
  await settle();
  expect(state.data).toBeUndefined();
  expect(state.isError).toBe(true);
  expect(h.pending).toHaveLength(3);
  await act(async () => {
    void state.refetch();
  });
  await settle();
  expect(h.pending).toHaveLength(4);
  await h.render(null);
  expect(h.pending[3]!.signal?.aborted).toBe(true);
  await h.render(<Probe />);
  expect(h.pending).toHaveLength(5);
  await act(async () => h.pending[3]!.reply(report(input)));
  await settle();
  expect(state.data).toBeUndefined();
  await act(async () => h.pending[4]!.reply(report(input)));
  await settle();
  expect(state.data?.status).toBe('complete');
  expect(h.pending).toHaveLength(5);
});
