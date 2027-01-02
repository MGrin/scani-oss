import { BaseRepository, type DatabaseTransaction } from '@scani/db';
import type { NewToken, Token, TokenMetadata } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import { and, asc, desc, eq, gt, inArray, isNotNull, like, or, sql } from 'drizzle-orm';
import { type PgColumn, union } from 'drizzle-orm/pg-core';
import { Service } from 'typedi';
import { catalogTokenOnly, customTokenVisibleTo } from '../lib/custom-token-visibility';

@Service()
export class TokenRepository extends BaseRepository<Token, NewToken> {
  protected readonly table = schema.tokens;
  protected readonly tableName = 'tokens';

  async findBySymbol(symbol: string, transaction?: DatabaseTransaction): Promise<Token | null> {
    const database = this.getDb(transaction);
    // Symbol is NOT unique — the same ticker can legitimately exist as
    // multiple rows (e.g. `USD` as a fiat token AND a scam lookalike
    // with `isScamProbability = 1`). Without a deterministic tiebreak,
    // `.limit(1)` returned either one depending on Postgres's internal
    // heap order, which is both flaky in tests and lets scam tokens
    // occasionally win in prod imports. Prefer the most-legit row
    // (lowest scam probability), then the newest — newer user-created
    // tokens take priority over older seeded lookalikes.
    //
    // Catalog tokens only: every caller resolves a symbol on behalf of whoever
    // asked, and a custom token is private to its owner (SC-1285).
    const results = await database
      .select()
      .from(schema.tokens)
      .where(and(eq(schema.tokens.symbol, symbol.toUpperCase()), catalogTokenOnly()))
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(1);

    return results[0] || null;
  }

  /**
   * Up to two catalog tokens of one type with this symbol, so a caller can tell
   * a ticker that names one listing from one that names several.
   */
  async findCatalogListingsOfType(
    symbol: string,
    typeId: string,
    transaction?: DatabaseTransaction
  ): Promise<Token[]> {
    return this.getDb(transaction)
      .select()
      .from(schema.tokens)
      .where(
        and(
          eq(schema.tokens.symbol, symbol.toUpperCase()),
          eq(schema.tokens.typeId, typeId),
          catalogTokenOnly()
        )
      )
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(2);
  }

  async findBySymbolAndType(
    symbol: string,
    typeId: string,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const results = await database
      .select()
      .from(schema.tokens)
      .where(and(eq(schema.tokens.symbol, symbol.toUpperCase()), eq(schema.tokens.typeId, typeId)))
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(1);

    return results[0] || null;
  }

