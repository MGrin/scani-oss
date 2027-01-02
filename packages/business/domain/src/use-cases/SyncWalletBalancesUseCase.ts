/**
 * SyncWalletBalancesUseCase
 *
 * Synchronizes wallet balances from blockchain for all accounts imported via blockchain services.
 * This use case is designed to be called by scheduled cron jobs.
 *
 * Responsibilities:
 * - Find all accounts with wallet addresses (blockchain imports)
 * - Fetch current balances from blockchain for each wallet
 * - Update existing holdings with new balances (preserving hidden state)
 * - Update holdings when balance goes to zero (keeping them for future syncs)
 * - Create new holdings when a wallet receives a token for the first time,
 *   skipping any token the user explicitly rejected (`holding_exclusions`)
 * - Scam-score and warm prices for those newly-created tokens so legit
 *   tokens stay visible and obvious spam stays hidden
 * - Respect rate limits of blockchain APIs
 *
 * Note: Hidden holdings are updated with new balances but remain hidden.
 * This preserves user intent when they explicitly hide a holding.
 */

import { db } from '@scani/db/connection';
import type { Account, Institution, User, UserWallet } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import { BACKGROUND_TRANSACTION_TIMEOUT_MS, withTransaction } from '@scani/db/transaction';
import { createComponentLogger } from '@scani/logging';
import type { BalanceProvider } from '@scani/providers/core/capabilities';
import { ProviderRegistry } from '@scani/providers/core/registry';
import type { HoldingSnapshot, ProviderContext } from '@scani/providers/core/types';
import { integrationCircuitBreaker, withRetry } from '@scani/rate-limiter';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { Container, Service } from 'typedi';
import { ChangedHoldingUsers } from '../lib/changed-holding-users';
import { TokenTypeRepository } from '../repositories/EnumRepositories';
import { HoldingExclusionRepository } from '../repositories/HoldingExclusionRepository';
import { HoldingRepository } from '../repositories/HoldingRepository';
import { TokenRepository } from '../repositories/TokenRepository';
import {
  AccountService,
  ExitedPositionProbe,
  type ExitedPositionProbeResult,
  type HoldingProbeCandidate,
  HoldingsSyncHelper,
  PriceWarmupService,
  SCAM_SCORE_VERSION,
  ScamTokenDetectionService,
  UserWalletService,
  WALLET_BALANCE_SYNC_SOURCE,
  WalletDiscoveryService,
} from '../services';
import { accountChainId, walletInputSource } from '../services/foundation/plan-feed-inputs';
import {
  AccountLedgerSync,
  followedWrite,
  type LedgerRead,
  type LedgerWrite,
} from '../services/transactions/AccountLedgerSync';
import { ledgerSourceOf } from '../services/transactions/transaction-source';
import { IdleUserSyncPolicy } from '../services/users/IdleUserSyncPolicy';

const logger = createComponentLogger('use-case:sync-wallet-balances');

/** Page size for user iteration. Keeps peak memory bounded regardless of scale. */
const USER_PAGE_SIZE = 100;

export interface SyncWalletBalancesResult {
  /** Total number of wallet accounts found */
  accountsFound: number;
  /** Number of accounts successfully synced */
  accountsSynced: number;
  /** Number of accounts that failed to sync */
  accountsFailed: number;
  /** Total holdings updated */
  holdingsUpdated: number;
  /** Total holdings created */
  holdingsCreated: number;
  /** Total holdings removed (balance = 0) */
  holdingsRemoved: number;
  /**
   * Symbols (uppercased) whose holdings this run anchored at zero because the
   * chain was asked directly and answered zero (SC-872). Never populated by an
   * absence, a timeout, or a provider that could not be read — those change
   * nothing, and the split is the whole point (SC-852).
   */
  exitedSymbols: string[];
  /** Users left out of this run for being idle (SC-1602). */
  usersIdleSkipped: number;
  /** Errors encountered during sync */
  errors: Array<{
    accountId: string;
    accountName: string;
    walletAddress: string;
    error: string;
  }>;
  /** Each wallet whose ledger was read with its balance and wrote rows (SC-1665). */
  ledgerWrites: LedgerWrite[];
  /** Duration of the operation in milliseconds */
  durationMs: number;
}

