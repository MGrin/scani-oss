/**
 * `CoinGeckoProvider` — the primary crypto current-price provider.
 *
 * Capabilities:
 *  - `current-price`: `/simple/price?ids=...&vs_currencies=...`. Batch
 *    endpoint accepts hundreds of ids per call; the orchestrator's
 *    `fetchCurrentPrices` hot path uses this when it can.
 *  - `historical-price`: `/coins/{id}/history?date=DD-MM-YYYY` for
 *    point-in-time daily closes. CoinGecko returns the close at 00:00
 *    UTC for the given calendar day.
 *  - `token-identity`: probes `/coins/list` (cached at process scope)
 *    when we have a symbol but no `providerMetadata.coingecko.id`.
 *
 * Pre-refactor location:
 * `packages/pricing-providers/src/providers/coingecko.ts`. The biggest
 * shape change is the move from `TokenWithProvider` (which carried
 * `providerTokenId`) to the Drizzle-typed `Token` row whose
 * `providerMetadata.coingecko.id` carries the same data with
 * provider-namespacing. Behaviour is otherwise unchanged.
 *
 * The provider asks the API in the base it is given when CoinGecko
 * supports it (USD/EUR/GBP/CHF/JPY and ~40 others), and gives no quote
 * for a base it does not. Every caller asks against USD (foundation A3).
 */

import type { NewToken, Token, TokenMetadata } from '@scani/db/schema';
import { type CustomLogger, createComponentLogger } from '@scani/logging';
import { captureWarning } from '@scani/logging/sentry';
import { createOutflowLimiter, type OutflowRateLimiter } from '@scani/rate-limiter';
import type { ProviderFactory } from '../../core/boot';
import type {
  Capability,
  HistoricalPriceProvider,
  TokenIdentityProvider,
  TokenSearchResult,
} from '../../core/capabilities';
import { ProviderError } from '../../core/errors';
import { recordRefusal } from '../../core/refusals';
import type { PriceQuote, ProviderContext } from '../../core/types';
import { closeDayNearMidnight } from '../../core/utils/bar-day';
import { fetchWithTimeout, isRetryableError } from '../../core/utils/fetch';
import {
  CHAIN_ID_TO_COINGECKO_PLATFORM,
  COINGECKO_SOLANA_PLATFORM,
  COINGECKO_TRON_PLATFORM,
} from './chains';
import {
  type CoinDeployments,
  claimedCoingeckoId,
  contractRefFromMetadata,
  deploymentKey,
  needsCoinList,
  resolveCoingeckoId,
  WELL_KNOWN_COINGECKO_IDS,
} from './well-known-ids';

const COINGECKO_BASE_URL = 'https://api.coingecko.com/api/v3';
const COINGECKO_PRO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
// The keyless tier serves 365 days of history; one day of slack for the clock.
const PUBLIC_HISTORY_DAYS = 364;
// A user's search waits this long for a slot: past keyless's one call per
// 6 s, so a pick confirmed right after the user's own search is answered
// rather than refused (SC-1766).
const SEARCH_SLOT_WAIT_MS = 7_000;
// A confirm search often repeats a query just asked. Kept briefly, so it costs
// no slot; bounded, as the queries are users' free text.
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const SEARCH_CACHE_MAX = 200;

// ISO-4217 fiat codes the federated identity flow must NOT enrich
// with a CoinGecko id. CG uses these as quote currencies, not coins;
// the public list nevertheless contains scam tokens claiming the
// same tickers (e.g. `unstable-states-dollar` for symbol "usd"). Fiat
// rows go through Frankfurter for FX rates, not crypto pricers.
const FIAT_SYMBOLS = new Set([
  'usd',
  'eur',
  'gbp',
  'jpy',
  'chf',
  'cad',
  'aud',
  'nzd',
  'cny',
  'hkd',
  'sgd',
  'sek',
  'nok',
  'dkk',
  'krw',
  'inr',
  'thb',
  'mxn',
  'brl',
  'zar',
  'try',
  'rub',
  'pln',
  'czk',
  'huf',
  'ils',
  'aed',
  'sar',
  'qar',
  'kwd',
  'bhd',
  'omr',
  'idr',
  'myr',
  'php',
  'vnd',
  'twd',
  'ars',
  'clp',
  'cop',
  'pen',
  'uyu',
]);
/**
 * Practical URL-length cap. Long ids ("staked-ether", "the-open-network")
 * inflate the query string fast; 250 keeps the URL well under any sane
 * proxy/server limit even with maximal ids.
 */
