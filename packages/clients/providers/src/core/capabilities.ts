/**
 * Capability interfaces — the contract every provider implements.
 *
 * A single provider class can implement any subset. The
 * `ProviderRegistry` discovers which capabilities a provider satisfies
 * via duck-typed `is*Provider` guards (presence of the key methods),
 * not via interface declaration. This keeps provider classes free to
 * mix and match without ballooning the inheritance graph.
 *
 * The capabilities split into TWO credential regimes:
 *
 *   POOL-CREDENTIALED (ctx.credentialsRef OPTIONAL):
 *     - CurrentPriceProvider, HistoricalPriceProvider — public price
 *       reads, can borrow any user's credential to satisfy.
 *     - TokenIdentityProvider — public symbol/contract lookups, same.
 *     - AIInferenceProvider — system-credentialed only (no user
 *       creds at all), but treated as "ambient" auth.
 *
 *   SELF-CREDENTIALED (ctx.credentialsRef REQUIRED at the type level):
 *     - BalanceProvider, TransactionsProvider — owner-private data.
 *     - CredentialValidator — by definition tests one user's creds.
 *
 * The `WithUserCreds<T>` brand on self-credentialed methods means
 * passing a context without `credentialsRef` is a type error — the
 * compiler refuses to route a pool credential into a balance fetch.
 */

import type { NewToken, Token, TokenMetadata } from '@scani/db/schema';
import type { IntegrationManifest } from './integration-manifest';
import type {
  DecryptedCredentials,
  DiscoveredAccount,
  ExitedPosition,
  HoldingSnapshot,
  PositionProbe,
  PriceQuote,
  ProviderContext,
  TransactionEvent,
  TransactionFetchContext,
  WithUserCreds,
} from './types';

export type Capability =
  | 'current-price'
  | 'historical-price'
  | 'current-balances'
  | 'transactions'
  | 'token-identity'
  | 'security-listing'
  | 'credential-validator'
  | 'account-discoverer'
  | 'address-validator'
  | 'ai-inference';

/**
 * Marker that every provider class exposes. Lets the registry log
 * what got registered and lets the type-check at runtime cross-
 * reference declared capabilities against actual method presence.
 */
export interface ProviderBase {
  readonly providerKey: string;
  readonly capabilities: readonly Capability[];
  /**
   * Self-describing metadata for the integrations UI. Set on
   * credentialed providers (CEX, brokers, neobanks); omitted on
   * Scani-owned (CoinGecko, OpenAI, …) and on wallet-explorer
   * providers (Etherscan, Bitcoin, …) since those have a different UX.
   */
  readonly manifest?: IntegrationManifest;
}

// ============================================================================
// Pool-credentialed capabilities (ctx.credentialsRef optional)
// ============================================================================

export interface CurrentPriceProvider extends ProviderBase {
  /** Synchronous declarative gate — registry filters providers per
      lookup so a Kraken provider isn't asked about LSE-listed
      equities. */
  canPrice(t: Token): boolean;
  fetchCurrentPrice(t: Token, ctx: ProviderContext): Promise<PriceQuote | null>;
  /** Optional batch hint. CoinGecko's `/simple/price?ids=...` accepts
      hundreds of tokens per call; the orchestrator detects this method
      and prefers it for bulk current-price snapshots. */
  fetchCurrentPrices?(tokens: Token[], ctx: ProviderContext): Promise<Map<string, PriceQuote>>;
}

export interface HistoricalPriceProvider extends CurrentPriceProvider {
  fetchHistoricalPrice(t: Token, at: Date, ctx: ProviderContext): Promise<PriceQuote | null>;
  /** Optional bulk-range fetch. Kraken/Binance OHLC endpoints return
      720 daily bars per call; pricing-providers backfill cron uses
      this when present to collapse N day-by-day calls into one. */
  fetchHistoricalRange?(
    t: Token,
    from: Date,
    to: Date,
    ctx: ProviderContext
  ): Promise<PriceQuote[]>;
}

export interface TokenSearchResult {
  /** Display symbol (uppercased), e.g. `AAPL`, `BTC`, `XEQT.TO`. */
  symbol: string;
  /** Human-readable name from the upstream search index. */
  name: string;
  /** Upstream-tagged token type, e.g. `Equity`, `ETF`, `Crypto`. The
      api maps this to its own enum at consumption time. */
  type: string;
  /** ISO currency code the upstream prices the token in (`USD`, `GBP`, …). */
  currency?: string;
  /** Listing exchange code when known (`NASDAQ`, `LSE`, `TSE`, …). */
  exchange?: string;
  /** Which provider produced this result. Lets callers prioritise / dedupe. */
  provider: string;
  /** Free-form upstream metadata stored on the token record at create-time
      so subsequent pricing/identity calls don't have to re-resolve. */
  providerMetadata?: Record<string, unknown>;
}

