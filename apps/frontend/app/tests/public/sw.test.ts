/**
 * `public/sw.js` ships as a static file, so it is loaded here as source and
 * evaluated against stand-in globals. The contract under test is the one
 * SC-62 broke: whatever the network does, nothing handed to `respondWith`
 * may reject — a rejection is reported by the browser as
 * `TypeError: FetchEvent.respondWith received an error`.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

const SW_SOURCE = await Bun.file(new URL('../../public/sw.js', import.meta.url)).text();

interface FakeRequest {
  url: string;
  method: string;
  destination: string;
  mode: string;
}

type FetchStub = (request: FakeRequest | string, init?: RequestInit) => Promise<Response>;

interface Harness {
  install: () => Promise<unknown>;
  /** Ends every wait the worker has started. */
  runTimers: () => void;
  dispatchFetch: (request: FakeRequest) => Promise<Response> | undefined;
  setFetch: (stub: FetchStub) => void;
  cache: Map<string, Response>;
  cachePutFailure: { value: Error | null };
  cacheMatchFailure: { value: Error | null };
  posted: unknown[];
}

function makeRequest(url: string, overrides: Partial<FakeRequest> = {}): FakeRequest {
  return { url, method: 'GET', destination: '', mode: 'cors', ...overrides };
}

function keyOf(request: FakeRequest | string): string {
  return typeof request === 'string' ? request : request.url;
}

function loadServiceWorker(): Harness {
  const listeners = new Map<string, (event: unknown) => void>();
  const cache = new Map<string, Response>();
  const cachePutFailure: { value: Error | null } = { value: null };
  const cacheMatchFailure: { value: Error | null } = { value: null };
  const posted: unknown[] = [];
  const timers: (() => void)[] = [];

  let fetchStub: FetchStub = async () => {
    throw new TypeError('Load failed');
  };

  const cacheStorage = {
    async match(request: FakeRequest | string) {
      if (cacheMatchFailure.value) throw cacheMatchFailure.value;
      return cache.get(keyOf(request));
    },
    async open() {
      return {
        async put(request: FakeRequest | string, response: Response) {
          if (cachePutFailure.value) throw cachePutFailure.value;
          cache.set(keyOf(request), response);
        },
        async addAll(paths: string[]) {
          for (const path of paths) cache.set(path, await fetchStub(path));
        },
      };
    },
    async keys() {
      return [];
    },
    async delete() {
      return true;
    },
  };

  const self = {
    addEventListener(type: string, handler: (event: unknown) => void) {
      listeners.set(type, handler);
    },
    location: { origin: 'https://app.scani.xyz' },
    clients: {
      async matchAll() {
        return [{ postMessage: (message: unknown) => posted.push(message) }];
      },
    },
    registration: { showNotification: async () => {} },
    skipWaiting() {},
  };

  const factory = new Function(
    'self',
    'caches',
    'clients',
    'fetch',
    'Response',
    'URL',
    'console',
    'setTimeout',
    SW_SOURCE
  );
  factory(
    self,
    cacheStorage,
    self.clients,
    (request: FakeRequest | string, init?: RequestInit) => fetchStub(request, init),
    Response,
    URL,
    console,
    (run: () => void) => timers.push(run)
  );

  const onFetch = listeners.get('fetch');
  if (!onFetch) throw new Error('sw.js registered no fetch listener');

  return {
    async install() {
      let installed: Promise<unknown> | undefined;
      listeners.get('install')?.({
        waitUntil(value: Promise<unknown>) {
          installed = value;
        },
      });
      return installed;
    },
    runTimers() {
      for (const run of timers.splice(0)) run();
    },
    dispatchFetch(request) {
      let responded: Promise<Response> | undefined;
      onFetch({
        request,
        respondWith(value: Promise<Response>) {
          responded = value;
        },
      });
      return responded;
    },
    setFetch(stub) {
      fetchStub = stub;
    },
    cache,
    cachePutFailure,
    cacheMatchFailure,
    posted,
  };
}

const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

let sw: Harness;

beforeEach(() => {
  console.log = mock(() => {});
  console.warn = mock(() => {});
  console.error = mock(() => {});
  sw = loadServiceWorker();
});

afterEach(() => {
  console.log = originalLog;
  console.warn = originalWarn;
  console.error = originalError;
});

