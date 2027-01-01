/**
 * A share from a broker's CSV, from its ISIN to a stored price, through the
 * real Yahoo and listing providers with only `fetch` stubbed.
 */

import { afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { getDb } from '@scani/db';
import type { Token, TokenMetadata } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import type { CurrentPriceProvider } from '@scani/providers/core/capabilities';
import { ProviderRegistry } from '@scani/providers/core/registry';
import { YahooFinanceProvider } from '@scani/providers/providers/yahoo-finance';
import { IsinListingProvider } from '@scani/providers/providers/yahoo-finance/isin-listing';
import type { OutflowRateLimiter } from '@scani/rate-limiter';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { HistoricalPriceBackfillService } from '../../../src/services/pricing/HistoricalPriceBackfillService';
import { IsinListingService } from '../../../src/services/pricing/IsinListingService';
import { PricingProviderRouter } from '../../../src/services/pricing/PricingProviderRouter';
import { committedRows, dropPricesOf } from '../../../test/helpers/committed-rows';
import { restoreContainerAfterAll } from '../../../test/helpers/container';
import { makeToken } from '../../../test/helpers/factories-extra';

restoreContainerAfterAll();

// LVMH is MC in Paris, in euros; MC in New York is Moelis & Company.
const LVMH = 'FR0000121014';
// GE's ISIN until its 1-for-8 reverse split of 2021. Yahoo still answers GE.
const RETIRED = 'US3696041033';

const rows = committedRows();
const originalFetch = globalThis.fetch;
const limiter = {
  execute: async <T>(fn: () => Promise<T>) => fn(),
} as unknown as OutflowRateLimiter;
let stockTypeId = '';
let asked: string[] = [];
let sourcesAnswer = true;

beforeAll(async () => {
  const [type] = await getDb()
    .select({ id: schema.tokenTypes.id })
    .from(schema.tokenTypes)
    .where(eq(schema.tokenTypes.code, 'stock'));
  if (!type) throw new Error('the stock token type is seeded by migration');
  stockTypeId = type.id;
});

afterEach(async () => {
  setSystemTime();
  globalThis.fetch = originalFetch;
  asked = [];
  sourcesAnswer = true;
  await dropPricesOf(rows.tokens);
  await rows.drop();
});

const QUOTES: Record<string, { currency: string; close: number }> = {
  MC: { currency: 'USD', close: 70 },
  GE: { currency: 'USD', close: 300 },
  'MC.PA': { currency: 'EUR', close: 600 },
  'EURUSD=X': { currency: 'USD', close: 1.1 },
};

function answerFor(url: URL, init?: RequestInit): unknown {
  if (url.hostname === 'api.openfigi.com') {
    const jobs = JSON.parse(String(init?.body)) as { idValue: string }[];
    return jobs.map(({ idValue }) =>
      idValue === LVMH
        ? { data: [{ exchCode: 'FP', ticker: 'MC', marketSector: 'Equity' }] }
        : { warning: 'No identifier found.' }
    );
  }
  if (url.pathname.endsWith('/search')) {
    const symbol = url.searchParams.get('q') === LVMH ? 'MC.PA' : 'GE';
    return { quotes: [{ symbol, quoteType: 'EQUITY' }] };
  }
  const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
  const quote = QUOTES[symbol];
  const midnight = Math.floor(Date.now() / 86_400_000) * 86_400;
  return {
    chart: {
      result: quote && [
        {
          meta: { currency: quote.currency, exchangeTimezoneName: 'Etc/UTC' },
          timestamp: [midnight],
          indicators: { quote: [{ close: [quote.close] }] },
        },
      ],
    },
  };
}

function sources(): void {
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    asked.push(decodeURIComponent(url.pathname.split('/').at(-1) ?? ''));
    return sourcesAnswer ? Response.json(answerFor(url, init)) : new Response('', { status: 403 });
  }) as unknown as typeof fetch;
  const registry = new ProviderRegistry();
  registry.register(new YahooFinanceProvider(limiter));
  registry.register(new IsinListingProvider(limiter, limiter, 'test'));
  Container.set(ProviderRegistry, registry);
}

async function imported(isin: string, metadata: TokenMetadata = {}): Promise<Token> {
  const token = await getDb().transaction((tx) =>
    makeToken(tx, {
      symbol: isin,
      name: isin,
      typeId: stockTypeId,
      marketSegment: 'ISIN',
      providerMetadata: { security: { isin }, ...metadata },
    })
  );
  rows.tokens.push(token.id);
  return token;
}

async function dollars(): Promise<Token> {
  const [usd] = await getDb()
    .select()
    .from(schema.tokens)
    .where(eq(schema.tokens.symbol, 'USD'))
    .limit(1);
  if (!usd) throw new Error('USD is seeded by migration');
  return usd;
}

async function stored(token: Token) {
  const [row] = await getDb().select().from(schema.tokens).where(eq(schema.tokens.id, token.id));
  const prices = await getDb()
    .select()
    .from(schema.tokenPrices)
    .where(eq(schema.tokenPrices.tokenId, token.id));
  return { metadata: row?.providerMetadata as TokenMetadata, prices };
}

