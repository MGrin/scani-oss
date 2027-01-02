import { BACKGROUND_TRANSACTION_TIMEOUT_MS, db, withTransaction } from '@scani/db';
import type { FeedInput, UserIntegrationCredentials } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import { createComponentLogger } from '@scani/logging';
import type { BalanceProvider } from '@scani/providers/core/capabilities';
import { ProviderError } from '@scani/providers/core/errors';
import { ProviderRegistry } from '@scani/providers/core/registry';
import type { HoldingSnapshot, ProviderContext } from '@scani/providers/core/types';
import { and, eq } from 'drizzle-orm';
import { Container, Service } from 'typedi';
import { deriveBalancesAsOf, withBalancesAsOf } from '../lib/balances-as-of';
import { SCAM_PROBABILITY_THRESHOLD } from '../lib/constants';
import { RecordNotAccessibleError } from '../lib/record-not-accessible';
import { TokenTypeRepository } from '../repositories/EnumRepositories';
import { FeedInputRepository } from '../repositories/FeedInputRepository';
import { HoldingRepository } from '../repositories/HoldingRepository';
import { inputSourceClass } from '../services/foundation/legacy-ledger-kinds';
import {
  accountChainId,
  providerInputSource,
  walletInputSource,
} from '../services/foundation/plan-feed-inputs';
import {
  EXCHANGE_BALANCE_SYNC_SOURCE,
  WALLET_BALANCE_SYNC_SOURCE,
} from '../services/holdings/balance-sync-sources';
import {
  ExitedPositionProbe,
  type HoldingProbeCandidate,
} from '../services/holdings/ExitedPositionProbe';
import { HoldingsSyncHelper } from '../services/holdings/HoldingsSyncHelper';
import { AccountLedgerSync } from '../services/transactions/AccountLedgerSync';
import type { TransactionImportResult } from '../services/transactions/TransactionImportCoordinator';
import { ledgerSourceOf } from '../services/transactions/transaction-source';
import { IntegrationCredentialsService } from '../services/users/IntegrationCredentialsService';
import { WalletDiscoveryService } from '../services/users/WalletDiscoveryService';

import { syncRefusalKind } from './sync-refusal-kind';

const logger = createComponentLogger('use-case:refresh-account-balance');

export interface RefreshAccountBalanceInput {
  userId: string;
  /** Either holdingId OR accountId — the use case derives the other. */
  holdingId?: string;
  accountId?: string;
}

export interface RefreshAccountBalanceResult {
  accountId: string;
  source: 'wallet' | 'exchange' | 'unsupported';
  holdingsUpdated: number;
  holdingsCreated: number;
  holdingsRemoved: number;
  /** Symbols (uppercased) the provider returned a snapshot for. */
  syncedSymbols: string[];
  /**
   * Symbols of existing holdings whose token wasn't in the provider
   * response AND could not be resolved by a direct probe — so nobody
   * knows what the balance is. The UI warns on these, and "try again in
   * a minute" is correct advice for exactly this set (SC-852).
   *
   * Before the probe existed this also carried every position that had
   * simply LEFT the wallet, and telling that user to retry was advice
   * that could never work: a departed token is never non-zero again.
   */
  missingSymbols: string[];
  /**
   * Symbols the provider omitted because the position is GONE — asked
   * directly and measured at zero, not inferred from the absence. The
   * holdings behind these were anchored to 0 in this run, so the UI has
   * something true to say instead of an error (SC-852).
   */
  exitedSymbols: string[];
  /**
   * The ledger read with this balance (SC-1665): the import's summary when
   * rows were read and written in the balance's transaction, else null — no
   * ledger, one still on the nightly run, or a read that failed.
   */
  ledger: TransactionImportResult | null;
  /** The earliest day the balances moved, when it is before the day they were read for. */
  historyMovedFrom: string | null;
  durationMs: number;
}

