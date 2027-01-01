import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { TokenMetadata } from '@scani/db/schema';
import type { OutflowRateLimiter } from '@scani/rate-limiter';
import { makeMockToken } from '../../src/core/testing';
import { CoinGeckoProvider } from '../../src/providers/coingecko';
import { DeFiLlamaProvider } from '../../src/providers/defillama';

/**
 * A ticker is free to choose and most coins are listed on one chain, so a
 * token on any other chain used to take the id, and the price, of whichever
 * coin had its ticker to itself. With a contract, CoinGecko must now list the
 * coin at that address: when the id is stamped and when a stored one is used.
 */

const limiter = {
  execute: async <T>(fn: () => Promise<T>) => fn(),
} as unknown as OutflowRateLimiter;
const ctx = { baseCurrency: makeMockToken({ id: 'usd', symbol: 'USD', name: 'USD' }) };

const OURS = '0xdead00000000000000000000000000000000beef';
const ELSEWHERE = '0xfeed00000000000000000000000000000000beef';
const COINS = [
  { id: 'same-ticker', symbol: 'abcd', name: 'Another Coin', platforms: { solana: 'AbcdMint' } },
  { id: 'wxyz', symbol: 'wxyz', name: 'Wxyz', platforms: { ethereum: ELSEWHERE } },
  { id: 'bridged-wxyz', symbol: 'wxyz', name: 'Bridged Wxyz', platforms: { base: OURS } },
  { id: 'native-coin', symbol: 'ntv', name: 'Native', platforms: {} },
];

const onBase = (id?: string): TokenMetadata => ({
  etherscan: { chainId: 8453, contractAddress: OURS },
  ...(id ? { coingecko: { id } } : {}),
});
const token = (id: string, symbol: string, providerMetadata: TokenMetadata) =>
  makeMockToken({ id, symbol, providerMetadata });

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

/** Serves the coin list (or `listStatus`) and one price for every id asked. */
function serve(opts: { listStatus?: number } = {}) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string) => {
    urls.push(input);
    if (input.includes('/coins/list')) {
      return opts.listStatus ? new Response('', { status: opts.listStatus }) : Response.json(COINS);
    }
    if (input.includes('/simple/price')) {
      const ids = new URL(input).searchParams.get('ids')?.split(',') ?? [];
      return Response.json(Object.fromEntries(ids.map((id) => [id, { usd: 2 }])));
    }
    if (input.includes('/market_chart')) return Response.json({ prices: [[Date.now(), 2]] });
    return Response.json({ market_data: { current_price: { usd: 2 } } });
  }) as unknown as typeof fetch;
  return { urls, lists: () => urls.filter((url) => url.includes('/coins/list')).length };
}

const from = new Date(Date.now() - 5 * 86_400_000);

describe('stamping an id', () => {
  test('a coin that only shares the ticker is not stamped on a contract', async () => {
    serve();
    const p = new CoinGeckoProvider(limiter);
    const providerMetadata: TokenMetadata = {
      etherscan: { chainId: 8453, contractAddress: ELSEWHERE },
    };
    expect(await p.enrichTokenIdentity({ symbol: 'ABCD', providerMetadata })).toBeNull();
  });

  test('a bridged deployment gets its own id by address, though the ticker is shared', async () => {
    serve();
    const p = new CoinGeckoProvider(limiter);
    const delta = await p.enrichTokenIdentity({ symbol: 'WXYZ', providerMetadata: onBase() });
    expect(delta?.coingecko?.id).toBe('bridged-wxyz');
  });

  test('a token without a contract is still matched by a ticker only one coin has', async () => {
    serve();
    const p = new CoinGeckoProvider(limiter);
    expect((await p.enrichTokenIdentity({ symbol: 'ABCD' }))?.coingecko?.id).toBe('same-ticker');
    expect(await p.enrichTokenIdentity({ symbol: 'WXYZ' })).toBeNull();
  });
});

