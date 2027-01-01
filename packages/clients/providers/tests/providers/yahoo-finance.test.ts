import { describe, expect, test } from 'bun:test';
import type { OutflowRateLimiter } from '@scani/rate-limiter';
import { makeMockToken } from '../../src/core/testing';
import { YahooFinanceProvider } from '../../src/providers/yahoo-finance';
import {
  resolveYahooStockSymbol,
  yahooFxPairSymbol,
} from '../../src/providers/yahoo-finance/symbol';

function passthroughLimiter(): OutflowRateLimiter {
  return {
    execute: async <T>(fn: () => Promise<T>) => fn(),
  } as unknown as OutflowRateLimiter;
}

const usdToken = makeMockToken({ id: 'usd', symbol: 'USD', name: 'US Dollar' });

describe('YahooFinanceProvider symbol helpers', () => {
  test('resolveYahooStockSymbol maps .NE → .NEO', () => {
    expect(resolveYahooStockSymbol('XEQT.NE')).toBe('XEQT.NEO');
    expect(resolveYahooStockSymbol('xeqt.ne')).toBe('XEQT.NEO');
  });

  test('resolveYahooStockSymbol keeps other suffixes and share classes', () => {
    expect(resolveYahooStockSymbol('XUU.TO')).toBe('XUU.TO');
    expect(resolveYahooStockSymbol('AAPL')).toBe('AAPL');
    expect(resolveYahooStockSymbol('BRK.A')).toBe('BRK.A');
  });

  test('yahooFxPairSymbol formats <FROM><TO>=X', () => {
    expect(yahooFxPairSymbol('rub', 'usd')).toBe('RUBUSD=X');
    expect(yahooFxPairSymbol('CAD', 'USD')).toBe('CADUSD=X');
  });
});

describe('YahooFinanceProvider canPrice', () => {
  const p = new YahooFinanceProvider(passthroughLimiter());

  test('accepts only fiat NOT covered by Frankfurter (RUB / KZT) — duplicates dropped', () => {
    // Frankfurter is the canonical historical-FX source for the major
    // fiats it publishes (AUD/EUR/GBP/JPY/...). Yahoo would otherwise
    // also satisfy canPrice and write duplicate token_prices rows.
    expect(p.canPrice(makeMockToken({ id: '1', symbol: 'RUB' }))).toBe(true);
    expect(p.canPrice(makeMockToken({ id: '2', symbol: 'KZT' }))).toBe(true);
    expect(p.canPrice(makeMockToken({ id: '3', symbol: 'GBP' }))).toBe(false);
    expect(p.canPrice(makeMockToken({ id: '4', symbol: 'EUR' }))).toBe(false);
    expect(p.canPrice(makeMockToken({ id: '5', symbol: 'JPY' }))).toBe(false);
  });

  // Frankfurter no longer serves BGN (the ECB dropped it for the euro on
  // 2026-01-01), so declining it here would leave it with no price at all.
  test('accepts BGN, which Frankfurter no longer serves', () => {
    expect(p.canPrice(makeMockToken({ id: '1', symbol: 'BGN' }))).toBe(true);
  });

  test('accepts stock-style tickers with and without exchange suffixes', () => {
    expect(p.canPrice(makeMockToken({ id: '1', symbol: 'AAPL' }))).toBe(true);
    expect(p.canPrice(makeMockToken({ id: '2', symbol: 'XEQT.TO' }))).toBe(true);
    expect(p.canPrice(makeMockToken({ id: '3', symbol: 'XEQT.NE' }))).toBe(true);
    expect(p.canPrice(makeMockToken({ id: '4', symbol: 'BRK.A' }))).toBe(true);
  });

  test('rejects garbage symbols', () => {
    expect(p.canPrice(makeMockToken({ id: '1', symbol: '' }))).toBe(false);
    expect(p.canPrice(makeMockToken({ id: '2', symbol: '0xabcdef1234' }))).toBe(false);
  });
});

