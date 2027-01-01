import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

/**
 * The auth client returns an HTTP failure instead of throwing it. A 502 while
 * the api restarted was read as "no session": a signed-in reader got the
 * sign-in form, which never asks again.
 */
type Answer = {
  data: { user: { id: string; email: string }; session: { token: string } } | null;
  error: { status: number } | null;
};
const signedIn: Answer = {
  data: { user: { id: 'A', email: 'a@test.invalid' }, session: { token: 'A' } },
  error: null,
};
const refused = (status: number): Answer => ({ data: null, error: { status } });
let answer: Answer = signedIn;

mock.module('@/lib/auth-client', () => ({
  authClient: { getSession: async () => answer, signOut: async () => {} },
}));
const realTrpc = (await import('@/lib/trpc')).trpc;
mock.module('@/lib/trpc', () => ({
  trpc: new Proxy(realTrpc, {
    get: (target, key) =>
      key === 'demo'
        ? { status: { useQuery: () => ({ data: { enabled: false }, isLoading: false }) } }
        : Reflect.get(target, key),
  }),
}));
const { AuthProvider, useAuth } = await import('@/contexts/AuthContext');
const { readCachedUser } = await import('@/lib/session-cache');

let unmount = async () => {};
afterEach(() => unmount());

async function open() {
  let auth!: ReturnType<typeof useAuth>;
  function Probe() {
    auth = useAuth();
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>
    )
  );
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return () => auth;
}

for (const status of [429, 500, 502, 503]) {
  test(`a ${status} from the session probe is no sign-out, and the next answer restores the app`, async () => {
    answer = signedIn;
    await open();
    await unmount();

    answer = refused(status);
    const auth = await open();
    expect(auth().status).toBe('unreachable');
    expect(readCachedUser()?.email).toBe('a@test.invalid');

    answer = signedIn;
    await act(async () => auth().retrySession());
    expect(auth().status).toBe('authenticated');
  });
}

test('no session and a 404 are still answers', async () => {
  for (const none of [{ data: null, error: null }, refused(404)]) {
    answer = none;
    const auth = await open();
    expect(auth().status).toBe('anonymous');
    await unmount();
  }
});