describe('an unreachable api', () => {
  test('a /trpc call resolves to a network failure instead of rejecting', async () => {
    const responded = sw.dispatchFetch(makeRequest('https://api.scani.xyz/trpc/holdings.list'));

    expect(responded).toBeDefined();
    const response = await (responded as Promise<Response>);
    expect(response.type).toBe('error');
  });

  test('a /trpc call still prefers a cached answer', async () => {
    sw.cache.set('https://api.scani.xyz/trpc/holdings.list', new Response('{"cached":true}'));

    const response = await (sw.dispatchFetch(
      makeRequest('https://api.scani.xyz/trpc/holdings.list')
    ) as Promise<Response>);

    expect(await response.text()).toBe('{"cached":true}');
  });

  /**
   * The regression SC-62 was reported for: a session probe is a plain
   * cross-origin GET, so it fell through every strategy to a bare
   * `respondWith(fetch(request))` that rejected the moment api.scani.xyz went
   * down. Leaving the event unhandled hands the failure back to the caller,
   * where the app's own "Connection issue" handling already lives.
   */
  test('an auth session probe is left to the browser entirely', () => {
    expect(sw.dispatchFetch(makeRequest('https://api.scani.xyz/api/auth/get-session'))).toBe(
      undefined
    );
  });

  test('a navigation falls back to the cached shell', async () => {
    sw.cache.set('/', new Response('<!doctype html>shell'));

    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/holdings', { destination: 'document', mode: 'navigate' })
    ) as Promise<Response>);

    expect(await response.text()).toBe('<!doctype html>shell');
  });

  test('a navigation with no cached shell still resolves', async () => {
    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/holdings', { destination: 'document', mode: 'navigate' })
    ) as Promise<Response>);

    expect(response.type).toBe('error');
  });

  test('an uncached hashed asset resolves instead of rethrowing', async () => {
    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-a1b2c3d4.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(response.type).toBe('error');
  });

  test('an uncached font resolves instead of rejecting', async () => {
    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/fonts/plex.woff2', { destination: 'font' })
    ) as Promise<Response>);

    expect(response.type).toBe('error');
  });

  test('nothing is reported to the page — an outage is not a build defect', async () => {
    await (sw.dispatchFetch(
      makeRequest('https://api.scani.xyz/trpc/holdings.list')
    ) as Promise<Response>);

    expect(sw.posted).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('/version.json', () => {
  test('is left to the browser rather than proxied', () => {
    expect(sw.dispatchFetch(makeRequest('https://app.scani.xyz/version.json'))).toBe(undefined);
  });
});

describe('a missing asset', () => {
  /**
   * Cloudflare Pages answers an unknown path with the SPA shell at HTTP 200
   * and `text/html`, so only the content type separates a served script from
   * one the build no longer contains.
   */
  const shell = () =>
    new Response('<!doctype html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

  test('is reported to the page instead of being swallowed', async () => {
    sw.setFetch(async () => shell());

    await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-deadbeef.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(sw.posted).toEqual([
      {
        type: 'SW_ASSET_UNAVAILABLE',
        url: 'https://app.scani.xyz/assets/index-deadbeef.js',
        detail: 'HTTP 200, content-type text/html; charset=utf-8',
      },
    ]);
  });

  test('is never cached, so cache-first cannot pin the shell under its URL', async () => {
    sw.setFetch(async () => shell());

    await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-deadbeef.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(sw.cache.size).toBe(0);
  });

  test('a shell the HTTP cache is holding is refetched past it, and the real script wins', async () => {
    // 2026-09-24: the shell reached the browser's HTTP cache under the chunk's
    // name with a year-long `immutable` header, so a plain fetch kept
    // returning it and the tab stayed broken across reloads.
    const inits: Array<RequestInit | undefined> = [];
    sw.setFetch(async (_request, init) => {
      inits.push(init);
      return init?.cache === 'reload'
        ? new Response('export {}', {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          })
        : shell();
    });

    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/V3App-c0ffee00.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(inits.map((init) => init?.cache)).toEqual([undefined, 'reload']);
    expect(response.headers.get('content-type')).toBe('application/javascript');
    expect(sw.cache.has('https://app.scani.xyz/assets/V3App-c0ffee00.js')).toBe(true);
    expect(sw.posted).toEqual([]);
  });

  test('a genuinely served script is fetched once, with no reload', async () => {
    const inits: Array<RequestInit | undefined> = [];
    sw.setFetch(async (_request, init) => {
      inits.push(init);
      return new Response('export {}', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      });
    });

    await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-c0ffee01.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(inits).toEqual([undefined]);
  });

  test('a genuinely served script is cached and reported to nobody', async () => {
    sw.setFetch(
      async () =>
        new Response('export {}', {
          status: 200,
          headers: { 'content-type': 'application/javascript' },
        })
    );

    await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-c0ffee00.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(sw.cache.has('https://app.scani.xyz/assets/index-c0ffee00.js')).toBe(true);
    expect(sw.posted).toEqual([]);
  });
});

describe('a failing cache', () => {
  test('a rejected put still returns the fresh response', async () => {
    sw.cachePutFailure.value = new Error('QuotaExceededError');
    sw.setFetch(async () => new Response('fresh'));

    const response = await (sw.dispatchFetch(
      makeRequest('https://api.scani.xyz/trpc/holdings.list')
    ) as Promise<Response>);

    expect(await response.text()).toBe('fresh');
  });

  test('a rejected lookup degrades to the network rather than failing', async () => {
    sw.cacheMatchFailure.value = new Error('cache unavailable');
    sw.setFetch(async () => new Response('fresh'));

    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/assets/index-a1b2c3d4.js', { destination: 'script' })
    ) as Promise<Response>);

    expect(await response.text()).toBe('fresh');
  });
});

