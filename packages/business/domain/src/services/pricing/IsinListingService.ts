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

    const found = await lister.findListings(due.map((token) => token.symbol));
    const checkedAt = new Date(now).toISOString();
    const updated = new Map<string, T>();
    const unanswered = new Set<string>();
    for (const token of due) {
      const verdict = found.get(token.symbol);
      if (!verdict) {
        if (!listingOf(token)) unanswered.add(token.id);
        continue;
      }
      const listing = { symbol: verdict.symbol, checkedAt };
      await this.tokenRepository.updateListing(token.id, listing);
      updated.set(token.id, {
        ...token,
        providerMetadata: { ...(token.providerMetadata as TokenMetadata | null), listing },
      });
    }
    this.logger.info(
      {
        asked: due.length,
        listed: [...found.values()].filter(({ symbol }) => symbol !== null).length,
        unanswered: due.length - updated.size,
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