describe('pricing under a stored id', () => {
  const wrong = token('wrong', 'ABCD', onBase('same-ticker'));
  const delisted = token('delisted', 'GONE', onBase('no-longer-listed'));
  const bridged = token('bridged', 'WXYZ', onBase('bridged-wxyz'));
  const native = token('native', 'NTV', { coingecko: { id: 'native-coin' } });

  test('only an id listed at the contract gives a current price', async () => {
    const { urls } = serve();
    const p = new CoinGeckoProvider(limiter);
    const quotes = await p.fetchCurrentPrices([wrong, delisted, bridged, native], ctx);
    expect([...quotes.keys()].sort()).toEqual(['bridged', 'native']);
    expect(urls.some((url) => url.includes('same-ticker'))).toBe(false);
  });

  test('no history is asked for under an unsupported id', async () => {
    const { urls } = serve();
    const p = new CoinGeckoProvider(limiter);
    expect(await p.fetchHistoricalRange(wrong, from, new Date(), ctx)).toEqual([]);
    expect(await p.fetchHistoricalPrice(wrong, from, ctx)).toBeNull();
    expect(urls.every((url) => url.includes('/coins/list'))).toBe(true);
    expect(await p.fetchHistoricalRange(bridged, from, new Date(), ctx)).toHaveLength(1);
  });

  test('canPrice refuses once the list is known', async () => {
    serve();
    const p = new CoinGeckoProvider(limiter);
    expect(p.canPrice(wrong)).toBe(true);
    await p.fetchCurrentPrices([wrong], ctx);
    expect(p.canPrice(wrong)).toBe(false);
    expect(p.canPrice(bridged)).toBe(true);
  });

  test('concurrent callers share one list, and a token without a contract needs none', async () => {
    const shared = serve();
    const p = new CoinGeckoProvider(limiter);
    await p.fetchCurrentPrices([native], ctx);
    expect(shared.lists()).toBe(0);
    await Promise.all([p.fetchCurrentPrices([bridged], ctx), p.fetchCurrentPrices([wrong], ctx)]);
    await p.fetchCurrentPrices([bridged], ctx);
    expect(shared.lists()).toBe(1);
  });

  test('the list is read again after a day, and an old one outlives a failed refresh', async () => {
    const first = serve();
    const p = new CoinGeckoProvider(limiter);
    await p.fetchCurrentPrices([bridged], ctx);
    setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
    const second = serve({ listStatus: 404 });
    expect((await p.fetchCurrentPrices([bridged], ctx)).size).toBe(1);
    expect((await p.fetchCurrentPrices([bridged], ctx)).size).toBe(1);
    expect([first.lists(), second.lists()]).toEqual([1, 1]);
  });

  /** A missing price heals on a later run; a wrong one is shown until somebody notices. */
  test('without the list the contract is not priced, and history reports a failed attempt', async () => {
    const shared = serve({ listStatus: 404 });
    const p = new CoinGeckoProvider(limiter);
    const quotes = await p.fetchCurrentPrices([bridged, native], ctx);
    expect([...quotes.keys()]).toEqual(['native']);
    await expect(p.fetchHistoricalRange(bridged, from, new Date(), ctx)).rejects.toThrow(
      'coin list unavailable'
    );
    expect(shared.lists()).toBe(1);
  });
});

test('DeFiLlama does not price a contract by CoinGecko id either', async () => {
  const p = new DeFiLlamaProvider(limiter);
  const unknownChain: TokenMetadata = {
    etherscan: { chainId: 999999, contractAddress: OURS },
    coingecko: { id: 'same-ticker' },
  };
  expect(p.canPrice(token('a', 'ABCD', unknownChain))).toBe(false);
  expect(
    p.canPrice(
      token('b', 'ABCD', { ...unknownChain, defillama: { coin: 'coingecko:same-ticker' } })
    )
  ).toBe(false);
  expect(
    await p.enrichTokenIdentity({ symbol: 'ABCD', providerMetadata: unknownChain })
  ).toBeNull();
  expect(p.canPrice(token('c', 'NTV', { coingecko: { id: 'native-coin' } }))).toBe(true);
});
