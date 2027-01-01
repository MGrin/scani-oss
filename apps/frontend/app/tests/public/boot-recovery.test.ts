/**
 * `public/boot-recovery.js` ships as a static file, so it is loaded here as
 * source and run against stand-in globals, as `sw.test.ts` does.
 */

import { describe, expect, test } from 'bun:test';

const SOURCE = await Bun.file(new URL('../../public/boot-recovery.js', import.meta.url)).text();
const INDEX_HTML = await Bun.file(new URL('../../index.html', import.meta.url)).text();

const NGINX_SITE = await Bun.file(new URL('../../nginx.conf.template', import.meta.url)).text();

const ORIGIN = 'https://app.example.com';

class FakeScript {
  constructor(
    readonly src: string,
    readonly type = 'module'
  ) {}
}

class FakeElement {
  children: FakeElement[] = [];
  style = { cssText: '' };
  textContent = '';
  type = '';
  listeners = new Map<string, () => void>();
  get childElementCount() {
    return this.children.length;
  }
  setAttribute() {}
  addEventListener(type: string, handler: () => void) {
    this.listeners.set(type, handler);
  }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }
}

type Listener = (event: { target: unknown }) => void;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

/** One document: the script runs once in each, and only storage outlives it. */
function openPage(sessionStorage: unknown, mounted = false) {
  const listeners = new Map<string, Listener[]>();
  const root = new FakeElement();
  if (mounted) root.append(new FakeElement());
  const timers: { run: () => void; delay: number }[] = [];
  let reloads = 0;
  const document = {
    visibilityState: 'visible',
    addEventListener: (type: string, handler: Listener) =>
      listeners.set(type, [...(listeners.get(type) ?? []), handler]),
    getElementById: () => root,
    createElement: () => new FakeElement(),
  };
  const location = {
    href: `${ORIGIN}/`,
    reload: () => {
      reloads += 1;
    },
  };
  new Function('document', 'location', 'sessionStorage', 'setTimeout', 'HTMLScriptElement', SOURCE)(
    document,
    location,
    sessionStorage,
    (run: () => void, delay: number) => timers.push({ run, delay }),
    FakeScript
  );
  return {
    root,
    timers,
    reloads: () => reloads,
    fire: (type: string, target: unknown = null) => {
      for (const handler of listeners.get(type) ?? []) handler({ target });
    },
  };
}

const entry = () => new FakeScript(`${ORIGIN}/assets/index-abc.js`);

describe('boot-recovery.js', () => {
  test('a missing entry script says so and reloads the page by itself', () => {
    const page = openPage(memoryStorage());
    page.fire('error', entry());

    expect(page.root.childElementCount).toBe(1);
    expect(page.timers.map((timer) => timer.delay)).toEqual([1000]);
    page.timers[0]?.run();
    expect(page.reloads()).toBe(1);
  });

  test('the automatic reloads end, and coming back to the app asks again', () => {
    const storage = memoryStorage();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      const page = openPage(storage);
      page.fire('error', entry());
      delays.push(...page.timers.map((timer) => timer.delay));
    }
    expect(delays).toEqual([1000, 3000, 10000, 30000]);

    const last = openPage(storage);
    last.fire('error', entry());
    expect(last.timers).toEqual([]);
    expect(last.root.childElementCount).toBe(1);
    expect(last.reloads()).toBe(0);
    last.fire('visibilitychange');
    expect(last.reloads()).toBe(1);
  });

  test('an entry script that loads gives the reloads back', () => {
    const storage = memoryStorage();
    for (let i = 0; i < 4; i++) openPage(storage).fire('error', entry());
    openPage(storage).fire('load', entry());

    const page = openPage(storage);
    page.fire('error', entry());
    expect(page.timers.map((timer) => timer.delay)).toEqual([1000]);
  });

  test('without storage nothing reloads by itself, and the button is there', () => {
    const page = openPage({
      getItem() {
        throw new Error('SecurityError');
      },
    });
    page.fire('error', entry());
    expect(page.timers).toEqual([]);
    page.root.children[0]?.children[1]?.listeners.get('click')?.();
    expect(page.reloads()).toBe(1);
  });

  test('other failures, and a mounted app, are left alone', () => {
    const page = openPage(memoryStorage());
    page.fire('error', new FakeScript('https://static.example.net/beacon.js', 'module'));
    page.fire('error', new FakeScript(`${ORIGIN}/boot-recovery.js`, ''));
    page.fire('error', new FakeElement());
    expect(page.timers).toEqual([]);
    expect(page.root.childElementCount).toBe(0);

    const mounted = openPage(memoryStorage(), true);
    mounted.fire('error', entry());
    expect(mounted.root.childElementCount).toBe(1);
  });

  test('the page loads it before the entry script', () => {
    const recovery = INDEX_HTML.indexOf('<script src="/boot-recovery.js"></script>');
    expect(recovery).toBeGreaterThan(-1);
    expect(recovery).toBeLessThan(INDEX_HTML.indexOf('<script type="module"'));
  });

  test('the self-hosted image does not give it the year-long rule for hashed files', () => {
    for (const name of ['boot-recovery.js', 'sw.js']) {
      const block = NGINX_SITE.split(`location = /${name} {`)[1]?.split('}')[0];
      expect(block).toContain('add_header Cache-Control "no-cache, no-store, must-revalidate";');
    }
  });
});
