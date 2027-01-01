import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Toaster } from '@scani/ui/ui/toaster';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import i18n from 'i18next';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { trpc } from '@/lib/trpc';
import { AgentTokensSettings } from '@/v3/components/settings/AgentTokensSettings';

/**
 * Creating a token in Settings, against a stubbed tRPC endpoint: a bills-only
 * token is asked for as one, never together with changes, and its owner gets
 * the address of the bills rather than the command for an AI client. Runs in
 * the DOM process `dom-specs.ts` starts.
 */

const T = i18n.t.bind(i18n);

let calls: { path: string; input: unknown }[];
const realFetch = globalThis.fetch;

function respond(path: string, input: unknown): unknown {
  calls.push({ path, input });
  switch (path) {
    case 'agentTokens.status':
      return { enabled: true };
    case 'agentTokens.list':
      return [];
    case 'agentTokens.create': {
      const { billsOnly } = input as { billsOnly?: boolean };
      return { token: 'example', scopes: [billsOnly ? 'bills:read' : 'portfolio:read'] };
    }
    default:
      return null;
  }
}

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const paths = decodeURIComponent(url.pathname.replace(/^\/trpc\//, '')).split(',');
    const inputs = (
      init?.body ? JSON.parse(String(init.body)) : JSON.parse(url.searchParams.get('input') ?? '{}')
    ) as Record<string, unknown>;
    return Response.json(
      paths.map((path, index) => ({ result: { data: respond(path, inputs[String(index)]) } }))
    );
  }) as typeof fetch;
});

let root: Root | null = null;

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

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = trpc.createClient({ links: [httpBatchLink({ url: 'http://api.test/trpc' })] });
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <trpc.Provider client={trpcClient} queryClient={client}>
        <QueryClientProvider client={client}>
          <AgentTokensSettings />
          <Toaster />
        </QueryClientProvider>
      </trpc.Provider>
    );
  });
  await flush();
}

const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ');

const box = (id: string) => document.getElementById(id) as HTMLButtonElement;
const checked = (id: string) => box(id).getAttribute('aria-checked') === 'true';

async function click(element: HTMLElement) {
  await act(async () => element.click());
  await flush();
}

async function create(name: string) {
  const input = document.querySelector('form input:not([type="checkbox"])') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, name);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(document.querySelector('form button[type="submit"]') as HTMLButtonElement);
}

const created = () => calls.filter((c) => c.path === 'agentTokens.create').map((c) => c.input);

describe('a bills-only token in Settings', () => {
  test('is asked for as one, and shows how to read bills', async () => {
    await mount();
    await click(box('agent-token-bills-only'));
    await create('home');
    expect(created()).toEqual([{ name: 'home', billsOnly: true }]);
    expect(text()).toContain(T('v3.settings.agentTokens.billsCommand'));
    expect(text()).toContain('/api/v1/bills');
    expect(text()).not.toContain('claude mcp add');
  });

  test('and changes exclude each other', async () => {
    await mount();
    await click(box('agent-token-allow-writes'));
    await click(box('agent-token-bills-only'));
    expect([checked('agent-token-allow-writes'), checked('agent-token-bills-only')]).toEqual([
      false,
      true,
    ]);
    await click(box('agent-token-allow-writes'));
    expect([checked('agent-token-allow-writes'), checked('agent-token-bills-only')]).toEqual([
      true,
      false,
    ]);
  });

  test('is not the default: a plain token is asked for as before', async () => {
    await mount();
    await create('laptop');
    expect(created()).toEqual([{ name: 'laptop', allowWrites: false }]);
    expect(text()).toContain('claude mcp add');
  });
});