// Per-account balance refresh, triggered by the user clicking "Refresh
// balance" on a holding. Mirrors what the hourly cron does, but scoped
// to a single account so the UI can hand back a job-completion event in
// seconds rather than waiting for the next cron tick.
//
// Reuses `HoldingsSyncHelper.processSnapshotsForAccount` for persistence
// — same write path the cron uses, same sourceTag. The only thing this
// class does on top is figure out *which* feed the account has (a wallet
// input's or a provider input's, else its metadata, as before inputs
// existed) and so which provider context (wallet pubkey vs decrypted
// CEX/brokerage credentials) to hand to `provider.fetchBalances()`.
@Service()
export class RefreshAccountBalanceUseCase {
  private readonly holdingRepository = Container.get(HoldingRepository);
  private readonly feedInputRepository = Container.get(FeedInputRepository);
  private readonly tokenTypeRepository = Container.get(TokenTypeRepository);
  private readonly holdingsSyncHelper = Container.get(HoldingsSyncHelper);
  private readonly walletDiscovery = Container.get(WalletDiscoveryService);
  private readonly credentialsService = Container.get(IntegrationCredentialsService);
  private readonly exitProbe = Container.get(ExitedPositionProbe);
  private readonly ledgerSync = Container.get(AccountLedgerSync);

