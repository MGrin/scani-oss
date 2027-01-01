/**
 * `YahooFinanceProvider` — current + historical price coverage that
 * fills two gaps Finnhub and Frankfurter leave open:
 *
 *  1. Non-US-listed equities/ETFs (`.TO`, `.NE`/`.NEO`, `.L`, `.DE`, …).
 *     Finnhub's free tier returns 403 on these; Yahoo serves them
 *     unauthenticated via the public chart endpoint.
 *  2. Fiat history outside the ECB's table. Frankfurter now reads RUB,
 *     KZT, GEL, AED and the rest of the Bank of Russia's table too, and it
 *     is registered first, so Yahoo prices such fiat only when Frankfurter
 *     does not answer, and prices alone the fiat in neither bank's table.
 *     The hourly current-price run sends fiat to Frankfurter alone. Yahoo
 *     carries full historical FX-cross daily bars for any ISO-4217 pair
 *     via `<FROM><TO>=X` symbols.
 *
 * The chart endpoint lives at:
 *   https://query1.finance.yahoo.com/v8/finance/chart/{symbol}
 *      ?period1={unix-sec}&period2={unix-sec}&interval=1d
 * and returns one bar per trading day. No auth, no API key, but Yahoo
 * applies a coarse per-IP rate limit; we throttle conservatively.
 *
 * Yahoo names the currency and unit of each chart in `meta.currency`
 * (`GBp` is pence), and only that says what a close is worth: one exchange
 * lists shares in several currencies. When it is not the base currency we
 * also pull the same-period FX-cross series in a second call and convert
 * close-price × rate inline so the orchestrator never has to know about
 * listing currencies.
 */

import type { Token, TokenMetadata } from '@scani/db/schema';
import { type CustomLogger, createComponentLogger } from '@scani/logging';
import { createOutflowLimiter, type OutflowRateLimiter } from '@scani/rate-limiter';
import type { ProviderFactory } from '../../core/boot';
import type { Capability, HistoricalPriceProvider } from '../../core/capabilities';
import type { PriceQuote, ProviderContext } from '../../core/types';
import { tradingDate } from '../../core/utils/bar-day';
import { fetchWithTimeout } from '../../core/utils/fetch';
import { readQuoteUnit } from '../../core/utils/quote-unit';
import { IsinListingProvider } from './isin-listing';
import { resolveYahooStockSymbol, yahooFxPairSymbol } from './symbol';

const YAHOO_BASE_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';

// Single-day padding around a target timestamp. Yahoo bars are stamped
// at market-open UTC for the listing's exchange — a ±48h window catches
// the closest bar regardless of weekend/holiday alignment.
const SINGLE_POINT_PADDING_SECS = 48 * 60 * 60;

// User-Agent header — Yahoo serves 401/429 to bare clients.
const USER_AGENT = 'Mozilla/5.0 (compatible; ScaniBot/1.0)';

interface YahooChartBar {
  barDay: string | null;
  timeSec: number;
  close: number;
}

interface YahooChart {
  /** The code Yahoo sends for the closes, `GBp` for pence. */
  quotedIn: string | undefined;
  bars: YahooChartBar[];
}

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: { currency?: string; exchangeTimezoneName?: string };
      timestamp?: number[];
      indicators?: { quote?: Array<{ close?: Array<number | null> }> };
    }>;
    error?: { code?: string; description?: string } | null;
  };
}

/**
 * ISO-4217 fiat codes Yahoo reliably carries via `<FROM>USD=X` crosses.
 * Used as a synchronous gate in `canPrice` — a stricter list keeps the
 * dispatcher from queuing requests we'd reject downstream.
 */
const SUPPORTED_FIAT = new Set([
  'AED',
  'AMD',
  'ARS',
  'AUD',
  'AZN',
  'BDT',
  'BGN',
  'BHD',
  'BRL',
  'BYN',
  'CAD',
  'CHF',
  'CLP',
  'CNY',
  'COP',
  'CZK',
  'DKK',
  'EGP',
  'EUR',
  'GBP',
  'GEL',
  'GHS',
  'HKD',
  'HUF',
  'IDR',
  'ILS',
  'INR',
  'ISK',
  'JOD',
  'JPY',
  'KES',
  'KGS',
  'KRW',
  'KWD',
  'KZT',
  'LBP',
  'LKR',
  'MAD',
  'MNT',
  'MXN',
  'MYR',
  'NGN',
  'NOK',
  'NZD',
  'OMR',
  'PEN',
  'PHP',
  'PKR',
  'PLN',
  'QAR',
  'RON',
  'RUB',
  'SAR',
  'SEK',
  'SGD',
  'THB',
  'TJS',
  'TMT',
  'TND',
  'TRY',
  'TWD',
  'UAH',
  'UZS',
  'VND',
  'ZAR',
]);