/**
 * Sync Wallet Balances Use Case
 */
@Service()
export class SyncWalletBalancesUseCase {
  private readonly userWalletService = Container.get(UserWalletService);
  private readonly ledgerSync = Container.get(AccountLedgerSync);
  private readonly accountService = Container.get(AccountService);
  private readonly tokenTypeRepository = Container.get(TokenTypeRepository);
  private readonly walletDiscovery = Container.get(WalletDiscoveryService);
  private readonly holdingsSyncHelper = Container.get(HoldingsSyncHelper);
  private readonly holdingExclusionRepository = Container.get(HoldingExclusionRepository);
  private readonly tokenRepository = Container.get(TokenRepository);
  private readonly scamDetectionService = Container.get(ScamTokenDetectionService);
  private readonly priceWarmupService = Container.get(PriceWarmupService);
  private readonly holdingRepository = Container.get(HoldingRepository);
  private readonly exitProbe = Container.get(ExitedPositionProbe);
  private readonly idlePolicy = Container.get(IdleUserSyncPolicy);

  async execute(): Promise<SyncWalletBalancesResult> {
    const startTime = Date.now();
    logger.info('Starting wallet balance sync for all blockchain accounts');

    // Fast-path: if no user has imported a wallet, skip the entire sync so
    // the scheduled job does zero DB + Redis work. Keeps Upstash free-tier
    // command count low while the app has only a handful of users.
    const [walletCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.userWallets);
    if (!walletCountRow || walletCountRow.count === 0) {
      logger.info({}, 'No user wallets found; skipping blockchain sync');
      return {
        accountsFound: 0,
        accountsSynced: 0,
        accountsFailed: 0,
        holdingsUpdated: 0,
        holdingsCreated: 0,
        holdingsRemoved: 0,
        exitedSymbols: [],
        usersIdleSkipped: 0,
        errors: [],
        ledgerWrites: [],
        durationMs: Date.now() - startTime,
      };
    }

    const errors: SyncWalletBalancesResult['errors'] = [];
    let accountsSynced = 0;
    let accountsFailed = 0;
    let holdingsUpdated = 0;
    let holdingsCreated = 0;
    let holdingsRemoved = 0;
    const exitedSymbols: string[] = [];

    try {
      // Get crypto token type
      const cryptoTokenType = await this.tokenTypeRepository.findByCode('crypto');

      if (!cryptoTokenType) {
        throw new Error('Token type "crypto" not found');
      }

      // Sync wallets from user_wallets table
      logger.debug('Syncing wallets from user_wallets table');
      const result = await this.syncUserWallets(cryptoTokenType.code);

      accountsSynced += result.accountsSynced;
      accountsFailed += result.accountsFailed;
      holdingsUpdated += result.holdingsUpdated;
      holdingsCreated += result.holdingsCreated;
      holdingsRemoved += result.holdingsRemoved;
      exitedSymbols.push(...result.exitedSymbols);
      const usersIdleSkipped = result.usersIdleSkipped;
      errors.push(...result.errors);
      const ledgerWrites = result.ledgerWrites;

      const totalAccountsFound = accountsSynced + accountsFailed;
      const durationMs = Date.now() - startTime;

      logger.info(
        {
          accountsFound: totalAccountsFound,
          accountsSynced,
          accountsFailed,
          holdingsUpdated,
          holdingsCreated,
          holdingsRemoved,
          exitedSymbols,
          usersIdleSkipped,
          durationMs,
        },
        'Wallet balance sync completed'
      );

      return {
        accountsFound: totalAccountsFound,
        accountsSynced,
        accountsFailed,
        holdingsUpdated,
        holdingsCreated,
        holdingsRemoved,
        exitedSymbols,
        usersIdleSkipped,
        errors,
        ledgerWrites,
        durationMs,
      };
    } catch (error) {
      const durationMs = Date.now() - startTime;
      logger.error(
        {
          error: error instanceof Error ? error.message : String(error),
          durationMs,
        },
        'Failed to sync wallet balances'
      );

      throw error;
    }
  }

