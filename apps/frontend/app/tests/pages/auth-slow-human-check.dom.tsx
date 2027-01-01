import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

/**
 * A slow human check: Cloudflare's widget reports an error and goes on trying,
 * and the page used to call that a failure and enable a button the server then
 * refused. Runs in the DOM process
 * `packages/frontend/ui/tests/helpers/dom-specs.ts` starts.
 */

// The real client wants a configured api address when it loads.
mock.module('@/lib/auth-client', () => ({
  authClient: { getSession: async () => ({ data: null }) },
}));

const { AuthContext } = await import('@/contexts/auth-context');
const { Auth } = await import('@/pages/Auth');

const SLOW = 'The human check is not finished yet.';
const FAILED = 'The human check could not load.';

type WidgetOptions = {
  callback: (token: string) => void;
  'error-callback': (code: string) => void;
};

let widget: WidgetOptions | null = null;
let root: Root;
let host: HTMLDivElement;
const authenticate = mock(async (_email: string, _token?: string | null) => ({ error: 'stop' }));
const signedOut = {
  user: null,
  loading: false,
  status: 'anonymous',
  authenticate,
} as unknown as NonNullable<React.ContextType<typeof AuthContext>>;

beforeEach(async () => {
  jest.useFakeTimers();
  authenticate.mockClear();
  process.env.VITE_TURNSTILE_SITE_KEY = 'test-site-key';
  window.turnstile = {
    render: (_el, opts) => {
      widget = opts as unknown as WidgetOptions;
      return 'widget-1';
    },
    reset: () => {},
    remove: () => {},
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <AuthContext.Provider value={signedOut}>
        <MemoryRouter initialEntries={['/auth']}>
          <Auth />
        </MemoryRouter>
      </AuthContext.Provider>
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  widget = null;
  delete window.turnstile;
  delete process.env.VITE_TURNSTILE_SITE_KEY;
  jest.useRealTimers();
});

const page = () => {
  const text = host.textContent ?? '';
  return {
    slow: text.includes(SLOW),
    failed: text.includes(FAILED),
    disabled: host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled,
  };
};

const pass = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
const report = (code: string) => act(async () => widget?.['error-callback'](code));
const succeed = () => act(async () => widget?.callback('a-token'));

describe('sign-in while the human check is slow', () => {
  test('says nothing at first, then that the check still runs', async () => {
    expect(page()).toEqual({ slow: false, failed: false, disabled: true });
    await pass(9_000);
    expect(page()).toEqual({ slow: false, failed: false, disabled: true });
    await pass(2_000);
    expect(page()).toEqual({ slow: true, failed: false, disabled: true });
  });

  test.each(['300030', '600010', '110600', '110620', '200500'])(
    'error %s, which the widget retries, is no failure and frees no button',
    async (code) => {
      await pass(180_000);
      await report(code);
      await report(code);
      expect(page()).toEqual({ slow: true, failed: false, disabled: true });
      await succeed();
      expect(page()).toEqual({ slow: false, failed: false, disabled: false });
    }
  );

  test.each(['110200', '200100', '400020'])(
    'error %s, which the widget never retries, is still a failure',
    async (code) => {
      await pass(11_000);
      await report(code);
      expect(page()).toEqual({ slow: false, failed: true, disabled: false });
    }
  );

  test('a tap on the button while the check runs reaches no server', async () => {
    await report('300030');
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]');
    await act(async () => submit?.click());
    expect(authenticate).not.toHaveBeenCalled();
  });
});
