import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { trpc } from '@/lib/trpc';
import { UnusedInstitutions } from '@/v3/components/entities/UnusedInstitutions';

/** The user's own institutions without accounts, and the confirm that removes one. */

const ROWS = [
  { id: 'i1', name: 'Corner Bank', website: null },
  { id: 'i2', name: 'Old Broker', website: null },
];
const realFetch = globalThis.fetch;
let calls: { path: string; input: unknown }[];
let refusal: string | null;
let root: Root | null = null;

beforeEach(() => {
  calls = [];
  refusal = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace(/^\/trpc\//, '');
    calls.push({ path, input: init?.body ? JSON.parse(String(init.body))['0'] : null });
    if (!refusal) return Response.json([{ result: { data: { success: true } } }]);
    return Response.json([
      {
        error: {
          message: 'raw server sentence',
          code: -32009,
          data: { code: refusal, httpStatus: 409, path },
        },
      },
    ]);
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  globalThis.fetch = realFetch;
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(institutions = ROWS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = trpc.createClient({ links: [httpBatchLink({ url: 'http://api.test/trpc' })] });
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <trpc.Provider client={trpcClient} queryClient={client}>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <UnusedInstitutions institutions={institutions} />
          </MemoryRouter>
        </QueryClientProvider>
      </trpc.Provider>
    );
  });
  await settle();
}

const text = () => document.body.textContent ?? '';
const buttons = () => [...document.querySelectorAll('button')];
async function press(label: string) {
  const button = buttons().find((b) => b.textContent === label);
  if (!button) throw new Error(`no button: ${label}`);
  await act(async () => button.click());
  await settle();
}

describe('UnusedInstitutions', () => {
  test('nothing to remove shows nothing', async () => {
    await mount([]);
    expect(text()).toBe('');
  });

  test('asks first, and Cancel sends nothing', async () => {
    await mount();
    await press('Remove');
    expect(text()).toContain('Your accounts and figures do not change');
    expect(calls).toEqual([]);
    await press('Cancel');
    expect(text()).not.toContain('Your accounts and figures do not change');
    expect(calls).toEqual([]);
  });

  test('the named button removes that one', async () => {
    await mount();
    await press('Remove');
    await press('Remove Corner Bank');
    expect(calls).toEqual([{ path: 'institutions.remove', input: { id: 'i1' } }]);
  });

  test('a refusal closes the question and keeps the row', async () => {
    refusal = 'CONFLICT';
    await mount();
    await press('Remove');
    await press('Remove Corner Bank');
    expect(calls).toHaveLength(1);
    expect(text()).toContain('Corner Bank');
    expect(buttons().some((b) => b.textContent === 'Remove Corner Bank')).toBe(false);
  });
});