// The ECB's currencies, which Frankfurter serves (frankfurter/client.ts holds
// both banks' lists, read 2026-10-05). Yahoo skips these to avoid duplicate
// token_prices rows — Frankfurter is registered first and serves them. BGN is
// not here: the ECB stopped publishing it when Bulgaria adopted the euro on
// 2026-01-01, so Yahoo is its source. The Bank of Russia's currencies are
// deliberately not here either: Yahoo stays their fallback. Cross-importing
// would create a cyclic provider→provider dep we don't want.
const FRANKFURTER_COVERED_FIAT = new Set([
  'AUD',
  'BRL',
  'CAD',
  'CHF',
  'CNY',
  'CZK',
  'DKK',
  'EUR',
  'GBP',
  'HKD',
  'HUF',
  'IDR',
  'ILS',
  'INR',
  'ISK',
  'JPY',
  'KRW',
  'MXN',
  'MYR',
  'NOK',
  'NZD',
  'PHP',
  'PLN',
  'RON',
  'SEK',
  'SGD',
  'THB',
  'TRY',
  'USD',
  'ZAR',
]);

export class YahooFinanceProvider implements HistoricalPriceProvider {
  readonly providerKey = 'yahoo-finance';
  readonly capabilities: readonly Capability[] = ['current-price', 'historical-price'];

  private readonly logger: CustomLogger;

  constructor(private readonly limiter: OutflowRateLimiter) {
    this.logger = createComponentLogger('provider:yahoo-finance');
  }

  /**
   * Accept any non-US-listed equity (suffix-detected via Finnhub's
   * shared exchange map), any US-listed equity (Yahoo handles them too,
   * though Finnhub will be tried first by registration order), and
   * fiat outside the ECB's list (RUB / KZT / GEL / …), which Frankfurter,
   * registered first, now usually answers from the Bank of Russia's table.
   *
   * Crypto is intentionally left to CoinGecko / DeFiLlama. Frankfurter-
   * covered fiat is also skipped so we don't write duplicate rows: prod
   * carries both `frankfurter_historical` and `yahoo-finance_fx_historical`
   * rows for the same major pairs.
   * Frankfurter (central-bank rates, no auth) wins when it covers the
   * fiat; Yahoo stays the fallback for everything else.
   */
  canPrice(t: Token): boolean {
    const sym = (t.symbol ?? '').toUpperCase();
    if (!sym) return false;
    if (t.marketSegment === ISIN_SEGMENT) return listedSymbol(t) !== null;
    if (FRANKFURTER_COVERED_FIAT.has(sym)) return false;
    if (SUPPORTED_FIAT.has(sym)) return true;
    // Stock-style symbol: 1-5 chars, optionally followed by .SUFFIX or .CLASS.
    return /^[A-Z]{1,5}([.-][A-Z0-9]{1,4})?$/.test(sym);
  }

  async fetchCurrentPrice(t: Token, ctx: ProviderContext): Promise<PriceQuote | null> {
    const quote = await this.fetchAt(t, ctx, ctx.timestamp ?? new Date(), true);
    return quote ? { ...quote, barDay: null } : null;
  }

  async fetchHistoricalPrice(t: Token, at: Date, ctx: ProviderContext): Promise<PriceQuote | null> {
    return this.fetchAt(t, ctx, at);
  }

  async fetchHistoricalRange(
    t: Token,
    from: Date,
    to: Date,
    ctx: ProviderContext
  ): Promise<PriceQuote[]> {
    return this.fetchRange(t, from, to, ctx, false);
  }

