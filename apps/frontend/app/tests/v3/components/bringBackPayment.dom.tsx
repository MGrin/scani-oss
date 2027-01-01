import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Toaster } from '@scani/ui/ui/toaster';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { trpc } from '@/lib/trpc';
import { BringBackPaymentAction } from '@/v3/components/money/BringBackPaymentAction';

const PAYMENT_ID = '11111111-1111-4111-8111-111111111111';
const realFetch = globalThis.fetch;

let calls: { path: string; input: unknown }[];
let root: Root | null = null;

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const paths = decodeURIComponent(url.pathname.replace(/^\/trpc\//, '')).split(',');
    const inputs = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Response.json(
      paths.map((path, index) => {
        calls.push({ path, input: inputs[String(index)] });
        return { result: { data: { id: PAYMENT_ID, status: 'active' } } };
      })
    );
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  globalThis.fetch = realFetch;
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(status: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = trpc.createClient({
    links: [httpBatchLink({ url: 'http://api.test/trpc' })],
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <trpc.Provider client={trpcClient} queryClient={client}>
        <QueryClientProvider client={client}>
          <BringBackPaymentAction paymentId={PAYMENT_ID} status={status} endDate="2026-08-13" />
          <Toaster />
        </QueryClientProvider>
      </trpc.Provider>
    );
  });
  await flush();
}

const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

async function click(label: string) {
  const target = [...document.querySelectorAll('button')].find(
    (el) => el.textContent?.trim() === label
  );
  if (!target) throw new Error(`no button reading "${label}" in: ${text()}`);
  await act(async () => target.click());
  await flush();
}

describe('BringBackPaymentAction', () => {
  test('says what happens to the dates first, and writes only on the confirm', async () => {
    await mount('ended');
    await click('Bring back');
    expect(text()).toContain('skipped, not overdue');
    expect(calls).toEqual([]);

    await click('Bring this payment back');
    expect(calls).toEqual([{ path: 'payments.bringBack', input: { paymentId: PAYMENT_ID } }]);
    expect(text()).toContain('Payment brought back');
  });

  test('is absent while the payment is running or paused', async () => {
    await mount('active');
    expect(text()).not.toContain('Bring back');
    await act(async () => root?.unmount());
    await mount('paused');
    expect(text()).not.toContain('Bring back');
  });
});