const MAX_IDS_PER_REQUEST = 250;

interface SimplePriceResponse {
  [coinId: string]: {
    [currency: string]: number | undefined;
  };
}

interface HistoryResponse {
  market_data?: {
    current_price?: Record<string, number>;
  };
}

interface CoinListEntry {
  id: string;
  symbol: string;
  name: string;
  /** Present only because `loadCoinIndex` asks for `include_platform=true`. */
  platforms?: Record<string, string | null>;
}

/** What we keep of `/coins/list`: the lookups, for the platforms we hold contracts on. */
interface CoinIndex {
  loadedAt: number;
  idsBySymbol: Map<string, string[]>;
  deploymentsById: Map<string, CoinDeployments>;
  /** By `deploymentKey`; CoinGecko lists an address under one coin. */
  coinByDeployment: Map<string, { id: string; symbol: string }>;
}

const INDEXED_PLATFORMS: ReadonlySet<string> = new Set([
  ...Object.values(CHAIN_ID_TO_COINGECKO_PLATFORM),
  COINGECKO_SOLANA_PLATFORM,
  COINGECKO_TRON_PLATFORM,
]);

/** Stored ids are checked against the list on every run, so it may not age with the process. */
const COIN_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
/** After a failed load, go on without asking again for this long. */
const COIN_INDEX_RETRY_MS = 10 * 60 * 1000;

/** How long the public tier went on refusing after a 429: about a minute, every night (SC-1706). */
const DEFAULT_PENALTY_MS = 60_000;
const MAX_PENALTY_MS = 10 * 60_000;

export class CoinGeckoProvider implements HistoricalPriceProvider, TokenIdentityProvider {
  readonly providerKey = 'coingecko';
  readonly capabilities: readonly Capability[] = [
    'current-price',
    'historical-price',
    'token-identity',
  ];

  private readonly logger: CustomLogger;
  private coinIndex: CoinIndex | null = null;
  private coinIndexLoad: Promise<CoinIndex | null> | null = null;
  private coinIndexRetryAt = 0;
  private readonly searchCache = new Map<string, { at: number; results: TokenSearchResult[] }>();

  /** No request goes out before this, after a 429 (SC-1706). */
  private pausedUntil = 0;

  constructor(
    private readonly limiter: OutflowRateLimiter,
    private readonly opts: {
      apiKey?: string | undefined;
      /** The pause after a 429 that names none. Tests shorten it. */
      penaltyMs?: number;
    } = {}
  ) {
    this.logger = createComponentLogger('provider:coingecko');
  }

  // ============================================================
  // CurrentPriceProvider + HistoricalPriceProvider
  // ============================================================

  /**
   * The CoinGecko id this token may be priced under — the single place
   * every pricing entry point asks, so none of them can resolve a
   * symbol without also weighing the contract address it came with.
   * Call `loadIndexFor` first: without the coin list an id it must support
   * is refused.
   */
  private coingeckoIdFor(t: Token): string | null {
    const { metadataId, contract, claimed } = this.claimOf(t);
    return resolveCoingeckoId({
      metadataId,
      symbol: t.symbol,
      contract,
      deployments: claimed ? this.coinIndex?.deploymentsById.get(claimed) : undefined,
    });
  }

  private claimOf(t: Token) {
    const metadata = t.providerMetadata as TokenMetadata | null;
    const metadataId = metadata?.coingecko?.id;
    return {
      metadataId,
      contract: contractRefFromMetadata(metadata),
      claimed: claimedCoingeckoId({ metadataId, symbol: t.symbol }),
    };
  }

  private awaitsCoinList(t: Token): boolean {
    const { claimed, contract } = this.claimOf(t);
    return claimed !== null && needsCoinList(claimed, contract);
  }

  /** Load the coin list if one of these tokens needs it. False when it was needed and is missing. */
  private async loadIndexFor(tokens: readonly Token[]): Promise<boolean> {
    if (!tokens.some((t) => this.awaitsCoinList(t))) return true;
    return (await this.loadCoinIndex()) !== null;
  }