describe('non-GET requests', () => {
  test('are never intercepted', () => {
    expect(
      sw.dispatchFetch(
        makeRequest('https://api.scani.xyz/trpc/holdings.create', { method: 'POST' })
      )
    ).toBe(undefined);
  });
});

/**
 * SC-203. Every institution favicon vanished in the installed PWA, and nothing
 * in the app had changed — Google's favicon endpoint started answering 301.
 *
 * `fetch()` follows that redirect, so the Response carries `redirected: true`,
 * and a Response with that flag is rejected when handed to `respondWith`.
 * `respondSafely` turned the rejection into `Response.error()`, the <img> saw a
 * network failure, and the letter-tile fallback drew instead. Uniform across
 * every institution, and only with a service worker active.
 *
 * The handler's own closing comment already said cross-origin requests should
 * be left to the browser. The `destination` branch simply caught them first.
 */
describe('cross-origin subresources', () => {
  test('a third-party favicon is left to the browser, redirect and all', () => {
    expect(
      sw.dispatchFetch(
        makeRequest('https://www.google.com/s2/favicons?domain=revolut.com&sz=64', {
          destination: 'image',
        })
      )
    ).toBe(undefined);
  });

  test('a third-party font or script is left alone too', () => {
    for (const destination of ['font', 'script', 'style']) {
      expect(sw.dispatchFetch(makeRequest('https://cdn.example.com/thing', { destination }))).toBe(
        undefined
      );
    }
  });

  /**
   * The guard sits after the api branch on purpose: `api.scani.xyz` is
   * cross-origin from `app.scani.xyz`, and its caching is deliberate. A guard
   * placed one branch earlier would silently disable it.
   */
  test('the api is still handled, being cross-origin itself', () => {
    expect(sw.dispatchFetch(makeRequest('https://api.scani.xyz/trpc/holdings.list'))).toBeDefined();
  });

  test('same-origin images are still cached', async () => {
    const response = await (sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/icons/apple-touch-icon.png', { destination: 'image' })
    ) as Promise<Response>);
    expect(response).toBeDefined();
  });
});

/**
 * `sw.js` is the same file in most releases, so an installed app keeps its
 * worker and that worker's precache. What it stored for boot-recovery.js must
 * not decide what the page gets.
 */
describe('/boot-recovery.js in an installed app', () => {
  const script = (body: string) =>
    new Response(body, { headers: { 'content-type': 'application/javascript' } });
  const shell = () =>
    new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const load = () =>
    sw.dispatchFetch(
      makeRequest('https://app.scani.xyz/boot-recovery.js', { destination: 'script' })
    ) as Promise<Response>;
  const offline: FetchStub = async () => {
    throw new TypeError('Load failed');
  };

  test('the first load after a release gets the new file, past the HTTP cache', async () => {
    sw.setFetch(async () => script('old'));
    await sw.install();

    sw.setFetch(async (_request, init) => script(init?.cache === 'reload' ? 'new' : 'old'));
    expect(await (await load()).text()).toBe('new');

    sw.setFetch(offline);
    expect(await (await load()).text()).toBe('new');
  });

  test('the SPA shell is not stored when the worker installs on the old release', async () => {
    sw.setFetch(async () => shell());
    await sw.install();
    expect(sw.cache.has('/')).toBe(true);
    expect(sw.cache.has('/boot-recovery.js')).toBe(false);

    sw.setFetch(async () => script('new'));
    expect(await (await load()).text()).toBe('new');
  });

  test('a shell that an earlier worker stored is not served, also offline', async () => {
    sw.cache.set('/boot-recovery.js', shell());
    sw.setFetch(offline);
    expect((await load()).type).toBe('error');
  });

  test('the stored script serves while the host answers with the shell or an error', async () => {
    for (const answer of [shell, () => new Response('', { status: 503 })]) {
      sw.cache.set('/boot-recovery.js', script('stored'));
      sw.setFetch(async () => answer());
      expect(await (await load()).text()).toBe('stored');
    }
  });

  test('a network that does not answer holds the page only for the set time', async () => {
    sw.cache.set('/boot-recovery.js', script('stored'));
    sw.setFetch(() => new Promise(() => {}));
    const response = load();
    await Bun.sleep(0);
    sw.runTimers();
    expect(await (await response).text()).toBe('stored');
  });

  test('a worker still installs when the file cannot be fetched', async () => {
    sw.setFetch(async (request) => {
      if (request === '/boot-recovery.js') throw new TypeError('Load failed');
      return shell();
    });
    await sw.install();
    expect(sw.cache.has('/')).toBe(true);
  });
});
