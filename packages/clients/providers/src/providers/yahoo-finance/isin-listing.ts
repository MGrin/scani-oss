/**
 * The Yahoo listing that prices a security known only by its ISIN.
 *
 * Every listing of one ISIN is the same paper, and a quote says its own
 * currency, so any of them values the holding. What must not happen is a
 * listing of something else, and neither source is safe alone (measured
 * 2027-01-01):
 *
 *  - Yahoo's search still answers GE for the ISIN that GE retired in its
 *    1-for-8 reverse split, which would value an old share eight times over.
 *    OpenFIGI no longer knows that ISIN.
 *  - OpenFIGI names every venue with its own codes, not Yahoo's symbols.
 *
 * So Yahoo's listing counts only when OpenFIGI has the same ticker under the
 * ISIN. Yahoo has no answer for some large US shares (Alphabet A, the TSMC
 * ADR); for a US ISIN the ticker of OpenFIGI's US composite is then the
 * listing, because Yahoo's US symbols are the tickers, and a share that left
 * the US market is no longer in that composite. Anything else is no listing.
 */

import type { OutflowRateLimiter } from '@scani/rate-limiter';
import type { Capability, SecurityListing, SecurityListingProvider } from '../../core/capabilities';
import { fetchWithTimeout } from '../../core/utils/fetch';
import { isIsin } from '../../core/utils/isin';

const YAHOO_SEARCH_URL = 'https://query1.finance.yahoo.com/v1/finance/search';
const OPENFIGI_URL = 'https://api.openfigi.com/v3/mapping';
/** What one request may ask without an API key. */
const OPENFIGI_BATCH = 10;
const REQUEST_TIMEOUT_MS = 8_000;
const YAHOO_SECURITY_TYPES: ReadonlySet<string> = new Set(['EQUITY', 'ETF', 'MUTUALFUND']);

export interface FigiListing {
  ticker?: string;
  exchCode?: string;
  marketSector?: string;
}

interface FigiAnswer {
  data?: FigiListing[];
  warning?: string;
  error?: string;
}

export interface YahooSearchQuote {
  symbol?: string;
  quoteType?: string;
}

/** OpenFIGI writes `BRK/B`, `NOVOB` and `700` where Yahoo writes `BRK-B`, `NOVO-B` and `0700`. */
const comparable = (ticker: string) =>
  ticker
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^0+/, '');

const withoutVenue = (yahooSymbol: string) => yahooSymbol.replace(/\.[A-Z]+$/, '');

/** The Yahoo symbol both sources stand behind, or null when there is no clear one. */
export function chooseListing(
  isin: string,
  figi: readonly FigiListing[],
  yahoo: readonly YahooSearchQuote[]
): string | null {
  // A bond is quoted in percent of its face value, which is not a price per unit.
  const shares = figi.filter((listing) => listing.marketSector === 'Equity');
  if (shares.length === 0) return null;

  const symbols = new Set(
    yahoo.flatMap(({ symbol, quoteType }) =>
      symbol && YAHOO_SECURITY_TYPES.has(quoteType ?? '') ? [symbol] : []
    )
  );
  // Stuttgart's line carries the ISIN itself as its symbol.
  const byIsin = [...symbols].filter((symbol) => withoutVenue(symbol) === isin);
  const byTicker = [...symbols].filter((symbol) => withoutVenue(symbol) !== isin);

  if (byTicker.length > 1) return null;
  const [named] = byTicker;
  if (named) {
    const ticker = comparable(withoutVenue(named));
    return shares.some((listing) => comparable(listing.ticker ?? '') === ticker) ? named : null;
  }

  if (isin.startsWith('US')) {
    const composite = new Set(
      shares.flatMap(({ exchCode, ticker }) => (exchCode === 'US' && ticker ? [ticker] : []))
    );
    const [ticker] = composite;
    if (composite.size === 1 && ticker) return ticker.replace('/', '-');
  }
  return byIsin.length === 1 ? (byIsin[0] ?? null) : null;
}

export class IsinListingProvider implements SecurityListingProvider {
  readonly providerKey = 'isin-listing';
  readonly capabilities: readonly Capability[] = ['security-listing'];

  constructor(
    private readonly yahooLimiter: OutflowRateLimiter,
    private readonly figiLimiter: OutflowRateLimiter,
    private readonly userAgent: string
  ) {}

  /**
   * A verdict per ISIN. An ISIN missing from the answer could not be looked
   * up, which says nothing about it: ask again later.
   *
   * Yahoo also answers a healthy request with an empty list, so an empty list
   * alone does not take away a listing in `known`: that one stands while
   * OpenFIGI still has its ticker under the ISIN.
   */
  async findListings(
    isins: readonly string[],
    known: ReadonlyMap<string, string> = new Map()
  ): Promise<Map<string, SecurityListing>> {
    const verdicts = new Map<string, SecurityListing>();
    const asked = [...new Set(isins)].filter((isin) => {
      if (isIsin(isin)) return true;
      verdicts.set(isin, { symbol: null });
      return false;
    });

    for (let offset = 0; offset < asked.length; offset += OPENFIGI_BATCH) {
      const batch = asked.slice(offset, offset + OPENFIGI_BATCH);
      const answers = await this.askOpenFigi(batch);
      for (const [index, isin] of batch.entries()) {
        const answer = answers?.[index];
        const figi = answer && listingsIn(answer);
        if (!figi) continue;
        if (figi.length === 0) {
          verdicts.set(isin, { symbol: null });
          continue;
        }
        const yahoo = await this.askYahoo(isin);
        if (!yahoo) continue;
        const before = known.get(isin);
        const quotes =
          yahoo.length === 0 && before ? [{ symbol: before, quoteType: 'EQUITY' }] : yahoo;
        verdicts.set(isin, { symbol: chooseListing(isin, figi, quotes) });
      }
    }
    return verdicts;
  }

  private async askOpenFigi(isins: readonly string[]): Promise<FigiAnswer[] | null> {
    const answers = await this.askJson(this.figiLimiter, OPENFIGI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(isins.map((isin) => ({ idType: 'ID_ISIN', idValue: isin }))),
    });
    return Array.isArray(answers) && answers.length === isins.length
      ? (answers as FigiAnswer[])
      : null;
  }

  private async askYahoo(isin: string): Promise<YahooSearchQuote[] | null> {
    const answer = (await this.askJson(
      this.yahooLimiter,
      `${YAHOO_SEARCH_URL}?q=${isin}&quotesCount=20&newsCount=0`,
      { headers: { 'User-Agent': this.userAgent, Accept: 'application/json' } }
    )) as { quotes?: YahooSearchQuote[] } | null;
    return Array.isArray(answer?.quotes) ? answer.quotes : null;
  }

  private async askJson(
    limiter: OutflowRateLimiter,
    url: string,
    init: RequestInit
  ): Promise<unknown> {
    try {
      // No retries: the limiter counted one request, and the next run asks again.
      // The signal also bounds the body, which `fetchWithTimeout` does not.
      const response = await limiter.execute(() =>
        fetchWithTimeout(
          url,
          { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
          REQUEST_TIMEOUT_MS,
          0
        )
      );
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
}

/** Null when OpenFIGI failed on this one, as opposed to not knowing it. */
function listingsIn(answer: FigiAnswer): FigiListing[] | null {
  if (Array.isArray(answer.data)) return answer.data;
  const unknown = answer.warning ?? answer.error ?? '';
  return /No identifier found|Invalid idValue/i.test(unknown) ? [] : null;
}