  /**
   * Sync wallets from user_wallets table (new format)
   */
  private async syncUserWallets(cryptoTypeCode: string): Promise<{
    accountsSynced: number;
    accountsFailed: number;
    holdingsUpdated: number;
    holdingsCreated: number;
    holdingsRemoved: number;
    exitedSymbols: string[];
    usersIdleSkipped: number;
    errors: SyncWalletBalancesResult['errors'];
    ledgerWrites: LedgerWrite[];
  }> {
    const errors: SyncWalletBalancesResult['errors'] = [];
    const exitedSymbols: string[] = [];
    let accountsSynced = 0;
    let accountsFailed = 0;
    let holdingsUpdated = 0;
    let holdingsCreated = 0;
    let holdingsRemoved = 0;
    let usersIdleSkipped = 0;
    const idleUsers = await this.idlePolicy.usersToSkip();

    // Captured before any token can be created this run. Used to tell
    // genuinely-new tokens (created during this sync) apart from
    // pre-existing tokens that merely received a new holding — only the
    // former may be scam-scored, never the latter (see scoreAndWarmNewTokens).
    const runStartedAt = new Date();
    // Where the hour's run spends its time, with no address in it (SC-1513).
    const pairTimings: Array<{ chain: string; ms: number; snapshots: number }> = [];

    // STEP 1 & 2 combined: iterate users in pages (keyset pagination on id)
    // and fetch blockchain data incrementally. This keeps peak memory bounded
    // regardless of user count, which matters once the user base grows beyond
    // a few hundred.
    const walletDataToSync: Array<{
      user: User;
      userWallet: UserWallet;
      institutionId: string;
      institution: Institution;
      account: Account;
      snapshots: HoldingSnapshot[];
      /** Positions this run measured at zero, written as absences. */
      exits: HoldingSnapshot[];
      /** When the chain was read, and the instant each exit was measured at. */
      fetchedAt: Date;
      /** Symbols this run measured at zero — counted only once the write commits. */
      exitedSymbols: string[];
      ledgerRead: LedgerRead;
    }> = [];

    // Keyset pagination cursor (id is uuid; lexicographic ordering is fine here).
    let cursor: string | null = null;
    type UserRow = typeof schema.users.$inferSelect;
    let pageUsers: UserRow[] = [];

    do {
      const query = cursor
        ? db
            .select()
            .from(schema.users)
            .where(gt(schema.users.id, cursor))
            .orderBy(asc(schema.users.id))
            .limit(USER_PAGE_SIZE)
        : db.select().from(schema.users).orderBy(asc(schema.users.id)).limit(USER_PAGE_SIZE);

      pageUsers = await query;
      if (pageUsers.length === 0) break;
      cursor = pageUsers[pageUsers.length - 1]?.id ?? null;

      // Each user's wallet sync is independent — process users in bounded
      // concurrency batches instead of strictly one after another.
      const USER_CONCURRENCY = 8;
      const processUser = async (user: UserRow): Promise<void> => {
        if (idleUsers.has(user.id)) {
          usersIdleSkipped++;
          return;
        }
        // Get user's wallets
        const userWallets = await this.userWalletService.getUserWallets(user.id);

        // Tokens this user rejected during a past wallet-import review.
        // Keyed `institutionId:externalId` — see `holding_exclusions`.
        const exclusionKeys = await this.holdingExclusionRepository.findKeysByUser(user.id);

        // Pre-fetch the user's wallet-backed accounts once per user so we can
        // cheaply tell which `user_wallet` rows still have any accounts and
        // skip orphan rows. `AccountService.deleteAccount` hard-deletes the
        // wallet row when its last account is removed, but older rows from
        // before that fix landed may still exist — this is the belt-and-
        // suspenders layer that keeps them out of the sync loop regardless.
        const userAccounts = await db
          .select()
          .from(schema.accounts)
          .where(eq(schema.accounts.userId, user.id));
        const walletIdsWithAccounts = new Set<string>();
        for (const acc of userAccounts) {
          const meta = acc.metadata as Record<string, unknown> | null;
          const wid = meta?.userWalletId as string | undefined;
          if (wid) walletIdsWithAccounts.add(wid);
        }

        for (const userWallet of userWallets) {
          if (!walletIdsWithAccounts.has(userWallet.id)) {
            logger.debug(
              { userWalletId: userWallet.id },
              'Skipping orphan user_wallet with no associated accounts'
            );
            continue;
          }

          const institutionIds = (userWallet.institutionIds as string[]) || [];

          // NOTE: periodic chain re-detection was removed intentionally.
          //
          // The previous implementation ran `detectWalletChains` every 24
          // hours and merged any newly-detected chains into the wallet's
          // `institutionIds`. That created a bug where any chain the user
          // had explicitly deleted (via account deletion) would silently
          // come back after 24 hours, because re-detect would find it
          // and re-add it to the wallet, and the inner-loop auto-create
          // block would then resurrect the account.
          //
          // There's no way to distinguish "user removed this chain on
          // purpose" from "user has never seen this chain" without an
          // exclusion history, which would need a schema change. Until
          // we add that history, chain discovery is strictly an import-
          // time operation: the user re-imports the same wallet address
          // (idempotent via `findByUserAndAddress`) and the import flow
          // detects and merges any new chains into the existing wallet
          // row. See `ImportWalletAddressUseCase.upsertUserWallet`, reached
          // from `prepareReview`.

          // Process each institution for this wallet
          for (const institutionId of institutionIds) {
            try {
              // Resolve the DB institutionId to the static institutionCode
              // the @scani/providers registry dispatches by ('ethereum',
              // 'bitcoin', etc.).
              const institutionCode =
                await this.walletDiscovery.resolveInstitutionCode(institutionId);
              const provider = institutionCode
                ? Container.get(ProviderRegistry).getBalanceFetcher(institutionCode)
                : null;

              if (!institutionCode || !provider) {
                logger.warn(
                  { institutionId, institutionCode, walletAddress: userWallet.walletAddress },
                  'No registered balance provider for this institution'
                );
                continue;
              }

              // Get institution
              const [institution] = await db
                .select()
                .from(schema.institutions)
                .where(eq(schema.institutions.id, institutionId))
                .limit(1);

              if (!institution) {
                continue;
              }

              // Find the account for this wallet and institution
              const accounts = await db
                .select()
                .from(schema.accounts)
                .where(
                  and(
                    eq(schema.accounts.userId, user.id),
                    eq(schema.accounts.institutionId, institutionId)
                  )
                );

              // Find the account that actually backs this (wallet, institution)
              // pair. If none exists, the user explicitly deleted it — DO NOT
              // resurrect it. The previous code auto-created a fresh account
              // here, which silently undid user deletions every time the sync
              // ran. If the user wants this chain back, they can re-import
              // the wallet address (the import flow merges new chains into
              // the existing wallet row idempotently).
              const syncAccount = accounts.find((acc) => {
                const metadata = acc.metadata as Record<string, unknown>;
                return metadata?.userWalletId === userWallet.id;
              });

              if (!syncAccount) {
                logger.debug(
                  {
                    userWalletId: userWallet.id,
                    institutionId,
                    walletAddress: userWallet.walletAddress.substring(0, 10),
                  },
                  'No account for this wallet+institution — skipping (user likely deleted it)'
                );
                continue;
              }

              logger.debug(
                {
                  accountId: syncAccount.id,
                  walletAddress: userWallet.walletAddress,
                  institutionId,
                },
                'Fetching wallet holdings from blockchain'
              );

              // Circuit breaker: if this integration has been failing repeatedly,
              // bail out immediately instead of stacking up retries + backoffs.
              // Prevents one bad provider (e.g. a rate-limited exchange) from
              // blowing up the whole cron run's wall-clock time.
              if (!integrationCircuitBreaker.isAvailable(institutionId)) {
                logger.warn(
                  { institutionId, accountId: syncAccount.id },
                  'Integration circuit open — skipping wallet fetch'
                );
                accountsFailed++;
                continue;
              }

              // EXTERNAL API CALL - Fetch holdings from blockchain (no DB connection held).
              // Retries transient failures (network, 5xx, 429) with backoff.
              const ctx = makeProviderCtx({
                institutionCode,
                userId: user.id,
                institutionId,
                walletAddress: userWallet.walletAddress,
              });
              const pairStartedAt = Date.now();
              let snapshots: HoldingSnapshot[];
              try {
                snapshots = await withRetry(() => provider.fetchBalances(ctx), {
                  onRetry: (attempt, err) => {
                    logger.warn(
                      {
                        attempt,
                        accountId: syncAccount.id,
                        walletAddress: userWallet.walletAddress,
                        error: err instanceof Error ? err.message : String(err),
                      },
                      'Retrying wallet fetch after transient failure'
                    );
                  },
                });
                integrationCircuitBreaker.recordSuccess(institutionId);
              } catch (fetchErr) {
                integrationCircuitBreaker.recordFailure(institutionId);
                throw fetchErr;
              }

              // Drop snapshots for tokens the user rejected at import
              // review — auto-discovery must not resurrect them.
              const keptSnapshots = snapshots.filter(
                (s) => !exclusionKeys.has(`${institutionId}:${s.externalId}`)
              );

              // A position that LEFT the wallet and one discovery failed to
              // reach are the same absence from `snapshots`, and `preserve`
              // keeps the old number for both — which is why a holding the
              // chain reports as `0x0` can sit on a dashboard for months. The
              // manual refresh has asked the chain directly since SC-852;
              // nobody presses that button on a wallet they have stopped
              // looking at, so the correction had to reach the cron (SC-872).
              const fetchedAt = new Date();
              const probed = await this.probeExitsForAccount({
                provider,
                ctx,
                snapshots: keptSnapshots,
                capturedAt: fetchedAt,
                loadCandidates: () =>
                  this.holdingRepository.findByUserWithFullDetails(
                    user.id,
                    syncAccount.id,
                    undefined,
                    true,
                    true
                  ),
              });

              // Balance first, then the ledger (SC-1665, Q-1).
              const ledgerRead = await this.ledgerSync.read({
                userId: user.id,
                accountId: syncAccount.id,
                source: ledgerSourceOf(institution.name, syncAccount.metadata),
              });
              walletDataToSync.push({
                user,
                userWallet,
                institutionId,
                institution,
                account: syncAccount,
                snapshots: keptSnapshots,
                exits: probed.snapshots,
                fetchedAt,
                exitedSymbols: probed.exitedSymbols,
                ledgerRead,
              });
              pairTimings.push({
                chain: institutionCode,
                ms: Date.now() - pairStartedAt,
                snapshots: keptSnapshots.length + probed.snapshots.length,
              });
            } catch (error) {
              accountsFailed++;
              const errorMessage = error instanceof Error ? error.message : String(error);
              errors.push({
                accountId: 'unknown',
                accountName: `${userWallet.walletAddress.substring(0, 10)}...`,
                walletAddress: userWallet.walletAddress,
                error: errorMessage,
              });
              logger.error(
                {
                  userWalletId: userWallet.id,
                  institutionId,
                  error: errorMessage,
                },
                'Failed to fetch wallet data'
              );
            }
          }
        }
      };

      for (let i = 0; i < pageUsers.length; i += USER_CONCURRENCY) {
        await Promise.all(pageUsers.slice(i, i + USER_CONCURRENCY).map(processUser));
      }
    } while (pageUsers.length === USER_PAGE_SIZE);

    // STEP 3: each wallet account in its own transaction (A2 Task 16), so one
    // that fails costs itself; in one transaction for all of them, a SQL error
    // aborted every account after it (25P02).
    const createdTokenIdsByUser = new Map<string, Set<string>>();
    const fetchPhaseMs = Date.now() - runStartedAt.getTime();
    const writeStartedAt = Date.now();
    const changedUsers = new ChangedHoldingUsers();
    const ledgerWrites: LedgerWrite[] = [];
    for (const walletData of walletDataToSync) {
      try {
        const { user, account, snapshots, ledgerRead } = walletData;
        const metadata = account.metadata as Record<string, unknown>;
        const { result, ingested } = await withTransaction(
          async (tx) => ({
            ingested:
              ledgerRead.kind === 'read'
                ? await this.ledgerSync.write(ledgerRead.fetched, tx)
                : null,
            result: await this.holdingsSyncHelper.processSnapshotsForAccount({
              userId: user.id,
              accountId: account.id,
              inputSource: walletInputSource(accountChainId(metadata)),
              snapshots,
              exits: walletData.exits,
              fetchedAt: walletData.fetchedAt,
              typeCodes: new Set([cryptoTypeCode]),
              holdingMatch: 'external-id-then-token-id',
              staleStrategy: 'preserve',
              sourceTag: WALLET_BALANCE_SYNC_SOURCE,
              respectHiddenForCounts: true,
              unchangedCheckpoint: 'skip-observation',
              // Auto-discover newly-received tokens. Snapshots for tokens
              // the user rejected at import review were already filtered
              // out above against `holding_exclusions`.
              updateOnly: false,
              // Nobody is asked about anything this cron creates — that is
              // the point of the line above, and the whole of what
              // `auto_discovered` claims (SC-277).
              arrival: 'auto_discovered',
              tx,
            }),
          }),
          {
            name: 'sync-wallet-balances',
            timeout: BACKGROUND_TRANSACTION_TIMEOUT_MS,
          }
        );
        const ledger =
          ledgerRead.kind === 'read' && ingested
            ? await this.ledgerSync.finish(ledgerRead.fetched, ingested)
            : null;
        const write = followedWrite(ledger, {
          source: WALLET_BALANCE_SYNC_SOURCE,
          historyMovedFrom: result.historyMovedFrom?.toISOString() ?? null,
        });
        if (write) ledgerWrites.push({ userId: user.id, accountId: account.id, result: write });
        holdingsUpdated += result.updated;
        holdingsCreated += result.created;
        holdingsRemoved += result.removed;
        changedUsers.record(user.id, result);
        // Claimed after the write, not after the probe: a row whose
        // persistence threw below still holds the old number.
        exitedSymbols.push(...walletData.exitedSymbols);

        if (result.createdTokenIds.length > 0) {
          const set = createdTokenIdsByUser.get(user.id) ?? new Set<string>();
          for (const id of result.createdTokenIds) set.add(id);
          createdTokenIdsByUser.set(user.id, set);
        }

        // The last sync time, once the balances have committed and outside
        // their transaction, so the account row is never locked after the
        // input an import locks after it (R68).
        await this.accountService.updateAccountMetadata(account.id, {
          ...metadata,
          lastSync: new Date().toISOString(),
        });

        accountsSynced++;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(
          {
            accountId: walletData.account.id,
            walletAddress: walletData.userWallet.walletAddress,
            error: errorMessage,
          },
          'Failed to process wallet in transaction'
        );
      }
    }

    // STEP 4: Scam-score + warm prices for tokens auto-discovered this run.
    // Runs after every account's transaction commits (warm-up does its own network I/O
    // under a time budget). Non-fatal — the hourly pricing cron backfills.
    const writePhaseMs = Date.now() - writeStartedAt;
    const warmStartedAt = Date.now();
    await this.scoreAndWarmNewTokens(createdTokenIdsByUser, runStartedAt);
    // After the warm-up, so an open app refetches balances that already have a price.
    changedUsers.announce('wallet_balance_sync');
    logger.info(
      {
        fetchPhaseMs,
        writePhaseMs,
        warmPhaseMs: Date.now() - warmStartedAt,
        pairs: pairTimings.sort((a, b) => b.ms - a.ms),
      },
      'Wallet balance sync timing'
    );

    return {
      accountsSynced,
      accountsFailed,
      holdingsUpdated,
      holdingsCreated,
      holdingsRemoved,
      exitedSymbols: Array.from(new Set(exitedSymbols)),
      usersIdleSkipped,
      errors,
      ledgerWrites,
    };
  }

