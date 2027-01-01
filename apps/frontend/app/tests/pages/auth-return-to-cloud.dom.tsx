import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { betterAuth } from 'better-auth';
import { magicLink as magicLinkPlugin } from 'better-auth/plugins';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

/**
 * The console sends people to `/auth?returnTo=<absolute console URL>` and the
 * app must send them back — but only to an allow-listed origin. Runs in the DOM
 * process `packages/frontend/ui/tests/helpers/dom-specs.ts` starts, because the
 * pages are effects-driven.
 *
 * The env and the mocks are in place before the modules under test load. The
 * allow-list reads `VITE_CLOUD_URL` and `VITE_ADMIN_URL` on each call, so a spec
 * that loaded it earlier in this process cannot freeze it empty (SC-1752).
 */
process.env.VITE_CLOUD_URL = 'https://cloud.scani.xyz/';
process.env.VITE_ADMIN_URL = 'https://admin.example.com';

const magicLink = mock(async (_args: { email: string; callbackURL: string }) => ({ error: null }));
mock.module('@/lib/auth-client', () => ({
  authClient: {
    getSession: async () => ({ data: null }),
    signIn: { magicLink },
  },
}));
// Every `*.dom.tsx` shares one process and `mock.module` outlives this file,
// so stub only `demo` and hand the rest to the real client: a whole-module
// stub took `trpc.createClient` away from every spec that ran after this one.
const realTrpc = (await import('@/lib/trpc')).trpc;
const demo = { status: { useQuery: () => ({ data: undefined, isLoading: false }) } };
mock.module('@/lib/trpc', () => ({
  trpc: new Proxy(realTrpc, {
    get: (target, key) => (key === 'demo' ? demo : Reflect.get(target, key)),
  }),
}));

const { AuthContext } = await import('@/contexts/auth-context');
const { AuthProvider, useAuth } = await import('@/contexts/AuthContext');
const { Auth } = await import('@/pages/Auth');
const { AuthCallback } = await import('@/pages/AuthCallback');
const { safeReturnTo } = await import('@/lib/return-origins');

const CONSOLE_KEYS = 'https://cloud.scani.xyz/keys';
const ADMIN_ROLLOUTS = 'https://admin.example.com/rollouts';

const assign = mock((_url: string) => {});
Object.defineProperty(window.location, 'assign', { value: assign, configurable: true });

const signedIn = {
  user: { id: 'u1', email: 'a@b.co' },
  loading: false,
  status: 'authenticated',
  authenticate: async () => ({}),
  verifyCode: async () => ({}),
} as unknown as NonNullable<React.ContextType<typeof AuthContext>>;

async function mount(node: ReactNode): Promise<string> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  const html = container.innerHTML;
  await act(async () => root.unmount());
  container.remove();
  return html;
}

function signedInAt(location: string): Promise<string> {
  return mount(
    <AuthContext.Provider value={signedIn}>
      <MemoryRouter initialEntries={[location]}>
        <Routes>
          <Route path="/" element={<p>HOME</p>} />
          <Route path="/auth" element={<Auth />} />
          <Route path="/auth/callback" element={<AuthCallback />} />
        </Routes>
      </MemoryRouter>
    </AuthContext.Provider>
  );
}

beforeEach(() => assign.mockClear());

const signedOut = { ...signedIn, user: null, status: 'anonymous' } as typeof signedIn;

/** Installed-PWA sign-in: email, then the six-digit code pasted in. */
async function signInWithCodeAt(location: string): Promise<string> {
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === '(display-mode: standalone)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AuthContext.Provider value={signedOut}>
          <MemoryRouter initialEntries={[location]}>
            <Routes>
              <Route path="/" element={<p>HOME</p>} />
              <Route path="/auth" element={<Auth />} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    const email = container.querySelector('input[type="email"], input[name="email"]');
    if (!(email instanceof HTMLInputElement)) throw new Error('no email input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        email,
        'a@b.co'
      );
      email.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    const digit = container.querySelector('input[inputmode="numeric"]');
    if (!digit) throw new Error('code screen never rendered');
    await act(async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '123456' } });
      digit.dispatchEvent(paste);
    });
    return container.innerHTML;
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.matchMedia = realMatchMedia;
  }
}

describe('leaving sign-in for the Cloud console', () => {
  test('/auth with an allow-listed returnTo assigns the console URL', async () => {
    await signedInAt(`/auth?returnTo=${CONSOLE_KEYS}`);
    expect(assign.mock.calls).toEqual([[CONSOLE_KEYS]]);
  });

  test('the installed-app code path assigns the console URL too', async () => {
    const html = await signInWithCodeAt(`/auth?returnTo=${CONSOLE_KEYS}`);
    expect(assign.mock.calls).toEqual([[CONSOLE_KEYS]]);
    expect(html).not.toContain('HOME');
  });

  test('/auth with a returnTo on another origin stays in the app', async () => {
    const html = await signedInAt('/auth?returnTo=https://evil.example/keys');
    expect(assign).not.toHaveBeenCalled();
    expect(html).toContain('HOME');
  });

  test('/auth/callback with an encoded allow-listed returnTo assigns the console URL', async () => {
    await signedInAt(`/auth/callback?returnTo=${encodeURIComponent(CONSOLE_KEYS)}`);
    expect(assign.mock.calls).toEqual([[CONSOLE_KEYS]]);
  });

  test('/auth/callback with a rejected returnTo falls back to the app', async () => {
    const html = await signedInAt(
      `/auth/callback?returnTo=${encodeURIComponent('https://evil.example/')}`
    );
    expect(assign).not.toHaveBeenCalled();
    expect(html).toContain('HOME');
  });
});