  /** Synchronous, so before the coin list is loaded it admits an id the fetch may yet refuse. */
  canPrice(t: Token): boolean {
    if (!this.coinIndex && this.awaitsCoinList(t)) return true;
    return Boolean(this.coingeckoIdFor(t));
  }

  async fetchCurrentPrice(t: Token, ctx: ProviderContext): Promise<PriceQuote | null> {
    const map = await this.fetchCurrentPrices([t], ctx);
    return map.get(t.id) ?? null;
  }

  async fetchCurrentPrices(
    tokens: Token[],
    ctx: ProviderContext
  ): Promise<Map<string, PriceQuote>> {
    if (tokens.length === 0) return new Map();

    await this.loadIndexFor(tokens);
    const filtered = tokens.filter((t) => this.coingeckoIdFor(t));
    if (filtered.length === 0) return new Map();

    // Process in chunks to respect URL-length budget.
    const out = new Map<string, PriceQuote>();
    for (let i = 0; i < filtered.length; i += MAX_IDS_PER_REQUEST) {
      const chunk = filtered.slice(i, i + MAX_IDS_PER_REQUEST);
      const partial = await this.fetchCurrentPricesChunk(chunk, ctx);
      for (const [k, v] of partial) out.set(k, v);
    }
    return out;
  }

  private async fetchCurrentPricesChunk(
    tokens: Token[],
    ctx: ProviderContext
  ): Promise<Map<string, PriceQuote>> {
    const baseLower = ctx.baseCurrency.symbol.toLowerCase();
    const idMap = new Map<string, Token>();
    for (const t of tokens) {
      const id = this.coingeckoIdFor(t);
      if (id) idMap.set(id, t);
    }
    if (idMap.size === 0) return new Map();

    const ids = [...idMap.keys()].join(',');
    const out = new Map<string, PriceQuote>();

    // CoinGecko's vs_currencies covers ~40 fiats + crypto; the request
    // silently returns no values for an unsupported currency, so a token
    // with none simply gets no quote.
    const primary = await this.requestSimplePrice(ids, baseLower);
    if (!primary) return out;

    for (const [id, token] of idMap) {
      const v = primary[id]?.[baseLower];
      if (typeof v !== 'number' || v <= 0) continue;
      out.set(token.id, {
        tokenId: token.id,
        baseTokenId: ctx.baseCurrency.id,
        price: String(v),
        timestamp: ctx.timestamp ?? new Date(),
        barDay: null,
        source: 'coingecko',
      });
    }
    return out;
  }

  /**
   * Range fetch via CoinGecko's `/coins/{id}/market_chart/range` endpoint —
   * returns daily price points for the entire period in a single response.
   * Collapses 365 per-day calls into one, which on a free-tier API key
   * (~10-30 req/min) is the difference between ~15 minutes and ~5 seconds
   * for a 1Y BTC backfill. A base CoinGecko does not quote gets no bars.
   */
  async fetchHistoricalRange(
    t: Token,
    from: Date,
    to: Date,
    ctx: ProviderContext
  ): Promise<PriceQuote[]> {
    // An unread coin list is a failed attempt, not a token without history.
    if (!(await this.loadIndexFor([t]))) {
      throw new ProviderError('CoinGecko coin list unavailable', 'retryable', 'coingecko');
    }
    const id = this.coingeckoIdFor(t);
    if (!id) return [];
    if (to.getTime() < from.getTime()) return [];

    const baseLower = ctx.baseCurrency.symbol.toLowerCase();
    // Keyless, CoinGecko refuses a range reaching back past 365 days with a
    // 401, so ask for the year it serves (SC-1706).
    const floorMs = this.opts.apiKey
      ? from.getTime()
      : Math.max(from.getTime(), Date.now() - PUBLIC_HISTORY_DAYS * 86_400_000);
    if (to.getTime() < floorMs) return [];
    const fromSec = Math.floor(floorMs / 1000);
    const toSec = Math.floor(to.getTime() / 1000);
    const daily = toSec - fromSec > 90 * 86_400;

    // CoinGecko quotes most majors (USD, EUR, GBP, JPY, …).
    const bars = await this.fetchMarketChartRange(id, baseLower, fromSec, toSec);
    return (bars ?? []).map((bar) => ({
      tokenId: t.id,
      baseTokenId: ctx.baseCurrency.id,
      price: String(bar.price),
      timestamp: new Date(bar.timeMs),
      barDay: daily ? closeDayNearMidnight(new Date(bar.timeMs)) : null,
      source: 'coingecko_historical',
    }));
  }

