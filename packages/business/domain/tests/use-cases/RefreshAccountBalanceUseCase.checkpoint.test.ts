/**
 * A refresh writes what the cron for its source writes when a balance is
 * unchanged (SC-1601, feeds' ruling #23106). The app-open refresh made every
 * wallet re-stamp an observation the hourly sync had stopped writing: 435 rows
 * in a day, all unchanged. What each mode then writes is the sync helper's,
 * tested there; this holds which mode the refresh hands it.
 *
 * The account, wallet and institution rows are committed: the use case reads
 * them through the process-wide handle. The provider and the sync are stubbed.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { db } from '@scani/db';
import * as schema from '@scani/db/schema';
import { ProviderError } from '@scani/providers/core/errors';
import { ProviderRegistry } from '@scani/providers/core/registry';
import { inArray } from 'drizzle-orm';
import { Container } from 'typedi';
import { FeedInputRepository } from '../../src/repositories/FeedInputRepository';
import { HoldingRepository } from '../../src/repositories/HoldingRepository';
import {
  HoldingsSyncHelper,
  type ProcessSnapshotsForAccountInput,
} from '../../src/services/holdings/HoldingsSyncHelper';
import { AccountLedgerSync } from '../../src/services/transactions/AccountLedgerSync';
import { IntegrationCredentialsService } from '../../src/services/users/IntegrationCredentialsService';
import { WalletDiscoveryService } from '../../src/services/users/WalletDiscoveryService';
import { RefreshAccountBalanceUseCase } from '../../src/use-cases/RefreshAccountBalanceUseCase';
import { restoreContainerAfterAll } from '../../test/helpers/container';
import { makeInstitution, makeUser } from '../../test/helpers/factories';
import { makeAccount, makeWalletAccount } from '../../test/helpers/factories-extra';

restoreContainerAfterAll();

type Tx = Parameters<typeof makeUser>[0];
const handle = db as unknown as Tx;
const users: string[] = [];
const institutions: string[] = [];

afterAll(async () => {
  if (users.length > 0) {
    await db.delete(schema.accounts).where(inArray(schema.accounts.userId, users));
    await db.delete(schema.userWallets).where(inArray(schema.userWallets.userId, users));
    await db.delete(schema.users).where(inArray(schema.users.id, users));
  }
  if (institutions.length > 0) {
    await db.delete(schema.institutions).where(inArray(schema.institutions.id, institutions));
  }
});

async function refresh(
  kind: 'wallet' | 'exchange',
  options: {
    credential?: Partial<schema.UserIntegrationCredentials>;
    fetchError?: Error;
    ledgerError?: Error;
    onFetch?: () => void;
    onDecrypt?: () => void;
    onRefusal?: (...args: unknown[]) => Promise<void>;
    onClear?: (id: string) => Promise<void>;
  } = {}
) {
  const user = await makeUser(handle);
  const institution = await makeInstitution(handle);
  users.push(user.id);
  institutions.push(institution.id);
  const owner = { userId: user.id, institutionId: institution.id };
  const account =
    kind === 'wallet' ? await makeWalletAccount(handle, owner) : await makeAccount(handle, owner);

  const handed: Array<ProcessSnapshotsForAccountInput['unchangedCheckpoint']> = [];
  Container.set(WalletDiscoveryService, {
    resolveInstitutionCode: async () => 'ethereum',
  } as unknown as WalletDiscoveryService);
  Container.set(ProviderRegistry, {
    getBalanceFetcher: () => ({
      fetchBalances: async () => {
        options.onFetch?.();
        if (options.fetchError) throw options.fetchError;
        return [
          {
            externalId: 'native',
            balance: '1.5',
            capturedAt: new Date(),
            tokenIdentity: { symbol: 'ETH' },
          },
        ];
      },
    }),
  } as unknown as ProviderRegistry);
  Container.set(FeedInputRepository, {
    findByUser: async () => [],
  } as unknown as FeedInputRepository);
  Container.set(HoldingRepository, {
    findByUserWithFullDetails: async () => [],
  } as unknown as HoldingRepository);
  Container.set(IntegrationCredentialsService, {
    getCredentials: async () =>
      options.credential
        ? {
            id: 'credential-1',
            syncBlockedUntil: null,
            syncLastError: null,
            syncFailureCount: 0,
            syncRefusalKind: null,
            syncRefusalSince: null,
            ...options.credential,
          }
        : null,
    getDecryptedCredentials: async () => {
      options.onDecrypt?.();
      return { apiKey: 'k', apiSecret: 's' };
    },
    recordSyncRefusal: options.onRefusal ?? (async () => {}),
    clearSyncRefusal: options.onClear ?? (async () => {}),
  } as unknown as IntegrationCredentialsService);
  Container.set(HoldingsSyncHelper, {
    processSnapshotsForAccount: async (input: ProcessSnapshotsForAccountInput) => {
      handed.push(input.unchangedCheckpoint);
      return { updated: 0, created: 0, removed: 0, createdTokenIds: [], observationsWritten: 0 };
    },
  } as unknown as HoldingsSyncHelper);

  Container.set(AccountLedgerSync, {
    read: async () =>
      options.ledgerError
        ? { kind: 'failed', error: options.ledgerError }
        : { kind: 'skipped', reason: 'no-ledger' },
  } as unknown as AccountLedgerSync);
  const useCase = new RefreshAccountBalanceUseCase();
  await useCase.execute({ userId: user.id, accountId: account.id });
  return handed;
}

describe('RefreshAccountBalanceUseCase — an unchanged balance (SC-1601)', () => {
  test('a wallet refresh skips the observation, as the hourly wallet sync does', async () => {
    expect(await refresh('wallet')).toEqual(['skip-observation']);
  });

  test('an exchange refresh skips the observation too, and so still stamps last_updated', async () => {
    expect(await refresh('exchange')).toEqual(['skip-observation']);
  });
});

describe('RefreshAccountBalanceUseCase — credential refusal (SC-1782)', () => {
  test('a cooldown prevents both decryption and provider contact without extending it', async () => {
    let decrypted = 0;
    let fetched = 0;
    let recorded = 0;
    await expect(
      refresh('exchange', {
        credential: { syncBlockedUntil: new Date(Date.now() + 60_000) },
        onDecrypt: () => {
          decrypted++;
        },
        onFetch: () => {
          fetched++;
        },
        onRefusal: async () => {
          recorded++;
        },
      })
    ).rejects.toMatchObject({ kind: 'rate-limited' });
    expect(decrypted).toBe(0);
    expect(fetched).toBe(0);
    expect(recorded).toBe(0);
  });

  test('a rejected key is not sent again until reconnected', async () => {
    let fetched = 0;
    await expect(
      refresh('exchange', {
        credential: { syncRefusalKind: 'auth-failed' },
        onFetch: () => {
          fetched++;
        },
      })
    ).rejects.toMatchObject({ kind: 'auth-failed' });
    expect(fetched).toBe(0);
  });

  test('a new lockout persists its window and preserves the provider error', async () => {
    const error = new ProviderError('locked', 'rate-limited', 'ibkr', { retryAfterMs: 86_400_000 });
    const recorded: unknown[][] = [];
    const start = Date.now();
    await expect(
      refresh('exchange', {
        credential: {},
        fetchError: error,
        onRefusal: async (...args) => {
          recorded.push(args);
        },
      })
    ).rejects.toBe(error);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.[0]).toBe('credential-1');
    expect(recorded[0]?.[1]).toBe('locked');
    const until = recorded[0]?.[2];
    expect(until).toBeInstanceOf(Date);
    if (!(until instanceof Date)) throw new Error('Missing cooldown deadline');
    expect(until.getTime()).toBeGreaterThanOrEqual(start + 86_400_000);
    expect(recorded[0]?.[3]).toBe('rate-limited');
  });

  test('bookkeeping failure cannot replace the provider refusal', async () => {
    const error = new ProviderError('locked', 'rate-limited', 'ibkr', { retryAfterMs: 60_000 });
    await expect(
      refresh('exchange', {
        credential: {},
        fetchError: error,
        onRefusal: async () => {
          throw new Error('database unavailable');
        },
      })
    ).rejects.toBe(error);
  });

  test('an expired cooldown permits a fetch and clears the old refusal after success', async () => {
    let fetched = 0;
    const cleared: string[] = [];
    await refresh('exchange', {
      credential: { syncBlockedUntil: new Date(0), syncLastError: 'locked', syncFailureCount: 1 },
      onFetch: () => {
        fetched++;
      },
      onClear: async (id) => {
        cleared.push(id);
      },
    });
    expect(fetched).toBe(1);
    expect(cleared).toEqual(['credential-1']);
  });
});

test('a ledger refusal persists its cooldown without discarding the successful balance', async () => {
  const error = new ProviderError('ledger locked', 'rate-limited', 'ibkr', {
    retryAfterMs: 86_400_000,
  });
  const refusals: unknown[][] = [];
  let cleared = 0;
  const result = await refresh('exchange', {
    credential: { syncLastError: 'old refusal', syncFailureCount: 1 },
    ledgerError: error,
    onRefusal: async (...args) => {
      refusals.push(args);
    },
    onClear: async () => {
      cleared++;
    },
  });
  expect(result).toEqual(['skip-observation']);
  expect(refusals).toHaveLength(1);
  expect(refusals[0]?.[1]).toBe('ledger locked');
  expect(refusals[0]?.[2]).toBeInstanceOf(Date);
  expect(cleared).toBe(0);
});