export interface TokenIdentityProvider extends ProviderBase {
  /**
   * Probe a partial token (in-memory, not yet persisted) → return the
   * subset of `TokenMetadata` this provider can fill in. Returns null
   * when the provider has no opinion. Idempotent: skips if
   * `partial.providerMetadata` already has this provider's namespace
   * key, unless `force` is true (debug-only).
   *
   * Returning only the metadata delta — not a full Token — is
   * deliberate. The caller (`TokenService.findOrCreateByIdentity`)
   * fans out to every registered identity provider in parallel and
   * merges the deltas under their respective namespace keys, so each
   * provider only owns its own metadata namespace and doesn't have to
   * synthesize columns it doesn't know about (symbol, typeId,
   * marketSegment).
   */
  enrichTokenIdentity(
    partial: Partial<NewToken>,
    opts?: { force?: boolean }
  ): Promise<Partial<TokenMetadata> | null>;
  /** Optional: list every token this provider knows about. Drives
      the nightly token-discovery cron when a new provider is added —
      lets us proactively fill in metadata for things we'd otherwise
      only encounter when a user holds them. */
  listSupportedTokens?(): Promise<Partial<NewToken>[]>;
  /** Optional: free-text search against the provider's symbol index.
      Used by the api `tokens.search` flow (manual holding creation,
      token autocomplete) so the api app doesn't hold direct API keys.
      Provider-side rate limiter + timeout decisions stay encapsulated;
      callers swallow per-provider failures via `Promise.allSettled`. */
  searchTokens?(query: string, limit?: number): Promise<TokenSearchResult[]>;
}

export interface SecurityListing {
  /** The symbol its quotes are asked for under; null when no listing is clear. */
  symbol: string | null;
}

export interface SecurityListingProvider extends ProviderBase {
  /**
   * The listing of each ISIN. One that could not be looked up is absent, which
   * is no verdict. `known` holds the symbols of earlier verdicts, by ISIN.
   */
  findListings(
    isins: readonly string[],
    known?: ReadonlyMap<string, string>
  ): Promise<Map<string, SecurityListing>>;
}

/**
 * Token-usage telemetry surfaced by AI providers per call. The
 * data-provider's usage middleware reads this off `AIResult.usage` and
 * writes it onto the per-request `cloud_usage_events` row so Tier 2/3
 * billing reflects actual upstream token spend instead of being silently
 * zero. `upstreamCostUsd` is computed by the provider when it knows the
 * model's pricing table; left undefined otherwise (the dashboard can
 * apply a fallback rate).
 */
export interface AIUsage {
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  upstreamCostUsd?: number;
}

export interface AIResult<T> {
  data: T;
  usage?: AIUsage;
}

export type AIAvailabilityState = 'missing' | 'unverified' | 'ready' | 'rejected' | 'transient';

export interface AIAvailability {
  state: AIAvailabilityState;
  image: boolean;
  pdf: boolean;
  text: boolean;
  completion: boolean;
}

export async function aiAvailability(provider: AIInferenceProvider): Promise<AIAvailability> {
  if (provider.getAvailability) {
    try {
      return await provider.getAvailability();
    } catch {
      return { state: 'transient', image: false, pdf: false, text: false, completion: false };
    }
  }
  return {
    state: 'unverified',
    image: true,
    pdf: provider.supportsPdfFileInput === true,
    text: Boolean(provider.parseDocumentText),
    completion: Boolean(provider.completeText),
  };
}

export async function combinedAIAvailability(
  providers: readonly AIInferenceProvider[]
): Promise<AIAvailability> {
  const states = await Promise.all(providers.map(aiAvailability));
  const state =
    (['ready', 'unverified', 'transient', 'rejected', 'missing'] as const).find((value) =>
      states.some((status) => status.state === value)
    ) ?? 'missing';
  return {
    state,
    image: states.some((s) => s.image),
    pdf: states.some((s) => s.pdf),
    text: states.some((s) => s.text),
    completion: states.some((s) => s.completion),
  };
}