  /**
   * The unattended half of SC-852's exit probe, and the guard the cron needs
   * that the manual refresh does not (SC-872).
   *
   * `ExitedPositionProbe` owns the three-state policy and is shared verbatim
   * with `RefreshAccountBalanceUseCase`: `exited` is a measured zero and
   * anchors the holding, `held` and `unreadable` change nothing. That split is
   * load-bearing HERE in a way it is not on the manual path — a person who
   * gets a wrong answer presses Refresh again, and nobody is watching an
   * hourly cron. Collapsing `unreadable` into `exited` would zero every
   * candidate on every wallet on the platform during a single Etherscan
   * outage, and `holdings.balance` is an anchor rather than a sum, so those
   * zeros rewrite the reconstructed history behind them.
   *
   * TWO THINGS ARE REFUSED BEFORE THE CANDIDATES ARE EVEN LOADED, so an
   * account with nothing to resolve costs neither a query nor an upstream
   * call:
   *
   *   - a provider that does not implement the capability — the pre-SC-852
   *     behaviour, and an answer rather than a stub to fill in;
   *   - a fetch that came back EMPTY. That is the outage shape the refresh
   *     path already refuses to zero on, and asking N more questions in the
   *     same breath spends the window `OutflowRateLimiterRegistry` shares
   *     across all four machines to learn the same thing twice. A genuinely
   *     emptied wallet is left to the next run, which is the conservative
   *     direction for a write nobody reviews.
   */
  private async probeExitsForAccount(args: {
    provider: Pick<BalanceProvider, 'probePositions'>;
    ctx: Parameters<NonNullable<BalanceProvider['probePositions']>>[0];
    snapshots: readonly HoldingSnapshot[];
    capturedAt: Date;
    /** Deferred so the two refusals above cost no query. */
    loadCandidates: () => Promise<readonly HoldingProbeCandidate[]>;
  }): Promise<ExitedPositionProbeResult> {
    const empty = { snapshots: [] as HoldingSnapshot[], exitedSymbols: [] as string[] };
    if (!args.provider.probePositions) return empty;
    if (args.snapshots.length === 0) return empty;

    let holdings: readonly HoldingProbeCandidate[];
    try {
      holdings = await args.loadCandidates();
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Could not load probe candidates — every absence stays unresolved'
      );
      return empty;
    }