  // Hits /coins/{id}/market_chart/range and normalizes to {timeMs, price}
  // bars. CoinGecko returns `prices: [[unixMs, price], ...]` — daily for
  // ranges > 90 days, hourly for ≤ 90, 5-min for ≤ 1 day. We only ever
  // call this from the backfill orchestrator with multi-week ranges, so
  // we get daily grain in practice.
  private async fetchMarketChartRange(
    id: string,
    vsCurrencyLower: string,
    fromSec: number,
    toSec: number
  ): Promise<Array<{ timeMs: number; price: number }> | null> {
    const url = `${this.baseUrl()}/coins/${encodeURIComponent(id)}/market_chart/range?vs_currency=${vsCurrencyLower}&from=${fromSec}&to=${toSec}`;
    const response = await this.get(url, 'market_chart');
    // Only an unknown coin is an answer. Anything else unanswered throws, so
    // the backfill records a failed attempt rather than a day with no price
    // (SC-1706).
    if (response.status === 404) return null;
    if (!response.ok) {
      throw ProviderError.fromHttp('coingecko', response, await response.text());
    }
    const data = (await response.json()) as { prices?: Array<[number, number]> };
    if (!Array.isArray(data.prices)) return null;
    const out: Array<{ timeMs: number; price: number }> = [];
    for (const tuple of data.prices) {
      if (!Array.isArray(tuple) || tuple.length < 2) continue;
      const [ts, price] = tuple;
      if (typeof ts !== 'number' || typeof price !== 'number' || !Number.isFinite(price)) {
        continue;
      }
      out.push({ timeMs: ts, price });
    }
    return out;
  }