export interface AIInferenceProvider extends ProviderBase {
  getAvailability?(): Promise<AIAvailability>;
  /**
   * Whether `parseScreenshot` accepts `application/pdf`. Declared rather
   * than discovered so a caller can route around a provider that can't
   * read a PDF instead of paying for a request the endpoint refuses.
   * (The data-provider's `ai.status` route relayed this to cloud-mode
   * clients until both were deleted in SC-587.)
   *
   * Absent means "no": a provider that supports PDFs has to say so.
   * A proxy that can only learn the answer over the wire (see
   * `CloudAIProvider`) leaves this undefined and enforces the check when
   * the call is made.
   */
  readonly supportsPdfFileInput?: boolean;
  /**
   * Vision: extract structured data from a screenshot or a whole PDF.
   *
   * `systemPrompt` REPLACES the provider's default extraction schema, same
   * contract as `parseDocumentText` below.
   *
   * A provider that cannot read `mimeType` — `application/pdf` is the one
   * that matters, since not every vision endpoint accepts a PDF part —
   * MUST throw rather than send it upstream anyway, so the AIRouter can
   * fall through to a provider that can.
   */
  parseScreenshot(
    input: {
      imageBase64: string;
      mimeType: string;
      hint?: string;
      systemPrompt?: string;
    },
    signal?: AbortSignal
  ): Promise<AIResult<unknown>>;
  /** Text: parse a CSV header / OFX free-text field for column
      detection. */
  /**
   * `systemPrompt` REPLACES the provider's default extraction schema.
   * Without it the caller's prompt is only a hint underneath a system
   * prompt that hardcodes the holdings shape — which is why invoice
   * extraction silently returned `{holdings: []}` for every invoice:
   * valid JSON, billed, and of entirely the wrong schema.
   */
  parseDocumentText?(
    text: string,
    hint?: string,
    systemPrompt?: string,
    signal?: AbortSignal
  ): Promise<AIResult<unknown>>;
  /** Generic completion. Used by smaller helpers (token-name
      cleanup, etc.). */
  completeText?(
    prompt: string,
    opts?: { temperature?: number; maxTokens?: number },
    signal?: AbortSignal
  ): Promise<AIResult<string>>;
}

// ============================================================================
// Self-credentialed capabilities (ctx.credentialsRef REQUIRED)
// ============================================================================

export interface BalanceProvider extends ProviderBase {
  canFetchBalances(institutionCode: string): boolean;
  fetchBalances(
    ctx: WithUserCreds<ProviderContext> & { institutionCode: string }
  ): Promise<HoldingSnapshot[]>;

  /**
   * How many consecutive statements a held FIAT holding must be missing from
   * before the sync reads the absence as a zero (SC-1451). Unset means an
   * absence from a non-empty snapshot zeroes at once, which is right for a
   * venue that lists every balance it holds. Set it for a reporting interface
   * that can leave a held currency out of one report.
   */
  readonly absentFiatConfirmations?: number;

  /**
   * How long the hourly sync waits for one `fetchBalances`, in milliseconds.
   * Unset means its default of 30 seconds, which suits an API that answers at
   * once. Set it for a source that builds a report before it can answer. The
   * sync may allow less when earlier accounts in the same run were slow.
   */
  readonly balanceFetchTimeoutMs?: number;

  /**
   * The current balance of assets the caller ALREADY KNOWS ABOUT, asked one by
   * one (SC-852).
   *
   * `fetchBalances` answers *what is here now* by discovery, and discovery is
   * where the ambiguity comes from: Etherscan's reads one 10k-row `tokentx`
   * page and drops every zero, so a token that left the wallet months ago and
   * a token a 429 swallowed are indistinguishable — both simply absent. The
   * refresh path then tells the user their token "wasn't returned by the
   * provider, try again in a minute", advice that can never work for the
   * first cause because the balance will never be non-zero again.
   *
   * This asks a DIRECT QUESTION instead, which is the same distinction
   * `fetchExitedPositions` rests on: the answer is measured, not inferred from
   * an absence.
   *
   * THE CALLER SUPPLIES THE POPULATION, and that is what keeps it affordable.
   * `fetchExitedPositions` walks the whole history to find its candidates;
   * this one is handed 0-2 externalIds that are already stuck and costs one
   * upstream call each. `OutflowRateLimiterRegistry` keys one window shared by
   * every machine, so an implementation must not widen the set it was given.
   *
   * OPTIONAL. An absent implementation is today's behaviour — the caller keeps
   * treating an absence as unresolved — and that is an answer rather than a
   * stub to fill in. Implement it only where the underlying API can be asked
   * about a specific asset; a provider that would have to re-derive the
   * population from a listing has nothing to add here.
   */
  probePositions?(
    ctx: WithUserCreds<ProviderContext> & { institutionCode: string },
    externalIds: readonly string[]
  ): Promise<PositionProbe[]>;
}