    return this.exitProbe.probe({
      provider: args.provider,
      ctx: args.ctx,
      holdings,
      snapshots: args.snapshots,
      capturedAt: args.capturedAt,
    });
  }

  /**
   * For tokens that are *genuinely new* (created during this run): assign
   * an initial scam score from name/symbol heuristics (the recurring cron
   * has no human review step), then warm prices so legitimate tokens get
   * re-scored below the scam threshold and stay visible.
   *
   * CRITICAL: `createdTokenIdsByUser` holds the token id of every holding
   * created this run — but the token identity lookup returns the
   * pre-existing token row when a wallet receives an already-known token
   * (e.g. USDC) for the first time. Scoring those would overwrite a
   * shared, global `isScamProbability` — silently un-hiding scam tokens
   * for every user. So we scope every write to tokens whose `createdAt`
   * is at/after this run started. Best-effort — never throws.
   */
  private async scoreAndWarmNewTokens(
    createdTokenIdsByUser: Map<string, Set<string>>,
    runStartedAt: Date
  ): Promise<void> {
    if (createdTokenIdsByUser.size === 0) return;

    const allTokenIds = new Set<string>();
    for (const ids of createdTokenIdsByUser.values()) {
      for (const id of ids) allTokenIds.add(id);
    }

    // Only tokens created during this run — never pre-existing ones.
    const genuinelyNewIds = new Set<string>();
    try {
      const tokens = await this.tokenRepository.findByIds([...allTokenIds]);
      for (const token of tokens) {
        if (token.createdAt < runStartedAt) continue;
        genuinelyNewIds.add(token.id);
        const score = this.scamDetectionService.calculateScamProbability(
          token.symbol,
          token.name,
          token.createdAt
        );
        // The version goes with the score, always — including when the score
        // is unchanged. An unstamped row is stale by definition, so skipping
        // the write here would hand every wallet-created token to the nightly
        // recompute forever (SC-286).
        await this.tokenRepository.applyScamScore(token.id, score, SCAM_SCORE_VERSION);
      }
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to scam-score newly-discovered tokens (non-fatal)'
      );
    }

    if (genuinelyNewIds.size === 0) return;

    for (const [userId, tokenIds] of createdTokenIdsByUser) {
      const newForUser = [...tokenIds].filter((id) => genuinelyNewIds.has(id));
      if (newForUser.length === 0) continue;
      try {
        await this.priceWarmupService.warm({
          userId,
          tokenIds: newForUser,
        });
      } catch (error) {
        logger.warn(
          { userId, error: error instanceof Error ? error.message : String(error) },
          'Failed to warm prices for newly-discovered tokens (non-fatal)'
        );
      }
    }
  }
}

