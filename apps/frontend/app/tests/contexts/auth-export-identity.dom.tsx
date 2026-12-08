import { expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const result = (id: string, token = id) => ({
  data: { user: { id, email: `${id}@test.invalid` }, session: { token } },
});
let probe = async (): Promise<ReturnType<typeof result> | { data: null }> => result('A');
let logout = async () => {};
mock.module('@/lib/auth-client', () => ({
  authClient: { getSession: () => probe(), signOut: () => logout() },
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

test('live owner epoch survives same-session probes, blocks delayed pre-logout answers, and advances on replacement/loss', async () => {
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
  try {
    const initial = auth.getIdentity();
    expect(initial).toMatchObject({ eligible: true, ownerId: 'A', logoutPending: false });
    await act(async () => auth.retrySession());
    expect(auth.getIdentity().revision).toBe(initial.revision);
    const slow = deferred<ReturnType<typeof result>>();
    probe = () => slow.promise;
    let pending!: Promise<void>;
    act(() => {
      pending = auth.retrySession();
    });
    const out = deferred<void>();
    logout = () => out.promise;
    let signingOut!: Promise<void>;
    act(() => {
      signingOut = auth.signOut();
      expect(auth.getIdentity()).toMatchObject({ eligible: false, logoutPending: true });
    });
    await act(async () => {
      slow.resolve(result('A'));
      await pending;
    });
    expect(auth.getIdentity().logoutPending).toBe(true);
    await act(async () => {
      out.resolve();
      await signingOut;
    });
    expect(auth.getIdentity().eligible).toBe(false);
    probe = async () => result('B');
    await act(async () => auth.retrySession());
    expect(auth.getIdentity().ownerId).toBe('B');
    const b = auth.getIdentity().revision;
    probe = async () => result('A');
    await act(async () => auth.retrySession());
    expect(auth.getIdentity().revision).toBeGreaterThan(b);
    const a = auth.getIdentity().revision;
    probe = async () => result('A', 'replacement');
    await act(async () => auth.retrySession());
    expect(auth.getIdentity().revision).toBeGreaterThan(a);
    probe = async () => {
      throw new Error('synthetic offline');
    };
    await act(async () => auth.retrySession());
    expect(auth.status).toBe('unreachable');
    expect(auth.user?.id).toBe('A');
    expect(auth.getIdentity().eligible).toBe(false);
    expect(JSON.stringify(auth.getIdentity())).not.toContain('replacement');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test('unmount revokes a captured live identity getter and rejects a late session replacement', async () => {
  probe = async () => result('A');
  logout = async () => {};
  let auth!: ReturnType<typeof useAuth>;
  function Probe() {
    auth = useAuth();
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const cache = new QueryClient();
  let unmounted = false;
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>
    )
  );
  try {
    const live = auth.getIdentity;
    expect(live()).toMatchObject({ ownerId: 'A', eligible: true });
    const late = deferred<ReturnType<typeof result>>();
    probe = () => late.promise;
    let pending!: Promise<void>;
    act(() => {
      pending = auth.retrySession();
    });
    await act(async () => root.unmount());
    unmounted = true;
    expect(live().eligible).toBe(false);
    await act(async () => {
      late.resolve(result('B'));
      await pending;
    });
    expect(live()).toMatchObject({ ownerId: 'A', eligible: false });
  } finally {
    if (!unmounted) await act(async () => root.unmount());
    cache.clear();
    host.remove();
  }
});
