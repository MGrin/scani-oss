import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as sentry from '@scani/logging/sentry';
import type { OutflowRateLimiter } from '@scani/rate-limiter';
import { lastRefusal } from '../../src/core/refusals';
import { makeMockToken } from '../../src/core/testing';
import { CoinGeckoProvider } from '../../src/providers/coingecko';

const limiter = { execute: async <T>(fn: () => Promise<T>) => fn() } as OutflowRateLimiter;
const usd = makeMockToken({ id: 'usd', symbol: 'USD', name: 'USD' });
const btc = makeMockToken({ id: 'btc', symbol: 'BTC' });
const originalFetch = globalThis.fetch;

function answer(...statuses: number[]) {
  let i = 0;
  globalThis.fetch = (async () => {
    const status = statuses[Math.min(i++, statuses.length - 1)] ?? 200;
    return new Response(status === 200 ? JSON.stringify({ bitcoin: { usd: 1 } }) : 'slow down', {
      status,
    });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('CoinGecko 429s are counted (SC-1602)', () => {
  test('a final public refusal is reported once, by tier and endpoint', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    answer(429, 429, 429);
    try {
      const quote = await new CoinGeckoProvider(limiter, { penaltyMs: 10 }).fetchCurrentPrice(btc, {
        baseCurrency: usd,
      });
      expect(quote).toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledWith(
        'CoinGecko 429',
        { provider: 'coingecko', endpoint: 'simple_price', tier: 'public' },
        ['coingecko-429', 'public']
      );
      expect(lastRefusal('coingecko')).toBeGreaterThan(Date.now() - 60_000);
    } finally {
      capture.mockRestore();
    }
  }, 30_000);

  test('an answered request reports nothing', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    answer(200);
    try {
      await new CoinGeckoProvider(limiter, { apiKey: 'k' }).fetchCurrentPrice(btc, {
        baseCurrency: usd,
      });
      expect(capture).not.toHaveBeenCalled();
    } finally {
      capture.mockRestore();
    }
  });
  test('a keyed refusal is reported even if the retry succeeds', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    answer(429, 200);
    try {
      const provider = new CoinGeckoProvider(limiter, { apiKey: 'k', penaltyMs: 10 });
      await provider.fetchCurrentPrice(btc, { baseCurrency: usd });
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      capture.mockRestore();
    }
  });

  test('a recovered public 429 returns the price without a warning or refusal', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const before = lastRefusal('coingecko');
    answer(429, 200);
    try {
      const quote = await new CoinGeckoProvider(limiter, { penaltyMs: 10 }).fetchCurrentPrice(btc, {
        baseCurrency: usd,
      });
      expect(quote?.price).toBe('1');
      expect(capture).not.toHaveBeenCalled();
      expect(lastRefusal('coingecko')).toBe(before);
    } finally {
      capture.mockRestore();
    }
  }, 30_000);
});

// SC-1706: every night one 429 became ten or eleven, one every 6 s for a
// minute (2026-10-20..27, all market_chart). CoinGecko's refusal is a penalty
// of about a minute, and each request sent inside it was refused again and
// counted. After a 429 nothing goes out until the penalty has passed.
describe('CoinGecko is left alone after a 429 (SC-1706)', () => {
  const PENALTY_MS = 1_500;

  function recordCalls(...statuses: number[]) {
    const at: number[] = [];
    let i = 0;
    globalThis.fetch = (async () => {
      at.push(Date.now());
      const status = statuses[Math.min(i++, statuses.length - 1)] ?? 200;
      return new Response(status === 200 ? JSON.stringify({ bitcoin: { usd: 1 } }) : 'slow down', {
        status,
      });
    }) as unknown as typeof fetch;
    return at;
  }

  test('the retry after a 429 waits out the penalty', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const at = recordCalls(429, 200);
    try {
      const quote = await new CoinGeckoProvider(limiter, {
        penaltyMs: PENALTY_MS,
      }).fetchCurrentPrice(btc, { baseCurrency: usd });
      expect(quote?.price).toBe('1');
      expect(at).toHaveLength(2);
      expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(PENALTY_MS - 20);
    } finally {
      capture.mockRestore();
    }
  }, 10_000);

  test('another price call inside the penalty waits instead of being refused again', async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const at = recordCalls(429, 200, 200);
    try {
      const p = new CoinGeckoProvider(limiter, { penaltyMs: PENALTY_MS });
      const first = p.fetchCurrentPrice(btc, { baseCurrency: usd });
      await Bun.sleep(20);
      const second = p.fetchCurrentPrice(btc, { baseCurrency: usd });
      await Promise.all([first, second]);
      expect(capture).not.toHaveBeenCalled();
      for (const t of at.slice(1)) expect(t - (at[0] ?? 0)).toBeGreaterThanOrEqual(PENALTY_MS - 20);
    } finally {
      capture.mockRestore();
    }
  }, 10_000);

  test('a call already waiting for a slot when the 429 lands does not go out inside the penalty', async () => {
    // Production, 10-28..11-04: the second 429 came 6 s after the first. That
    // call had passed the pause check before the 429 and was waiting its turn
    // in the limiter, which spaces calls 6 s apart here 100 ms.
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const at = recordCalls(429, 200, 200);
    let free = Promise.resolve();
    const spaced = {
      execute: <T>(fn: () => Promise<T>) => {
        const turn = free.then(() => fn());
        free = turn.then(
          () => Bun.sleep(100),
          () => Bun.sleep(100)
        );
        return turn;
      },
    } as OutflowRateLimiter;
    try {
      const p = new CoinGeckoProvider(spaced, { penaltyMs: PENALTY_MS });
      await Promise.all([
        p.fetchCurrentPrice(btc, { baseCurrency: usd }),
        p.fetchCurrentPrice(btc, { baseCurrency: usd }),
      ]);
      expect(capture).not.toHaveBeenCalled();
      for (const t of at.slice(1)) expect(t - (at[0] ?? 0)).toBeGreaterThanOrEqual(PENALTY_MS - 20);
    } finally {
      capture.mockRestore();
    }
  }, 10_000);

  test("a user's search inside the penalty sends nothing and answers empty", async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const at = recordCalls(429, 200);
    try {
      const p = new CoinGeckoProvider(limiter, { penaltyMs: PENALTY_MS });
      const price = p.fetchCurrentPrice(btc, { baseCurrency: usd });
      await Bun.sleep(50);
      const results = await p.searchTokens('eth');
      expect(results).toEqual([]);
      expect(at).toHaveLength(1);
      await price;
    } finally {
      capture.mockRestore();
    }
  }, 20_000);

  test("CoinGecko's own Retry-After is the penalty when it sends one", async () => {
    const capture = spyOn(sentry, 'captureWarning').mockImplementation(() => {});
    const at: number[] = [];
    let i = 0;
    globalThis.fetch = (async () => {
      at.push(Date.now());
      if (i++ === 0)
        return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
      return new Response(JSON.stringify({ bitcoin: { usd: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await new CoinGeckoProvider(limiter, { penaltyMs: 10 }).fetchCurrentPrice(btc, {
        baseCurrency: usd,
      });
      expect((at[1] ?? 0) - (at[0] ?? 0)).toBeGreaterThanOrEqual(1_980);
    } finally {
      capture.mockRestore();
    }
  }, 10_000);
});