export interface TransactionsProvider extends ProviderBase {
  canFetchTransactions(institutionCode: string): boolean;
  fetchTransactions(ctx: TransactionFetchContext): Promise<TransactionEvent[]>;

  /**
   * Positions this account TRADED and no longer holds — the other half of
   * `fetchBalances`, which answers only *what is here now* (SC-398).
   *
   * The wallet review builds its offer list from current balances alone, so a
   * token bought and fully exited before the first import is offered to
   * nobody, gets no holding, and then has BOTH its legs dropped by the
   * transaction import's find-only resolution (`FeedIngestService`, for a
   * wallet's batch). The whole life of the position is invisible, with no row
   * anywhere to notice it. This is what makes those positions reviewable.
   *
   * TWO CLAIMS, and an implementation owes BOTH:
   *
   *  - **Traded**, not received. The account holder's own authorisation has to
   *    be in the data, structurally rather than by heuristic — on EVM that is
   *    the `txlist` signature, which the address-poisoning contracts find-only
   *    exists to keep out cannot forge, and which no name filter can see
   *    (`evm-traded-tokens.ts`).
   *  - **No longer held**, MEASURED. The caller anchors a holding at zero on
   *    this answer, and `holdings.balance` is an anchor rather than a sum, so a
   *    position wrongly reported here puts a wrong number on somebody's screen.
   *    Subtracting `fetchBalances`' output is NOT sufficient: the two calls can
   *    see different populations (Etherscan's balance discovery reads one
   *    10k-row page and applies a name filter). Read the balance.
   *
   * OPTIONAL, and the absence is an answer rather than a stub to fill in. A
   * chain with no authorisation signal must not guess; a caller meeting an
   * absent implementation keeps today's behaviour, current balances only.
   */
  fetchExitedPositions?(ctx: TransactionFetchContext): Promise<ExitedPosition[]>;

  /**
   * How far back this provider can actually see, when the caller asks for
   * everything. Absent means "as far as the account goes" — the assumption
   * every provider was silently treated as satisfying.
   *
   * It is not decoration. `TransactionRouter` derived
   * `hasCompleteTxHistory` from `!request.since` alone, so a full-history
   * run through a provider that quietly substitutes its own look-back wrote
   * `holding_coverage.has_complete_tx_history = true` over a ledger holding
   * 30 days of it — Bybit and Bitget do exactly that, and OKX's live bills
   * feed reaches 7 days with the 3-month archive only consulted when the
   * caller named a `since`. SC-149 made that flag load-bearing for cost
   * basis, which turns a wrong `true` into a wrong number on a screen
   * rather than a stale field nobody reads (SC-166).
   *
   * Declare it whenever a `since`-less `fetchTransactions` bounds its own
   * range, and set it to how far back *that* call reaches — not to the
   * furthest the provider could go if asked. OKX's archive covers three
   * months, but only when a `since` names a date older than the live feed,
   * so its horizon is the 7 days a `since`-less run actually sees.
   */
  readonly transactionHistoryHorizonMs?: number;
}

export interface CredentialValidator extends ProviderBase {
  /**
   * Validate a fresh credential at integration setup time. Receives the
   * plaintext directly because the validation flow happens before the
   * credential is persisted, so there's nothing to resolve.
   *
   * **`valid: false` is a VERDICT about the credential, not a report that the
   * check failed (SC-445).** Return it only when the service recognised the
   * request and refused it — an `auth-failed` `ProviderError`, a success
   * envelope carrying a rejection code — or when this provider can see the
   * credential is unusable without asking (a missing field, the wrong
   * `institutionCode`).
   *
   * Anything else — a 5xx, a timeout, a rate limit, a report the venue has
   * not finished generating — must THROW, ideally a `ProviderError` whose
   * `kind` says which. The caller renders `valid: false` as "these details
   * were rejected", so answering it for a transient condition sends someone
   * to regenerate a credential that was never wrong. `credentialRejection`
   * in `core/errors.ts` is the one-line catch that gets this right.
   *
   * `credentials`, when returned, is stored IN PLACE of what was submitted: a
   * provider whose check registers the credential with the venue (bunq's
   * installation and key pair) hands back what every later sync needs.
   */
  validateCredentials(
    creds: DecryptedCredentials,
    institutionCode: string
  ): Promise<{ valid: boolean; message?: string; credentials?: DecryptedCredentials }>;
}