  /**
   * The caller's own custom token with this symbol and type, if they have one.
   * Symbol uniqueness on a custom token is per owner (SC-1285), so another
   * user's token with the same symbol is not a conflict and is never returned.
   */
  async findOwnedBySymbolAndType(
    symbol: string,
    typeId: string,
    ownerId: string,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const [row] = await database
      .select()
      .from(schema.tokens)
      .where(
        and(
          eq(schema.tokens.symbol, symbol.toUpperCase()),
          eq(schema.tokens.typeId, typeId),
          eq(schema.tokens.createdByUserId, ownerId)
        )
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * The token, if `userId` may see it — a catalog token, or a custom token
   * they own (SC-1285). Another user's custom token reads exactly as a
   * missing one, so a refusal cannot be told apart from a wrong id.
   */
  async findVisibleById(
    tokenId: string,
    userId: string,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const [row] = await database
      .select()
      .from(schema.tokens)
      .where(and(eq(schema.tokens.id, tokenId), customTokenVisibleTo(userId)))
      .limit(1);
    return row ?? null;
  }

  /** The subset of `tokenIds` that `userId` may see (SC-1285). */
  async findVisibleIds(
    tokenIds: string[],
    userId: string,
    transaction?: DatabaseTransaction
  ): Promise<Set<string>> {
    if (tokenIds.length === 0) return new Set();
    const database = this.getDb(transaction);
    const rows = await database
      .select({ id: schema.tokens.id })
      .from(schema.tokens)
      .where(and(inArray(schema.tokens.id, tokenIds), customTokenVisibleTo(userId)));
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Inserts the token unless one with its identity exists, and answers `null`
   * then. Waits for another transaction that is inserting the same identity,
   * so a lookup after a `null` sees that row; `create` would throw here and
   * end the caller's transaction.
   */
  async createIfAbsent(data: NewToken, transaction?: DatabaseTransaction): Promise<Token | null> {
    const [created] = await this.getDb(transaction)
      .insert(schema.tokens)
      .values(data)
      .onConflictDoNothing()
      .returning();
    return created ?? null;
  }

  /**
   * Find a token by the 3-tuple unique constraint added in migration
   * 0055: `(symbol, typeId, marketSegment)`. The marketSegment column
   * lets the same symbol exist on multiple exchanges (`AAPL` on US
   * vs `AAPL.L` on the LSE), so the new federated identity flow
   * disambiguates by all three components.
   *
   * Pass `marketSegment: null` for crypto/fiat (no market segmentation).
   */
  async findByIdentityTuple(
    symbol: string,
    typeId: string,
    marketSegment: string | null,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const segmentCondition =
      marketSegment === null
        ? sql`${schema.tokens.marketSegment} IS NULL`
        : eq(schema.tokens.marketSegment, marketSegment);
    const results = await database
      .select()
      .from(schema.tokens)
      .where(
        and(
          eq(schema.tokens.symbol, symbol.toUpperCase()),
          eq(schema.tokens.typeId, typeId),
          segmentCondition
        )
      )
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(1);
    return results[0] || null;
  }

  /**
   * Find a token by its EVM contract identity stored in
   * `providerMetadata.etherscan.{chainId,contractAddress}`. The
   * jsonb expression index `tokens_etherscan_contract_idx` (added in
   * migration 0055) keeps this fast even at scale.
   *
   * Returns null when no row matches; never throws on malformed JSON
   * (postgres-side jsonb operators degrade to NULL match).
   */
  async findByEvmContract(
    chainId: number,
    contractAddress: string,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const lower = contractAddress.toLowerCase();
    const results = await database
      .select()
      .from(schema.tokens)
      .where(
        sql`${schema.tokens.providerMetadata}->'etherscan'->>'chainId' = ${String(chainId)}
            AND lower(${schema.tokens.providerMetadata}->'etherscan'->>'contractAddress') = ${lower}`
      )
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(1);
    return results[0] || null;
  }

  /**
   * The token an SPL mint already has (SC-1510). Exact match: a mint is
   * base58, so case is part of it, and lowercasing would equate two mints.
   */
  async findBySolanaMint(mint: string, transaction?: DatabaseTransaction): Promise<Token | null> {
    const database = this.getDb(transaction);
    const results = await database
      .select()
      .from(schema.tokens)
      .where(sql`${schema.tokens.providerMetadata}->'solana'->>'mint' = ${mint}`)
      .orderBy(asc(schema.tokens.isScamProbability), desc(schema.tokens.createdAt))
      .limit(1);
    return results[0] || null;
  }

  /**
   * Other token rows that are THE SAME ASSET as the given ones, for the
   * purpose of borrowing a price (SC-198).
   *
   * Keyed on `providerMetadata.coingecko.id` and NEVER on the symbol. Two
   * independent reasons, either of which is sufficient:
   *
   *  1. Nine production rows exist whose entire purpose is to carry a
   *     symbol matching another token's (SC-197). Symbol-keyed price
   *     inheritance would hand a homoglyph `UЅDС` holding the real USDC
   *     price — a credible dollar value on a user's net worth, derived
   *     from a token they do not hold.
   *
   *  2. Honest ticker collisions do the same damage without any attacker.
   *     Production holds two rows symbol `TRUMP`:
   *
   *       OFFICIAL TRUMP  (generic)             369 prices
   *       DogTrump        evm:8453:0x62f8…        0 prices, HELD
   *
   *     Different coins. A symbol-keyed fallback would price a DogTrump
   *     holding as Official Trump. Neither row carries a `coingecko.id`,
   *     so keyed this way they correctly borrow nothing.
   *
   * Rows carrying `lookalike_of` are excluded as DONORS as well: a
   * quarantined row must never become the source of a number that a real
   * holding displays.
   *
   * "NEVER on the symbol" is a claim about this function that was, until
   * SC-389, false of the system it sits in. `CoinGeckoProvider` derived
   * the id FROM the symbol via a well-known map without reading the
   * contract address it had been handed, so a spam ERC-20 called `USDT`
   * on a hostile contract arrived here already carrying `tether` and
   * shared a bucket with the real one. Keying off the id is necessary and
   * still not sufficient: it holds only because
   * `resolveCoingeckoId` now requires the contract and refuses an id its
   * canonical deployment contradicts. If that guard is weakened, this one
   * is void again — the two are one mechanism, not two.
   */
  async findPricingSiblings(
    tokenIds: string[],
    transaction?: DatabaseTransaction
  ): Promise<Map<string, string[]>> {
    const byToken = new Map<string, string[]>();
    if (tokenIds.length === 0) return byToken;

    const database = this.getDb(transaction);
    const rows = await database
      .select({
        id: schema.tokens.id,
        coingeckoId: sql<string>`${schema.tokens.providerMetadata}->'coingecko'->>'id'`,
      })
      .from(schema.tokens)
      .where(
        sql`${schema.tokens.providerMetadata}->'coingecko'->>'id' IS NOT NULL
            AND ${schema.tokens.lookalikeOf} IS NULL`
      );

    const idsByCoingecko = new Map<string, string[]>();
    const coingeckoByToken = new Map<string, string>();
    for (const row of rows) {
      if (!row.coingeckoId) continue;
      coingeckoByToken.set(row.id, row.coingeckoId);
      const bucket = idsByCoingecko.get(row.coingeckoId);
      if (bucket) bucket.push(row.id);
      else idsByCoingecko.set(row.coingeckoId, [row.id]);
    }

    for (const tokenId of tokenIds) {
      const coingeckoId = coingeckoByToken.get(tokenId);
      if (!coingeckoId) continue;
      const siblings = (idsByCoingecko.get(coingeckoId) ?? []).filter((id) => id !== tokenId);
      if (siblings.length > 0) byToken.set(tokenId, siblings);
    }
    return byToken;
  }

  async findByType(typeCode: string, transaction?: DatabaseTransaction): Promise<Token[]> {
    const database = this.getDb(transaction);
    const results = await database
      .select({
        tokens: schema.tokens,
      })
      .from(schema.tokens)
      .innerJoin(schema.tokenTypes, eq(schema.tokens.typeId, schema.tokenTypes.id))
      .where(and(eq(schema.tokenTypes.code, typeCode), eq(schema.tokens.isActive, true)));

    return results.map((r) => r.tokens);
  }

  async findWithType(
    tokenId: string,
    transaction?: DatabaseTransaction
  ): Promise<(Token & { typeCode: string | null }) | null> {
    const database = this.getDb(transaction);
    const results = await database
      .select({
        id: schema.tokens.id,
        symbol: schema.tokens.symbol,
        name: schema.tokens.name,
        typeId: schema.tokens.typeId,
        decimals: schema.tokens.decimals,
        iconUrl: schema.tokens.iconUrl,
        marketSegment: schema.tokens.marketSegment,
        providerMetadata: schema.tokens.providerMetadata,
        isActive: schema.tokens.isActive,
        createdAt: schema.tokens.createdAt,
        updatedAt: schema.tokens.updatedAt,
        typeCode: schema.tokenTypes.code,
      })
      .from(schema.tokens)
      .leftJoin(schema.tokenTypes, eq(schema.tokens.typeId, schema.tokenTypes.id))
      .where(eq(schema.tokens.id, tokenId))
      .limit(1);

    return (results[0] as Token & { typeCode: string | null }) || null;
  }

  /**
   * Find tokens by multiple symbol-type pairs
   */
  async findBySymbolTypePairs(
    pairs: Array<{ symbol: string; typeId: string }>,
    transaction?: DatabaseTransaction
  ): Promise<Token[]> {
    if (pairs.length === 0) {
      return [];
    }

    const database = this.getDb(transaction);
    const conditions = pairs.map((pair) =>
      and(
        eq(schema.tokens.symbol, pair.symbol.toUpperCase()),
        eq(schema.tokens.typeId, pair.typeId)
      )
    );

    const results = await database
      .select()
      .from(schema.tokens)
      .where(or(...conditions));

    return results;
  }

  /**
   * PERFORMANCE: Batch fetch tokens with their types
   * Avoids N+1 query problem when fetching multiple tokens with type info
   */
  async findManyWithTypes(
    tokenIds: string[],
    transaction?: DatabaseTransaction
  ): Promise<Array<Token & { typeCode: string | null }>> {
    if (tokenIds.length === 0) return [];

    const database = this.getDb(transaction);
    const results = await database
      .select({
        id: schema.tokens.id,
        symbol: schema.tokens.symbol,
        name: schema.tokens.name,
        typeId: schema.tokens.typeId,
        decimals: schema.tokens.decimals,
        // Part of `Token`, and this projection asserted it was present while
        // omitting it — every reader got `undefined` where the type said
        // `string | null`. SC-458 is the first caller that needs it: an
        // equity's listing venue is what says which currency its price is in.
        marketSegment: schema.tokens.marketSegment,
        iconUrl: schema.tokens.iconUrl,
        providerMetadata: schema.tokens.providerMetadata,
        isScamProbability: schema.tokens.isScamProbability,
        isActive: schema.tokens.isActive,
        createdAt: schema.tokens.createdAt,
        updatedAt: schema.tokens.updatedAt,
        typeCode: schema.tokenTypes.code,
      })
      .from(schema.tokens)
      .leftJoin(schema.tokenTypes, eq(schema.tokens.typeId, schema.tokenTypes.id))
      .where(inArray(schema.tokens.id, tokenIds));

    return results as Array<Token & { typeCode: string | null }>;
  }

  /**
   * Find a token whose symbol starts with the given prefix followed by a dot.
   * Used for deduplication: e.g., IBKR imports "XEQT" and we search for "XEQT.%" to find "XEQT.TO".
   */
  async findBySymbolPrefixAndType(
    symbolPrefix: string,
    typeId: string,
    transaction?: DatabaseTransaction
  ): Promise<Token | null> {
    const database = this.getDb(transaction);
    const results = await database
      .select()
      .from(schema.tokens)
      .where(
        and(
          like(schema.tokens.symbol, `${symbolPrefix.toUpperCase()}.%`),
          eq(schema.tokens.typeId, typeId)
        )
      )
      .limit(1);

    return results[0] || null;
  }

  /**
   * Create multiple tokens in a batch
   */
  async createMany(tokensData: NewToken[], transaction?: DatabaseTransaction): Promise<Token[]> {
    const database = this.getDb(transaction);
    const results = await database.insert(schema.tokens).values(tokensData).returning();
    return results;
  }

  // Promote a (symbol, type, NULL) row's marketSegment in place when a
  // segmented import would otherwise create a duplicate. Used by
  // TokenIdentityService's self-healing path. Returns the updated row.
  /**
   * Crypto tokens whose stored scam score did not come from the current
   * version of the scoring function (SC-286).
   *
   * **Crypto only, matching the creation gate.** `TokenIdentityService` scores
   * a token only when its type is `crypto`; every stock, fiat and commodity
   * row holds a 0 that no heuristic produced. Recomputing across all types
   * would not be a backfill, it would be scam-scoring the S&P 500 — `V` is a
   * homoglyph-adjacent single character and `MOON` is a real ticker.
   *
   * NULL version is stale by definition: it means the row predates the column,
   * which is exactly the 371-token population that carried the drift.
   *
   * `IS DISTINCT FROM` rather than `<>` because `<>` is NULL for a NULL left
   * side, so the NULL rows — the ones that matter most — would silently not
   * match. That is the same absence-vs-refusal shape as SC-255.
   */
  async findWithStaleScamScore(
    version: number,
    limit: number,
    transaction?: DatabaseTransaction
  ): Promise<Token[]> {
    const database = this.getDb(transaction);
    const rows = await database
      .select({ token: schema.tokens })
      .from(schema.tokens)
      .innerJoin(schema.tokenTypes, eq(schema.tokens.typeId, schema.tokenTypes.id))
      .where(
        and(
          eq(schema.tokenTypes.code, 'crypto'),
          // A human's verdict is not a stale score. Only `heuristic` rows are
          // ours to recompute; a user's own verdict lives in
          // `user_token_scam_verdicts` since SC-1160 and never reaches here.
          eq(schema.tokens.scamScoreSource, 'heuristic'),
          sql`${schema.tokens.scamScoreVersion} IS DISTINCT FROM ${version}`
        )
      )
      // Oldest first, so a run that hits the limit makes deterministic
      // progress instead of re-examining the same page forever.
      .orderBy(asc(schema.tokens.createdAt))
      .limit(limit);

    return rows.map((r) => r.token as Token);
  }

  /**
   * Stamp the recomputed score and the version that produced it (SC-286).
   *
   * Both columns move together, in one statement, on purpose: a row whose
   * version says `1` while its score came from something else is worse than a
   * row that admits it is stale, because the next run will skip it.
   */
  async applyScamScore(
    tokenId: string,
    score: number,
    version: number,
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const database = this.getDb(transaction);
    await database
      .update(schema.tokens)
      .set({ isScamProbability: score, scamScoreVersion: version, updatedAt: new Date() })
      .where(eq(schema.tokens.id, tokenId));
  }

  async updateListing(
    tokenId: string,
    listing: NonNullable<TokenMetadata['listing']>,
    transaction?: DatabaseTransaction
  ): Promise<void> {
    await this.getDb(transaction)
      .update(schema.tokens)
      .set({
        providerMetadata: sql`coalesce(${schema.tokens.providerMetadata}, '{}'::jsonb) || jsonb_build_object('listing', jsonb_build_object('symbol', ${listing.symbol}::text, 'checkedAt', ${listing.checkedAt}::text))`,
        updatedAt: new Date(),
      })
      .where(eq(schema.tokens.id, tokenId));
  }

  async updateMarketSegment(
    tokenId: string,
    marketSegment: string,
    transaction?: DatabaseTransaction
  ): Promise<Token> {
    const database = this.getDb(transaction);
    const [updated] = await database
      .update(schema.tokens)
      .set({ marketSegment, updatedAt: new Date() })
      .where(eq(schema.tokens.id, tokenId))
      .returning();
    if (!updated) {
      throw new Error(`updateMarketSegment: token ${tokenId} not found`);
    }
    return updated as Token;
  }

  /**
   * Each currency in use beside each user using it: a user's base currency, a
   * payment's and a vault's currency, and the currency a held token's manual
   * price is quoted in, for each holder. One user's when `userId` is given.
   */
  async findCurrencyUses(
    opts: { userId?: string } = {},
    transaction?: DatabaseTransaction
  ): Promise<Array<{ currencyTokenId: string; userId: string }>> {
    const database = this.getDb(transaction);
    const ofUser = (userColumn: PgColumn) =>
      opts.userId ? eq(userColumn, opts.userId) : undefined;
    return union(
      database
        .select({
          currencyTokenId: schema.payments.currencyTokenId,
          userId: schema.payments.userId,
        })
        .from(schema.payments)
        .where(ofUser(schema.payments.userId)),
      database
        .select({ currencyTokenId: schema.vaults.currencyId, userId: schema.vaults.userId })
        .from(schema.vaults)
        .where(ofUser(schema.vaults.userId)),
      database
        .select({
          // Typed as the others are: the rows without one are filtered out below.
          currencyTokenId: sql<string>`${schema.users.baseCurrencyId}`,
          userId: schema.users.id,
        })
        .from(schema.users)
        .where(and(isNotNull(schema.users.baseCurrencyId), ofUser(schema.users.id))),
      database
        .select({
          currencyTokenId: schema.tokenPrices.baseTokenId,
          userId: schema.holdings.userId,
        })
        .from(schema.tokenPrices)
        .innerJoin(schema.holdings, eq(schema.holdings.tokenId, schema.tokenPrices.tokenId))
        .where(and(like(schema.tokenPrices.source, 'manual%'), ofUser(schema.holdings.userId)))
    );
  }

  /** Base, payment and vault currencies, and every currency a held token's manual price is quoted in. */
  async findCurrencyTokenIdsInUse(transaction?: DatabaseTransaction): Promise<string[]> {
    const uses = await this.findCurrencyUses({}, transaction);
    return [...new Set(uses.map((use) => use.currencyTokenId))];
  }

  // Token IDs whose `unpriceable_until` is still in the future. The
  // historical-price-backfill skips these so we don't re-ask providers
  // for tokens (typically obscure SPL memes, low-liquidity custom
  // tokens) that have repeatedly returned no data.
  async findUnpriceableTokenIds(at: Date, transaction?: DatabaseTransaction): Promise<Set<string>> {
    const database = this.getDb(transaction);
    const rows = await database
      .select({ id: schema.tokens.id })
      .from(schema.tokens)
      .where(
        and(isNotNull(schema.tokens.unpriceableUntil), gt(schema.tokens.unpriceableUntil, at))
      );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * The subset of `tokenIds` that is unpriceable **in fact**: never had a
   * single `token_prices` row, and is currently inside an unpriceable
   * cooldown. Both halves are required and the conjunction is the whole
   * point (SC-146).
   *
   * The obvious lever looks like `tokens.is_scam_probability`, and it is
   * a trap. In the shape this guards against, that column takes only a handful
   * of distinct values across held tokens, and the bucket holding a batch of
   * airdrop spam tokens also holds `USDT`, with a long price history. Any
   * threshold that catches the spam deletes Tether from the portfolio.
   *
   * This predicate is behavioural instead: a token the system has
   * repeatedly failed to price and has *never once* priced cannot be
   * priced, whatever a name-shape heuristic believes. On that same shape it
   * matched every unpriced holding with no false positives, and
   * USDT falls out on its own because it has prices. It also self-heals —
   * the day a provider finally quotes the token, the backfill clears the
   * cooldown and writes a price row, and the token re-enters the
   * denominator with no intervention.
   */
  async findNeverPricedInCooldownTokenIds(
    tokenIds: readonly string[],
    at: Date,
    transaction?: DatabaseTransaction
  ): Promise<Set<string>> {
    if (tokenIds.length === 0) return new Set();
    const database = this.getDb(transaction);
    const rows = await database
      .select({ id: schema.tokens.id })
      .from(schema.tokens)
      .where(
        and(
          inArray(schema.tokens.id, [...tokenIds]),
          isNotNull(schema.tokens.unpriceableUntil),
          gt(schema.tokens.unpriceableUntil, at),
          sql`NOT EXISTS (
            SELECT 1 FROM ${schema.tokenPrices}
            WHERE ${schema.tokenPrices.tokenId} = ${schema.tokens.id}
          )`
        )
      );
    return new Set(rows.map((r) => r.id));
  }

  // Apply the result of a backfill pass: tokens whose entire requested
  // range came back empty get an `unpriceable_until` cooldown; tokens
  // that returned at least one quote have any prior cooldown cleared.
  // Both lists also bump `last_pricing_attempt_at`.
  async applyPricingResults(
    opts: {
      markUnpriceable: string[];
      clearUnpriceable: string[];
      cooldownMs: number;
      now?: Date;
    },
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const database = this.getDb(transaction);
    const now = opts.now ?? new Date();
    const cooldownUntil = new Date(now.getTime() + opts.cooldownMs);
    if (opts.markUnpriceable.length > 0) {
      await database
        .update(schema.tokens)
        .set({ unpriceableUntil: cooldownUntil, lastPricingAttemptAt: now })
        .where(inArray(schema.tokens.id, opts.markUnpriceable));
    }
    if (opts.clearUnpriceable.length > 0) {
      await database
        .update(schema.tokens)
        .set({ unpriceableUntil: null, lastPricingAttemptAt: now })
        .where(inArray(schema.tokens.id, opts.clearUnpriceable));
    }
  }
}
