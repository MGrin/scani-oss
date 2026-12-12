import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { trpc } from '@/lib/trpc';
import { CategoryBudgets } from '@/v3/components/categories/CategoryBudgets';

const row = {
  categoryId: '20000000-0000-4000-8000-000000000001',
  categoryName: 'Synthetic category',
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
const button = (text: string) => {
  const node = Array.from(document.querySelectorAll('button')).find((x) => x.textContent === text);
  if (!node) throw new Error(`Missing ${text}`);
  return node;
};
async function settle() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await new Promise((yes) => setTimeout(yes, 0));
  });
}
for (const mode of ['saved', 'copy-error'] as const) {
  test(`budget ${mode} refresh stays gated after a lost response, then recovers through the supplied owner callback`, async () => {
    const oldFetch = globalThis.fetch;
    const months: string[] = [];
    const requests: string[] = [];
    let fail!: (error: Error) => void;
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      const paths = decodeURIComponent(url.pathname.slice(6)).split(',');
      requests.push(...paths);
      const data = paths.map((path) =>
        path === 'categories.budgets.copyPrevious'
          ? {
              error: {
                message: 'Synthetic conflict',
                code: -32009,
                data: { code: 'CONFLICT', httpStatus: 409 },
              },
            }
          : { result: { data: path === 'categories.list' ? [] : null } }
      );
      return new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const client = trpc.createClient({
      links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const refresh = (month: string) => {
      months.push(month);
      return months.length === 1
        ? new Promise<void>((_yes, no) => {
            fail = no;
          })
        : Promise.resolve();
    };
    try {
      await act(async () =>
        root.render(
          <trpc.Provider client={client} queryClient={cache}>
            <QueryClientProvider client={cache}>
              <MemoryRouter>
                <CategoryBudgets
                  month="2026-01"
                  rows={mode === 'saved' ? [row] : []}
                  ready
                  onRefresh={refresh}
                />
              </MemoryRouter>
            </QueryClientProvider>
          </trpc.Provider>
        )
      );
      await settle();
      if (mode === 'saved') {
        await act(async () => button('Edit monthly limit').click());
        await act(async () => button('Save').click());
      } else {
        await act(async () => button('Copy previous month').click());
        await act(async () => {
          Array.from(document.querySelectorAll('button'))
            .filter((x) => x.textContent === 'Copy previous month')
            .at(-1)!
            .click();
        });
      }
      await settle();
      expect(months).toEqual(['2026-01']);
      expect(button('Set monthly limit').disabled).toBe(true);
      await act(async () => fail(new Error('Synthetic lost response')));
      await settle();
      expect(document.body.textContent).toContain(
        'A fresh destination read is required. Use Retry.'
      );
      expect(button('Set monthly limit').disabled).toBe(true);
      await act(async () => button('Retry').click());
      await settle();
      expect(months).toEqual(['2026-01', '2026-01']);
      expect(button('Set monthly limit').disabled).toBe(false);
      expect(requests.filter((name) => name === 'transactions.spending')).toHaveLength(0);
      expect(requests).toContain(
        mode === 'saved' ? 'categories.budgets.set' : 'categories.budgets.copyPrevious'
      );
    } finally {
      await act(async () => root.unmount());
      cache.clear();
      host.remove();
      document.body.innerHTML = '';
      globalThis.fetch = oldFetch;
    }
  });
}

for (const mode of [
  'base',
  'disable',
  'enable',
  'cancel',
  'remove-enabled',
  'refusal',
  'invalid',
] as const)
  test(
    mode === 'base'
      ? 'blocked true base edit omits unchanged setting'
      : `blocked editor ${mode} uses absolute B settings and refresh guards`,
    async () => {
      const original = globalThis.fetch;
      const submitted: Record<string, unknown>[] = [];
      let intents = 0,
        refreshes = 0;
      const order: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const url = new URL(String(input));
        const paths = decodeURIComponent(url.pathname.slice(6)).split(',');
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        paths.forEach((path, index) => {
          if (path === 'categories.budgets.set') {
            order.push('request');
            submitted.push(body[index]?.json ?? body[index]);
          }
        });
        return new Response(
          JSON.stringify(
            paths.map((path) =>
              mode === 'refusal' && path === 'categories.budgets.set'
                ? {
                    error: {
                      message: 'A requires a capable backend',
                      code: -32012,
                      data: { code: 'PRECONDITION_FAILED', httpStatus: 412 },
                    },
                  }
                : { result: { data: path === 'categories.list' ? [] : null } }
            )
          ),
          { headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;
      const cache = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: 1, retryDelay: 0 } },
      });
      const client = trpc.createClient({
        links: [httpBatchLink({ url: 'http://synthetic.test/trpc' })],
      });
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      const { actual: _actual, remaining: _remaining, count: _count, ...base } = row;
      const state = {
        status: 'work-limit' as const,
        workLimit: 10000,
        bases: [{ ...base, rolloverEnabled: mode === 'base' || mode === 'disable' }],
      };
      try {
        await act(async () =>
          root.render(
            <trpc.Provider client={client} queryClient={cache}>
              <QueryClientProvider client={cache}>
                <MemoryRouter>
                  <CategoryBudgets
                    month="2026-01"
                    rows={[]}
                    budgetState={state}
                    ready={false}
                    baseReady={mode !== 'invalid'}
                    onMutationIntent={() => {
                      intents++;
                      order.push('intent');
                    }}
                    onRefresh={async () => {
                      refreshes++;
                    }}
                  />
                </MemoryRouter>
              </QueryClientProvider>
            </trpc.Provider>
          )
        );
        await settle();
        if (mode === 'invalid') {
          expect(document.body.textContent).not.toContain('Edit monthly limit');
          expect(submitted).toHaveLength(0);
          return;
        }
        expect(document.body.textContent).toContain('Derived amounts are unavailable');
        await act(async () => button('Edit monthly limit').click());
        const checkbox = document.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
        expect(checkbox).not.toBeNull();
        expect(checkbox.disabled).toBe(false);
        if (['enable', 'cancel', 'remove-enabled', 'refusal'].includes(mode)) {
          await act(async () => checkbox.click());
          expect(checkbox.getAttribute('aria-checked')).toBe('true');
        }
        if (mode === 'cancel') {
          await act(async () => button('Cancel').click());
          await settle();
          expect(submitted).toEqual([]);
          expect(intents).toBe(0);
          return;
        }
        if (mode === 'disable') {
          expect(document.body.textContent).toContain('later months');
          await act(async () => checkbox.click());
        }
        await act(async () => {
          const field = document.querySelector<HTMLInputElement>('#budget-limit')!;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            field,
            '125'
          );
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        if (mode === 'remove-enabled')
          await act(async () => button('Remove monthly limit').click());
        await act(async () =>
          button(mode === 'remove-enabled' ? 'Confirm removal' : 'Save').click()
        );
        await settle();
        expect(intents).toBe(1);
        expect(submitted).toHaveLength(1);
        expect(order).toEqual(['intent', 'request']);
        expect(submitted[0]?.limit).toBe(mode === 'remove-enabled' ? null : '125');
        if (mode === 'refusal') {
          expect(submitted[0]?.rolloverEnabled).toBe(true);
          expect(document.querySelector('[role=dialog]')).toBeNull();
          expect(button('Set monthly limit').disabled).toBe(true);
          expect(refreshes).toBe(0);
          await act(async () => button('Retry').click());
          await settle();
          expect(refreshes).toBe(1);
          expect(button('Set monthly limit').disabled).toBe(false);
          expect(submitted).toHaveLength(1);
          return;
        }
        if (mode === 'disable') expect(submitted[0]?.rolloverEnabled).toBe(false);
        else if (mode === 'enable') expect(submitted[0]?.rolloverEnabled).toBe(true);
        else expect(Object.hasOwn(submitted[0]!, 'rolloverEnabled')).toBe(false);
        expect(refreshes).toBe(1);
        console.info(
          'rollover-B-editor-body',
          JSON.stringify({ mode, submitted, order, refreshes })
        );
      } finally {
        await act(async () => root.unmount());
        cache.clear();
        host.remove();
        document.body.innerHTML = '';
        globalThis.fetch = original;
      }
    }
  );