describe('a share known by its ISIN', () => {
  test('gets the current price of its own listing, in the currency of the quote', async () => {
    sources();
    const share = await imported(LVMH);
    await new PricingProviderRouter().routeAndFetch([share], await dollars(), new Date());

    const { metadata, prices } = await stored(share);
    expect(metadata.listing?.symbol).toBe('MC.PA');
    expect(metadata.security).toEqual({ isin: LVMH });
    expect(prices).toHaveLength(1);
    expect(Number(prices[0]?.price)).toBeCloseTo(660, 6);
    expect(asked).not.toContain('MC');
  });

  test('gets its history from the same listing', async () => {
    sources();
    const share = await imported(LVMH);
    const result = await new HistoricalPriceBackfillService().backfillTokenRange(
      share.id,
      (await dollars()).id,
      [new Date()]
    );
    expect(result.providerUsed).toBe('yahoo-finance');
    expect(Number((await stored(share)).prices[0]?.price)).toBeCloseTo(660, 6);
  });

  test('stays without a price when its ISIN is no longer known, though Yahoo answers', async () => {
    sources();
    const share = await imported(RETIRED);
    await new PricingProviderRouter().routeAndFetch([share], await dollars(), new Date());

    const { metadata, prices } = await stored(share);
    expect(metadata.listing?.symbol).toBeNull();
    expect(prices).toEqual([]);
    expect(asked).toEqual(['mapping']);
  });

  test('is not judged when the sources do not answer', async () => {
    sources();
    sourcesAnswer = false;
    const share = await imported(LVMH);
    const result = await new HistoricalPriceBackfillService().backfillTokenRange(
      share.id,
      (await dollars()).id,
      [new Date()]
    );
    expect(result.attemptFailed).toBe(true);
    expect((await stored(share)).metadata.listing).toBeUndefined();
  });

  test('is looked up again after a week, and loses a listing its ISIN lost', async () => {
    sources();
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const recent = await imported(LVMH, { listing: { symbol: 'MC.PA', checkedAt: at(6) } });
    const old = await imported(RETIRED, { listing: { symbol: 'GE', checkedAt: at(8) } });
    await new PricingProviderRouter().routeAndFetch([recent, old], await dollars(), new Date());

    expect(asked.filter((path) => path === 'mapping')).toHaveLength(1);
    expect((await stored(recent)).prices).toHaveLength(1);
    expect((await stored(old)).metadata.listing?.symbol).toBeNull();
    expect((await stored(old)).prices).toEqual([]);
  });

  test('is looked up after every other token has its price', async () => {
    sources();
    const coingecko: CurrentPriceProvider = {
      providerKey: 'coingecko',
      capabilities: ['current-price'],
      canPrice: () => true,
      fetchCurrentPrice: async (token, { baseCurrency }) => {
        asked.push('coin');
        return {
          barDay: null,
          tokenId: token.id,
          baseTokenId: baseCurrency.id,
          price: '100',
          timestamp: new Date(),
          source: 'coingecko',
        };
      },
    };
    Container.get(ProviderRegistry).register(coingecko);
    const share = await imported(LVMH);
    const coin = await getDb().transaction((tx) => makeToken(tx));
    rows.tokens.push(coin.id);
    await new PricingProviderRouter().routeAndFetch([share, coin], await dollars(), new Date());

    expect(asked.slice(0, 2)).toEqual(['coin', 'mapping']);
    expect((await stored(coin)).prices).toHaveLength(1);
    expect((await stored(share)).prices).toHaveLength(1);
  });

  test('waits for the next run when slow sources used up the time, and what was found is kept', async () => {
    const start = Date.now();
    const batches: string[][] = [];
    Container.set(ProviderRegistry, {
      getSecurityLister: () => ({
        findListings: async (isins: readonly string[]) => {
          batches.push([...isins]);
          setSystemTime(new Date(start + batches.length * 90_000));
          return new Map(isins.map((isin) => [isin, { symbol: 'MC.PA' }]));
        },
      }),
    } as unknown as ProviderRegistry);
    const shares: Token[] = [];
    for (let i = 0; i < 25; i += 1) shares.push(await imported(`XX${String(i).padStart(10, '0')}`));

    setSystemTime(new Date(start));
    const { tokens, unanswered } = await new IsinListingService().withListings(shares);
    setSystemTime();

    expect(batches.map((isins) => isins.length)).toEqual([10, 10]);
    expect(tokens).toHaveLength(25);
    expect([...unanswered].sort()).toEqual(
      shares
        .slice(20)
        .map(({ id }) => id)
        .sort()
    );
    expect((await stored(shares[19] as Token)).metadata.listing?.symbol).toBe('MC.PA');
    expect((await stored(shares[20] as Token)).metadata.listing).toBeUndefined();
  });

  test('hands the sources the listing it has, which an empty answer must not replace', async () => {
    const known = new Map<string, string>();
    Container.set(ProviderRegistry, {
      getSecurityLister: () => ({
        findListings: async (_: readonly string[], before: ReadonlyMap<string, string>) => {
          for (const [isin, symbol] of before) known.set(isin, symbol);
          return new Map();
        },
      }),
    } as unknown as ProviderRegistry);
    const checkedAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const share = await imported(LVMH, { listing: { symbol: 'MC.PA', checkedAt } });
    await new IsinListingService().withListings([share]);
    expect(known).toEqual(new Map([[LVMH, 'MC.PA']]));
  });
});
