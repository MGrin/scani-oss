import type { Token, TokenMetadata } from '@scani/db/schema';
import { createComponentLogger } from '@scani/logging';
import { ProviderRegistry } from '@scani/providers/core/registry';
import { Container, Service } from 'typedi';
import { TokenRepository } from '../../repositories/TokenRepository';
import { ISIN_SEGMENT } from '../feeds/legacy/statement-batch';

/**
 * A found listing is asked again too: a reverse split or a merger retires an
 * ISIN, and the old ticker then prices a different amount of company.
 */
const VERDICT_LASTS_MS = 7 * 24 * 60 * 60 * 1000;

/** What one OpenFIGI request holds, and how many verdicts a stopped run can lose. */
const ISINS_PER_LOOKUP = 10;

/**
 * No lookup starts after this long. The rest keep what they had and are looked
 * up by the next run, so slow sources cannot use up the pricing run.
 */
const LOOKUPS_START_WITHIN_MS = 2 * 60 * 1000;

interface ListedTokens<T> {
  tokens: T[];
  /** Tokens whose listing could not be looked up and was never known: no verdict. */
  unanswered: ReadonlySet<string>;
}

/** Keeps, on each security known by its ISIN alone, the listing that prices it. */
@Service()
export class IsinListingService {
  private readonly logger = createComponentLogger('service:IsinListingService');
  private readonly tokenRepository = Container.get(TokenRepository);

  /** The same tokens, those known by their ISIN with a current `listing` in their metadata. */
  async withListings<T extends Token>(tokens: readonly T[]): Promise<ListedTokens<T>> {
    const now = Date.now();
    const due = tokens.filter((token) => {
      if (token.marketSegment !== ISIN_SEGMENT) return false;
      const checkedAt = listingOf(token)?.checkedAt;
      return !checkedAt || now - Date.parse(checkedAt) >= VERDICT_LASTS_MS;
    });
    const lister = due.length > 0 ? Container.get(ProviderRegistry).getSecurityLister() : null;
    if (!lister) return { tokens: [...tokens], unanswered: new Set() };

    const checkedAt = new Date(now).toISOString();
    const updated = new Map<string, T>();
    let asked = 0;
    let listed = 0;
    while (asked < due.length && Date.now() - now < LOOKUPS_START_WITHIN_MS) {
      const batch = due.slice(asked, asked + ISINS_PER_LOOKUP);
      asked += batch.length;
      const known = new Map(
        batch.flatMap((token) => {
          const symbol = listingOf(token)?.symbol;
          return symbol ? [[token.symbol, symbol] as const] : [];
        })
      );
      const found = await lister.findListings(
        batch.map((token) => token.symbol),
        known
      );
      for (const token of batch) {
        const verdict = found.get(token.symbol);
        if (!verdict) continue;
        const listing = { symbol: verdict.symbol, checkedAt };
        await this.tokenRepository.updateListing(token.id, listing);
        if (verdict.symbol !== null) listed += 1;
        updated.set(token.id, {
          ...token,
          providerMetadata: { ...(token.providerMetadata as TokenMetadata | null), listing },
        });
      }
    }
    const unanswered = new Set(
      due.filter((token) => !updated.has(token.id) && !listingOf(token)).map(({ id }) => id)
    );
    this.logger.info(
      {
        asked,
        listed,
        unanswered: asked - updated.size,
        leftForNextRun: due.length - asked,
      },
      'Looked up the listings of securities known by their ISIN'
    );
    return { tokens: tokens.map((token) => updated.get(token.id) ?? token), unanswered };
  }
}

/** Null until it was looked up; a null `symbol` in it means that no listing was clear. */
export function listingOf(token: Pick<Token, 'providerMetadata'>): TokenMetadata['listing'] | null {
  return (token.providerMetadata as TokenMetadata | null)?.listing ?? null;
}