  async execute(input: RefreshAccountBalanceInput): Promise<RefreshAccountBalanceResult> {
    const start = Date.now();

    const { account, holdingsWithDetails, existingSymbols } = await this.resolveAccount(input);

    const institutionId = account.institutionId;
    const institutionCode =
      (await this.walletDiscovery.resolveInstitutionCode(institutionId)) ?? null;
    if (!institutionCode) {
      logger.warn(
        { accountId: account.id, institutionId },
        'No institution code resolved; nothing to refresh'
      );
      return this.unsupported(account.id, start);
    }

    const provider = Container.get(ProviderRegistry).getBalanceFetcher(institutionCode);
    if (!provider) {
      logger.warn(
        { accountId: account.id, institutionCode },
        'No balance provider registered for institution code'
      );
      return this.unsupported(account.id, start);
    }

    const meta = (account.metadata as Record<string, unknown> | null) ?? {};
    const userWalletId = typeof meta.userWalletId === 'string' ? meta.userWalletId : null;
    const feed = this.feedOf(
      (await this.feedInputRepository.findByUser(input.userId)).filter(
        (i) => i.accountId === account.id
      ),
      userWalletId
    );

    let ctx: ProviderContext & {
      institutionCode: string;
      credentialsRef: NonNullable<ProviderContext['credentialsRef']>;
      resolveCredentials: NonNullable<ProviderContext['resolveCredentials']>;
    };
    const source = feed.kind;
    let credential: UserIntegrationCredentials | null = null;

    if (source === 'wallet') {
      // Wallet-backed account: provider gets the public chain address.
      const [userWallet] = userWalletId
        ? await db
            .select()
            .from(schema.userWallets)
            .where(eq(schema.userWallets.id, userWalletId))
            .limit(1)
        : [];
      if (!userWallet || userWallet.userId !== input.userId) {
        throw new Error(`User wallet not found for account ${account.id}`);
      }
      ctx = makeWalletProviderCtx({
        institutionCode,
        userId: input.userId,
        institutionId,
        walletAddress: userWallet.walletAddress,
      });
    } else {
      // Exchange/brokerage account: pull decrypted credentials by
      // (userId, institutionId). If the user revoked or expired their
      // creds, surface an error to the UI rather than silently no-op.
      credential = await this.credentialsService.getCredentials(input.userId, institutionId);
      if (credential?.syncRefusalKind === 'auth-failed') {
        throw new ProviderError(
          'Reconnect this integration before refreshing.',
          'auth-failed',
          institutionCode
        );
      }
      const remaining = (credential?.syncBlockedUntil?.getTime() ?? 0) - Date.now();
      if (remaining > 0) {
        throw new ProviderError(
          'The provider cooldown has not expired.',
          'rate-limited',
          institutionCode,
          { retryAfterMs: remaining }
        );
      }
      const decryptedCredentials = await this.credentialsService.getDecryptedCredentials(
        input.userId,
        institutionId
      );
      if (!decryptedCredentials) {
        // Fed only by statements, there is nobody to ask: refused, where this
        // threw before inputs existed (R70).
        if (feed.statementsOnly) {
          logger.warn(
            { accountId: account.id },
            'Account is fed only by statements and holds no active credential; nothing to refresh'
          );
          return this.unsupported(account.id, start);
        }
        throw new Error(
          `No active integration credentials for account ${account.id} — re-authorise the integration first.`
        );
      }
      ctx = makeExchangeProviderCtx({
        institutionCode,
        userId: input.userId,
        institutionId,
        decryptedCredentials,
      });
    }

    // External fetch happens outside the DB transaction below.
    let snapshots: HoldingSnapshot[];
    try {
      snapshots = await provider.fetchBalances(ctx);
    } catch (error) {
      if (credential) await this.recordRefusal(credential, error);
      throw error;
    }

    // If the provider returned ZERO snapshots, treat it as a transient
    // failure rather than "user moved everything out." Without this
    // guard, a 5xx from Etherscan / Helius / Kraken would zero out
    // every holding on the account on the user's next click. For a
    // genuine "wallet emptied" case the provider still returns at
    // least the native-coin row (etherscan returns 0-ETH only when
    // balance > 0, but this is rare in practice and the cost of
    // false-zeroing is high).
    if (snapshots.length === 0) {
      logger.warn(
        { accountId: account.id, source },
        'Provider returned no snapshots — refusing to zero existing holdings'
      );
      return {
        accountId: account.id,
        source,
        holdingsUpdated: 0,
        holdingsCreated: 0,
        holdingsRemoved: 0,
        syncedSymbols: [],
        // Provider failed to return anything → from the user's POV
        // every existing holding on this account was "not refreshed."
        missingSymbols: existingSymbols,
        // Nothing was probed: a provider that answered with nothing at all is
        // the outage case, and asking it N more questions in the same breath
        // spends the shared rate-limit window to learn the same thing twice.
        exitedSymbols: [],
        ledger: null,
        historyMovedFrom: null,
        durationMs: Date.now() - start,
      };
    }

    // A position that LEFT the wallet and one the provider failed to reach are
    // the same absence from `snapshots`, and until this ran the refresh treated
    // both as unresolved: the user was told their token "wasn't returned — try
    // again in a minute", which is right for the second cause and impossible
    // for the first, because a departed token is never non-zero again (SC-852).
    //
    // A person pressed Refresh, so the extra calls are affordable and there is
    // somebody to tell. The cron path is deliberately NOT changed here.
    const fetchedAt = new Date();
    const probed =
      source === 'wallet'
        ? await this.probeExitedPositions({
            provider,
            ctx,
            holdings: holdingsWithDetails,
            snapshots,
            capturedAt: fetchedAt,
          })
        : { snapshots: [] as HoldingSnapshot[], exitedSymbols: [] as string[] };

    const cryptoTokenType = await this.tokenTypeRepository.findByCode('crypto');
    const fiatTokenType = await this.tokenTypeRepository.findByCode('fiat');
    const stockTokenType = await this.tokenTypeRepository.findByCode('stock');
    if (!cryptoTokenType) {
      throw new Error('Token type "crypto" not seeded — refresh aborted');
    }
    const typeCodes = new Set([
      cryptoTokenType.code,
      ...(fiatTokenType ? [fiatTokenType.code] : []),
      ...(stockTokenType ? [stockTokenType.code] : []),
    ]);

    const isWallet = source === 'wallet';
    const inputSource =
      feed.inputSource ??
      (isWallet
        ? walletInputSource(accountChainId(meta))
        : providerInputSource(await this.institutionNameOf(institutionId)));

    // The body waits on the feed input's row lock while a concurrent cron or
    // import ingests the account (N-i), and only the connection's
    // statement_timeout ends that wait. The limit is far above it: a refresh
    // over its limit is rolled back, and the person is not kept waiting, since
    // the refresh is a job.
    // Balance first, then the ledger: a row posted between the two reads is
    // dated after the balance anchor and counts once (SC-1665, Q-1).
    const ledgerRead = await this.ledgerSync.read({
      userId: input.userId,
      accountId: account.id,
      source: ledgerSourceOf(await this.institutionNameOf(institutionId), meta),
    });

    if (credential && ledgerRead.kind === 'failed') {
      await this.recordRefusal(credential, ledgerRead.error);
    }

    const { result, ingested } = await withTransaction(
      async (tx) => ({
        ingested:
          ledgerRead.kind === 'read' ? await this.ledgerSync.write(ledgerRead.fetched, tx) : null,
        result: await this.holdingsSyncHelper.processSnapshotsForAccount({
          userId: input.userId,
          accountId: account.id,
          inputSource,
          snapshots,
          exits: probed.snapshots,
          fetchedAt,
          typeCodes,
          // Mirror the per-source cron settings so refresh == "trigger this
          // account's cron once", with the refresh's own read: it holds
          // hidden and scam-flagged rows, so it matches them too.
          holdingMatch: isWallet ? 'external-id-then-token-id' : 'token-id-with-scam',
          // 'preserve' refuses to zero holdings whose tokens weren't
          // in the provider response — Etherscan's `tokentx` discovery
          // is unreliable (10k-row pagination cap, rate limiting) and
          // 'zero' would wipe legitimate balances on a discovery glitch.
          staleStrategy: 'preserve',
          sourceTag: isWallet ? WALLET_BALANCE_SYNC_SOURCE : EXCHANGE_BALANCE_SYNC_SOURCE,
          respectHiddenForCounts: isWallet,
          // A refresh writes no observation for an unchanged balance, as the
          // wallet cron does, and still stamps `last_updated`, so the person
          // who tapped Refresh reads "just now" (SC-1601). Exchanges too: the
          // exchange cron's outright skip would leave that stamp stale.
          unchangedCheckpoint: 'skip-observation',
          // Wallet refresh refuses to auto-create holdings: chain
          // discovery surfaces every airdropped scam-dust contract,
          // and the user's curated set must not be silently re-expanded.
          // Exchange refresh allows auto-create so a fresh deposit on
          // the CEX appears immediately, matching exchange-cron behavior.
          updateOnly: isWallet,
          // A person pressed Refresh, but nobody was shown the rows that
          // creates — same claim the cron makes, because this IS the cron
          // triggered once (SC-277).
          arrival: 'auto_discovered',
          tx,
        }),
      }),
      { name: 'refresh-account-balance', timeout: BACKGROUND_TRANSACTION_TIMEOUT_MS }
    );
    const ledger =
      ledgerRead.kind === 'read' && ingested
        ? await this.ledgerSync.finish(ledgerRead.fetched, ingested)
        : null;
    const holdingsUpdated = result.updated;
    const holdingsCreated = result.created;
    const holdingsRemoved = result.removed;

    // Stamp lastSync metadata so the holdings list can show "synced
    // X minutes ago". Same shape the cron writes — including the second
    // claim, because a person who presses Refresh on an IBKR account and
    // watches the number not move is exactly the reader SC-384 is about.
    // Once the balances have committed, outside their transaction (R68).
    const updatedMetadata = {
      ...withBalancesAsOf(meta, deriveBalancesAsOf(snapshots)),
      lastSync: new Date().toISOString(),
    };
    await db
      .update(schema.accounts)
      .set({ metadata: updatedMetadata, updatedAt: new Date() })
      .where(eq(schema.accounts.id, account.id));

    // Per-symbol diff: what the provider returned vs what already
    // existed on the account. Lets the UI tell the user "you clicked
    // Refresh on USDC but USDC wasn't in the wallet response" instead
    // of leaving them wondering whether the click did anything.
    const syncedSymbols = Array.from(
      new Set(
        snapshots
          .map((s) => (s.tokenIdentity?.symbol ?? '').toString().toUpperCase())
          .filter((s) => s.length > 0)
      )
    );
    const syncedSet = new Set(syncedSymbols);
    // `exitedSymbols` is subtracted rather than folded into `syncedSymbols`:
    // both are resolved, and only one of them means the number on the screen
    // just went to zero. A caller that cannot see the difference is back to
    // the collapse this ticket is about.
    const exitedSet = new Set(probed.exitedSymbols);
    const missingSymbols = existingSymbols.filter((s) => !syncedSet.has(s) && !exitedSet.has(s));
    const exitedSymbols = existingSymbols.filter((s) => exitedSet.has(s) && !syncedSet.has(s));

    const durationMs = Date.now() - start;
    logger.info(
      {
        accountId: account.id,
        source,
        holdingsUpdated,
        holdingsCreated,
        holdingsRemoved,
        syncedSymbols,
        missingSymbols,
        exitedSymbols,
        durationMs,
      },
      'Refresh-balance complete'
    );
    if (
      credential &&
      ledgerRead.kind !== 'failed' &&
      (credential.syncBlockedUntil || credential.syncLastError || credential.syncFailureCount > 0)
    ) {
      await this.credentialsService.clearSyncRefusal(credential.id, credential).catch(() => {
        logger.warn(
          { accountId: account.id },
          'Could not clear provider refusal after successful refresh'
        );
      });
    }

    return {
      accountId: account.id,
      source,
      holdingsUpdated,
      holdingsCreated,
      holdingsRemoved,
      syncedSymbols,
      missingSymbols,
      exitedSymbols,
      ledger,
      historyMovedFrom: result.historyMovedFrom?.toISOString() ?? null,
      durationMs,
    };
  }

