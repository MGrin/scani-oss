/**
 * Which listing an ISIN is priced by. The answers are the sources' own of
 * 2027-01-01 for well-known shares, cut to the fields that are read.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { OutflowRateLimiter } from '@scani/rate-limiter';
import { makeMockToken } from '../../src/core/testing';
import { YahooFinanceProvider } from '../../src/providers/yahoo-finance';
import {
  chooseListing,
  type FigiListing,
  IsinListingProvider,
  type YahooSearchQuote,
} from '../../src/providers/yahoo-finance/isin-listing';

const limiter = {
  execute: async <T>(fn: () => Promise<T>) => fn(),
} as unknown as OutflowRateLimiter;

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const figi = (...listings: [exchCode: string, ticker: string][]): FigiListing[] =>
  listings.map(([exchCode, ticker]) => ({ exchCode, ticker, marketSector: 'Equity' }));
const equity = (symbol: string): YahooSearchQuote => ({ symbol, quoteType: 'EQUITY' });
const etf = (symbol: string): YahooSearchQuote => ({ symbol, quoteType: 'ETF' });
const fund = (symbol: string): YahooSearchQuote => ({ symbol, quoteType: 'MUTUALFUND' });

describe('chooseListing', () => {
  test.each<[string, string, FigiListing[], YahooSearchQuote[], string]>([
    ['a US share', 'US0378331005', figi(['US', 'AAPL'], ['GR', 'APC']), [equity('AAPL')], 'AAPL'],
    [
      'a share traded in several countries',
      'GB00BP6MXD84',
      figi(['LN', 'SHEL'], ['NA', 'SHELL'], ['GR', 'R6C0']),
      [equity('SHEL.L')],
      'SHEL.L',
    ],
    ['a share class', 'US0846707026', figi(['US', 'BRK/B']), [equity('BRK-B')], 'BRK-B'],
    [
      'a Nordic share class',
      'DK0062498333',
      figi(['DC', 'NOVOB']),
      [equity('NOVO-B.CO')],
      'NOVO-B.CO',
    ],
    [
      'a code with leading zeros',
      'KYG875721634',
      figi(['HK', '700'], ['US', 'TCTZF']),
      [equity('0700.HK')],
      '0700.HK',
    ],
    [
      'a fund that Stuttgart lists under its ISIN too',
      'IE00BK5BQT80',
      figi(['LN', 'VWRA'], ['GR', 'VWCE']),
      [etf('VWRA.L'), fund('IE00BK5BQT80.SG')],
      'VWRA.L',
    ],
    [
      'only the Stuttgart line',
      'IE00BK5BQT80',
      figi(['GR', 'VWCE']),
      [fund('IE00BK5BQT80.SG')],
      'IE00BK5BQT80.SG',
    ],
    [
      'a US share Yahoo does not find by its ISIN',
      'US02079K3059',
      figi(['US', 'GOOGL'], ['UW', 'GOOGL'], ['GR', 'ABEA']),
      [],
      'GOOGL',
    ],
  ])('%s', (_, isin, known, yahoo, listing) => {
    expect(chooseListing(isin, known, yahoo)).toBe(listing);
  });

  test.each<[string, string, FigiListing[], YahooSearchQuote[]]>([
    // GE's ISIN before the 1-for-8 reverse split of 2021; Yahoo still answers.
    ['an ISIN a reverse split retired', 'US3696041033', [], [equity('GE')]],
    ['a share that left the US market', 'US90184L1026', figi(['SW', 'TWTR']), []],
    ['a ticker OpenFIGI does not have', 'DE0007164600', figi(['GR', 'SAP']), [equity('SAN.MC')]],
    ['two listings', 'DE0007164600', figi(['GR', 'SAP']), [equity('SAP.DE'), equity('SAP')]],
    ['a foreign share Yahoo does not find', 'DE0007164600', figi(['US', 'SAPGF']), []],
    [
      'a bond, quoted in percent',
      'US912810TM09',
      [{ exchCode: 'US', ticker: 'T', marketSector: 'Govt' }],
      [equity('T')],
    ],
    [
      'something that is no security',
      'DE0007164600',
      figi(['GR', 'SAP']),
      [{ symbol: 'SAP.DE', quoteType: 'FUTURE' }],
    ],
  ])('no listing: %s', (_, isin, known, yahoo) => {
    expect(chooseListing(isin, known, yahoo)).toBeNull();
  });
});

describe('IsinListingProvider', () => {
  const provider = new IsinListingProvider(limiter, limiter, 'test');

  function answer(figiAnswer: (isin: string) => unknown, yahoo: () => Response): string[] {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      asked.push(url);
      if (!url.includes('openfigi')) return yahoo();
      const jobs = JSON.parse(String(init?.body)) as { idValue: string }[];
      return Response.json(jobs.map(({ idValue }) => figiAnswer(idValue)));
    }) as unknown as typeof fetch;
    return asked;
  }

  test('an ISIN nobody knows, and a code that is no ISIN, are verdicts of no listing', async () => {
    const asked = answer(
      () => ({ warning: 'No identifier found.' }),
      () => Response.json({ quotes: [] })
    );
    const found = await provider.findListings(['US3696041033', 'XX0000000018']);
    expect(found.get('US3696041033')).toEqual({ symbol: null });
    expect(found.get('XX0000000018')).toEqual({ symbol: null });
    expect(asked).toHaveLength(1);
  });

  test('a source that fails gives no verdict', async () => {
    answer(
      () => ({ data: figi(['US', 'AAPL']) }),
      () => new Response('', { status: 403 })
    );
    expect((await provider.findListings(['US0378331005'])).size).toBe(0);

    globalThis.fetch = (async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    expect((await provider.findListings(['US0378331005'])).size).toBe(0);
  });

  test('asks a refusing source once a run, as the limiter counted it', async () => {
    const asked: string[] = [];
    let status = 429;
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      return new Response('', { status });
    }) as unknown as typeof fetch;
    expect((await provider.findListings(['US0378331005'])).size).toBe(0);
    status = 503;
    expect((await provider.findListings(['US0378331005'])).size).toBe(0);
    expect(asked).toHaveLength(2);
  });

  test('an empty answer of Yahoo leaves a known listing that OpenFIGI still has', async () => {
    const shell = 'GB00BP6MXD84';
    const known = new Map([[shell, 'SHEL.L']]);
    let listings = figi(['LN', 'SHEL']);
    answer(
      () => (listings.length > 0 ? { data: listings } : { warning: 'No identifier found.' }),
      () => Response.json({ quotes: [] })
    );
    const verdict = async (before?: Map<string, string>) =>
      (await provider.findListings([shell], before)).get(shell);

    expect(await verdict(known)).toEqual({ symbol: 'SHEL.L' });
    expect(await verdict()).toEqual({ symbol: null });
    listings = figi(['LN', 'NEWNAME']);
    expect(await verdict(known)).toEqual({ symbol: null });
    listings = [];
    expect(await verdict(known)).toEqual({ symbol: null });
  });

  test('asks OpenFIGI for ten ISINs at a time', async () => {
    const isins = [
      ...['US0378331005', 'US5949181045', 'US67066G1040', 'US0231351067', 'US30303M1027'],
      ...['US92826C8394', 'US4781601046', 'US46625H1005', 'US7427181091', 'US88160R1014'],
      'US0846707026',
    ];
    const asked = answer(
      () => ({ warning: 'No identifier found.' }),
      () => Response.json({ quotes: [] })
    );
    expect((await provider.findListings(isins)).size).toBe(isins.length);
    expect(asked).toHaveLength(2);
  });
});

describe('the price of a share known by its ISIN', () => {
  const at = new Date('2026-12-30T16:00:00Z');
  const usd = makeMockToken({ id: 'usd', symbol: 'USD' });
  // LVMH is MC in Paris, in euros; MC in New York is Moelis & Company.
  const lvmh = makeMockToken({
    id: 'lvmh',
    symbol: 'FR0000121014',
    marketSegment: 'ISIN',
    providerMetadata: { listing: { symbol: 'MC.PA', checkedAt: at.toISOString() } },
  });
  const quotes: Record<string, { currency: string; close: number }> = {
    MC: { currency: 'USD', close: 70 },
    'MC.PA': { currency: 'EUR', close: 600 },
    'EURUSD=X': { currency: 'USD', close: 1.1 },
  };

  test('comes from its own listing, where the ticker alone is another company', async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const symbol = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
      asked.push(symbol);
      const quote = quotes[symbol];
      return Response.json({
        chart: {
          result: quote
            ? [
                {
                  meta: { currency: quote.currency, exchangeTimezoneName: 'Europe/Paris' },
                  timestamp: [
                    Math.floor(
                      (symbol.endsWith('=X') ? Date.parse('2026-12-30') : at.getTime()) / 1000
                    ),
                  ],
                  indicators: { quote: [{ close: [quote.close] }] },
                },
              ]
            : [],
        },
      });
    }) as unknown as typeof fetch;

    const yahoo = new YahooFinanceProvider(limiter);
    expect(yahoo.canPrice(lvmh)).toBe(true);
    const price = await yahoo.fetchHistoricalPrice(lvmh, at, { baseCurrency: usd });
    expect(Number(price?.price)).toBeCloseTo(660, 6);
    expect(asked).toEqual(['MC.PA', 'EURUSD=X']);
  });

  test('is never asked for without a listing', () => {
    const yahoo = new YahooFinanceProvider(limiter);
    const unlisted = { listing: { symbol: null, checkedAt: at.toISOString() } };
    expect(yahoo.canPrice({ ...lvmh, providerMetadata: {} })).toBe(false);
    expect(yahoo.canPrice({ ...lvmh, providerMetadata: unlisted })).toBe(false);
  });
});