  async fetchHistoricalPrice(t: Token, at: Date, ctx: ProviderContext): Promise<PriceQuote | null> {
    await this.loadIndexFor([t]);
    const id = this.coingeckoIdFor(t);
    if (!id) return null;

    // The close of day N is the observation at midnight N + 1.
    const barDay = at.toISOString().slice(0, 10);
    const midnight = new Date(Date.parse(`${barDay}T00:00:00Z`) + 86_400_000);
    const yyyy = midnight.getUTCFullYear();
    const mm = String(midnight.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(midnight.getUTCDate()).padStart(2, '0');
    const dateStr = `${dd}-${mm}-${yyyy}`;

    const url = `${this.baseUrl()}/coins/${encodeURIComponent(id)}/history?date=${dateStr}&localization=false`;
    try {
      const response = await this.get(url, 'history');
      if (!response.ok) return null;
      const data = (await response.json()) as HistoryResponse;
      const baseLower = ctx.baseCurrency.symbol.toLowerCase();
      const direct = data.market_data?.current_price?.[baseLower];
      if (typeof direct === 'number' && direct > 0) {
        return {
          tokenId: t.id,
          baseTokenId: ctx.baseCurrency.id,
          price: String(direct),
          timestamp: midnight,
          barDay,
          source: 'coingecko_historical',
        };
      }
      return null;
    } catch (err) {
      this.logger.debug({ err, id, at }, 'CoinGecko historical lookup failed');
      return null;
    }
  }

  // ============================================================
  // TokenIdentityProvider
  // ============================================================

  /**
   * Probe CoinGecko's `/coins/list` to find the id for an unknown
   * token: by address when it has a contract, else by symbol. Idempotent —
   * skips when the metadata key is already present unless `force` is true.
   */
  async enrichTokenIdentity(
    partial: Partial<NewToken>,
    opts?: { force?: boolean }
  ): Promise<Partial<TokenMetadata> | null> {
    const existing = (partial.providerMetadata as TokenMetadata | undefined)?.coingecko?.id;
    if (existing && !opts?.force) return null;
    const symbol = partial.symbol?.toLowerCase();
    if (!symbol) return null;

    // Fiat ISO codes: never run CG list-search for these. CoinGecko
    // doesn't index real fiat (it uses USD/EUR/GBP/JPY/… as quote
    // *currencies*, not coins) but its public list happens to contain
    // scam tokens that pretend to be fiat (`unstable-states-dollar`
    // claims symbol `usd`, etc.). Without this gate, a Kraken USD
    // holding silently gets `coingecko.id: 'unstable-states-dollar'`
    // glued onto its metadata and the dashboard prices it accordingly.
    // Fiat tokens are priced via Frankfurter (FX provider); they
    // should never go through CoinGecko at all.
    if (FIAT_SYMBOLS.has(symbol)) return null;

    // The contract address is the strongest identity signal we were
    // handed and it is what makes the symbol map safe to use: an id
    // inferred from `USDT` must not be stamped onto a contract that is
    // demonstrably not Tether (SC-389).
    const contract = contractRefFromMetadata(partial.providerMetadata as TokenMetadata | undefined);

    const wellKnown = resolveCoingeckoId({ metadataId: undefined, symbol, contract });
    if (wellKnown) {
      return { coingecko: { id: wellKnown, symbol: symbol.toUpperCase() } };
    }
    if (contract && WELL_KNOWN_COINGECKO_IDS[symbol]) {
      this.logger.debug(
        { symbol, contract, candidate: WELL_KNOWN_COINGECKO_IDS[symbol] },
        'CoinGecko well-known id contradicted by contract address; not stamping'
      );
      return null;
    }

    const index = await this.loadCoinIndex();
    if (!index) return null;

    // With a contract the address decides and the symbol does not: a coin that
    // merely shares the ticker is another coin, and a bridged deployment is
    // listed under an id of its own.
    if (contract) {
      const coin = index.coinByDeployment.get(deploymentKey(contract.platform, contract.address));
      return coin ? { coingecko: { id: coin.id, symbol: coin.symbol.toUpperCase() } } : null;
    }

    const ids = index.idsBySymbol.get(symbol) ?? [];
    const [id] = ids;
    if (!id) return null;
    if (ids.length > 1) {
      // Symbol collision — common for short tickers (e.g. multiple
      // "USD"-named tokens). Preferring the highest-cap match needs
      // an extra `/coins/markets` round-trip that's not worth it
      // here; surface the ambiguity and let the orchestrator log it.
      this.logger.debug(
        { symbol, candidates: ids.slice(0, 5) },
        'CoinGecko symbol collision; not auto-resolving'
      );
      return null;
    }
    return { coingecko: { id, symbol: symbol.toUpperCase() } };
  }

  /**
   * Free-text symbol/name search via CoinGecko's `/search` endpoint.
   * Free tier requires no API key. Tight 3s timeout because the api
   * caller merges results across providers via Promise.allSettled.
   */
  async searchTokens(query: string, limit = 10): Promise<TokenSearchResult[]> {
    const asked = query.trim();
    const key = asked.toLowerCase();
    const kept = this.searchCache.get(key);
    if (kept && Date.now() - kept.at < SEARCH_CACHE_TTL_MS) return kept.results.slice(0, limit);
    const url = `${this.baseUrl()}/search?query=${encodeURIComponent(asked)}`;
    try {
      const response = await this.get(url, 'search', 3000, 0, 'interactive');
      if (!response.ok) {
        this.logger.warn({ status: response.status, query }, 'CoinGecko /search non-OK');
        return [];
      }
      const data = (await response.json()) as {
        coins?: Array<{
          id: string;
          symbol: string;
          name: string;
          large?: string;
        }>;
      };
      const results: TokenSearchResult[] = (data.coins ?? []).map((coin) => ({
        symbol: coin.symbol.toUpperCase(),
        name: coin.name,
        type: 'Crypto',
        currency: 'USD',
        provider: 'coingecko',
        providerMetadata: {
          id: coin.id,
          searchResult: coin,
        },
      }));
      this.searchCache.delete(key);
      this.searchCache.set(key, { at: Date.now(), results });
      const oldest = this.searchCache.keys().next().value;
      if (this.searchCache.size > SEARCH_CACHE_MAX && oldest !== undefined) {
        this.searchCache.delete(oldest);
      }
      return results.slice(0, limit);
    } catch (err) {
      this.logger.debug({ err, query }, 'CoinGecko search failed');
      return [];
    }
  }

  /**
   * `/coins/list` as lookups, kept at process scope for a day. CoinGecko's
   * free tier caps the endpoint hard, so callers share one load, a failed one
   * is not repeated at once, and an old list outlives a failed refresh.
   */
  private async loadCoinIndex(): Promise<CoinIndex | null> {
    const now = Date.now();
    if (this.coinIndex && now - this.coinIndex.loadedAt < COIN_INDEX_TTL_MS) return this.coinIndex;
    if (now < this.coinIndexRetryAt) return this.coinIndex;
    this.coinIndexLoad ??= this.fetchCoinIndex().finally(() => {
      this.coinIndexLoad = null;
    });
    const loaded = await this.coinIndexLoad;
    if (loaded) this.coinIndex = loaded;
    else this.coinIndexRetryAt = Date.now() + COIN_INDEX_RETRY_MS;
    return this.coinIndex;
  }

  private async fetchCoinIndex(): Promise<CoinIndex | null> {
    const url = `${this.baseUrl()}/coins/list?include_platform=true`;
    try {
      const response = await this.get(url, 'coins_list');
      if (!response.ok) {
        this.logger.warn({ status: response.status }, 'CoinGecko /coins/list returned non-OK');
        return null;
      }
      const coins = (await response.json()) as CoinListEntry[];
      // An empty list would refuse every contract; it is a failed answer.
      return coins.length > 0 ? buildCoinIndex(coins) : null;
    } catch (err) {
      this.logger.warn({ err }, 'CoinGecko /coins/list fetch failed');
      return null;
    }
  }

  // ============================================================
  // Internals
  // ============================================================

  private async requestSimplePrice(ids: string, vs: string): Promise<SimplePriceResponse | null> {
    const url = `${this.baseUrl()}/simple/price?ids=${ids}&vs_currencies=${vs}`;
    try {
      const response = await this.get(url, 'simple_price');
      if (!response.ok) {
        this.logger.warn(
          { status: response.status, vs },
          'CoinGecko /simple/price returned non-OK'
        );
        return null;
      }
      return (await response.json()) as SimplePriceResponse;
    } catch (err) {
      this.logger.warn({ err, vs }, 'CoinGecko /simple/price failed');
      return null;
    }
  }

  /**
   * Every CoinGecko request, through the shared limiter.
   *
   * Every attempt takes its own slot (SC-1706). Retried inside one slot, a
   * refused request went out again 1 s and 3 s later, which no per-minute cap
   * forgives, so a 429 sent more requests rather than fewer.
   *
   * And after a 429 nothing goes out until its penalty has passed (SC-1706).
   * The public tier's refusal lasts about a minute: one 429 a night became ten
   * or eleven, one per 6 s slot, each refused and counted. Background calls
   * wait it out; a user's search answers as refused at once, sending nothing.
   */
  private async get(
    url: string,
    endpoint: string,
    timeoutMs?: number,
    retries = 2,
    lane: 'background' | 'interactive' = 'background'
  ): Promise<Response> {
    const tier = this.opts.apiKey ? 'pro' : 'public';
    const onResponse = (response: Response, last: boolean) => {
      if (response.status !== 429) return;
      if (tier === 'public' && !last) {
        this.logger.debug({ endpoint, tier }, 'CoinGecko rate limited; waiting to retry');
        return;
      }
      this.logger.warn({ endpoint, tier }, 'CoinGecko 429');
      captureWarning('CoinGecko 429', { provider: 'coingecko', endpoint, tier }, [
        'coingecko-429',
        tier,
      ]);
    };
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= retries;
      const pauseLeft = this.pausedUntil - Date.now();
      if (pauseLeft > 0) {
        if (lane === 'interactive') return new Response(null, { status: 429 });
        await Bun.sleep(pauseLeft);
      }
      let response: Response | null;
      try {
        // Checked again once the slot opens: a call waiting its turn when a 429
        // landed went out one slot later, inside the pause (SC-1706, 10-28).
        response = await this.slot(lane, () =>
          this.pausedUntil > Date.now()
            ? Promise.resolve(null)
            : fetchWithTimeout(url, { headers: this.headers() }, timeoutMs, 0, (result) =>
                onResponse(result, last)
              )
        );
      } catch (error) {
        if (last || !(error instanceof Error) || !isRetryableError(error)) throw error;
        await Bun.sleep(2 ** attempt * 1000);
        continue;
      }
      if (response === null) {
        if (lane === 'interactive') return new Response(null, { status: 429 });
        attempt--;
        continue;
      }
      if (response.status === 429) this.pausedUntil = Date.now() + this.penaltyFor(response);
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || last) {
        // Only a 429 no retry cleared: that is a price not fetched, and what
        // the quarter-hour run backs off for.
        if (response.status === 429) recordRefusal('coingecko');
        return response;
      }
      // A 429's wait is the pause, taken at the top of the next attempt.
      if (response.status !== 429) await Bun.sleep(2 ** attempt * 1000);
    }
  }

  /** CoinGecko's Retry-After when it sends one, else a minute; never past ten. */
  private penaltyFor(response: Response): number {
    const seconds = Number(response.headers.get('retry-after'));
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_PENALTY_MS);
    return this.opts.penaltyMs ?? DEFAULT_PENALTY_MS;
  }

  /**
   * An interactive call goes first inside the same budget, and waits for a
   * slot at most `SEARCH_SLOT_WAIT_MS`: a user's search answers empty rather
   * than hanging behind price calls (SC-1766).
   */
  private slot<T>(lane: 'background' | 'interactive', fn: () => Promise<T>): Promise<T> {
    if (lane === 'background') return this.limiter.execute(fn);
    return this.limiter.execute(fn, undefined, AbortSignal.timeout(SEARCH_SLOT_WAIT_MS), 'high');
  }

  private baseUrl(): string {
    return this.opts.apiKey ? COINGECKO_PRO_BASE_URL : COINGECKO_BASE_URL;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.opts.apiKey) headers['x-cg-pro-api-key'] = this.opts.apiKey;
    return headers;
  }
}