/**
 * Build a provider context for a wallet-side balance fetch. Wallet
 * "credentials" are just the public address — we synthesize a
 * `resolveCredentials` callback that returns it. The synthetic USD
 * baseCurrency is fine here because chain providers don't actually
 * inspect baseCurrency — they return native-coin balances and ERC-20s
 * which the orchestrator prices later via PricingService.
 */
function makeProviderCtx(input: {
  institutionCode: string;
  userId: string;
  institutionId: string;
  walletAddress: string;
}): ProviderContext & {
  institutionCode: string;
  credentialsRef: NonNullable<ProviderContext['credentialsRef']>;
  resolveCredentials: NonNullable<ProviderContext['resolveCredentials']>;
} {
  return {
    baseCurrency: SYNTHETIC_BASE_CURRENCY,
    timestamp: new Date(),
    userId: input.userId,
    institutionCode: input.institutionCode,
    credentialsRef: { userId: input.userId, institutionId: input.institutionId },
    resolveCredentials: async () => ({ walletAddress: input.walletAddress }),
  };
}

/**
 * Synthetic baseCurrency for provider contexts that don't actually
 * consult it (chain-side balance fetches). Keeping it module-scoped
 * avoids re-allocating per call.
 */
const SYNTHETIC_BASE_CURRENCY: ProviderContext['baseCurrency'] = {
  id: 'synthetic-usd',
  symbol: 'USD',
  name: 'United States Dollar',
  typeId: 'fiat',
  decimals: 2,
  decimalsSource: 'iso4217',
  iconUrl: null,
  providerMetadata: {},
  isScamProbability: 0,
  scamScoreVersion: null,
  scamScoreSource: 'heuristic',
  isActive: true,
  marketSegment: null,
  lookalikeOf: null,
  createdByUserId: null,
  unpriceableUntil: null,
  lastPricingAttemptAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