  /**
   * The stuck rows, asked about DIRECTLY, and the three answers kept apart
   * (SC-852). The policy lives in `ExitedPositionProbe`, shared with the
   * hourly unattended sync since SC-872 — one implementation, because the
   * whole point is a distinction that must not collapse in either caller.
   */
  private async recordRefusal(
    credential: UserIntegrationCredentials,
    error: unknown
  ): Promise<void> {
    const now = new Date();
    const retryAfterMs = error instanceof ProviderError ? error.retryAfterMs : undefined;
    await this.credentialsService
      .recordSyncRefusal(
        credential.id,
        error instanceof Error ? error.message : String(error),
        retryAfterMs ? new Date(now.getTime() + retryAfterMs) : null,
        syncRefusalKind(error, credential, now)
      )
      .catch(() => {
        logger.warn({ credentialId: credential.id }, 'Could not record provider refusal');
      });
  }

  private async probeExitedPositions(args: {
    provider: Pick<BalanceProvider, 'probePositions'>;
    ctx: Parameters<NonNullable<BalanceProvider['probePositions']>>[0];
    holdings: readonly HoldingProbeCandidate[];
    snapshots: readonly HoldingSnapshot[];
    capturedAt: Date;
  }): Promise<{ snapshots: HoldingSnapshot[]; exitedSymbols: string[] }> {
    return this.exitProbe.probe(args);
  }