function buildCoinIndex(coins: readonly CoinListEntry[]): CoinIndex {
  const index: CoinIndex = {
    loadedAt: Date.now(),
    idsBySymbol: new Map(),
    deploymentsById: new Map(),
    coinByDeployment: new Map(),
  };
  for (const { id, symbol, platforms } of coins) {
    const ids = index.idsBySymbol.get(symbol);
    if (ids) ids.push(id);
    else index.idsBySymbol.set(symbol, [id]);

    const held = Object.entries(platforms ?? {}).filter(
      (entry): entry is [string, string] => INDEXED_PLATFORMS.has(entry[0]) && Boolean(entry[1])
    );
    if (held.length === 0) continue;
    index.deploymentsById.set(id, Object.fromEntries(held));
    for (const [platform, address] of held) {
      index.coinByDeployment.set(deploymentKey(platform, address), { id, symbol });
    }
  }
  return index;
}

export const coingeckoFactory: ProviderFactory = async (deps) => {
  // Keyed, 25 a minute. Keyless, CoinGecko still answered 429 under 25 every
  // night (SC-1706): its public cap is lower, and a retry spends no token.
  const keyed = Boolean(deps.env.COINGECKO_API_KEY);
  // Keyless, one call every 6 s: a 10-a-minute window let all ten out in the
  // same second, and the public tier refused the burst it allowed.
  const maxRequests = keyed ? 25 : 1;
  const windowMs = keyed ? 60_000 : 6_000;
  const limiter = createOutflowLimiter({
    maxRequests,
    windowMs,
    redis: deps.redis ?? undefined,
    namespace: 'coingecko',
  });
  const registered = deps.rateLimiterRegistry.register({
    namespace: 'coingecko',
    limiter,
    registeredFrom: 'providers/coingecko',
    description: `CoinGecko: ${maxRequests} req / ${windowMs / 1000}s`,
  });
  // No warn lived here before SC-536: an unkeyed CoinGecko silently
  // resolves `baseUrl()` to the free host and omits the `x-cg-pro-api-key`
  // header, so the drop to the public tier left no trace anywhere.
  deps.reportCredentialStatus({
    provider: 'coingecko',
    envVar: 'COINGECKO_API_KEY',
    keyed,
    degradedBehaviour: 'drops to the public rate-limited tier instead of the Pro host',
  });
  return new CoinGeckoProvider(registered, {
    apiKey: deps.env.COINGECKO_API_KEY,
  });
};

export { type ContractRef, contractRefFromMetadata } from './well-known-ids';