  private async fetchRange(
    t: Token,
    from: Date,
    to: Date,
    ctx: ProviderContext,
    current: boolean
  ): Promise<PriceQuote[]> {
    if (to.getTime() < from.getTime()) return [];
    const baseSymbol = ctx.baseCurrency.symbol.toUpperCase();
    const isFiat = SUPPORTED_FIAT.has(t.symbol.toUpperCase());

    if (isFiat) {
      return this.fetchFiatRange(t, ctx, from, to, baseSymbol);
    }

    // Prefer the Finnhub-style symbol from token metadata when set —
    // it carries the exchange suffix the orchestrator already resolved
    // (e.g. `XEQT.TO` for TSX listings, `BMW.DE` for Xetra). The bare
    // `t.symbol` field strips this suffix during dedup, so falling back
    // to it would query Yahoo for a US-listing look-alike or 404.
    const yahooSymbol =
      t.marketSegment === ISIN_SEGMENT
        ? listedSymbol(t)
        : resolveYahooStockSymbol(readFinnhubSymbol(t) ?? t.symbol);
    if (!yahooSymbol) return [];

    const { bars: stockBars, quotedIn } = await this.fetchChartRange(yahooSymbol, from, to);
    if (stockBars.length === 0) return [];

    const unit = readQuoteUnit(quotedIn);
    if (!unit) {
      this.logger.warn({ yahooSymbol, quotedIn }, 'Yahoo price withheld: unknown quote unit');
      return [];
    }

    const fxByDay =
      unit.currency === baseSymbol
        ? null
        : await this.fetchFxRangeByDay(unit.currency, baseSymbol, from, to, current);

    const out: PriceQuote[] = [];
    for (const bar of stockBars) {
      const fx = bar.barDay ? fxByDay?.get(bar.barDay) : undefined;
      // If we needed an FX rate but couldn't find one for this day,
      // skip the bar rather than emit a stock-currency-denominated row
      // that would break the rollup. The next provider's fallback (or
      // the next-day bar) will fill in.
      if (fxByDay && fx == null) continue;
      const close = bar.close / unit.perCurrency;
      const price = fx == null ? close : close * fx;
      out.push(
        this.toQuote(t, ctx, String(price), new Date(bar.timeSec * 1000), 'historical', bar.barDay)
      );
    }
    return out;
  }

  /**
   * Single-point (current or historical) lookup. Falls back to the
   * range fetcher with a tight ±48h window so the close-price logic
   * stays in one place.
   */
  private async fetchAt(
    t: Token,
    ctx: ProviderContext,
    at: Date,
    current = false
  ): Promise<PriceQuote | null> {
    const targetSec = Math.floor(at.getTime() / 1000);
    const from = new Date((targetSec - SINGLE_POINT_PADDING_SECS) * 1000);
    const to = new Date((targetSec + SINGLE_POINT_PADDING_SECS) * 1000);
    const bars = await this.fetchRange(t, from, to, ctx, current);
    if (bars.length === 0) return null;
    // Pick the bar closest to `at`.
    let closest = bars[0];
    if (!closest) return null;
    let bestDelta = Math.abs(new Date(closest.timestamp).getTime() - at.getTime());
    for (const bar of bars) {
      const delta = Math.abs(new Date(bar.timestamp).getTime() - at.getTime());
      if (delta < bestDelta) {
        closest = bar;
        bestDelta = delta;
      }
    }
    return closest ?? null;
  }

  private async fetchFiatRange(
    t: Token,
    ctx: ProviderContext,
    from: Date,
    to: Date,
    baseSymbol: string
  ): Promise<PriceQuote[]> {
    const fromSym = t.symbol.toUpperCase();
    if (fromSym === baseSymbol) {
      // Identity — let the orchestrator's identity short-circuit handle
      // it; returning an empty range here means nothing to write.
      return [];
    }
    const pair = yahooFxPairSymbol(fromSym, baseSymbol);
    const { bars } = await this.fetchChartRange(pair, from, to);
    return bars.map((bar) =>
      this.toQuote(
        t,
        ctx,
        String(bar.close),
        new Date(bar.timeSec * 1000),
        'fx_historical',
        bar.barDay
      )
    );
  }

  private async fetchFxRangeByDay(
    fromSym: string,
    toSym: string,
    from: Date,
    to: Date,
    current: boolean
  ): Promise<Map<string, number>> {
    const pair = yahooFxPairSymbol(fromSym, toSym);
    const { bars } = await this.fetchChartRange(pair, from, to);
    const out = new Map<string, number>();
    for (const bar of bars) {
      const day =
        bar.barDay ?? (current ? tradingDate(new Date(bar.timeSec * 1000), 'Europe/London') : null);
      if (day) out.set(day, bar.close);
    }
    return out;
  }