  private async resolveAccount(input: RefreshAccountBalanceInput) {
    if (!input.holdingId && !input.accountId) {
      throw new Error('refreshAccountBalance: holdingId or accountId required');
    }

    let accountId = input.accountId;
    if (!accountId && input.holdingId) {
      const holding = await this.holdingRepository.findById(input.holdingId);
      if (!holding || holding.userId !== input.userId) {
        throw new RecordNotAccessibleError('holding', 'Holding not found or not owned by user');
      }
      accountId = holding.accountId;
    }
    if (!accountId) {
      throw new Error('refreshAccountBalance: could not resolve accountId');
    }

    const [account] = await db
      .select()
      .from(schema.accounts)
      .where(and(eq(schema.accounts.id, accountId), eq(schema.accounts.userId, input.userId)))
      .limit(1);
    if (!account) {
      throw new RecordNotAccessibleError(
        'account',
        `Account ${accountId} not found or not owned by user`
      );
    }

    // Hidden and scam-flagged rows included: the exit probe asks about a
    // hidden row too (SC-1489), and only the visible ones are named below.
    const holdingsWithDetails = await this.holdingRepository.findByUserWithFullDetails(
      input.userId,
      account.id,
      undefined,
      true,
      true
    );
    // existingSymbols feeds the user-facing "X wasn't returned by the
    // provider" toast, so derive it from the visible set only — the
    // user shouldn't get warnings about scam dust they don't see.
    const existingSymbols = Array.from(
      new Set(
        holdingsWithDetails
          .filter(
            (h) =>
              !h.holding.isHidden &&
              Number(h.token.isScamProbability ?? 0) < SCAM_PROBABILITY_THRESHOLD
          )
          .map((h) => (h.token.symbol ?? '').toUpperCase())
          .filter((s) => s.length > 0)
      )
    );
    return { account, holdingsWithDetails, existingSymbols };
  }