describe('leaving sign-in for the admin app', () => {
  test('safeReturnTo accepts the admin origin when VITE_ADMIN_URL is set', () => {
    expect(safeReturnTo(ADMIN_ROLLOUTS, '/')).toBe(ADMIN_ROLLOUTS);
  });

  test('the cloud origin is still accepted beside it', () => {
    expect(safeReturnTo(CONSOLE_KEYS, '/')).toBe(CONSOLE_KEYS);
  });

  test('a look-alike host that merely starts with the admin origin is rejected', () => {
    expect(safeReturnTo('https://admin.example.com.evil.example/rollouts', '/')).toBe('/');
  });

  /**
   * The allow-list is read once, at import, and this process imported it with
   * VITE_ADMIN_URL set, so the unset case needs a process of its own. The
   * cloud URL stays accepted there: the control that the child read anything.
   */
  test('with VITE_ADMIN_URL unset the admin URL is rejected', () => {
    const module = new URL('../../src/lib/return-origins.ts', import.meta.url).pathname;
    const script = `const { safeReturnTo } = await import(${JSON.stringify(module)});
      console.log(JSON.stringify([
        safeReturnTo(${JSON.stringify(ADMIN_ROLLOUTS)}, '/'),
        safeReturnTo(${JSON.stringify(CONSOLE_KEYS)}, '/'),
      ]));`;
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.VITE_ADMIN_URL;
    const child = Bun.spawnSync(['bun', '-e', script], { env, stderr: 'pipe' });
    expect(child.stderr.toString()).toBe('');
    expect(JSON.parse(child.stdout.toString())).toEqual(['/', CONSOLE_KEYS]);
  });

  test('/auth with the admin returnTo assigns the admin URL', async () => {
    await signedInAt(`/auth?returnTo=${ADMIN_ROLLOUTS}`);
    expect(assign.mock.calls).toEqual([[ADMIN_ROLLOUTS]]);
  });
});

describe('an expired magic link', () => {
  const expired = { ...signedOut, status: 'anonymous' } as typeof signedOut;

  async function retryHrefAt(location: string): Promise<string | null> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AuthContext.Provider value={expired}>
          <MemoryRouter initialEntries={[location]}>
            <Routes>
              <Route path="/auth/callback" element={<AuthCallback />} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    const href = container.querySelector('a')?.getAttribute('href') ?? null;
    await act(async () => root.unmount());
    container.remove();
    return href;
  }

  test('Try again keeps an allow-listed returnTo', async () => {
    const href = await retryHrefAt(`/auth/callback?returnTo=${encodeURIComponent(CONSOLE_KEYS)}`);
    expect(href).toBe(`/auth?returnTo=${encodeURIComponent(CONSOLE_KEYS)}`);
  });

  test('Try again drops a rejected returnTo', async () => {
    const href = await retryHrefAt(
      `/auth/callback?returnTo=${encodeURIComponent('https://evil.example/')}`
    );
    expect(href).toBe('/auth');
  });

  test('Try again with no returnTo stays plain /auth', async () => {
    expect(await retryHrefAt('/auth/callback')).toBe('/auth');
  });
});