  private async fetchChartRange(yahooSymbol: string, from: Date, to: Date): Promise<YahooChart> {
    const none: YahooChart = { quotedIn: undefined, bars: [] };
    const period1 = Math.floor(from.getTime() / 1000);
    const period2 = Math.floor(to.getTime() / 1000);
    const url = `${YAHOO_BASE_URL}/${encodeURIComponent(yahooSymbol)}?period1=${period1}&period2=${period2}&interval=1d`;
    try {
      const response = await this.limiter.execute(async () =>
        fetchWithTimeout(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        })
      );
      if (!response.ok) {
        this.logger.warn({ status: response.status, yahooSymbol }, 'Yahoo /chart non-OK');
        return none;
      }
      const data = (await response.json()) as YahooChartResponse;
      const result = data.chart?.result?.[0];
      const timestamps = result?.timestamp;
      const closes = result?.indicators?.quote?.[0]?.close;
      if (!Array.isArray(timestamps) || !Array.isArray(closes)) return none;
      const out: YahooChartBar[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        const close = closes[i];
        if (typeof ts !== 'number' || typeof close !== 'number' || !Number.isFinite(close)) {
          continue;
        }
        const at = new Date(ts * 1000);
        const isFx = yahooSymbol.endsWith('=X');
        const boundary = ts % 86_400 === 0 || ts % 86_400 === 82_800;
        const timeZone = result?.meta?.exchangeTimezoneName;
        const barDay = isFx
          ? boundary
            ? tradingDate(at, 'Europe/London')
            : null
          : timeZone
            ? tradingDate(at, timeZone)
            : null;
        out.push({ timeSec: ts, close, barDay });
      }
      return { quotedIn: result?.meta?.currency, bars: out };
    } catch (err) {
      this.logger.debug({ err, yahooSymbol }, 'Yahoo chart fetch failed');
      return none;
    }
  }

  private toQuote(
    t: Token,
    ctx: ProviderContext,
    price: string,
    timestamp: Date,
    variant: 'historical' | 'fx_historical',
    barDay: string | null
  ): PriceQuote {
    return {
      tokenId: t.id,
      baseTokenId: ctx.baseCurrency.id,
      price,
      timestamp,
      barDay,
      source: `yahoo-finance_${variant}`,
    };
  }
}

export const yahooFinanceFactory: ProviderFactory = async (deps) => {
  const limiter = createOutflowLimiter({
    // Yahoo's public endpoint tolerates a few req/sec but throttles hard
    // above ~10/sec per IP. 5 req / 1s leaves headroom for the FX-cross
    // companion calls a single stock fetch triggers.
    maxRequests: 5,
    windowMs: 1000,
    redis: deps.redis ?? undefined,
    namespace: 'yahoo-finance',
  });
  const registered = deps.rateLimiterRegistry.register({
    namespace: 'yahoo-finance',
    limiter,
    registeredFrom: 'providers/yahoo-finance',
    description: 'Yahoo Finance public chart: 5 req / 1s',
  });
  const figiLimiter = deps.rateLimiterRegistry.register({
    namespace: 'openfigi',
    // Without a key OpenFIGI answers 25 requests a minute per IP.
    limiter: createOutflowLimiter({
      maxRequests: 20,
      windowMs: 60_000,
      redis: deps.redis ?? undefined,
      namespace: 'openfigi',
    }),
    registeredFrom: 'providers/yahoo-finance',
    description: 'OpenFIGI mapping without a key: 20 req / 60s',
  });
  return [
    new YahooFinanceProvider(registered),
    new IsinListingProvider(registered, figiLimiter, USER_AGENT),
  ];
};

/** The market segment of a security a broker's file named by its ISIN. */
const ISIN_SEGMENT = 'ISIN';

/** The listing `IsinListingProvider` found, already a Yahoo symbol. */
function listedSymbol(t: Token): string | null {
  return (t.providerMetadata as TokenMetadata | null)?.listing?.symbol ?? null;
}

// Pull the Finnhub-style ticker from token metadata when present —
// it carries the exchange suffix (`.TO`, `.NEO`, `.L`, …) the
// orchestrator already resolved for non-US listings. The bare
// `t.symbol` field strips this suffix during dedup.
function readFinnhubSymbol(t: Token): string | null {
  const meta = t.providerMetadata as { finnhub?: { symbol?: string } } | null;
  const sym = meta?.finnhub?.symbol;
  return typeof sym === 'string' && sym.trim() !== '' ? sym : null;
}