/**
 * Address-shape validation + on-chain activity probing + name resolution
 * for institutions whose "credential" is just a public address (chains).
 *
 * Pool-credentialed: every method here works against public endpoints.
 * No `WithUserCreds` brand — the `WalletDiscoveryService` calls these
 * before the user has any credential at all (the address probe drives
 * the integration-picker UI).
 */
export interface AddressValidatorProvider extends ProviderBase {
  /** Per-institution gate. */
  canValidate(institutionCode: string): boolean;
  /** Cheap syntactic check (regex / checksum). No network. */
  isValidAddress(address: string, institutionCode: string): boolean;
  /**
   * Lightweight existence probe — one tx call, short page. Used by
   * `detectWalletChains` to decide which chains an address actually
   * lives on.
   *
   * `false` means the chain answered and reported nothing. A probe that
   * could not be completed — network error, HTTP 429, an upstream
   * error body — MUST throw. Returning `false` there makes an upstream
   * throttle and a wallet with no history the same value, and the caller
   * has no way to tell them apart afterwards: that is what made a live
   * blockchain.info 429 read as `chains: [], errors: []` with nothing
   * logged (SC-490).
   */
  hasActivity(address: string, institutionCode: string, ctx: ProviderContext): Promise<boolean>;
  /** ENS / NS / domain resolution. Optional — only Etherscan implements. */
  resolveAddressName?(name: string, ctx: ProviderContext): Promise<string | null>;
}

/**
 * Multi-account discovery for venues that expose more than one account
 * per credential (IBKR Flex Query, Wise multi-currency, Binance
 * spot/margin/futures, Coinbase portfolios).
 *
 * Self-credentialed: discovering accounts always requires the user's
 * own credentials.
 */
export interface AccountDiscoveryProvider extends ProviderBase {
  canDiscoverAccounts(institutionCode: string): boolean;
  fetchAccounts(
    ctx: WithUserCreds<ProviderContext> & { institutionCode: string }
  ): Promise<DiscoveredAccount[]>;
}

// ============================================================================
// Type guards — used by ProviderRegistry.register() to duck-type
// ============================================================================

export function isCurrentPriceProvider(p: unknown): p is CurrentPriceProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as CurrentPriceProvider).canPrice === 'function' &&
    typeof (p as CurrentPriceProvider).fetchCurrentPrice === 'function'
  );
}

export function isHistoricalPriceProvider(p: unknown): p is HistoricalPriceProvider {
  return (
    isCurrentPriceProvider(p) &&
    typeof (p as HistoricalPriceProvider).fetchHistoricalPrice === 'function'
  );
}

export function isBalanceProvider(p: unknown): p is BalanceProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as BalanceProvider).canFetchBalances === 'function' &&
    typeof (p as BalanceProvider).fetchBalances === 'function'
  );
}

export function isTransactionsProvider(p: unknown): p is TransactionsProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as TransactionsProvider).canFetchTransactions === 'function' &&
    typeof (p as TransactionsProvider).fetchTransactions === 'function'
  );
}

export function isTokenIdentityProvider(p: unknown): p is TokenIdentityProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as TokenIdentityProvider).enrichTokenIdentity === 'function'
  );
}

export function isSecurityListingProvider(p: unknown): p is SecurityListingProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as SecurityListingProvider).findListings === 'function'
  );
}

export function isCredentialValidator(p: unknown): p is CredentialValidator {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as CredentialValidator).validateCredentials === 'function'
  );
}

export function isAIInferenceProvider(p: unknown): p is AIInferenceProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as AIInferenceProvider).parseScreenshot === 'function'
  );
}

export function isAddressValidatorProvider(p: unknown): p is AddressValidatorProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as AddressValidatorProvider).canValidate === 'function' &&
    typeof (p as AddressValidatorProvider).isValidAddress === 'function' &&
    typeof (p as AddressValidatorProvider).hasActivity === 'function'
  );
}

export function isAccountDiscoveryProvider(p: unknown): p is AccountDiscoveryProvider {
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof (p as AccountDiscoveryProvider).canDiscoverAccounts === 'function' &&
    typeof (p as AccountDiscoveryProvider).fetchAccounts === 'function'
  );
}