describe('YahooFinanceProvider fetchHistoricalPrice', () => {
  const at = new Date('2026-03-15T16:00:00Z');

  test('returns a quote for a USD-listed equity', async () => {
    const p = new YahooFinanceProvider(passthroughLimiter());
    const token = makeMockToken({ id: 'aapl', symbol: 'AAPL', name: 'Apple Inc.' });
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: { currency: 'USD' },
                timestamp: [Math.floor(at.getTime() / 1000)],
                indicators: { quote: [{ close: [184.5] }] },
              },
            ],
            error: null,
          },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const q = await p.fetchHistoricalPrice(token, at, { baseCurrency: usdToken });
      expect(q?.price).toBe('184.5');
      expect(q?.source).toBe('yahoo-finance_historical');
      // Just one upstream call for a USD-quoted listing — no FX cross.
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain('AAPL');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('converts a CAD-listed equity to USD via the FX cross', async () => {
    const p = new YahooFinanceProvider(passthroughLimiter());
    const token = makeMockToken({ id: 'xeqt', symbol: 'XEQT.TO', name: 'iShares XEQT' });
    const ts = Math.floor(at.getTime() / 1000);
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      // First call: stock chart in CAD. Second call: CAD/USD FX cross.
      const isFx = url.includes('CADUSD%3DX') || url.includes('CADUSD=X');
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  currency: isFx ? 'USD' : 'CAD',
                  exchangeTimezoneName: isFx ? 'Europe/London' : 'America/Toronto',
                },
                timestamp: [isFx ? Math.floor(Date.parse('2026-03-15T00:00:00Z') / 1000) : ts],
                indicators: { quote: [{ close: [isFx ? 0.74 : 30] }] },
              },
            ],
            error: null,
          },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const q = await p.fetchHistoricalPrice(token, at, { baseCurrency: usdToken });
      // 30 CAD × 0.74 USD/CAD = 22.20 USD
      expect(q?.price).toBe('22.2');
      expect(q?.source).toBe('yahoo-finance_historical');
      expect(calls.length).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('returns a quote for an unsupported-by-frankfurter fiat (RUB)', async () => {
    const p = new YahooFinanceProvider(passthroughLimiter());
    const rub = makeMockToken({ id: 'rub', symbol: 'RUB', name: 'Russian Ruble' });
    const ts = Math.floor(at.getTime() / 1000);
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: { currency: 'USD' },
                timestamp: [ts],
                indicators: { quote: [{ close: [0.0133] }] },
              },
            ],
            error: null,
          },
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;
    try {
      const q = await p.fetchHistoricalPrice(rub, at, { baseCurrency: usdToken });
      expect(q?.price).toBe('0.0133');
      expect(q?.source).toBe('yahoo-finance_fx_historical');
      expect(calls.length).toBe(1);
      expect(calls[0]).toMatch(/RUBUSD/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('returns null when Yahoo serves no bars', async () => {
    const p = new YahooFinanceProvider(passthroughLimiter());
    const token = makeMockToken({ id: 'x', symbol: 'AAPL' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ chart: { result: [], error: null } }), {
        status: 200,
      })) as unknown as typeof fetch;
    try {
      const q = await p.fetchHistoricalPrice(token, at, { baseCurrency: usdToken });
      expect(q).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('returns null on non-OK Yahoo response', async () => {
    const p = new YahooFinanceProvider(passthroughLimiter());
    const token = makeMockToken({ id: 'x', symbol: 'AAPL' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('Not Found', { status: 404 })) as unknown as typeof fetch;
    try {
      const q = await p.fetchHistoricalPrice(token, at, { baseCurrency: usdToken });
      expect(q).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('YahooFinanceProvider takes the unit Yahoo sends', () => {
  const at = new Date('2026-03-16T16:00:00Z');
  const gbpToken = makeMockToken({ id: 'gbp', symbol: 'GBP', name: 'Pound Sterling' });

  async function quoteOf(symbol: string, quotedIn: string | undefined, base = usdToken) {
    const pairs: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const pair = /([A-Z]{6})(?:=|%3D)X/.exec(url)?.[1];
      if (pair) pairs.push(pair);
      return Response.json({
        chart: {
          result: [
            {
              meta: {
                currency: pair ? pair.slice(3) : quotedIn,
                exchangeTimezoneName: 'Europe/London',
              },
              timestamp: [
                Date.parse(pair ? '2026-03-16T00:00:00Z' : '2026-03-16T08:00:00Z') / 1000,
              ],
              indicators: { quote: [{ close: [pair ? 2 : 250] }] },
            },
          ],
          error: null,
        },
      });
    }) as unknown as typeof fetch;
    try {
      const provider = new YahooFinanceProvider(passthroughLimiter());
      const token = makeMockToken({ id: 'x', symbol });
      const quote = await provider.fetchHistoricalPrice(token, at, { baseCurrency: base });
      return { price: quote?.price ?? null, pairs };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test.each([
    ['FOO.L', 'GBp', '5', ['GBPUSD']],
    ['FOO.L', 'GBP', '500', ['GBPUSD']],
    ['FOO.L', 'USD', '250', []],
    ['FOO.JO', 'ZAc', '5', ['ZARUSD']],
    ['FOO.TA', 'ILA', '5', ['ILSUSD']],
    ['FOO', 'EUR', '500', ['EURUSD']],
  ])('%s quoted in %s is worth %s USD', async (symbol, quotedIn, price, pairs) => {
    expect(await quoteOf(symbol, quotedIn)).toEqual({ price, pairs });
  });

  test('pence for a base of pounds are divided and not converted', async () => {
    expect(await quoteOf('FOO.L', 'GBp', gbpToken)).toEqual({ price: '2.5', pairs: [] });
  });

  test.each(['USX', 'gbp', undefined])('no price for the unit %p', async (quotedIn) => {
    expect(await quoteOf('FOO.L', quotedIn)).toEqual({ price: null, pairs: [] });
  });
});
