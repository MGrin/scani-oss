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