  /**
   * Which feed the account's balances come from (D-13 #16, R70): a wallet
   * input's, else a provider input's. An account with neither, because it has
   * no input yet or only statements, is read as before, by whether its
   * metadata names a wallet, and written under the input a sync would create
   * for it. `statementsOnly` lets the exchange path refuse such an account
   * that holds no credential, rather than throw.
   */
  private feedOf(
    inputs: readonly FeedInput[],
    userWalletId: string | null
  ): { kind: 'wallet' | 'exchange'; inputSource: string | null; statementsOnly: boolean } {
    const wallet = inputs.find((i) => inputSourceClass(i.source) === 'wallet');
    if (wallet) return { kind: 'wallet', inputSource: wallet.source, statementsOnly: false };
    const provider = inputs.find((i) => inputSourceClass(i.source) === 'provider');
    if (provider) return { kind: 'exchange', inputSource: provider.source, statementsOnly: false };
    return {
      kind: userWalletId ? 'wallet' : 'exchange',
      inputSource: null,
      statementsOnly:
        inputs.length > 0 && inputs.every((i) => inputSourceClass(i.source) === 'statement'),
    };
  }

  private async institutionNameOf(institutionId: string): Promise<string> {
    const [institution] = await db
      .select({ name: schema.institutions.name })
      .from(schema.institutions)
      .where(eq(schema.institutions.id, institutionId))
      .limit(1);
    if (!institution) throw new Error(`Institution ${institutionId} not found`);
    return institution.name;
  }

  private unsupported(accountId: string, start: number): RefreshAccountBalanceResult {
    return {
      accountId,
      source: 'unsupported',
      holdingsUpdated: 0,
      holdingsCreated: 0,
      holdingsRemoved: 0,
      syncedSymbols: [],
      missingSymbols: [],
      exitedSymbols: [],
      ledger: null,
      historyMovedFrom: null,
      durationMs: Date.now() - start,
    };
  }
}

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

function makeWalletProviderCtx(input: {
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

function makeExchangeProviderCtx(input: {
  institutionCode: string;
  userId: string;
  institutionId: string;
  decryptedCredentials: Record<string, unknown>;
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
    resolveCredentials: async () =>
      input.decryptedCredentials as Awaited<
        ReturnType<NonNullable<ProviderContext['resolveCredentials']>>
      >,
  };
}