describe('the magic link carries the returnTo through the email', () => {
  function Sender() {
    const { authenticate } = useAuth();
    return (
      <button type="button" onClick={() => void authenticate('a@b.co')}>
        send
      </button>
    );
  }

  async function sendFrom(search: string): Promise<string> {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      `https://app.scani.xyz/auth${search}`
    );
    magicLink.mockClear();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <AuthProvider>
            <Sender />
          </AuthProvider>
        </QueryClientProvider>
      );
    });
    await act(async () => {
      container.querySelector('button')?.click();
    });
    await act(async () => root.unmount());
    container.remove();
    const call = magicLink.mock.calls[0];
    if (!call) throw new Error('signIn.magicLink was never called');
    return call[0].callbackURL;
  }

  /**
   * Mails `callbackURL` through a real Better-Auth and opens the link, so the
   * plugin's own decoding of it is what these tests measure. Returns the
   * in-app location the browser is sent to.
   */
  async function throughVerify(callbackURL: string): Promise<string> {
    let mailed = '';
    const auth = betterAuth({
      baseURL: 'https://app.scani.xyz',
      secret: 'test-secret-at-least-32-characters-long',
      telemetry: { enabled: false },
      plugins: [
        magicLinkPlugin({
          sendMagicLink: async ({ url }) => {
            mailed = url;
          },
        }),
      ],
    });
    await auth.api.signInMagicLink({
      body: { email: 'a@b.co', callbackURL },
      headers: new Headers(),
    });
    const res = await auth.handler(new Request(mailed));
    expect(res.status).toBe(302);
    const landed = new URL(res.headers.get('location') ?? '');
    expect(landed.origin).toBe('https://app.scani.xyz');
    expect(landed.pathname).toBe('/auth/callback');
    expect(landed.searchParams.get('error')).toBeNull();
    return `${landed.pathname}${landed.search}`;
  }

  function Landed() {
    const { pathname, search } = useLocation();
    return <output>{JSON.stringify(`${pathname}${search}`)}</output>;
  }

  /** Where `AuthCallback` takes a signed-in person from `location`. */
  async function callbackGoesTo(location: string): Promise<string> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AuthContext.Provider value={signedIn}>
          <MemoryRouter initialEntries={[location]}>
            <Routes>
              <Route path="/auth/callback" element={<AuthCallback />} />
              <Route path="*" element={<Landed />} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>
      );
    });
    const landed = container.querySelector('output')?.textContent;
    await act(async () => root.unmount());
    container.remove();
    if (!landed) throw new Error('the callback page never left');
    return JSON.parse(landed);
  }

  // The shape the OAuth server signs: several parameters, and values that are
  // percent-encoded themselves. One lost character breaks the signature.
  const OAUTH_RETURN =
    '/oauth/authorize?response_type=code&client_id=client-1' +
    '&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcallback%3Fa%3D1%26b%3D2' +
    '&scope=openid%20offline_access&state=a%2Bb%3D&exp=1&sig=x%2By%2Fz%3D';

  test('a returnTo with several query parameters survives the verify redirect', async () => {
    const callbackURL = await sendFrom(`?returnTo=${encodeURIComponent(OAUTH_RETURN)}`);
    expect(await callbackGoesTo(await throughVerify(callbackURL))).toBe(OAUTH_RETURN);
  });

  test('an allow-listed returnTo survives the verify redirect', async () => {
    const callbackURL = await sendFrom(`?returnTo=${encodeURIComponent(CONSOLE_KEYS)}`);
    await signedInAt(await throughVerify(callbackURL));
    expect(assign.mock.calls).toEqual([[CONSOLE_KEYS]]);
  });

  test('a link mailed before returnTo was encoded for the verify step still works', async () => {
    const invite = '/household/accept?token=shh_abc';
    const earlier = `https://app.scani.xyz/auth/callback?returnTo=${encodeURIComponent(invite)}`;
    expect(await callbackGoesTo(await throughVerify(earlier))).toBe(invite);
  });

  test.each([
    'https://evil.example/',
    '//evil.example/',
    encodeURIComponent('https://evil.example/'),
    encodeURIComponent(encodeURIComponent('//evil.example/')),
  ])('a hand-made link to %s stays in the app', async (target) => {
    const callback = new URL('https://app.scani.xyz/auth/callback');
    callback.searchParams.set('returnTo', target);
    expect(await callbackGoesTo(await throughVerify(callback.toString()))).toBe('/');
    expect(assign).not.toHaveBeenCalled();
  });

  test('a rejected returnTo is dropped, leaving the callback URL as before', async () => {
    const callbackURL = await sendFrom('?returnTo=https://evil.example/');
    expect(callbackURL).toBe('https://app.scani.xyz/auth/callback');
  });
});

// SC-1520: "Get an API key" on the console lands here, and the generic
// "Welcome" card never said this was the way into Scani Cloud.
describe('sign-in says where it is taking you', () => {
  function signedOutAt(location: string): Promise<string> {
    return mount(
      <AuthContext.Provider value={signedOut}>
        <MemoryRouter initialEntries={[location]}>
          <Routes>
            <Route path="/auth" element={<Auth />} />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>
    );
  }

  test('a console returnTo names Scani Cloud', async () => {
    const html = await signedOutAt(`/auth?returnTo=${encodeURIComponent(CONSOLE_KEYS)}`);
    expect(html).toContain('Sign in to Scani Cloud');
    expect(html).not.toContain('Welcome');
  });

  test('a plain sign-in, and the admin app, keep the generic card', async () => {
    expect(await signedOutAt('/auth')).toContain('Welcome');
    const admin = await signedOutAt(`/auth?returnTo=${encodeURIComponent(ADMIN_ROLLOUTS)}`);
    expect(admin).toContain('Welcome');
    expect(admin).not.toContain('Scani Cloud');
  });

  test('a rejected returnTo that only looks like the console keeps it too', async () => {
    const html = await signedOutAt('/auth?returnTo=https://cloud.scani.xyz.evil.example/keys');
    expect(html).toContain('Welcome');
  });
});
