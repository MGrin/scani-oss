/**
 * `TransferReviewService` integration tests (SC-150).
 *
 * Same isolation shape as `LinkTransferPairsUseCase.test.ts` and for the same
 * reason: the service reaches for the global `db` rather than an injected
 * transaction, so `withTestDb`'s rollback cannot wrap it. A fresh user per
 * test scopes every query naturally, and `afterEach` cascades it away.
 *
 * These are integration tests rather than stubbed-DI ones on purpose. Nearly
 * everything this service asserts *is* the SQL — that the queue is exactly the
 * rows the matcher declined, that a decision is atomic across two rows, that
 * reopening clears both legs — and a stubbed repository would be a test of the
 * stub.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '@scani/db';
import { db } from '@scani/db/connection';
import * as schema from '@scani/db/schema';
import { counterpartyFromPayload, normalizeCounterparty, undoEntriesFor } from '@scani/shared';
import Decimal from 'decimal.js';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { Container } from 'typedi';

import { counterpartyKeySql, pendingPredicate } from '../../src/lib/transfer-review-queue';
import { sameHoldingRepairPlan, unlinkPairRefusal } from '../../src/lib/transfer-unlink';
import { upstreamEventKey } from '../../src/lib/upstream-event';
import { HoldingBalanceObservationRepository } from '../../src/repositories/HoldingBalanceObservationRepository';
import { BalanceSyncOwnershipService } from '../../src/services/accounts/BalanceSyncOwnershipService';
import { MirrorLegWriter } from '../../src/services/feeds/classification/MirrorLegWriter';
import { HoldingCacheWriter } from '../../src/services/feeds/HoldingCacheWriter';
import { FoundationClassificationService } from '../../src/services/foundation/FoundationClassificationService';
import { BalanceGapService } from '../../src/services/holdings/BalanceGapService';
import { HOLDING_OPEN_OBSERVATION_SOURCE } from '../../src/services/holdings/HoldingService';
import { BalanceAtTimeService } from '../../src/services/pricing/BalanceAtTimeService';
import { DriftLedgerService } from '../../src/services/returns/DriftLedgerService';
import {
  MalformedCursorError,
  TransferReviewService,
} from '../../src/services/TransferReviewService';
import { LinkTransferPairsUseCase } from '../../src/use-cases/LinkTransferPairsUseCase';
import { RecordHoldingMovementUseCase } from '../../src/use-cases/RecordHoldingMovementUseCase';
import { UpdateHoldingUseCase } from '../../src/use-cases/UpdateHoldingUseCase';
import { restoreContainerAfterAll } from '../../test/helpers/container';
import { seedHoldingCache } from '../../test/helpers/engine-guard';
import { seedReading } from '../../test/helpers/factories-extra';
import { expectHistoryUnchanged, type HistoryReading } from '../../test/helpers/history-neutrality';
import { expectLabelsSettled } from '../../test/helpers/labels-settled';
import {
  backendPid,
  latch,
  outcomeOf,
  raceBehind,
  waitUntilBlocked,
} from '../../test/helpers/lock-wait';

// Container stubs are process-global; put back whatever this file changes
// so no later test file resolves them (SC-448).
restoreContainerAfterAll();

interface Fixture {
  userId: string;
  tokenId: string;
  outHoldingId: string;
  inHoldingId: string;
  sameAccountHoldingId: string;
  outAccountId: string;
  inAccountId: string;
  /** An account that tracks no position in this token at all, and that no
   *  balance sync owns — the hand-maintained destination SC-187 was built
   *  for. */
  emptyAccountId: string;
  /** Tracks no position either, but the hourly `wallet-balances` sync owns
   *  it (SC-356). */
  walletSyncedAccountId: string;
  /** The same, for the hourly `exchange-balances` sync. */
  exchangeSyncedAccountId: string;
  /** The same asset as `tokenId`, as a second token row on a second chain —
   *  what a bridge's two legs actually look like (SC-336). */
  bridgeTokenId: string;
  bridgeHoldingId: string;
  institutionTypeId: string;
  institutionId: string;
  exchangeInstitutionId: string;
  accountTypeId: string;
  tokenTypeId: string;
}

let fixture: Fixture | null = null;

/** Recent enough that nothing ages out of any lookback window. */
function anchor(): Date {
  return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
}

/**
 * A holding's balance as a reading: by default its starting balance, dated
 * before every withdrawal the tests answer, which the engine walks forward
 * from (A5 D-1). At `now`, what it holds after everything before.
 */
async function setBalance(
  holdingId: string,
  balance: string,
  at = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
): Promise<void> {
  await seedReading(db, { userId: fixture!.userId, holdingId, balance, at });
}

async function setupFixture(): Promise<Fixture> {
  const [user] = await db
    .insert(schema.users)
    .values({ email: `tr-${randomUUID().slice(0, 8)}@scani.local`, name: 'TransferReviewTest' })
    .returning();
  if (!user) throw new Error('user insert failed');

  const [instType] = await db
    .insert(schema.institutionTypes)
    .values({ code: `tr-${randomUUID().slice(0, 6)}`, name: 'TR Type' })
    .returning();
  if (!instType) throw new Error('instType insert failed');
  const [inst] = await db
    .insert(schema.institutions)
    .values({ name: `TR-${randomUUID().slice(0, 6)}`, typeId: instType.id })
    .returning();
  if (!inst) throw new Error('inst insert failed');
  const [acctType] = await db
    .insert(schema.accountTypes)
    .values({ code: `tr-acct-${randomUUID().slice(0, 6)}`, name: 'TR Account' })
    .returning();
  if (!acctType) throw new Error('acctType insert failed');

  // One wallet, two chains — the shape a bridge needs, written the way the
  // wallet importer writes it (`accounts.metadata`). The `user_wallets` row is
  // what makes an account carrying the pointer actually sync-owned: SC-356's
  // fix reads it, and `SyncWalletBalancesUseCase` refuses an account whose
  // wallet is gone rather than resurrecting it.
  const [userWallet] = await db
    .insert(schema.userWallets)
    .values({
      userId: user.id,
      walletAddress: `0x${randomUUID().replace(/-/g, '')}`,
      institutionIds: [inst.id],
    })
    .returning();
  if (!userWallet) throw new Error('userWallet insert failed');
  const walletId = userWallet.id;
  const [outAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: inst.id,
      typeId: acctType.id,
      name: `exchange-${randomUUID().slice(0, 6)}`,
      metadata: { chainId: '1', userWalletId: walletId },
    })
    .returning();
  const [inAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: inst.id,
      typeId: acctType.id,
      name: `wallet-${randomUUID().slice(0, 6)}`,
    })
    .returning();
  const [emptyAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: inst.id,
      typeId: acctType.id,
      name: `zz-empty-${randomUUID().slice(0, 6)}`,
    })
    .returning();
  const [bridgeAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: inst.id,
      typeId: acctType.id,
      name: `l2-${randomUUID().slice(0, 6)}`,
      metadata: { chainId: '8453', userWalletId: walletId },
    })
    .returning();
  // A wallet the hourly `wallet-balances` sync owns, tracking no position in
  // the token yet — the destination that produced SC-356.
  const [walletSyncedAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: inst.id,
      typeId: acctType.id,
      name: `zz-synced-wallet-${randomUUID().slice(0, 6)}`,
      metadata: { chainId: '1', userWalletId: walletId },
    })
    .returning();
  // The exchange half of the same shape. It needs its OWN institution: the
  // credential is per (user, institution), so hanging one off `inst` would
  // make every other account in this fixture sync-owned too.
  const [exchangeInst] = await db
    .insert(schema.institutions)
    .values({ name: `TRX-${randomUUID().slice(0, 6)}`, typeId: instType.id })
    .returning();
  if (!exchangeInst) throw new Error('exchangeInst insert failed');
  await db.insert(schema.userIntegrationCredentials).values({
    userId: user.id,
    institutionId: exchangeInst.id,
    encryptedCredentials: { ciphertext: 'x' },
    credentialsType: 'api_key',
  });
  const [exchangeSyncedAccount] = await db
    .insert(schema.accounts)
    .values({
      userId: user.id,
      institutionId: exchangeInst.id,
      typeId: acctType.id,
      name: `zz-synced-cex-${randomUUID().slice(0, 6)}`,
    })
    .returning();
  if (
    !outAccount ||
    !inAccount ||
    !emptyAccount ||
    !bridgeAccount ||
    !walletSyncedAccount ||
    !exchangeSyncedAccount
  ) {
    throw new Error('account insert failed');
  }

  const [tokenType] = await db
    .insert(schema.tokenTypes)
    .values({ code: `tr-tok-${randomUUID().slice(0, 6)}`, name: 'TR Token Type' })
    .returning();
  if (!tokenType) throw new Error('tokenType insert failed');
  const canonicalKey = `tr-asset-${randomUUID().slice(0, 8)}`;
  const [token] = await db
    .insert(schema.tokens)
    .values({
      symbol: `TR${randomUUID().toUpperCase()}`,
      name: 'TR Token',
      typeId: tokenType.id,
      providerMetadata: { coingecko: { id: canonicalKey } },
    })
    .returning();
  if (!token) throw new Error('token insert failed');
  // The same asset, second chain, second row — and a DIFFERENT symbol, so
  // nothing here can pass by symbol equality.
  const [bridgeToken] = await db
    .insert(schema.tokens)
    .values({
      symbol: `BR${randomUUID().toUpperCase()}`,
      name: 'TR Token (L2)',
      typeId: tokenType.id,
      providerMetadata: { coingecko: { id: canonicalKey } },
    })
    .returning();
  if (!bridgeToken) throw new Error('bridgeToken insert failed');

  const [outHolding] = await seedHoldingCache(db, (calculator) =>
    calculator
      .insert(schema.holdings)
      .values({ userId: user.id, accountId: outAccount.id, tokenId: token.id, balance: '0' })
      .returning()
  );
  const [inHolding] = await seedHoldingCache(db, (calculator) =>
    calculator
      .insert(schema.holdings)
      .values({
        userId: user.id,
        accountId: inAccount.id,
        tokenId: token.id,
        balance: '1',
        source: 'manual',
      })
      .returning()
  );
  // The destination in the reported case: a manually-maintained holding whose
  // balance ALREADY includes the money that moved, because the user raised it
  // by hand when it landed. 6500.32 is the production figure.
  const [sameAccountHolding] = await seedHoldingCache(db, (calculator) =>
    calculator
      .insert(schema.holdings)
      .values({
        userId: user.id,
        accountId: outAccount.id,
        tokenId: token.id,
        balance: '6500.32',
        source: 'manual',
      })
      .returning()
  );
  const [bridgeHolding] = await seedHoldingCache(db, (calculator) =>
    calculator
      .insert(schema.holdings)
      .values({
        userId: user.id,
        accountId: bridgeAccount.id,
        tokenId: bridgeToken.id,
        balance: '0',
      })
      .returning()
  );
  if (!outHolding || !inHolding || !sameAccountHolding || !bridgeHolding) {
    throw new Error('holding insert failed');
  }
  // The readings their balances come from, dated before every withdrawal.
  const readBefore = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  for (const { id, balance } of [inHolding, sameAccountHolding]) {
    await seedReading(db, { userId: user.id, holdingId: id, balance, at: readBefore });
  }

  return {
    userId: user.id,
    tokenId: token.id,
    outHoldingId: outHolding.id,
    inHoldingId: inHolding.id,
    sameAccountHoldingId: sameAccountHolding.id,
    outAccountId: outAccount.id,
    inAccountId: inAccount.id,
    emptyAccountId: emptyAccount.id,
    walletSyncedAccountId: walletSyncedAccount.id,
    exchangeSyncedAccountId: exchangeSyncedAccount.id,
    bridgeTokenId: bridgeToken.id,
    bridgeHoldingId: bridgeHolding.id,
    institutionTypeId: instType.id,
    institutionId: inst.id,
    exchangeInstitutionId: exchangeInst.id,
    accountTypeId: acctType.id,
    tokenTypeId: tokenType.id,
  };
}

async function cleanupFixture(f: Fixture): Promise<void> {
  await db.delete(schema.users).where(eq(schema.users.id, f.userId));
  await db.delete(schema.tokens).where(eq(schema.tokens.id, f.tokenId));
  await db.delete(schema.tokens).where(eq(schema.tokens.id, f.bridgeTokenId));
  await db.delete(schema.tokenTypes).where(eq(schema.tokenTypes.id, f.tokenTypeId));
  await db.delete(schema.accountTypes).where(eq(schema.accountTypes.id, f.accountTypeId));
  await db.delete(schema.institutions).where(eq(schema.institutions.id, f.institutionId));
  await db.delete(schema.institutions).where(eq(schema.institutions.id, f.exchangeInstitutionId));
  await db
    .delete(schema.institutionTypes)
    .where(eq(schema.institutionTypes.id, f.institutionTypeId));
}

async function insertOutflow(
  f: Fixture,
  opts: {
    at: Date;
    quantity?: string;
    externalId: string;
    kind?: string;
    transferGroupId?: string;
    transferReview?: string;
    counterparty?: string;
    /** Stamped only by the queue. Leaving it unset is the production bulk-pass
     *  shape — answered, with no record of anyone answering it (SC-241). */
    transferReviewedAt?: Date;
    transferReviewSource?: string;
    rawPayload?: Record<string, unknown>;
    createdAt?: Date;
    updatedAt?: Date;
  }
): Promise<string> {
  const [row] = await db
    .insert(schema.holdingTransactions)
    .values({
      userId: f.userId,
      holdingId: f.outHoldingId,
      tokenId: f.tokenId,
      kind: opts.kind ?? 'withdraw',
      quantity: opts.quantity ?? '-1.0',
      occurredAt: opts.at,
      source: 'kraken-api',
      externalId: opts.externalId,
      ...(opts.transferGroupId ? { transferGroupId: opts.transferGroupId } : {}),
      ...(opts.transferReview ? { transferReview: opts.transferReview } : {}),
      ...(opts.counterparty ? { counterparty: opts.counterparty } : {}),
      ...(opts.transferReviewedAt ? { transferReviewedAt: opts.transferReviewedAt } : {}),
      ...(opts.transferReviewSource ? { transferReviewSource: opts.transferReviewSource } : {}),
      ...(opts.rawPayload ? { rawPayload: opts.rawPayload } : {}),
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      ...(opts.updatedAt ? { updatedAt: opts.updatedAt } : {}),
    })
    .returning();
  if (!row) throw new Error('outflow insert failed');
  return row.id;
}

async function insertInflow(
  f: Fixture,
  opts: { at: Date; quantity: string; externalId: string; transferGroupId?: string }
): Promise<string> {
  const [row] = await db
    .insert(schema.holdingTransactions)
    .values({
      userId: f.userId,
      holdingId: f.inHoldingId,
      tokenId: f.tokenId,
      kind: 'deposit',
      quantity: opts.quantity,
      occurredAt: opts.at,
      source: 'etherscan',
      externalId: opts.externalId,
      ...(opts.transferGroupId ? { transferGroupId: opts.transferGroupId } : {}),
    })
    .returning();
  if (!row) throw new Error('inflow insert failed');
  return row.id;
}

/** The arrival half of a bridge: the same asset, the other chain (SC-336). */
async function insertBridgeArrival(
  f: Fixture,
  opts: { at: Date; quantity: string; externalId: string; transferGroupId?: string }
): Promise<string> {
  const [row] = await db
    .insert(schema.holdingTransactions)
    .values({
      userId: f.userId,
      holdingId: f.bridgeHoldingId,
      tokenId: f.bridgeTokenId,
      kind: 'transfer_in',
      quantity: opts.quantity,
      occurredAt: opts.at,
      source: 'etherscan',
      externalId: opts.externalId,
      ...(opts.transferGroupId ? { transferGroupId: opts.transferGroupId } : {}),
    })
    .returning();
  if (!row) throw new Error('bridge arrival insert failed');
  return row.id;
}

/**
 * A real instance, constructed directly rather than pulled from the container.
 *
 * `ReviewFeedService.test.ts` stubs `TransferReviewService` on the container to
 * isolate the feed's own collector, and a `Container.set` is permanent for the
 * process — so `Container.get` here returns that stub whenever the two files
 * share a `bun test` run. In isolation the tests passed and in the suite they
 * failed with "listPending is not a function", which is the same trap the DI
 * note in CLAUDE.md describes from the other direction.
 *
 * Constructing it runs the class-field initialisers against whatever the
 * container holds for its own dependencies, which is what we want: these tests
 * exercise the real SQL.
 */
function service(): TransferReviewService {
  return new TransferReviewService();
}

/** The one holding the user has of the fixture's token in `accountId`. */
async function createdHoldingIn(f: Fixture, accountId: string) {
  const rows = await db
    .select()
    .from(schema.holdings)
    .where(
      and(
        eq(schema.holdings.userId, f.userId),
        eq(schema.holdings.accountId, accountId),
        eq(schema.holdings.tokenId, f.tokenId)
      )
    );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/**
 * Answers a fresh withdrawal of `quantity` `internal` into `accountId`, whose
 * destination it opens, and returns the call's window.
 */
async function answerInto(
  f: Fixture,
  accountId: string,
  opts: { quantity: string; externalId: string; at: Date; counterparty?: string }
) {
  const outId = await insertOutflow(f, {
    at: opts.at,
    quantity: `-${opts.quantity}`,
    externalId: opts.externalId,
    ...(opts.counterparty ? { counterparty: opts.counterparty } : {}),
  });
  const before = new Date();
  expect(
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId, holdingId: null },
    })
  ).toEqual({ ok: true });
  return { outId, before, after: new Date() };
}

beforeEach(async () => {
  fixture = await setupFixture();
});

afterEach(async () => {
  if (fixture) await cleanupFixture(fixture);
  fixture = null;
});

describe('TransferReviewService — the queue', () => {
  test('is empty when there is nothing to answer', async () => {
    const f = fixture!;
    expect(await service().listPending(f.userId)).toEqual([]);
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('holds an unpaired outflow, and drops it once a group id is set', async () => {
    const f = fixture!;
    await insertOutflow(f, { at: anchor(), externalId: 'q-1' });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);

    await db
      .update(schema.holdingTransactions)
      .set({ transferGroupId: randomUUID() })
      .where(eq(schema.holdingTransactions.userId, f.userId));
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('excludes an outflow a human has already answered', async () => {
    const f = fixture!;
    await insertOutflow(f, { at: anchor(), externalId: 'q-2', transferReview: 'untracked' });
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('ignores inflows entirely — only an outflow can be a question', async () => {
    const f = fixture!;
    await insertInflow(f, { at: anchor(), quantity: '1.0', externalId: 'q-3' });
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('never asks about a trade settlement, which is the cash side of a trade (SC-1453)', async () => {
    const f = fixture!;
    await insertOutflow(f, { at: anchor(), externalId: 'q-4:settle', kind: 'settle_out' });
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
    expect(await service().listPending(f.userId)).toEqual([]);

    // The control: the same row as a withdrawal is a question, so the zero
    // above is the kind being excluded rather than a fixture that asks nothing.
    await insertOutflow(f, { at: anchor(), externalId: 'q-4' });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });
});

describe('TransferReviewService — candidates', () => {
  test('labels a same-window same-amount deposit as ambiguous only when another matches too', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-1' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 5 * 60_000),
      quantity: '0.999',
      externalId: 'c-in-1',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toHaveLength(1);
    // One viable candidate, inside the matcher's tolerance, and nothing else
    // matched — so `matches`, not `ambiguous` (SC-1364). The two-deposit case
    // is under "the entity boundary" below.
    expect(item?.candidates[0]?.withinStrictTolerance).toBe(true);
    expect(item?.candidates[0]?.reason).toBe('matches');
  });

  test('explains a deposit that is the right amount but hours late', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-2' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 4 * 60 * 60_000),
      quantity: '1.0',
      externalId: 'c-in-2',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates[0]?.reason).toBe('time_outside_window');
    expect(item?.candidates[0]?.withinStrictTolerance).toBe(false);
    // Signed: the deposit landed after the withdrawal.
    expect(item?.candidates[0]?.timeDeltaMs).toBeGreaterThan(0);
  });

  test('explains a deposit that is on time but outside the fee tolerance', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-3' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '0.95',
      externalId: 'c-in-3',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates[0]?.reason).toBe('quantity_outside_tolerance');
    // 5% smaller than the outflow — negative, which is the ordinary
    // fee-shaped direction.
    expect(item?.candidates[0]?.quantityDeltaPct).toBeCloseTo(-5, 3);
  });

  test('does not offer a deposit whose amount is nowhere near, even in the window', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-4' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '0.4',
      externalId: 'c-in-4',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toEqual([]);
  });

  test('does not offer a deposit already paired to something else', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-5' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '1.0',
      externalId: 'c-in-5',
      transferGroupId: randomUUID(),
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toEqual([]);
  });

  test('ranks the candidate the matcher would have taken above the near misses', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'c-6' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 3 * 60 * 60_000),
      quantity: '1.0',
      externalId: 'c-in-6a',
    });
    await insertInflow(f, {
      at: new Date(at.getTime() + 2 * 60_000),
      quantity: '0.998',
      externalId: 'c-in-6b',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates[0]?.reason).toBe('matches');
    expect(item?.candidates[1]?.reason).toBe('time_outside_window');
  });
});

describe('TransferReviewService — a withdrawal that landed in parts', () => {
  async function landed(f: Fixture, parts: Array<[minutes: number, quantity: string]>) {
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-200', externalId: 'parts-out' });
    const ids: string[] = [];
    for (const [i, [minutes, quantity]] of parts.entries()) {
      ids.push(
        await insertInflow(f, {
          at: new Date(at.getTime() + minutes * 60_000),
          quantity,
          externalId: `parts-in-${i}`,
        })
      );
    }
    return { outId, ids };
  }

  async function groupsOf(ids: string[]) {
    const rows = await db
      .select({ groupId: schema.holdingTransactions.transferGroupId })
      .from(schema.holdingTransactions)
      .where(inArray(schema.holdingTransactions.id, ids));
    return rows.map((r) => r.groupId);
  }

  test('offers the parts together when no single deposit is near', async () => {
    const f = fixture!;
    const { ids } = await landed(f, [
      [11, '150'],
      [800, '50'],
    ]);

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toEqual([]);
    expect(item?.combinations).toHaveLength(1);
    expect(item?.combinations[0]?.parts.map((p) => p.transactionId)).toEqual(ids);
    expect(item?.combinations[0]?.quantity).toBe('200');
  });

  test('`paired` with the parts links all three rows into one group', async () => {
    const f = fixture!;
    const { outId, ids } = await landed(f, [
      [11, '150'],
      [800, '50'],
    ]);

    const result = await service().resolve(f.userId, outId, 'paired', {
      matchTransactionId: ids[0],
      alsoMatchTransactionIds: ids.slice(1),
    });
    expect(result.ok).toBe(true);
    const groups = await groupsOf([outId, ...ids]);
    expect(new Set(groups).size).toBe(1);
    expect(groups[0]).not.toBeNull();
    expect((await service().listPending(f.userId)).length).toBe(0);

    // Undoing it releases every part, not only the first.
    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await groupsOf([outId, ...ids])).toEqual([null, null, null]);
  });

  /**
   * The refusal is RETURNED and the transaction commits, so a part claimed
   * before the failing one has to be released by hand. The sum case fails
   * before any claim; the control is a part that fails AFTER the first claim.
   */
  test('a total that is not the withdrawal is refused, and nothing stays linked', async () => {
    const f = fixture!;
    const { outId, ids } = await landed(f, [
      [11, '150'],
      [800, '25'],
    ]);
    const result = await service().resolve(f.userId, outId, 'paired', {
      matchTransactionId: ids[0],
      alsoMatchTransactionIds: ids.slice(1),
    });
    expect(result).toEqual({ ok: false, reason: 'sum', expected: '200' });
    expect(await groupsOf([outId, ...ids])).toEqual([null, null, null]);
  });

  test('a part already linked elsewhere releases the parts claimed before it', async () => {
    const f = fixture!;
    const { outId, ids } = await landed(f, [
      [11, '150'],
      [800, '50'],
    ]);
    const elsewhere = randomUUID();
    await db
      .update(schema.holdingTransactions)
      .set({ transferGroupId: elsewhere })
      .where(eq(schema.holdingTransactions.id, ids[1] as string));

    const result = await service().resolve(f.userId, outId, 'paired', {
      matchTransactionId: ids[0],
      alsoMatchTransactionIds: ids.slice(1),
    });
    expect(result).toEqual({ ok: false, reason: 'partner_gone' });
    expect(await groupsOf([outId, ids[0] as string])).toEqual([null, null]);
    expect(await groupsOf([ids[1] as string])).toEqual([elsewhere]);
  });

  test('a part that landed BEFORE the withdrawal is refused', async () => {
    const f = fixture!;
    const { outId, ids } = await landed(f, [
      [-5, '150'],
      [800, '50'],
    ]);
    const result = await service().resolve(f.userId, outId, 'paired', {
      matchTransactionId: ids[0],
      alsoMatchTransactionIds: ids.slice(1),
    });
    expect(result.ok).toBe(false);
    expect(await groupsOf([outId, ...ids])).toEqual([null, null, null]);
  });
});

describe('TransferReviewService — a bridge', () => {
  test('offers the arrival on the other chain as a candidate', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'br-1', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'br-in-1',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toHaveLength(1);
    expect(item?.candidates[0]?.holdingId).toBe(f.bridgeHoldingId);
    // Inside the matcher's own box, so the matcher would have taken it — and
    // does, once the row is not already answered.
    expect(item?.candidates[0]?.withinStrictTolerance).toBe(true);
  });

  test('names the candidate’s OWN symbol, not the withdrawal’s', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'br-2', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'br-in-2',
    });

    const [item] = await service().listPending(f.userId);
    const [bridgeToken] = await db
      .select({ symbol: schema.tokens.symbol })
      .from(schema.tokens)
      .where(eq(schema.tokens.id, f.bridgeTokenId));
    expect(item?.candidates[0]?.tokenSymbol).toBe(bridgeToken?.symbol ?? '');
    expect(item?.candidates[0]?.tokenSymbol).not.toBe(item?.tokenSymbol);
  });

  test('does not offer an arrival that landed before the money left', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'br-3', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() - 6 * 60_000),
      quantity: '1.0',
      externalId: 'br-in-3',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toHaveLength(0);
  });

  test('pairs an outflow to the arrival on the other chain, and writes both legs', async () => {
    const f = fixture!;
    const at = anchor();
    const outflowId = await insertOutflow(f, { at, externalId: 'br-4', kind: 'transfer_out' });
    const arrivalId = await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'br-in-4',
    });

    const result = await service().resolve(f.userId, outflowId, 'paired', {
      matchTransactionId: arrivalId,
    });
    expect(result.ok).toBe(true);

    const rows = await db
      .select({
        id: schema.holdingTransactions.id,
        groupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    const groups = new Set(rows.map((r) => r.groupId));
    expect(groups.size).toBe(1);
    expect([...groups][0]).not.toBeNull();
  });

  test('refuses to pair an outflow with a different asset on another chain', async () => {
    const f = fixture!;
    const at = anchor();
    const outflowId = await insertOutflow(f, { at, externalId: 'br-5', kind: 'transfer_out' });
    // Strip the L2 row's canonical key: now it is only a token with a similar
    // amount on another chain, which is not evidence of anything.
    await db
      .update(schema.tokens)
      .set({ providerMetadata: {} })
      .where(eq(schema.tokens.id, f.bridgeTokenId));
    const arrivalId = await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'br-in-5',
    });

    const result = await service().resolve(f.userId, outflowId, 'paired', {
      matchTransactionId: arrivalId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('partner_gone');

    const rows = await db
      .select({ groupId: schema.holdingTransactions.transferGroupId })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    expect(rows.every((r) => r.groupId === null)).toBe(true);
  });
});

describe('TransferReviewService — previewing a reopen', () => {
  test('offers the cross-chain arrival for a bridge already answered left_control', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'rp-1', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'rp-in-1',
    });
    await service().resolve(f.userId, outId, 'left_control');

    const candidates = await service().reopenPreview(f.userId, outId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.holdingId).toBe(f.bridgeHoldingId);
    expect(candidates[0]?.withinStrictTolerance).toBe(true);
  });

  test('offers NOTHING when the arrival is already held by a transfer group', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'rp-2', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'rp-in-2',
      transferGroupId: randomUUID(),
    });
    await service().resolve(f.userId, outId, 'left_control');

    expect(await service().reopenPreview(f.userId, outId)).toHaveLength(0);
  });

  test('offers nothing for a row that carries no answer', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'rp-3', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'rp-in-3',
    });

    expect(await service().reopenPreview(f.userId, outId)).toHaveLength(0);
  });

  test('will not preview another user’s row', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'rp-4', kind: 'transfer_out' });
    await insertBridgeArrival(f, {
      at: new Date(at.getTime() + 6_000),
      quantity: '0.9998',
      externalId: 'rp-in-4',
    });
    await service().resolve(f.userId, outId, 'left_control');

    expect(await service().reopenPreview(randomUUID(), outId)).toHaveLength(0);
  });
});

describe('TransferReviewService — answers', () => {
  test('pairing writes one group id across both legs and stamps the decision', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'a-1' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '1.0',
      externalId: 'a-in-1',
    });

    expect(
      await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId })
    ).toEqual({
      ok: true,
    });

    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    const out = rows.find((r) => r.id === outId);
    const inflow = rows.find((r) => r.id === inId);
    expect(out?.transferGroupId).toBeTruthy();
    expect(inflow?.transferGroupId).toBe(out?.transferGroupId ?? null);
    expect(out?.transferReview).toBe('paired');
    expect(out?.transferReviewedAt).toBeTruthy();
    // The inflow is *linked*, not *reviewed*: the question was asked about the
    // withdrawal, and stamping the deposit too would claim someone answered a
    // question that was never put to them.
    expect(inflow?.transferReview).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('a disposal and an untracked move both leave the queue without a group id', async () => {
    const f = fixture!;
    const leftId = await insertOutflow(f, { at: anchor(), externalId: 'a-2' });
    const goneId = await insertOutflow(f, { at: anchor(), externalId: 'a-3' });

    expect(await service().resolve(f.userId, leftId, 'left_control')).toEqual({ ok: true });
    expect(await service().resolve(f.userId, goneId, 'untracked')).toEqual({ ok: true });

    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    expect(rows.find((r) => r.id === leftId)?.transferReview).toBe('left_control');
    expect(rows.find((r) => r.id === goneId)?.transferReview).toBe('untracked');
    expect(rows.every((r) => r.transferGroupId === null)).toBe(true);
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('answering the same row twice is a no-op, not a second write', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), externalId: 'a-4' });
    expect(await service().resolve(f.userId, outId, 'untracked')).toEqual({ ok: true });
    expect(await service().resolve(f.userId, outId, 'left_control')).toEqual({
      ok: false,
      reason: 'gone',
    });

    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferReview).toBe('untracked');
  });

  test('refuses to pair with a deposit that was claimed in the meantime', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'a-5' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '1.0',
      externalId: 'a-in-5',
      transferGroupId: randomUUID(),
    });

    expect(
      await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId })
    ).toEqual({
      ok: false,
      reason: 'partner_gone',
    });

    // And crucially: the outflow is untouched, still in the queue. A refused
    // pairing that half-applied would leave a group id pointing at nothing.
    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferGroupId).toBeNull();
    expect(row?.transferReview).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('will not answer another user’s transfer', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), externalId: 'a-6' });
    expect(await service().resolve(randomUUID(), outId, 'untracked')).toEqual({
      ok: false,
      reason: 'gone',
    });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('reopening a pairing clears the group id from BOTH legs', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, externalId: 'a-7' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '1.0',
      externalId: 'a-in-7',
    });
    await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId });

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    expect(rows.every((r) => r.transferGroupId === null)).toBe(true);
    expect(rows.find((r) => r.id === outId)?.transferReview).toBeNull();
    expect(rows.find((r) => r.id === outId)?.transferReviewedAt).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('reopening something nobody answered is a no-op', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), externalId: 'a-8' });
    expect(await service().reopen(f.userId, outId)).toBe(false);
  });

  test('a "paired" decision with no partner is a programming error, not a silent write', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), externalId: 'a-9' });
    await expect(service().resolve(f.userId, outId, 'paired')).rejects.toThrow(
      /requires matchTransactionId/
    );
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });
});

describe('TransferReviewService — a divided answer', () => {
  test('records the reported 3,500 untracked / 500 disposed division', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 's-1',
    });

    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '500' },
    ]);

    expect(result).toEqual({ ok: true });
    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferReview).toBe('split');
    expect(row?.transferReviewSplit).toEqual([
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '500' },
    ]);
    expect(row?.transferReviewedAt).not.toBeNull();
  });

  test('a split leaves the queue — the count still reaches zero', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 's-2' });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);

    await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '60' },
      { decision: 'left_control', quantity: '40' },
    ]);

    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('refuses parts that do not add up, and says what they should add up to', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 's-3' });

    const short = await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '400' },
    ]);
    expect(short).toEqual({ ok: false, reason: 'sum', expected: '4000' });

    const over = await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '600' },
    ]);
    expect(over).toEqual({ ok: false, reason: 'sum', expected: '4000' });

    // Nothing was written by either attempt — the row is still a question.
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('rejects a one-part "split", which is a whole answer wearing a list', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 's-4' });
    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '100' },
    ]);
    expect(result.ok).toBe(false);
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('rejects the same outcome twice', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 's-5' });
    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '60' },
      { decision: 'untracked', quantity: '40' },
    ]);
    expect(result.ok).toBe(false);
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('a paired part links its deposit and writes the group id on both legs', async () => {
    const f = fixture!;
    const at = anchor();
    // The fee-shaped case: 4,000 left, 3,500 arrived, 500 was the fee. The
    // matcher refuses it at 12.5% outside its ±1%, and neither whole answer is
    // true of it.
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 's-6' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '3500',
      externalId: 's-in-6',
    });

    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'paired', quantity: '3500', matchTransactionId: inId },
      { decision: 'left_control', quantity: '500' },
    ]);

    expect(result).toEqual({ ok: true });
    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    const out = rows.find((r) => r.id === outId);
    const inflow = rows.find((r) => r.id === inId);
    expect(out?.transferGroupId).not.toBeNull();
    expect(inflow?.transferGroupId).toBe(out?.transferGroupId ?? '');
    expect(out?.transferReview).toBe('split');
  });

  /**
   * SC-888 — the invariant a fee portion must not break, asserted rather than
   * assumed.
   *
   * `transfer_group_id` is ONE column on the outflow, and
   * `CostBasisService`'s inflow branch hands the FIRST `transfer_in` every
   * buffered lot and then `pending.delete(tgid)`. A second row on one group id
   * therefore finds nothing buffered and opens a fresh market-value lot —
   * SC-150 exactly, and the reason `transferReviewSplitSchema` allows at most
   * one LINKING portion.
   *
   * A fee is not a linking portion, so `paired + fee` must be accepted AND
   * must produce exactly one arrival on the group. Both halves are needed: a
   * schema that refused it would be safe and useless, and one that accepted it
   * while writing two arrivals would be the defect.
   */
  test('a fee part never takes the group id — one deposit on the group, not two', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 's-fee-1' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '3500',
      externalId: 's-in-fee-1',
    });

    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'paired', quantity: '3500', matchTransactionId: inId },
      { decision: 'fee', quantity: '500' },
    ]);
    expect(result).toEqual({ ok: true });

    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    const out = rows.find((r) => r.id === outId);
    expect(out?.transferGroupId).not.toBeNull();
    const groupId = out?.transferGroupId ?? '';

    // Exactly two rows on the group — the departure and the one arrival. This
    // is the assertion that goes red if a fee ever acquires the group id,
    // whether by a third row being written for it or by the answer stamping
    // the id on one.
    const onGroup = rows.filter((r) => r.transferGroupId === groupId);
    expect(onGroup).toHaveLength(2);
    expect(onGroup.filter((r) => Number(r.quantity) > 0)).toHaveLength(1);
    expect(onGroup.map((r) => r.id).sort()).toEqual([outId, inId].sort());

    // And nothing new was written anywhere: a fee portion is a carve-out of a
    // quantity already in the ledger, so a `kind='fee'` row beside it would be
    // the same money twice and `OpeningBalanceReconciliationService` would
    // synthesize a phantom opening for the difference.
    expect(rows.filter((r) => r.kind === 'fee')).toHaveLength(0);
  });

  test('a paired part and a moved part on the SAME holding are refused, and write nothing', async () => {
    // One part per destination holding (SC-1665, feeds E2). The deposit is on
    // `inHolding`, so moving another part there would be a second arrival on
    // the one holding. The schema cannot see the deposit's holding; the
    // service reads the group's arrivals after writing and rolls back.
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 's-fee-2' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '2000',
      externalId: 's-in-fee-2',
    });

    const refused = await service().resolveSplit(f.userId, outId, [
      { decision: 'paired', quantity: '2000', matchTransactionId: inId },
      {
        decision: 'internal',
        quantity: '2000',
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      },
    ]);
    expect(refused).toMatchObject({ ok: false, reason: 'invalid' });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
    const [deposit] = await db
      .select({ transferGroupId: schema.holdingTransactions.transferGroupId })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, inId));
    expect(deposit?.transferGroupId).toBeNull();
  });

  test('a whole withdrawal can be answered `fee`', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-12.40',
      externalId: 's-fee-3',
    });
    expect(await service().resolve(f.userId, outId, 'fee')).toEqual({ ok: true });

    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferReview).toBe('fee');
    expect(row?.transferGroupId).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('refuses a paired part whose deposit was claimed in the meantime', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 's-7' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '3500',
      externalId: 's-in-7',
      transferGroupId: randomUUID(),
    });

    const result = await service().resolveSplit(f.userId, outId, [
      { decision: 'paired', quantity: '3500', matchTransactionId: inId },
      { decision: 'left_control', quantity: '500' },
    ]);

    expect(result).toEqual({ ok: false, reason: 'partner_gone' });
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('a split is reversible — reopening clears the parts and both group ids', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 's-8' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '3500',
      externalId: 's-in-8',
    });
    await service().resolveSplit(f.userId, outId, [
      { decision: 'paired', quantity: '3500', matchTransactionId: inId },
      { decision: 'untracked', quantity: '500' },
    ]);

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
    const out = rows.find((r) => r.id === outId);
    expect(out?.transferReview).toBeNull();
    expect(out?.transferReviewSplit).toBeNull();
    expect(rows.every((r) => r.transferGroupId === null)).toBe(true);
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('answering whole after a split clears the division', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 's-9' });
    await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '60' },
      { decision: 'left_control', quantity: '40' },
    ]);
    await service().reopen(f.userId, outId);
    expect(await service().resolve(f.userId, outId, 'left_control')).toEqual({ ok: true });

    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferReview).toBe('left_control');
    expect(row?.transferReviewSplit).toBeNull();
  });

  test('will not divide another user’s transfer', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 's-10' });
    const result = await service().resolveSplit(randomUUID(), outId, [
      { decision: 'untracked', quantity: '60' },
      { decision: 'left_control', quantity: '40' },
    ]);
    expect(result).toEqual({ ok: false, reason: 'gone' });
  });
});

/**
 * The route back to an answer already given (SC-181).
 *
 * 573 transfers were answered `left_control` in one bulk pass before an answer
 * could apply to part of a transaction, so a list that only ever shows
 * unanswered rows leaves the reported withdrawal unreachable.
 */
describe('TransferReviewService — answered transfers', () => {
  test('lists answered outflows and never unanswered ones', async () => {
    const f = fixture!;
    const answeredId = await insertOutflow(f, {
      at: anchor(),
      externalId: 'an-1',
      transferReview: 'left_control',
    });
    await insertOutflow(f, { at: anchor(), externalId: 'an-2' });

    const { items } = await service().listAnswered(f.userId);
    expect(items.map((r) => r.transactionId)).toEqual([answeredId]);
    expect(items[0]?.decision).toBe('left_control');
    expect(items[0]?.split).toBeNull();
  });

  test('carries the parts of a divided answer', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'an-3' });
    await service().resolveSplit(f.userId, outId, [
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '500' },
    ]);

    const { items } = await service().listAnswered(f.userId);
    expect(items).toHaveLength(1);
    expect(items[0]?.decision).toBe('split');
    expect(items[0]?.split).toEqual([
      { decision: 'untracked', quantity: '3500' },
      { decision: 'left_control', quantity: '500' },
    ]);
    expect(items[0]?.quantity).toBe('4000');
  });

  test('is nobody else’s list', async () => {
    const f = fixture!;
    await insertOutflow(f, { at: anchor(), externalId: 'an-4', transferReview: 'untracked' });
    expect((await service().listAnswered(randomUUID())).items).toEqual([]);
  });
});

describe('TransferReviewService — the answered list is reachable', () => {
  /** The bulk-pass shape: answered, with nothing recording who answered. */
  async function insertBulkPassed(f: Fixture, externalId: string, at: Date): Promise<string> {
    return insertOutflow(f, {
      at: anchor(),
      externalId,
      transferReview: 'left_control',
      createdAt: at,
      updatedAt: at,
    });
  }

  test('an answer a person gave is not buried under answers nobody gave', async () => {
    const f = fixture!;
    const day = (n: number) => new Date(Date.UTC(2026, 4, n));

    // Three undated rows, then the one a person actually answered. Under
    // `desc(transferReviewedAt)` the three NULLs sort FIRST and fill a page of
    // three, so `humanId` is absent — not last, absent.
    await insertBulkPassed(f, 'ord-1', day(17));
    await insertBulkPassed(f, 'ord-2', day(18));
    await insertBulkPassed(f, 'ord-3', day(19));
    const humanId = await insertOutflow(f, {
      at: anchor(),
      externalId: 'ord-human',
      transferReview: 'left_control',
      transferReviewedAt: day(20),
      createdAt: day(16),
      updatedAt: day(16),
    });

    const { items } = await service().listAnswered(f.userId, { limit: 3 });
    expect(items.map((r) => r.transactionId)).toContain(humanId);
    expect(items[0]?.transactionId).toBe(humanId);
  });

  test('every answered row is reachable by paging, none twice', async () => {
    const f = fixture!;
    // One timestamp for all five, so the sort key alone cannot order them. A
    // keyset cursor over a non-unique key skips and repeats rows; `id` is what
    // stops that, and it is the same defect SC-193 was.
    const sameInstant = new Date(Date.UTC(2026, 4, 17, 12));
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      ids.add(await insertBulkPassed(f, `page-${i}`, sameInstant));
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await service().listAnswered(f.userId, { limit: 2, cursor });
      seen.push(...page.items.map((r) => r.transactionId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(ids);
  });

  test('the last page says so rather than offering another', async () => {
    const f = fixture!;
    await insertBulkPassed(f, 'last-1', new Date(Date.UTC(2026, 4, 17)));
    await insertBulkPassed(f, 'last-2', new Date(Date.UTC(2026, 4, 18)));

    const first = await service().listAnswered(f.userId, { limit: 1 });
    expect(first.nextCursor).not.toBeNull();

    const second = await service().listAnswered(f.userId, {
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  test('says which answers are the reader’s own and which are unattributed', async () => {
    const f = fixture!;
    const bulkId = await insertBulkPassed(f, 'src-bulk', new Date(Date.UTC(2026, 4, 17)));
    const outId = await insertOutflow(f, { at: anchor(), externalId: 'src-own' });
    await service().resolve(f.userId, outId, 'untracked');

    const { items } = await service().listAnswered(f.userId);
    const bySource = new Map(items.map((r) => [r.transactionId, r]));
    expect(bySource.get(outId)?.answerSource).toBe('user');
    expect(bySource.get(outId)?.reviewedAt).not.toBeNull();
    expect(bySource.get(bulkId)?.answerSource).toBe('unattributed');
    expect(bySource.get(bulkId)?.reviewedAt).toBeNull();
  });

  test('a cursor it cannot read is refused, not treated as page one', async () => {
    const f = fixture!;
    await insertBulkPassed(f, 'bad-cursor', new Date(Date.UTC(2026, 4, 17)));

    expect(service().listAnswered(f.userId, { cursor: 'not-a-cursor' })).rejects.toThrow(
      MalformedCursorError
    );
  });

  /**
   * SC-244. The search moved here because the surface's own version could only
   * see the page it had fetched, and reported the result in the words it uses
   * for a reader who has answered nothing.
   */
  describe('the search reads every row, not the page', () => {
    /** The ticket's shape: the match is on page TWO and the reader is on one. */
    test('finds a row past the first page', async () => {
      const f = fixture!;
      const day = (n: number) => new Date(Date.UTC(2026, 4, n));
      for (let i = 0; i < 5; i++) await insertBulkPassed(f, `noise-${i}`, day(20 - i));
      await insertOutflow(f, {
        at: anchor(),
        externalId: 'revolut-one',
        transferReview: 'left_control',
        counterparty: 'Revolut Ltd',
        createdAt: day(10),
        updatedAt: day(10),
      });

      // Unsearched, a page of two cannot reach it.
      const page = await service().listAnswered(f.userId, { limit: 2 });
      expect(page.items.map((r) => r.counterparty)).not.toContain('Revolut Ltd');

      const found = await service().listAnswered(f.userId, { limit: 2, search: 'revolut' });
      expect(found.items).toHaveLength(1);
      expect(found.items[0]?.counterparty).toBe('Revolut Ltd');
      // And the reply does not offer a page that does not exist.
      expect(found.nextCursor).toBeNull();
    });

    test('matches a fragment, in any case', async () => {
      const f = fixture!;
      await insertOutflow(f, {
        at: anchor(),
        externalId: 'case-1',
        transferReview: 'left_control',
        counterparty: 'Revolut Ltd',
      });
      expect((await service().listAnswered(f.userId, { search: 'VOLUT' })).items).toHaveLength(1);
      expect((await service().listAnswered(f.userId, { search: 'monzo' })).items).toHaveLength(0);
    });

    /**
     * The four fields are CONCATENATED rather than ORed, for the reason the
     * surface joined them: one term the reader expects to match one row across
     * two columns. Four ORed predicates would match neither row here, and no
     * predicate at all would match both — so this pins the concatenation
     * specifically, not merely "a search happens".
     */
    test('matches across the columns, the way the surface used to', async () => {
      const f = fixture!;
      const [institution] = await db
        .select({ name: schema.institutions.name })
        .from(schema.institutions)
        .where(eq(schema.institutions.id, f.institutionId));
      await insertOutflow(f, {
        at: anchor(),
        externalId: 'across-hit',
        transferReview: 'left_control',
        counterparty: 'Revolut Ltd',
      });
      await insertBulkPassed(f, 'across-miss', new Date(Date.UTC(2026, 4, 17)));

      // Spans the institution/counterparty boundary — contiguous only in the
      // concatenation, and only for the row that has a counterparty.
      const spanning = `${institution?.name} Revolut`;
      const found = await service().listAnswered(f.userId, { search: spanning });
      expect(found.items).toHaveLength(1);
      expect(found.items[0]?.counterparty).toBe('Revolut Ltd');
    });

    /**
     * A negative control on `ilikePattern`. Unescaped, `%` is the pattern that
     * matches every row — so a reader who typed one would be handed their whole
     * list back as if it were a result.
     */
    test('a wildcard the reader typed is a character, not a wildcard', async () => {
      const f = fixture!;
      await insertBulkPassed(f, 'wild-1', new Date(Date.UTC(2026, 4, 17)));
      expect((await service().listAnswered(f.userId, { search: '%' })).items).toHaveLength(0);
      expect((await service().listAnswered(f.userId, { search: '_' })).items).toHaveLength(0);
    });

    test('an empty or blank term is not a search at all', async () => {
      const f = fixture!;
      await insertBulkPassed(f, 'blank-1', new Date(Date.UTC(2026, 4, 17)));
      expect((await service().listAnswered(f.userId, { search: '   ' })).items).toHaveLength(1);
      expect((await service().listAnswered(f.userId, { search: '' })).items).toHaveLength(1);
    });

    test('never reaches another user’s rows', async () => {
      const f = fixture!;
      await insertOutflow(f, {
        at: anchor(),
        externalId: 'tenant-1',
        transferReview: 'left_control',
        counterparty: 'Revolut Ltd',
      });
      expect(
        (await service().listAnswered(randomUUID(), { search: 'revolut' })).items
      ).toHaveLength(0);
    });
  });
});

describe('TransferReviewService — moved to a holding Scani tracks', () => {
  /** The rows this answer wrote, if any. */
  async function createdInflows(f: Fixture, outflowId: string) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outflowId)
        )
      );
  }

  async function balanceOf(holdingId: string): Promise<string | undefined> {
    const [row] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, holdingId));
    return row?.balance;
  }

  async function outflowRow(outflowId: string) {
    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outflowId));
    return row;
  }

  test('writes the arrival, shares the group id, and moves an anchor nobody syncs', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-1' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.holdingId).toBe(f.inHoldingId);
    expect(inflow?.quantity).toBe('4000');
    expect(inflow?.kind).toBe('transfer_in');
    // Dated when the money left, because that is the only date anyone knows.
    expect(inflow?.occurredAt.getTime()).toBe(at.getTime());

    // The pair, not a lookalike. Without the shared group id `walkComponent`
    // walks the destination on its own and opens a fresh market-value lot —
    // the invented gain SC-150 closed, arriving by another route.
    const out = await outflowRow(outId);
    expect(out?.transferReview).toBe('internal');
    expect(out?.transferGroupId).not.toBeNull();
    expect(inflow?.transferGroupId).toBe(out?.transferGroupId ?? '');

    // The assertion this whole ticket turns on, in the direction SC-856 turned
    // it. `inHolding` is `source = 'manual'` on an account no balance sync
    // owns, so nothing else will ever put the 4,000 in: leaving the anchor at
    // 1 is what made the owner raise it by hand and write a second arrival.
    expect(await balanceOf(f.inHoldingId)).toBe('4001');

    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  /** A deposit the owner typed on the destination, as a balance edit writes it. */
  async function typeDeposit(f: Fixture, at: Date, quantity: string, tag: string) {
    const [row] = await db
      .insert(schema.holdingTransactions)
      .values({
        userId: f.userId,
        holdingId: f.inHoldingId,
        tokenId: f.tokenId,
        kind: 'deposit',
        quantity,
        occurredAt: at,
        source: 'user-balance-edit',
        externalId: `manual-edit:${tag}`,
        sourceMetadata: { cause: 'flow', editedAt: at.toISOString() },
      })
      .returning({ id: schema.holdingTransactions.id });
    return row!.id;
  }

  async function typedDeposits(f: Fixture) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.holdingId, f.inHoldingId),
          eq(schema.holdingTransactions.source, 'user-balance-edit')
        )
      );
  }

  test('takes over a deposit the owner already typed, and a reopen puts it back (SC-1474)', async () => {
    const f = fixture!;
    const at = anchor();
    // The owner raised the savings pot by hand when the money landed, two
    // hours after it left. The balance already includes it.
    await typeDeposit(f, new Date(at.getTime() + 2 * 3600_000), '4000', 'a');
    await seedHoldingCache(db, (calculator) =>
      calculator
        .update(schema.holdings)
        .set({ balance: '4001' })
        .where(eq(schema.holdings.id, f.inHoldingId))
    );
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-adopt' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    // One record of the move, not two, and the balance is not raised again.
    expect(await createdInflows(f, outId)).toHaveLength(1);
    expect(await typedDeposits(f)).toHaveLength(0);
    expect(await balanceOf(f.inHoldingId)).toBe('4001');

    expect(await service().reopen(f.userId, outId)).toBe(true);

    // The owner's own entry comes back exactly as written.
    expect(await createdInflows(f, outId)).toHaveLength(0);
    const restored = await typedDeposits(f);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.quantity).toBe('4000');
    expect(restored[0]?.externalId).toBe('manual-edit:a');
    expect(await balanceOf(f.inHoldingId)).toBe('4001');
    // It is a row written again, so it is labelled as one (D-5): the typed
    // deposit carried no label here, and comes back with the one its facts give.
    expect(restored[0]).toMatchObject({ ledgerKind: 'inflow', kindOrigin: 'person' });
  });

  test('leaves two same-amount typed deposits alone rather than guess (SC-1474)', async () => {
    const f = fixture!;
    const at = anchor();
    await typeDeposit(f, new Date(at.getTime() + 3600_000), '4000', 'b');
    await typeDeposit(f, new Date(at.getTime() + 7200_000), '4000', 'c');
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-ambiguous' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    expect(await typedDeposits(f)).toHaveLength(2);
    expect(await createdInflows(f, outId)).toHaveLength(1);
  });

  test('as one part of a split, writes the PART’s amount and not the row’s', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'i-2',
    });

    expect(
      await service().resolveSplit(f.userId, outId, [
        {
          decision: 'internal',
          quantity: '3500',
          destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
        },
        { decision: 'left_control', quantity: '500' },
      ])
    ).toEqual({ ok: true });

    const [inflow] = await createdInflows(f, outId);
    // 3,500 arrived. Writing 4,000 would trade an overstated gain for an
    // overstated balance — the same error wearing the other hat.
    expect(inflow?.quantity).toBe('3500');
    // And the anchor moves by the PORTION too, for the same reason — 4,001
    // here would put the 500 that genuinely left into the destination.
    expect(await balanceOf(f.inHoldingId)).toBe('3501');

    const out = await outflowRow(outId);
    expect(out?.transferReview).toBe('split');
    expect(inflow?.transferGroupId).toBe(out?.transferGroupId ?? '');
  });

  test('fans out to two destinations under ONE group, each arrival its own part (SC-1665)', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'i-e2' });

    expect(
      await service().resolveSplit(f.userId, outId, [
        {
          decision: 'internal',
          quantity: '3000',
          destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
        },
        {
          decision: 'internal',
          quantity: '700',
          destination: { accountId: f.emptyAccountId, holdingId: null },
        },
        { decision: 'left_control', quantity: '300' },
      ])
    ).toEqual({ ok: true });

    const created = await createdHoldingIn(f, f.emptyAccountId);
    const arrivals = await createdInflows(f, outId);
    expect(new Map(arrivals.map((a) => [a.holdingId, a.quantity]))).toEqual(
      new Map([
        [f.inHoldingId, '3000'],
        [created.id, '700'],
      ])
    );
    const out = await outflowRow(outId);
    expect(out?.transferGroupId).not.toBeNull();
    expect(arrivals.map((a) => a.transferGroupId)).toEqual([
      out?.transferGroupId ?? '',
      out?.transferGroupId ?? '',
    ]);
    expect(await balanceOf(f.inHoldingId)).toBe('3001');

    // Reopening takes back every arrival the answer wrote, not only the first.
    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await createdInflows(f, outId)).toEqual([]);
  });

  test('a second destination that is gone writes nothing at all, not half an answer', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'i-e2x' });

    const result = await service().resolveSplit(f.userId, outId, [
      {
        decision: 'internal',
        quantity: '3000',
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      },
      {
        decision: 'internal',
        quantity: '1000',
        destination: { accountId: randomUUID(), holdingId: null },
      },
    ]);

    expect(result).toEqual({ ok: false, reason: 'destination_gone' });
    expect(await createdInflows(f, outId)).toEqual([]);
    expect(await balanceOf(f.inHoldingId)).toBe('1');
    expect((await outflowRow(outId))?.transferGroupId).toBeNull();
  });

  test('a paired part and a moved part share one group id (SC-1665)', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-e2p' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '3000',
      externalId: 'i-e2p-in',
    });

    expect(
      await service().resolveSplit(f.userId, outId, [
        { decision: 'paired', quantity: '3000', matchTransactionId: inId },
        {
          decision: 'internal',
          quantity: '1000',
          destination: { accountId: f.emptyAccountId, holdingId: null },
        },
      ])
    ).toEqual({ ok: true });

    const out = await outflowRow(outId);
    const deposit = await outflowRow(inId);
    const [arrival] = await createdInflows(f, outId);
    expect(out?.transferGroupId).not.toBeNull();
    expect(deposit?.transferGroupId).toBe(out?.transferGroupId ?? '');
    expect(arrival?.transferGroupId).toBe(out?.transferGroupId ?? '');
  });

  test('sends money to a second holding of the same token in the SAME account', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-700', externalId: 'i-3' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.outAccountId, holdingId: f.sameAccountHoldingId },
      })
    ).toEqual({ ok: true });

    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.holdingId).toBe(f.sameAccountHoldingId);
    // Hand-maintained and on an account nobody syncs, so the anchor moves
    // (SC-856). This assertion read 6500.32 until then, on the premise that
    // the owner had ALREADY raised it when the money landed — a premise
    // `writeInflow` cannot check, since a hand edit with no stated cause
    // moves the anchor and writes no row. The queue's answer for an arrival
    // that already exists is `paired`; `internal` means nothing recorded it.
    expect(await balanceOf(f.sameAccountHoldingId)).toBe('7200.32');
  });

  test('creates the holding when the account tracks none, at the amount that moved', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-250', externalId: 'i-4' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.emptyAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const [created] = await db
      .select()
      .from(schema.holdings)
      .where(
        and(
          eq(schema.holdings.userId, f.userId),
          eq(schema.holdings.accountId, f.emptyAccountId),
          eq(schema.holdings.tokenId, f.tokenId)
        )
      );
    expect(created).toBeDefined();
    // Not zero. The money is there and nobody has said otherwise — and a
    // holding at zero holding a 250 deposit would read as 250 short from the
    // day it was made.
    expect(created?.balance).toBe('250');
    expect(created?.source).toBe('manual');

    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.holdingId).toBe(created?.id ?? '');
  });

  test('refuses a destination that is not the user’s, and writes nothing at all', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'i-5' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: randomUUID(), holdingId: randomUUID() },
      })
    ).toEqual({ ok: false, reason: 'destination_gone' });

    expect(await createdInflows(f, outId)).toHaveLength(0);
    // The whole answer is rolled back — the row is still a question.
    expect((await outflowRow(outId))?.transferReview).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('refuses the holding the money left — that is a no-op, not a destination', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'i-6' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.outAccountId, holdingId: f.outHoldingId },
      })
    ).toEqual({ ok: false, reason: 'destination_gone' });
    expect(await createdInflows(f, outId)).toHaveLength(0);
  });

  test('reopening deletes the arrival it wrote, on both legs', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'i-7' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    expect(await createdInflows(f, outId)).toHaveLength(1);

    expect(await service().reopen(f.userId, outId)).toBe(true);

    // Leaving it behind is how the NEXT answer double-counts: a 4,000 inflow
    // on the destination for a withdrawal now marked as a disposal.
    expect(await createdInflows(f, outId)).toHaveLength(0);
    const out = await outflowRow(outId);
    expect(out?.transferReview).toBeNull();
    expect(out?.transferGroupId).toBeNull();
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('answering differently after a reopen leaves nothing behind', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'i-8' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    await service().reopen(f.userId, outId);
    expect(await service().resolve(f.userId, outId, 'left_control')).toEqual({ ok: true });

    expect(await createdInflows(f, outId)).toHaveLength(0);
    expect(await balanceOf(f.inHoldingId)).toBe('1');
  });

  test('re-answering with a different destination moves the arrival, never duplicates it', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 'i-9' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    await service().reopen(f.userId, outId);
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.outAccountId, holdingId: f.sameAccountHoldingId },
    });

    const rows = await createdInflows(f, outId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.holdingId).toBe(f.sameAccountHoldingId);
  });

  test('the written arrival is never offered as a candidate for another transfer', async () => {
    // It carries a group id from the moment it is written, and the candidate
    // search only looks at unclaimed inflows — so it cannot be paired to a
    // second outflow and counted twice.
    const f = fixture!;
    const at = anchor();
    const answeredId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-10' });
    await service().resolve(f.userId, answeredId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });

    await insertOutflow(f, { at, quantity: '-4000', externalId: 'i-11' });
    const [pending] = await service().listPending(f.userId);
    expect(pending?.candidates).toEqual([]);
  });
});

/**
 * SC-356. The holding an `internal` answer creates used to be `manual` at the
 * moved amount on EVERY destination. On a wallet or an exchange that is a
 * balance no sync may correct (`HoldingsSyncHelper` skips manual rows) and a
 * row no sync can find, so the next pass creates a second holding for the same
 * (account, token). Six answers in the SC-350 repair would have opened 4,250
 * USDT across two Ethereum wallets that hold none.
 */
describe('TransferReviewService — who owns the balance of a holding it had to create', () => {
  async function createdInflows(f: Fixture, outflowId: string) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outflowId)
        )
      );
  }

  async function createdHolding(f: Fixture, accountId: string) {
    const rows = await db
      .select()
      .from(schema.holdings)
      .where(
        and(
          eq(schema.holdings.userId, f.userId),
          eq(schema.holdings.accountId, accountId),
          eq(schema.holdings.tokenId, f.tokenId)
        )
      );
    return rows;
  }

  test('opens a wallet destination as the sync’s own row, at its arrival until the sync reads', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-1000', externalId: 's356-1' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.walletSyncedAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const rows = await createdHolding(f, f.walletSyncedAccountId);
    expect(rows).toHaveLength(1);
    // The 1000 that arrived, as history has read it since A5 PR-2: no reading
    // yet, so the engine sums the ledger. The sync's first reading supersedes
    // it. The wallet path runs `staleStrategy: 'preserve'`, so a token the
    // chain never reports is never visited and the 1000 stands until the
    // person corrects it; production held no such row at the flip (A5 PR-3).
    expect(rows[0]?.balance).toBe('1000');
    expect(rows[0]?.source).toBe('blockchain');
    // A person picked this account in the form. That is what the column says.
    expect(rows[0]?.arrival).toBe('user_confirmed');

    // The arrival is in the ledger either way — that is what carries cost
    // basis across the pair, and it is untouched by the balance decision.
    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.holdingId).toBe(rows[0]?.id ?? '');
    expect(inflow?.quantity).toBe('1000');
  });

  test('opens an exchange destination as the sync’s own row, at its arrival until the sync reads', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-3250', externalId: 's356-2' });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.exchangeSyncedAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const rows = await createdHolding(f, f.exchangeSyncedAccountId);
    expect(rows).toHaveLength(1);
    // What arrived, until the exchange sync's next reading (A5 PR-3).
    expect(rows[0]?.balance).toBe('3250');
    expect(rows[0]?.source).toBe('sync_exchange_balances');

    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.quantity).toBe('3250');
  });

  test('a disconnected integration is not a sync — the row stays the user’s', async () => {
    const f = fixture!;
    // `isActive = false` is how `IntegrationCredentialsService.deleteCredentials`
    // disconnects, and the exchange sync filters on it. Nothing will fetch this
    // account again, so a row opened at zero under a sync's source would sit at
    // zero forever with nobody allowed to think it was theirs to fix.
    await db
      .update(schema.userIntegrationCredentials)
      .set({ isActive: false })
      .where(eq(schema.userIntegrationCredentials.institutionId, f.exchangeInstitutionId));

    const outId = await insertOutflow(f, { at: anchor(), quantity: '-77', externalId: 's356-3' });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.exchangeSyncedAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const rows = await createdHolding(f, f.exchangeSyncedAccountId);
    expect(rows[0]?.balance).toBe('77');
    expect(rows[0]?.source).toBe('manual');
  });

  test('an account whose wallet row is gone is not a sync destination either', async () => {
    const f = fixture!;
    // `SyncWalletBalancesUseCase` walks the user's ACTIVE wallets and refuses
    // to resurrect an account whose wallet is gone, so `metadata.userWalletId`
    // alone is not evidence anything still syncs this account.
    await db
      .update(schema.userWallets)
      .set({ isActive: false })
      .where(eq(schema.userWallets.userId, f.userId));

    const outId = await insertOutflow(f, { at: anchor(), quantity: '-12', externalId: 's356-4' });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.walletSyncedAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const rows = await createdHolding(f, f.walletSyncedAccountId);
    expect(rows[0]?.balance).toBe('12');
    expect(rows[0]?.source).toBe('manual');
  });

  test('a split’s internal portion opens the same way — the portion, not the row', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-4000', externalId: 's356-5' });

    expect(
      await service().resolveSplit(f.userId, outId, [
        {
          decision: 'internal',
          quantity: '3500',
          destination: { accountId: f.walletSyncedAccountId, holdingId: null },
        },
        { decision: 'left_control', quantity: '500' },
      ])
    ).toEqual({ ok: true });

    const rows = await createdHolding(f, f.walletSyncedAccountId);
    expect(rows).toHaveLength(1);
    // The portion that arrived, until the sync reads (A5 PR-3).
    expect(rows[0]?.balance).toBe('3500');
    expect(rows[0]?.source).toBe('blockchain');
    const [inflow] = await createdInflows(f, outId);
    expect(inflow?.quantity).toBe('3500');
  });
});

/**
 * SC-631. Reopening an `internal` answer deletes the arrival it wrote and used
 * to leave the HOLDING that answer created standing — at the amount that
 * moved, with nothing in the ledger explaining it and no sync allowed to
 * correct it (`HoldingsSyncHelper` skips `manual` rows).
 *
 * Every test here asserts the state of the HOLDING after a reopen, because
 * that is the number a person sees. "The arrival row is gone" was already
 * asserted and is true of the bug.
 */
describe('TransferReviewService — reopening an answer that had to create its destination', () => {
  async function holdingsIn(f: Fixture, accountId: string) {
    return db
      .select()
      .from(schema.holdings)
      .where(
        and(
          eq(schema.holdings.userId, f.userId),
          eq(schema.holdings.accountId, accountId),
          eq(schema.holdings.tokenId, f.tokenId)
        )
      );
  }

  /** Answer `internal` into the empty, non-sync-owned account — the shape
   *  SC-187 was built for and the one that opens at the moved amount. */
  async function answerIntoEmptyAccount(
    f: Fixture,
    opts: { quantity: string; externalId: string }
  ): Promise<{ outId: string; holdingId: string }> {
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: `-${opts.quantity}`,
      externalId: opts.externalId,
    });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.emptyAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });
    const created = await holdingsIn(f, f.emptyAccountId);
    expect(created).toHaveLength(1);
    expect(created[0]?.balance).toBe(opts.quantity);
    expect(created[0]?.source).toBe('manual');
    return { outId, holdingId: created[0]?.id ?? '' };
  }

  test('the created holding goes with the answer', async () => {
    const f = fixture!;
    const { outId } = await answerIntoEmptyAccount(f, { quantity: '250', externalId: 's631-1' });

    // IF YOU ARE READING THIS BECAUSE THIS TEST WENT RED, IT IS PROBABLY NOT
    // STALE. `TransferDestinationOpener.open` creates the destination and
    // records its opening through `SnapshotWriter.record`, so every holding an
    // answer opens in an unsynced account carries an observation from birth
    // (SC-641). `holdingIsUntouched` leaves that one row out by its source,
    // `HOLDING_OPEN_OBSERVATION_SOURCE`, the way `holding_coverage` is
    // excluded for being derived. An opening recorded under any other source
    // makes it answer "touched" for all of them, and SC-631 stops deleting
    // anything. Measured before the opening had a source of its own: a
    // creation observation fails exactly here and nowhere else, which is why
    // this test is the whole warning. Deleting this assertion buys a green
    // suite and puts the money bug back.
    expect(await service().reopen(f.userId, outId)).toBe(true);

    // THE NUMBER A PERSON SEES. Before this fix the account went on showing
    // 250 of a token it held none of before the answer, with zero ledger rows
    // to explain it and the answer that put it there withdrawn.
    expect(await holdingsIn(f, f.emptyAccountId)).toEqual([]);
  });

  test('a destination that already existed is left alone', async () => {
    const f = fixture!;
    // MUST-BE-ABSENT. `writeInflow` never moved this row's balance, so it is
    // not this reopen's to remove. A fix that deleted on "the arrival was
    // here" rather than on "this answer created it" fails exactly here.
    const [before] = await db
      .select()
      .from(schema.holdings)
      .where(eq(schema.holdings.id, f.inHoldingId));
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-40', externalId: 's631-2' });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const after = await db
      .select()
      .from(schema.holdings)
      .where(eq(schema.holdings.id, f.inHoldingId));
    expect(after).toHaveLength(1);
    expect(after[0]?.balance).toBe(before?.balance ?? '');
  });

  test('a created holding the owner has since edited is left alone', async () => {
    const f = fixture!;
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '250',
      externalId: 's631-3',
    });
    // A `growth` edit writes an OBSERVATION and no ledger row at all
    // (`ManualBalanceEditService` returns before the transaction insert), so
    // "nothing in the ledger" is not enough to call the row untouched.
    // Deleting here would discard a figure the owner typed.
    await db.insert(schema.holdingBalanceObservations).values({
      userId: f.userId,
      holdingId,
      balance: '312',
      observedAt: new Date(),
      source: 'user-balance-edit',
    });

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const after = await holdingsIn(f, f.emptyAccountId);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(holdingId);
  });

  test('a created holding that has acquired other ledger rows is left alone', async () => {
    const f = fixture!;
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '250',
      externalId: 's631-4',
    });
    await db.insert(schema.holdingTransactions).values({
      userId: f.userId,
      holdingId,
      tokenId: f.tokenId,
      kind: 'deposit',
      quantity: '10',
      occurredAt: new Date(),
      source: 'kraken-api',
      externalId: 's631-4-later',
    });

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const after = await holdingsIn(f, f.emptyAccountId);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(holdingId);
  });

  /** A second transfer answered into the account the first answer opened a holding in. */
  async function answerAnother(f: Fixture, quantity: string, externalId: string) {
    const outId = await insertOutflow(f, { at: anchor(), quantity: `-${quantity}`, externalId });
    await answerInto(f, outId);
    return outId;
  }

  async function answerInto(f: Fixture, outId: string, observedEvent = false) {
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.emptyAccountId, holdingId: null },
        observedEvent,
      })
    ).toEqual({ ok: true });
  }

  const balanceIn = async (f: Fixture) =>
    (await holdingsIn(f, f.emptyAccountId)).map((holding) => holding.balance);

  test.each([
    { first: 'opened', marked: true },
    { first: 'second', marked: true },
    // Written before an observation said that a transfer moved it.
    { first: 'opened', marked: false },
    { first: 'second', marked: false },
  ])(
    'two answers into one new holding, both reopened, $first one first (marked: $marked), leave nothing in it',
    async ({ first, marked }) => {
      const f = fixture!;
      const name = `both-${first}-${marked}`;
      const { outId: opened, holdingId } = await answerIntoEmptyAccount(f, {
        quantity: '200',
        externalId: `${name}-1`,
      });
      const second = await answerAnother(f, '300', `${name}-2`);
      expect(await balanceIn(f)).toEqual(['500']);
      if (!marked) {
        await db
          .update(schema.holdingBalanceObservations)
          .set({ sourceMetadata: { origin: 'updateHolding' } })
          .where(
            and(
              eq(schema.holdingBalanceObservations.holdingId, holdingId),
              eq(schema.holdingBalanceObservations.source, 'sync-capture')
            )
          );
      }

      for (const outId of first === 'opened' ? [opened, second] : [second, opened]) {
        expect(await service().reopen(f.userId, outId)).toBe(true);
      }
      expect(await balanceIn(f)).toEqual(['0']);
    }
  );

  test('the answer that opened a holding, reopened and given again beside a second arrival, gives the same balance', async () => {
    const f = fixture!;
    const { outId } = await answerIntoEmptyAccount(f, { quantity: '200', externalId: 'again-1' });
    await answerAnother(f, '30', 'again-2');
    expect(await balanceIn(f)).toEqual(['230']);

    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await balanceIn(f)).toEqual(['30']);
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual(['230']);
  });

  test('an answer reopened and given again after a balance edit gives the edited balance', async () => {
    const f = fixture!;
    const { holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'edited-1',
    });
    const second = await answerAnother(f, '30', 'edited-2');
    await Container.get(UpdateHoldingUseCase).execute(holdingId, { balance: '250' }, f.userId);

    expect(await service().reopen(f.userId, second)).toBe(true);
    expect(await balanceIn(f)).toEqual(['220']);
    await answerInto(f, second);
    expect(await balanceIn(f)).toEqual(['250']);
  });

  const typed = (
    holdingId: string,
    balance: string,
    editCause?: 'flow' | 'growth' | 'correction'
  ) =>
    Container.get(UpdateHoldingUseCase).execute(
      holdingId,
      { balance, ...(editCause ? { editCause } : {}) },
      fixture!.userId
    );

  /** Opened at 200, then the person's 1000, which the undo leaves as it is. */
  async function undoneAfterTyping(f: Fixture, name: string) {
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: name,
    });
    await typed(holdingId, '1000');
    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await balanceIn(f)).toEqual(['1000']);
    return { outId, holdingId };
  }

  /** Opened at 200 with 30 from elsewhere in it, and the undo takes the 200 out. */
  async function undoneBesideAnother(f: Fixture, name: string) {
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: name,
    });
    await answerAnother(f, '30', `${name}-other`);
    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await balanceIn(f)).toEqual(['30']);
    return { outId, holdingId };
  }

  test('a balance typed over an opened holding is the same after the answer is reopened and given again, three times', async () => {
    const f = fixture!;
    const { outId } = await undoneAfterTyping(f, 'typed-rounds');
    for (let round = 0; round < 3; round++) {
      await answerInto(f, outId);
      expect(await balanceIn(f)).toEqual(['1000']);
      expect(await service().reopen(f.userId, outId)).toBe(true);
      expect(await service().reopen(f.userId, outId)).toBe(false);
      expect(await balanceIn(f)).toEqual(['1000']);
    }
  });

  test('a balance typed again between the second answer and its undo stays too', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneAfterTyping(f, 'typed-later');
    await answerInto(f, outId);
    await typed(holdingId, '900');
    expect(await service().reopen(f.userId, outId)).toBe(true);
    expect(await balanceIn(f)).toEqual(['900']);
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual(['900']);
  });

  test.each([{ order: [0, 1] }, { order: [1, 0] }])(
    'two payments into one holding, a balance typed, both undone and answered again in order $order, keep it',
    async ({ order }) => {
      const f = fixture!;
      const name = `two-${order.join('')}`;
      const first = await answerIntoEmptyAccount(f, { quantity: '200', externalId: `${name}-1` });
      const ids = [first.outId, await answerAnother(f, '30', `${name}-2`)];
      await typed(first.holdingId, '1000');
      for (const outId of ids) expect(await service().reopen(f.userId, outId)).toBe(true);
      // The second one moved a balance that was there: its 30 comes off and goes back on.
      expect(await balanceIn(f)).toEqual(['970']);
      for (const i of order) await answerInto(f, ids[i]!);
      expect(await balanceIn(f)).toEqual(['1000']);
    }
  );

  test.each([{ order: [0, 1] }, { order: [1, 0] }])(
    'two payments the undo left in a typed balance are both still known, answered again in order $order',
    async ({ order }) => {
      const f = fixture!;
      const name = `both-in-${order.join('')}`;
      const { outId, holdingId } = await undoneAfterTyping(f, `${name}-1`);
      const second = await insertOutflow(f, {
        at: anchor(),
        quantity: '-30',
        externalId: `${name}-2`,
      });
      // An observed event moves nothing, so its undo leaves its amount in as well.
      await answerInto(f, second, true);
      expect(await service().reopen(f.userId, second)).toBe(true);
      const ids = [outId, second];
      for (const i of order) await answerInto(f, ids[i]!);
      expect(await balanceIn(f)).toEqual(['1000']);
      expect((await holdingsIn(f, f.emptyAccountId))[0]?.id).toBe(holdingId);
    }
  );

  const sendByRule = async (f: Fixture, quantity: string, externalId: string) => {
    const rowId = await insertOutflow(f, { at: anchor(), quantity: `-${quantity}`, externalId });
    const [input] = await db
      .insert(schema.feedInputs)
      .values({ userId: f.userId, accountId: f.outAccountId, source: externalId })
      .returning();
    const written = await db.transaction((tx) =>
      Container.get(MirrorLegWriter).write(
        {
          userId: f.userId,
          accountId: f.outAccountId,
          rowId,
          externalId,
          inputId: input!.id,
          tokenId: f.tokenId,
          amount: `-${quantity}`,
          occurredAt: anchor(),
          counterparty: null,
        },
        f.emptyAccountId,
        tx
      )
    );
    expect(written).toMatchObject({ created: false });
  };

  const BETWEEN: Array<{
    what: string;
    write: (f: Fixture, holdingId: string, name: string) => Promise<unknown>;
    /** The holding is a feed's from then on, and no answer moves a feed's balance. */
    becomesFeed?: true;
  }> = [
    { what: 'another answer', write: (f, _id, name) => answerAnother(f, '300', `${name}-more`) },
    { what: 'a rule', write: (f, _id, name) => sendByRule(f, '300', `${name}-rule`) },
    {
      what: 'an imported row',
      becomesFeed: true,
      write: async (f, holdingId, name) => {
        await db
          .update(schema.holdings)
          .set({ kind: 'feed' })
          .where(eq(schema.holdings.id, holdingId));
        await db.insert(schema.holdingTransactions).values({
          userId: f.userId,
          holdingId,
          tokenId: f.tokenId,
          kind: 'deposit',
          quantity: '50',
          occurredAt: new Date(),
          source: 'statement',
          externalId: `${name}-row`,
        });
        await db.transaction((tx) =>
          Container.get(HoldingCacheWriter).refresh(f.userId, [holdingId], tx)
        );
      },
    },
    {
      what: 'a balance read from a file',
      write: async (f, holdingId) => {
        await db.insert(schema.holdingBalanceObservations).values({
          userId: f.userId,
          holdingId,
          balance: '1100',
          observedAt: new Date(),
          source: 'statement-close',
          role: 'snapshot',
          authority: 'statement',
        });
        await db.transaction((tx) =>
          Container.get(HoldingCacheWriter).refresh(f.userId, [holdingId], tx)
        );
      },
    },
    {
      what: 'a refresh',
      write: (f, holdingId) =>
        db.transaction((tx) =>
          Container.get(HoldingCacheWriter).refresh(f.userId, [holdingId], tx)
        ),
    },
    { what: 'money the person added', write: (_f, id) => typed(id, '1050', 'flow') },
    { what: 'growth the person typed', write: (_f, id) => typed(id, '1050', 'growth') },
    {
      what: 'the same number typed again',
      write: async (f, id) => typed(id, (await balanceIn(f))[0]!),
    },
    {
      what: 'the payment read from its file anew',
      write: (_f, _id, name) =>
        db
          .update(schema.holdingTransactions)
          .set({ externalId: `${name}-anew` })
          .where(eq(schema.holdingTransactions.externalId, name)),
    },
  ];

  test.each(BETWEEN)('an amount the undo left in is not added after $what', async (row) => {
    const f = fixture!;
    const name = `in-${row.what}`;
    const { outId, holdingId } = await undoneAfterTyping(f, name);
    await row.write(f, holdingId, name);
    const [before] = await balanceIn(f);
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual([before!]);
  });

  // An observed event adds nothing by itself, so only the note can bring the 200 back.
  test.each(BETWEEN)('an amount the undo took out goes back in after $what', async (row) => {
    const f = fixture!;
    const name = `out-${row.what}`;
    const { outId, holdingId } = await undoneBesideAnother(f, name);
    await row.write(f, holdingId, name);
    const [before] = await balanceIn(f);
    await answerInto(f, outId, true);
    expect(await balanceIn(f)).toEqual([
      new Decimal(before!).add(row.becomesFeed ? 0 : 200).toString(),
    ]);
  });

  test.each([{ cause: undefined }, { cause: 'correction' as const }])(
    'a new balance typed after the undo ends what it noted, and the ordinary rule holds ($cause)',
    async ({ cause }) => {
      const f = fixture!;
      const { outId, holdingId } = await undoneAfterTyping(f, `ended-${cause}`);
      await typed(holdingId, '900', cause);
      await answerInto(f, outId);
      expect(await balanceIn(f)).toEqual(['1100']);
    }
  );

  async function newestBalanceOf(holdingId: string) {
    const [newest] = await db
      .select({ id: schema.holdingBalanceObservations.id })
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId))
      .orderBy(desc(schema.holdingBalanceObservations.createdAt))
      .limit(1);
    return newest!.id;
  }

  test.each(['flow', 'growth'] as const)(
    'a balance typed as %s ends no note, also once that explanation is undone',
    async (cause) => {
      const f = fixture!;
      const { outId, holdingId } = await undoneAfterTyping(f, `typed-${cause}-in`);
      await typed(holdingId, '1050', cause);
      const observationId = await newestBalanceOf(holdingId);
      expect(await new BalanceGapService().undo(f.userId, observationId)).toBe(true);
      await answerInto(f, outId);
      expect(await balanceIn(f)).toEqual(['1050']);
    }
  );

  test('an amount taken out goes back in after money typed as added had its explanation undone', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneBesideAnother(f, 'typed-flow-out');
    await typed(holdingId, '80', 'flow');
    const observationId = await newestBalanceOf(holdingId);
    expect(await new BalanceGapService().undo(f.userId, observationId)).toBe(true);
    await answerInto(f, outId, true);
    expect(await balanceIn(f)).toEqual(['280']);
  });

  test('a balance typed with no reason ends the note again once its explanation in Review is undone', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneAfterTyping(f, 'typed-plain');
    const observationId = await explainedTo(holdingId, '1050');
    expect(await new BalanceGapService().undo(f.userId, observationId)).toBe(true);
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual(['1250']);
  });

  const chartAt = async (holdingId: string, at: Date) =>
    (
      await Container.get(BalanceAtTimeService).getBalance(holdingId, at, undefined)
    ).balance?.toString();

  /** An instant no balance written before or after it shares. */
  async function between() {
    await Bun.sleep(5);
    const at = new Date();
    await Bun.sleep(5);
    return at;
  }

  test('the chart of a holding that was there shows no money of an answer taken back', async () => {
    const f = fixture!;
    const { holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'past-1',
    });
    const second = await answerAnother(f, '30', 'past-2');
    const answered = await between();
    expect(await chartAt(holdingId, answered)).toBe('230');

    expect(await service().reopen(f.userId, second)).toBe(true);
    const undone = await between();
    expect(await chartAt(holdingId, answered)).toBe('200');
    expect(await chartAt(holdingId, undone)).toBe('200');
    expect(await balanceIn(f)).toEqual(['200']);

    await answerInto(f, second);
    expect(await chartAt(holdingId, await between())).toBe('230');
    expect(await balanceIn(f)).toEqual(['230']);
  });

  test('a balance typed after an answer stays on the chart when the answer is taken back', async () => {
    const f = fixture!;
    const { holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'kept-1',
    });
    const second = await answerAnother(f, '30', 'kept-2');
    const answered = await between();
    await typed(holdingId, '900');
    const stated = await between();

    expect(await service().reopen(f.userId, second)).toBe(true);
    // The 900 was stated over the 230, so the 230 stays under it.
    expect(await chartAt(holdingId, answered)).toBe('230');
    expect(await chartAt(holdingId, stated)).toBe('900');
    expect(await balanceIn(f)).toEqual(['870']);
  });

  test('growth typed after an answer is the same growth once the answer is taken back', async () => {
    const f = fixture!;
    const { holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'grown-1',
    });
    const second = await answerAnother(f, '30', 'grown-2');
    await typed(holdingId, '250', 'growth');
    const growth = async () =>
      (
        await Container.get(DriftLedgerService).forHoldings(
          f.userId,
          new Map([[holdingId, f.tokenId]]),
          { tx: undefined }
        )
      )
        .get(holdingId)
        ?.filter((row) => row.kind === 'drift_growth')
        .map((row) => row.quantity);
    expect(await growth()).toEqual(['20']);

    expect(await service().reopen(f.userId, second)).toBe(true);
    expect(await balanceIn(f)).toEqual(['220']);
    expect(await growth()).toEqual(['20']);
  });

  /** 50 declared into the holding from another one, and taken back. */
  async function declaredAndTakenBack(f: Fixture, holdingId: string) {
    await setBalance(f.outHoldingId, '4000');
    const before = await balanceIn(f);
    await new RecordHoldingMovementUseCase().execute(
      {
        holdingId: f.outHoldingId,
        direction: 'transfer',
        amount: '50',
        occurredAt: anchor().toISOString(),
        destinationAccountId: f.emptyAccountId,
        destinationHoldingId: holdingId,
      },
      f.userId
    );
    expect(await balanceIn(f)).toEqual([new Decimal(before[0]!).add(50).toString()]);
    const [leg] = await db
      .select({ id: schema.holdingTransactions.id })
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.holdingId, f.outHoldingId),
          eq(schema.holdingTransactions.source, 'user-balance-edit')
        )
      );
    expect(await service().reopen(f.userId, leg!.id)).toBe(true);
    expect(await balanceIn(f)).toEqual(before);
  }

  test('a declared transfer taken back is no typed balance: an amount left in is not added again', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneAfterTyping(f, 'declared-in');
    await declaredAndTakenBack(f, holdingId);
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual(['1000']);
  });

  test('a declared transfer taken back is no typed balance: an amount taken out goes back in', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneBesideAnother(f, 'declared-out');
    await declaredAndTakenBack(f, holdingId);
    await answerInto(f, outId, true);
    expect(await balanceIn(f)).toEqual(['230']);
  });

  test.each(['whole', 'divided'] as const)(
    'of two equal answers given at once, %s, the second is refused and the amount goes in once',
    async (kind) => {
      const f = fixture!;
      const { outId, holdingId } = await undoneBesideAnother(f, `at-once-${kind}`);
      const destination = { accountId: f.emptyAccountId, holdingId };
      const results: unknown[] = [];
      const give = async (tx: DatabaseTransaction) => {
        results.push(
          kind === 'whole'
            ? await service().resolve(f.userId, outId, 'internal', { destination, transaction: tx })
            : await service().resolveSplit(
                f.userId,
                outId,
                [
                  { decision: 'internal', quantity: '150', destination },
                  { decision: 'left_control', quantity: '50' },
                ],
                { transaction: tx }
              )
        );
      };

      expect(await raceBehind(give, give)).toBe(true);
      expect(results).toEqual([{ ok: true }, { ok: false, reason: 'gone' }]);
      expect(await balanceIn(f)).toEqual([kind === 'whole' ? '230' : '180']);
      expect(await service().reopen(f.userId, outId)).toBe(true);
      expect(await balanceIn(f)).toEqual(['30']);
    }
  );

  /** A balance typed with no reason, then explained in Review as money in or out. */
  async function explainedTo(holdingId: string, balance: string) {
    await typed(holdingId, balance);
    const observationId = await newestBalanceOf(holdingId);
    const answered = await new BalanceGapService().answer(fixture!.userId, {
      observationId,
      answer: 'flow',
    });
    expect(answered).toMatchObject({ result: { wroteKind: 'deposit' } });
    return observationId;
  }

  test('an explanation undone while a transfer into its holding is undone: both are, with no deadlock', async () => {
    const f = fixture!;
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'order-held',
    });
    const observationId = await explainedTo(holdingId, '250');

    // Held once the explanation's record is locked, until the other undo waits.
    const atRecord = latch();
    const proceed = latch();
    const observations = Container.get(HoldingBalanceObservationRepository);
    const lock = observations.lockForGapAnswer.bind(observations);
    const gate = spyOn(observations, 'lockForGapAnswer').mockImplementation(async (...args) => {
      const row = await lock(...args);
      atRecord.open();
      await proceed.passed;
      return row;
    });
    let gapPid: number | undefined;
    let transferPid: number | undefined;
    const gap = db.transaction(async (tx) => {
      gapPid = await backendPid(tx);
      return await new BalanceGapService().undo(f.userId, observationId, tx);
    });
    let transfer: Promise<unknown> = Promise.resolve();
    let blocked = false;
    try {
      await Promise.race([atRecord.passed, gap]);
      transfer = db.transaction(async (tx) => {
        transferPid = await backendPid(tx);
        return await service().reopen(f.userId, outId, tx);
      });
      blocked = await waitUntilBlocked({ pid: () => transferPid, settled: transfer }, gapPid!);
    } finally {
      proceed.open();
      gate.mockRestore();
    }
    const outcomes = await Promise.allSettled([gap, transfer]);

    expect({ blocked, outcomes: outcomes.map(outcomeOf) }).toEqual({
      blocked: true,
      outcomes: ['fulfilled', 'fulfilled'],
    });
    expect(await balanceIn(f)).toEqual(['250']);
  });

  test('explanations and transfers undone at once in one holding, 20 rounds, never deadlock', async () => {
    const f = fixture!;
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '200',
      externalId: 'order-rounds',
    });
    const outcomes: string[] = [];
    for (let round = 0; round < 20; round++) {
      if (round > 0) await answerInto(f, outId);
      const observationId = await explainedTo(holdingId, String(300 + round));
      const undoGap = () => new BalanceGapService().undo(f.userId, observationId);
      const undoTransfer = () => service().reopen(f.userId, outId);
      const both = round % 2 ? [undoGap(), undoTransfer()] : [undoTransfer(), undoGap()];
      outcomes.push(...(await Promise.allSettled(both)).map(outcomeOf));
      expect(await balanceIn(f)).toEqual([String(300 + round)]);
    }
    expect(outcomes).toEqual(outcomes.map(() => 'fulfilled'));
  }, 60_000);

  test('an answer waiting for the holding the money goes to does not hold the withdrawal yet', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneBesideAnother(f, 'order-answer');
    // What an import of both accounts does: both holdings first, then the rows.
    const locked = latch();
    const proceed = latch();
    let importPid: number | undefined;
    let answerPid: number | undefined;
    const importing = db.transaction(async (tx) => {
      importPid = await backendPid(tx);
      await tx
        .select({ id: schema.holdings.id })
        .from(schema.holdings)
        .where(eq(schema.holdings.id, holdingId))
        .for('update');
      locked.open();
      await proceed.passed;
      await tx
        .update(schema.holdingTransactions)
        .set({ description: 'read again' })
        .where(eq(schema.holdingTransactions.id, outId));
    });
    let answering: Promise<unknown> = Promise.resolve();
    let blocked = false;
    try {
      await Promise.race([locked.passed, importing]);
      answering = db.transaction(async (tx) => {
        answerPid = await backendPid(tx);
        return await service().resolve(f.userId, outId, 'internal', {
          destination: { accountId: f.emptyAccountId, holdingId },
          transaction: tx,
        });
      });
      blocked = await waitUntilBlocked({ pid: () => answerPid, settled: answering }, importPid!);
    } finally {
      proceed.open();
    }
    const outcomes = await Promise.allSettled([importing, answering]);

    expect({ blocked, outcomes: outcomes.map(outcomeOf) }).toEqual({
      blocked: true,
      outcomes: ['fulfilled', 'fulfilled'],
    });
    expect(await balanceIn(f)).toEqual(['230']);
  });

  test('an undo from a version that noted nothing is answered again as it always was', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneAfterTyping(f, 'no-note');
    await db
      .update(schema.holdingBalanceObservations)
      .set({
        sourceMetadata: sql`${schema.holdingBalanceObservations.sourceMetadata} - 'undoneTransfers'`,
      })
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
    await answerInto(f, outId);
    expect(await balanceIn(f)).toEqual(['1200']);
  });

  test('the picker says that an amount still in the balance will not move it', async () => {
    const f = fixture!;
    const { outId, holdingId } = await undoneAfterTyping(f, 'picker-in');
    const offered = await service().listDestinations(f.userId, outId);
    expect(offered.find((d) => d.holdingId === holdingId)?.movesBalance).toBe(false);
    const other = await insertOutflow(f, { at: anchor(), quantity: '-5', externalId: 'picker-2' });
    const again = await service().listDestinations(f.userId, other);
    expect(again.find((d) => d.holdingId === holdingId)?.movesBalance).toBe(true);
  });

  test('an arrival carrying no marker at all is left alone', async () => {
    const f = fixture!;
    const { outId, holdingId } = await answerIntoEmptyAccount(f, {
      quantity: '250',
      externalId: 's631-5',
    });
    // The row a PRE-SC-631 writer left behind: an arrival whose metadata says
    // nothing either way. Absence is not `false` — it means nobody recorded
    // whether this answer created the destination, and deleting a holding on
    // that is a guess about somebody's money. This is the test that separates
    // the fix from a fix-shaped thing: strip the marker's writer and the four
    // tests above go red, but THIS one stays green either way, which is what
    // makes "the marker was never wired up" a state the reader can be in
    // rather than a silent no-op.
    await db
      .update(schema.holdingTransactions)
      .set({ sourceMetadata: { outflowTransactionId: outId } })
      .where(
        and(
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outId)
        )
      );

    expect(await service().reopen(f.userId, outId)).toBe(true);

    const after = await holdingsIn(f, f.emptyAccountId);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(holdingId);
  });
});

describe('TransferReviewService — an arrival nobody else will observe (SC-856)', () => {
  async function balanceOf(holdingId: string): Promise<string | undefined> {
    const [row] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, holdingId));
    return row?.balance;
  }

  async function arrivals(f: Fixture, outflowId: string) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outflowId)
        )
      );
  }

  async function observationCount(holdingId: string): Promise<number> {
    const rows = await db
      .select({ id: schema.holdingBalanceObservations.id })
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
    return rows.length;
  }

  /**
   * A holding in the given account, at the given `holdings.source`. A stated
   * kind decides whose reading it carries; without one, its source does.
   */
  async function holdingIn(
    f: Fixture,
    accountId: string,
    source: string,
    balance: string,
    kind?: 'feed' | 'snapshot'
  ) {
    const [row] = await seedHoldingCache(db, (calculator) =>
      calculator
        .insert(schema.holdings)
        .values({
          userId: f.userId,
          accountId,
          tokenId: f.tokenId,
          balance,
          source,
          ...(kind === undefined ? {} : { kind }),
        })
        .returning()
    );
    if (!row) throw new Error('holding insert failed');
    if (kind === undefined ? source === 'manual' : kind === 'snapshot') {
      await setBalance(row.id, balance);
    } else {
      // Its sync's latest reading, taken after the money landed (A5 D-1).
      await seedReading(db, {
        userId: f.userId,
        holdingId: row.id,
        balance,
        at: new Date(),
        authority: 'provider',
      });
    }
    return row.id;
  }

  test('the reported shape: one movement, one arrival, and the money is there', async () => {
    const f = fixture!;
    // Synthetic, and to eight decimal places on purpose: the reported holding's
    // balance carried that much precision, so a fixture that rounded would not
    // exercise the `Decimal` addition the anchor move performs. The digits are
    // sequential so nobody mistakes them for a figure off a real account.
    await setBalance(f.inHoldingId, '1000.12345678');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-reported',
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    // The number a person would notice being wrong, carried to the last place.
    // Leaving the anchor where it was is what left the owner to raise it by
    // hand, and their edit is what wrote the second arrival.
    expect(await balanceOf(f.inHoldingId)).toBe('3000.12345678');
    // ONE arrival, not the three the reported holding carries. There is nothing
    // left for the owner to do, so no `user-balance-edit` deposit follows.
    expect(await arrivals(f, outId)).toHaveLength(1);
  });

  test('a destination an EXCHANGE sync owns is left alone — the double-count', async () => {
    const f = fixture!;
    const syncedHoldingId = await holdingIn(
      f,
      f.exchangeSyncedAccountId,
      'sync_exchange_balances',
      '500'
    );
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-cex',
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.exchangeSyncedAccountId, holdingId: syncedHoldingId },
      })
    ).toEqual({ ok: true });

    // The hourly exchange sync fetched this balance and the 2,000 is already
    // in it. Moving the anchor here is exactly what the SC-187 behaviour
    // existed to prevent, and what SC-614 declined to do by adding a flag.
    expect(await balanceOf(syncedHoldingId)).toBe('500');
    expect(await arrivals(f, outId)).toHaveLength(1);
  });

  test('a WALLET-synced destination is left alone too', async () => {
    const f = fixture!;
    const syncedHoldingId = await holdingIn(f, f.walletSyncedAccountId, 'blockchain', '500');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-wallet',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.walletSyncedAccountId, holdingId: syncedHoldingId },
    });

    expect(await balanceOf(syncedHoldingId)).toBe('500');
  });

  test('a MANUAL holding on a sync-owned account still moves — the half an account check misses', async () => {
    const f = fixture!;
    // The reported shape. `resolveSyncSource` says this account is owned by
    // the exchange sync, and `HoldingsSyncHelper` skips the row anyway because
    // it is `manual` — so nobody corrects it and the account-level answer is
    // the wrong one. A discriminator reading only the account leaves the very
    // row SC-856 was filed about unfixed.
    const manualOnSynced = await holdingIn(f, f.exchangeSyncedAccountId, 'manual', '500');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-manual-on-synced',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.exchangeSyncedAccountId, holdingId: manualOnSynced },
    });

    expect(await balanceOf(manualOnSynced)).toBe('2500');
  });

  test("a person's row a feed took over waits for its feed: no anchor moves and nothing is written in the person's name (A5 #2)", async () => {
    const f = fixture!;
    const taken = await holdingIn(f, f.exchangeSyncedAccountId, 'manual', '500', 'feed');
    const before = await observationCount(taken);
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'a5-taken-row',
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.exchangeSyncedAccountId, holdingId: taken },
      })
    ).toEqual({ ok: true });

    // Its feed reported after the money landed, so the reading stands; the
    // answer writes the arrival and no value of its own.
    expect(await balanceOf(taken)).toBe('500');
    expect(await observationCount(taken)).toBe(before);
    const written = await arrivals(f, outId);
    expect(written).toHaveLength(1);
    expect(written[0]?.sourceMetadata).toMatchObject({ movedDestinationAnchor: false });
  });

  test('a snapshot in an account a sync owns moves, whatever its source (A5 #2)', async () => {
    const f = fixture!;
    const kept = await holdingIn(
      f,
      f.exchangeSyncedAccountId,
      'sync_exchange_balances',
      '500',
      'snapshot'
    );
    // Its person's latest value postdates the money, so only the moved anchor
    // can bring the arrival in.
    await setBalance(kept, '500', new Date());
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'a5-sync-snapshot',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.exchangeSyncedAccountId, holdingId: kept },
    });

    expect(await balanceOf(kept)).toBe('2500');
  });

  test('the moved anchor is observed, so history is not reconstructed from a gap', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '500');
    const before = await observationCount(f.inHoldingId);
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-obs',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });

    // SC-245: a balance mutation with no observation does not degrade
    // `BalanceAtTimeService`, it makes it confidently wrong on every date
    // after the gap. This is why the move goes through `UpdateHoldingUseCase`
    // rather than an `UPDATE holdings SET balance` of its own.
    expect(await observationCount(f.inHoldingId)).toBe(before + 1);
  });

  /**
   * R74. The move is a person's value with no cause. On a snapshot holding with
   * no person value yet, which is what a mirror leg opens at zero
   * (`MirrorLegWriter.open`) and a later answer reuses, it is the holding's
   * first snapshot, and the backfill would call that money in. So it is
   * labelled that way when it is written, and nothing is left to fill.
   */
  test('the moved anchor is a person snapshot, labelled at write as the backfill labels it (R74)', async () => {
    const f = fixture!;
    const [opened] = await seedHoldingCache(db, (calculator) =>
      calculator
        .insert(schema.holdings)
        .values({
          userId: f.userId,
          accountId: f.emptyAccountId,
          tokenId: f.tokenId,
          balance: '500',
          source: 'manual',
          kind: 'snapshot',
          startsAt: new Date(anchor().getTime() - 24 * 60 * 60 * 1000),
        })
        .returning()
    );
    if (!opened) throw new Error('holding insert failed');
    await seedReading(db, {
      userId: f.userId,
      holdingId: opened.id,
      balance: '500',
      at: opened.startsAt!,
    });
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'r74-labelled',
    });
    await Container.get(FoundationClassificationService).classify({
      apply: true,
      userId: f.userId,
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.emptyAccountId, holdingId: opened.id },
      })
    ).toEqual({ ok: true });

    // The reading its 500 came from, then the moved anchor.
    const rows = await db
      .select()
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, opened.id))
      .orderBy(asc(schema.holdingBalanceObservations.observedAt));
    expect(rows.map((r) => r.balance)).toEqual(['500', '2500']);
    expect(rows[1]).toMatchObject({
      balance: '2500',
      source: 'sync-capture',
      sourceMetadata: { origin: 'updateHolding' },
      role: 'snapshot',
      authority: 'person',
      inputId: null,
      // The arrival row explains 500 -> 2500, so the derived cause is none;
      // a holding with no reading before it derived 'flow' (A5 PR-3 fixture).
      cause: null,
      previousBalance: '500',
      gapReview: null,
      supersededAt: null,
    });
    await expectLabelsSettled(f.userId);
  });

  test('the move writes no ledger row of its own — the arrival IS the entry', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '500');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-no-synth',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });

    // A synthesized `deposit` beside the `transfer_in` would be the same
    // double-count arriving by the other door — and ungrouped, so
    // `walkComponent` would open a fresh lot at market for it.
    const rows = await db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.holdingId, f.inHoldingId)
        )
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('transfer_in');
    expect(rows[0]?.source).toBe('transfer-review');
  });

  test('reopening a SYNC-OWNED destination takes nothing off its balance', async () => {
    const f = fixture!;
    const syncedHoldingId = await holdingIn(
      f,
      f.exchangeSyncedAccountId,
      'sync_exchange_balances',
      '500'
    );
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-reopen-synced',
    });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.exchangeSyncedAccountId, holdingId: syncedHoldingId },
    });

    expect(await service().reopen(f.userId, outId)).toBe(true);

    // The answer moved nothing, so the undo must move nothing. Reversing on
    // the shape of the answer rather than on what it did would take 2,000 off
    // a balance its sync stated.
    expect(await balanceOf(syncedHoldingId)).toBe('500');
  });

  test('reopening an arrival written BEFORE this fix takes nothing off either', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '500');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-legacy',
    });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    await db
      .update(schema.holdingTransactions)
      .set({ sourceMetadata: { outflowTransactionId: outId } })
      .where(
        and(
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outId)
        )
      );
    // Before the fix the anchor stayed put: 500 is what it read after the arrival.
    await setBalance(f.inHoldingId, '500', new Date());

    expect(await service().reopen(f.userId, outId)).toBe(true);

    expect(await balanceOf(f.inHoldingId)).toBe('500');
  });

  test('a split’s internal portion is restored by its PORTION, not the row', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '500');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'sc856-split',
    });

    expect(
      await service().resolveSplit(f.userId, outId, [
        {
          decision: 'internal',
          quantity: '3500',
          destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
        },
        { decision: 'left_control', quantity: '500' },
      ])
    ).toEqual({ ok: true });
    expect(await balanceOf(f.inHoldingId)).toBe('4000');

    expect(await service().reopen(f.userId, outId)).toBe(true);

    // 500, not 0: the arrival's own quantity is what comes off, and the 500
    // that genuinely left never arrived here.
    expect(await balanceOf(f.inHoldingId)).toBe('500');
  });

  test('the picker says which destinations move, with the write path’s own rule', async () => {
    const f = fixture!;
    const syncedHoldingId = await holdingIn(
      f,
      f.exchangeSyncedAccountId,
      'sync_exchange_balances',
      '500'
    );
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-picker',
    });
    const taken = await holdingIn(f, f.exchangeSyncedAccountId, 'manual', '500', 'feed');
    const kept = await holdingIn(
      f,
      f.exchangeSyncedAccountId,
      'sync_exchange_balances',
      '500',
      'snapshot'
    );

    const offered = await service().listDestinations(f.userId, outId);
    const by = (holdingId: string | null, accountId: string) =>
      offered.find((d) => d.holdingId === holdingId && d.accountId === accountId);

    // The sentence over the button has to agree with the write, and this is
    // the only reason the flag is computed on the server: `source` alone
    // cannot say whether a sync owns the ACCOUNT.
    expect(by(f.inHoldingId, f.inAccountId)?.movesBalance).toBe(true);
    expect(by(syncedHoldingId, f.exchangeSyncedAccountId)?.movesBalance).toBe(false);
    // The holding's kind decides, not its source (A5 #2).
    expect(by(taken, f.exchangeSyncedAccountId)?.movesBalance).toBe(false);
    expect(by(kept, f.exchangeSyncedAccountId)?.movesBalance).toBe(true);
    // No holding yet: the opener opens at the moved amount where nobody
    // syncs, and at zero where somebody does.
    expect(by(null, f.emptyAccountId)?.movesBalance).toBe(true);
    expect(by(null, f.walletSyncedAccountId)?.movesBalance).toBe(false);
  });

  test('the picker asks which sync owns its accounts once, for all of them', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc856-picker-batched',
    });
    const accounts = await db
      .select({ id: schema.accounts.id })
      .from(schema.accounts)
      .where(eq(schema.accounts.userId, f.userId));
    expect(accounts.length).toBeGreaterThan(3);

    const resolve = spyOn(Container.get(BalanceSyncOwnershipService), 'resolveSyncSources');
    try {
      await service().listDestinations(f.userId, outId);

      expect(
        resolve.mock.calls.map(([userId, asked]) => [userId, asked.map(({ id }) => id).sort()])
      ).toEqual([[f.userId, accounts.map(({ id }) => id).sort()]]);
    } finally {
      resolve.mockRestore();
    }
  });

  test('a destination the answer CREATED is still opened, not moved twice', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-250',
      externalId: 'sc856-created',
    });

    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.emptyAccountId, holdingId: null },
    });

    const [created] = await db
      .select()
      .from(schema.holdings)
      .where(
        and(
          eq(schema.holdings.userId, f.userId),
          eq(schema.holdings.accountId, f.emptyAccountId),
          eq(schema.holdings.tokenId, f.tokenId)
        )
      );
    // The opener already put the money in when it opened the row. Adding the
    // 250 again here would be 500 in an account that received 250 — the same
    // arithmetic error this ticket is about, in the other direction.
    expect(created?.balance).toBe('250');
  });
});

describe('TransferReviewService — where a transfer can go', () => {
  test('lists every holding of the token except the one it left', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-1' });

    const destinations = await service().listDestinations(f.userId, outId);
    const holdingIds = destinations.map((d) => d.holdingId);
    expect(holdingIds).toContain(f.inHoldingId);
    expect(holdingIds).toContain(f.sameAccountHoldingId);
    expect(holdingIds).not.toContain(f.outHoldingId);
  });

  test('carries the balance and the source, which is how two look-alikes are told apart', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-2' });

    const destinations = await service().listDestinations(f.userId, outId);
    const sibling = destinations.find((d) => d.holdingId === f.sameAccountHoldingId);
    // Same account name and same symbol as the holding it left; the balance is
    // the only thing that distinguishes them on screen.
    expect(sibling?.balance).toBe('6500.32');
    expect(sibling?.source).toBe('manual');
  });

  test('offers an account that holds none of this token, marked as such', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-3' });

    const destinations = await service().listDestinations(f.userId, outId);
    const empty = destinations.find((d) => d.accountId === f.emptyAccountId);
    expect(empty?.holdingId).toBeNull();
    expect(empty?.balance).toBeNull();
  });

  test('is empty for a transfer that is not the caller’s', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-4' });
    expect(await service().listDestinations(randomUUID(), outId)).toEqual([]);
  });

  test('ranks accounts that already hold the token above the rest', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-5' });

    const destinations = await service().listDestinations(f.userId, outId);
    const bands = destinations.map((d) => d.relevance);
    // Sorted, therefore already grouped: no band reappears after another.
    expect(bands).toEqual([...bands].sort((a, b) => bands.indexOf(a) - bands.indexOf(b)));
    expect(bands[0]).toBe('holds_token');
    expect(
      destinations.filter((d) => d.relevance === 'holds_token').map((d) => d.holdingId)
    ).toEqual(expect.arrayContaining([f.inHoldingId, f.sameAccountHoldingId]));
  });

  test('an account on the chain the money is leaving outranks one that is not', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-6' });

    const destinations = await service().listDestinations(f.userId, outId);
    const synced = destinations.find((d) => d.accountId === f.walletSyncedAccountId);
    const empty = destinations.find((d) => d.accountId === f.emptyAccountId);
    // Both track no position in this token, so the old list ordered them by
    // name — and `zz-empty-…` sorts BEFORE `zz-synced-wallet-…`, putting the
    // account that cannot receive this asset above the one that can.
    expect(synced?.relevance).toBe('same_network');
    expect(empty?.relevance).toBe('other');
    expect(destinations.indexOf(synced!)).toBeLessThan(destinations.indexOf(empty!));
  });

  test('does not offer the source ACCOUNT as somewhere to create a holding of the token that left it', async () => {
    const f = fixture!;
    // Asked for `inHoldingId`, whose account holds exactly one position in
    // this token. Remove it and the account tracks none — which is the band
    // that manufactured the row.
    const offered = await service().listDestinationsForHolding(f.userId, f.inHoldingId);

    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((d) => d.accountId === f.inAccountId)).toEqual([]);
  });

  /**
   * The half of the source account that stays (SC-187), asserted here rather
   * than left to the block's first test: the fix above is a narrowing, and the
   * cheapest wrong version of it drops the source account entirely.
   */
  test('still offers a SECOND holding of the token in the account the money left', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-8' });

    const offered = await service().listDestinations(f.userId, outId);
    const sibling = offered.find((d) => d.holdingId === f.sameAccountHoldingId);
    expect(sibling?.accountId).toBe(f.outAccountId);
  });

  test('an account on a DIFFERENT chain is not same-network', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-100', externalId: 'd-7' });

    const destinations = await service().listDestinations(f.userId, outId);
    // The fixture's bridge account is chain 8453 against the outflow's chain
    // 1 — the same wallet, and still not somewhere this token can land. The
    // exchange account carries no chain at all. Only the one account on the
    // source's own chain earns the band.
    expect(
      destinations.filter((d) => d.relevance === 'same_network').map((d) => d.accountId)
    ).toEqual([f.walletSyncedAccountId]);
  });
});

describe('TransferReviewService — own-wallet corrections (SC-350)', () => {
  /** Registers `address` as a wallet this user controls. */
  async function addOwnWallet(f: Fixture, address: string): Promise<void> {
    await db
      .insert(schema.userWallets)
      .values({ userId: f.userId, walletAddress: address, institutionIds: [] });
  }

  describe('counterpartyIsOwnWallet', () => {
    test('is true for an address in user_wallets, read from the PAYLOAD', async () => {
      const f = fixture!;
      // Every production row has `counterparty` NULL and the address only in
      // `raw_payload.to`. A check against the column would have reported "not
      // yours" about the wallet printed in the very next field.
      await addOwnWallet(f, '0xc0FFee11223344556677889900AaBbCcDdEeFf01');
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'ow-1',
        kind: 'transfer_out',
        rawPayload: { to: '0xc0ffee11223344556677889900aabbccddeeff01', hash: '0xabc' },
      });
      const [item] = await service().listPending(f.userId);
      expect(item?.counterpartyIsOwnWallet).toBe(true);
    });

    test('matches regardless of EIP-55 casing', async () => {
      const f = fixture!;
      // The two sides come from different places: `user_wallets` holds what the
      // user pasted, the counterparty comes out of a chain payload. One address.
      await addOwnWallet(f, '0xC0FFEE11223344556677889900AABBCCDDEEFF01');
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'ow-2',
        kind: 'transfer_out',
        rawPayload: { to: '0xc0ffee11223344556677889900aabbccddeeff01' },
      });
      const [item] = await service().listPending(f.userId);
      expect(item?.counterpartyIsOwnWallet).toBe(true);
    });

    test('is false for an address the user has not registered', async () => {
      const f = fixture!;
      await addOwnWallet(f, '0xc0ffee11223344556677889900aabbccddeeff01');
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'ow-3',
        kind: 'transfer_out',
        rawPayload: { to: '0xd15734e900112233445566778899aabbccddeeff' },
      });
      const [item] = await service().listPending(f.userId);
      expect(item?.counterpartyIsOwnWallet).toBe(false);
    });

    test('is false when another user owns that wallet', async () => {
      const f = fixture!;
      const [other] = await db
        .insert(schema.users)
        .values({ email: `other-${randomUUID().slice(0, 8)}@scani.local`, name: 'Other' })
        .returning();
      await db.insert(schema.userWallets).values({
        userId: other!.id,
        walletAddress: '0xdeadbeef00000000000000000000000000000001',
        institutionIds: [],
      });
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'ow-4',
        kind: 'transfer_out',
        rawPayload: { to: '0xdeadbeef00000000000000000000000000000001' },
      });
      const [item] = await service().listPending(f.userId);
      expect(item?.counterpartyIsOwnWallet).toBe(false);
      await db.delete(schema.users).where(eq(schema.users.id, other!.id));
    });
  });

  describe('unlinkPair', () => {
    test('frees both legs of a matcher pairing so the inflow can be claimed', async () => {
      const f = fixture!;
      // The production shape: the arrival at 0xc0ff is already grouped with an
      // unrelated departure from 0xc0ff, so the genuine partner cannot take it.
      const groupId = randomUUID();
      const arrival = await insertInflow(f, {
        at: anchor(),
        quantity: '1000',
        externalId: 'up-in',
        transferGroupId: groupId,
      });
      const wrongPartner = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'up-wrong',
        kind: 'transfer_out',
        transferGroupId: groupId,
      });
      const misAnswered = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'up-mis',
        kind: 'transfer_out',
        transferReview: 'left_control',
        transferReviewedAt: new Date(),
      });

      // Before: the pairing blocks the repair outright.
      expect(await service().reopen(f.userId, misAnswered)).toBe(true);
      expect(
        await service().resolve(f.userId, misAnswered, 'paired', { matchTransactionId: arrival })
      ).toEqual({ ok: false, reason: 'partner_gone' });

      const unlinked = await service().unlinkPair(f.userId, arrival);
      expect(unlinked.ok).toBe(true);
      if (unlinked.ok) expect(unlinked.unlinked.sort()).toEqual([arrival, wrongPartner].sort());

      // After: the same call succeeds, and the wrong partner is back in the
      // queue rather than silently realized — `isConfirmedDisposal` is
      // `left_control` alone, so an unanswered outflow books nothing.
      expect(
        await service().resolve(f.userId, misAnswered, 'paired', { matchTransactionId: arrival })
      ).toEqual({ ok: true });
      const pendingIds = (await service().listPending(f.userId)).map((i) => i.transactionId);
      expect(pendingIds).toContain(wrongPartner);
    });

    test('refuses a group a person answered — that is reopen’s job', async () => {
      const f = fixture!;
      // Unlinking here would strand the deposit an `internal` answer wrote, with
      // no group and nothing to delete it, which is the double-count `reopen`
      // exists to avoid.
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'up-ans',
        kind: 'transfer_out',
      });
      const inId = await insertInflow(f, {
        at: anchor(),
        quantity: '100',
        externalId: 'up-ans-in',
      });
      expect(
        await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId })
      ).toEqual({ ok: true });

      expect(await service().unlinkPair(f.userId, outId)).toEqual({
        ok: false,
        reason: 'reviewed',
      });
      expect(await service().unlinkPair(f.userId, inId)).toEqual({ ok: false, reason: 'reviewed' });
    });

    /**
     * SC-376. The dry run of `unpick-same-holding-transfer-groups.ts` promised
     * 7 unlinks against production and `--apply` refused all 7, because the
     * projection modelled the verdict gate and not this one. The repair is that
     * both read `unlinkPairRefusal`, so this asserts the two agree on the rows
     * the write actually refuses — not on a fixture built to match.
     */
    test('the projection refuses exactly the group unlinkPair refuses', async () => {
      const f = fixture!;
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'up-agree',
        kind: 'transfer_out',
      });
      const inId = await insertInflow(f, {
        at: anchor(),
        quantity: '100',
        externalId: 'up-agree-in',
      });
      expect(
        await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId })
      ).toEqual({ ok: true });

      const legsOf = async (id: string) => {
        const [row] = await db
          .select({ groupId: schema.holdingTransactions.transferGroupId })
          .from(schema.holdingTransactions)
          .where(eq(schema.holdingTransactions.id, id))
          .limit(1);
        return db
          .select({ transferReview: schema.holdingTransactions.transferReview })
          .from(schema.holdingTransactions)
          .where(
            and(
              eq(schema.holdingTransactions.userId, f.userId),
              eq(schema.holdingTransactions.transferGroupId, row!.groupId!)
            )
          );
      };

      const answered = await legsOf(outId);
      expect(unlinkPairRefusal(answered)?.reason).toBe('reviewed');
      expect(await service().unlinkPair(f.userId, outId)).toEqual({
        ok: false,
        reason: 'reviewed',
      });

      // `reopen` is the only way out, and it clears the group from both legs —
      // so the refused state is not a dead end the preview leaves the reader in.
      expect(await service().reopen(f.userId, outId)).toBe(true);
      const cleared = await db
        .select({ groupId: schema.holdingTransactions.transferGroupId })
        .from(schema.holdingTransactions)
        .where(inArray(schema.holdingTransactions.id, [outId, inId]));
      expect(cleared.map((r) => r.groupId)).toEqual([null, null]);
    });

    test('is `gone` for an unpaired row, a missing one, and another user’s', async () => {
      const f = fixture!;
      const unpaired = await insertOutflow(f, {
        at: anchor(),
        quantity: '-5',
        externalId: 'up-none',
      });
      expect(await service().unlinkPair(f.userId, unpaired)).toEqual({ ok: false, reason: 'gone' });
      expect(await service().unlinkPair(f.userId, randomUUID())).toEqual({
        ok: false,
        reason: 'gone',
      });
      const groupId = randomUUID();
      const mine = await insertInflow(f, {
        at: anchor(),
        quantity: '5',
        externalId: 'up-mine',
        transferGroupId: groupId,
      });
      expect(await service().unlinkPair(randomUUID(), mine)).toEqual({ ok: false, reason: 'gone' });
    });
  });

  describe('answerSource', () => {
    test('a repair is `repair`, not `user` and not `unattributed`', async () => {
      const f = fixture!;
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'as-1',
        kind: 'transfer_out',
      });
      const inId = await insertInflow(f, { at: anchor(), quantity: '100', externalId: 'as-1-in' });
      expect(
        await service().resolve(f.userId, outId, 'paired', {
          matchTransactionId: inId,
          answerSource: 'repair',
        })
      ).toEqual({ ok: true });

      const answered = await service().listAnswered(f.userId);
      const row = answered.items.find((i) => i.transactionId === outId);
      expect(row?.answerSource).toBe('repair');
      // The timestamp is still written: WHEN the correction happened is not in
      // dispute, only who made it. The DTO's invariant — `reviewedAt` is null
      // exactly when the source is `unattributed` — has to keep holding.
      expect(row?.reviewedAt).not.toBeNull();
    });

    test('an ordinary answer is still `user`', async () => {
      const f = fixture!;
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'as-2',
        kind: 'transfer_out',
      });
      expect(await service().resolve(f.userId, outId, 'untracked')).toEqual({ ok: true });
      const answered = await service().listAnswered(f.userId);
      expect(answered.items.find((i) => i.transactionId === outId)?.answerSource).toBe('user');
    });

    test('an unstamped row is still `unattributed` — no backfill changed it', async () => {
      const f = fixture!;
      // The 560-row raw UPDATE's shape. Adding the column must not turn it into
      // an attributed answer, which is the forgery the column exists to refuse.
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'as-3',
        kind: 'transfer_out',
        transferReview: 'left_control',
      });
      const answered = await service().listAnswered(f.userId);
      const row = answered.items.find((i) => i.transactionId === outId);
      expect(row?.answerSource).toBe('unattributed');
      expect(row?.reviewedAt).toBeNull();
    });

    test('reopening clears the source, so a re-answer is not still a repair', async () => {
      const f = fixture!;
      const outId = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'as-4',
        kind: 'transfer_out',
        transferReview: 'left_control',
        transferReviewedAt: new Date(),
        transferReviewSource: 'repair',
      });
      expect(await service().reopen(f.userId, outId)).toBe(true);
      const [row] = await db
        .select()
        .from(schema.holdingTransactions)
        .where(eq(schema.holdingTransactions.id, outId));
      expect(row?.transferReviewSource).toBeNull();

      expect(await service().resolve(f.userId, outId, 'untracked')).toEqual({ ok: true });
      const answered = await service().listAnswered(f.userId);
      expect(answered.items.find((i) => i.transactionId === outId)?.answerSource).toBe('user');
    });
  });

  describe('the repair, end to end', () => {
    test('`internal` writes exactly one arrival and `paired` writes none', async () => {
      const f = fixture!;
      // The invariant the whole paired/internal split exists for: answering the
      // four USDC rows `internal` would have created a second arrival each and
      // double-counted 4,000.
      const arrival = await insertInflow(f, {
        at: anchor(),
        quantity: '1000',
        externalId: 'e2e-in',
      });
      const pairedOut = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'e2e-paired',
        kind: 'transfer_out',
        transferReview: 'left_control',
      });
      const internalOut = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'e2e-internal',
        kind: 'transfer_out',
        transferReview: 'left_control',
      });

      for (const [id, decision] of [
        [pairedOut, 'paired'],
        [internalOut, 'internal'],
      ] as const) {
        expect(await service().reopen(f.userId, id)).toBe(true);
        const result = await service().resolve(f.userId, id, decision, {
          answerSource: 'repair',
          ...(decision === 'paired'
            ? { matchTransactionId: arrival }
            : { destination: { accountId: f.emptyAccountId, holdingId: null } }),
        });
        expect(result).toEqual({ ok: true });
      }

      const created = await db
        .select({ externalId: schema.holdingTransactions.externalId })
        .from(schema.holdingTransactions)
        .where(
          and(
            eq(schema.holdingTransactions.userId, f.userId),
            eq(schema.holdingTransactions.source, 'transfer-review')
          )
        );
      expect(created.map((c) => c.externalId).sort()).toEqual([internalOut]);

      // Neither row is a disposal any more: both carry a group id, and
      // `isConfirmedDisposal` reads `left_control` alone.
      const rows = await db
        .select()
        .from(schema.holdingTransactions)
        .where(eq(schema.holdingTransactions.userId, f.userId));
      for (const id of [pairedOut, internalOut]) {
        const row = rows.find((r) => r.id === id);
        expect(row?.transferReview).not.toBe('left_control');
        expect(row?.transferGroupId).not.toBeNull();
        expect(row?.transferReviewSource).toBe('repair');
      }
    });
  });
});

describe('TransferReviewService — same-holding candidates (SC-347)', () => {
  /** An arrival on the very holding the outflow left, which is what the 43
   *  production groups are made of. */
  async function insertSameHoldingArrival(
    f: Fixture,
    opts: { at: Date; quantity: string; externalId: string }
  ): Promise<string> {
    const [row] = await db
      .insert(schema.holdingTransactions)
      .values({
        userId: f.userId,
        holdingId: f.outHoldingId,
        tokenId: f.tokenId,
        kind: 'deposit',
        quantity: opts.quantity,
        occurredAt: opts.at,
        source: 'etherscan',
        externalId: opts.externalId,
      })
      .returning();
    if (!row) throw new Error('same-holding arrival insert failed');
    return row.id;
  }

  test('the queue does not offer it, while still offering the real one', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-100', externalId: 'sh-out' });
    // Identical quantity and one minute later, so it beats the genuine arrival
    // on every score the list sorts by. That is why it was shown FIRST.
    const decoy = await insertSameHoldingArrival(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '100',
      externalId: 'sh-decoy',
    });
    const real = await insertInflow(f, {
      at: new Date(at.getTime() + 120_000),
      quantity: '99.98',
      externalId: 'sh-real',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.transactionId).toBe(outId);
    const offered = item?.candidates.map((c) => c.transactionId) ?? [];
    // Exactly the real one: the decoy is not merely demoted below it, which is
    // what a sort change would have achieved and would still have let a reader
    // pick it.
    expect(offered).toEqual([real]);
    expect(offered).not.toContain(decoy);
  });

  test('reopenPreview does not count it, which is the gate SC-354 reopens on', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, {
      at,
      quantity: '-100',
      externalId: 'sh-out-3',
      transferReview: 'left_control',
    });
    const decoy = await insertSameHoldingArrival(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '100',
      externalId: 'sh-decoy-3',
    });

    // The whole point of the gate is that "would reopening help?" must be
    // answered by the surface the reader will see. A decoy counted here reads
    // as help and delivers the wrong answer a second time.
    const preview = await service().reopenPreview(f.userId, outId);
    expect(preview.map((c) => c.transactionId)).not.toContain(decoy);
    expect(preview).toEqual([]);
  });

  test('resolve("paired") refuses it, so no new same-holding group can be written', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-100', externalId: 'sh-out-2' });
    const decoy = await insertSameHoldingArrival(f, {
      at: new Date(at.getTime() + 60_000),
      quantity: '100',
      externalId: 'sh-decoy-2',
    });

    // `partner_gone` rather than a throw: the answer arrives over HTTP with an
    // id the caller chose, and refusing it is the same outcome as an arrival
    // some other run claimed first.
    expect(
      await service().resolve(f.userId, outId, 'paired', { matchTransactionId: decoy })
    ).toEqual({ ok: false, reason: 'partner_gone' });
    const [row] = await db
      .select({ transferGroupId: schema.holdingTransactions.transferGroupId })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, decoy));
    expect(row?.transferGroupId).toBeNull();
  });
});

/**
 * The invariant SC-350 established, held over the WHOLE table (SC-365).
 *
 * SC-350 corrected a handful of rows and enforced nothing. It joined
 * `user_wallets` against the *stamped* answers only, so the one violating row
 * that carried no `transfer_review_source` was never in the population — and
 * most of production's answers carry none. These tests are the assertion that the
 * predicate never reads that column: every source value below is a separate
 * case, and they must all come back.
 */
describe('TransferReviewService — the own-wallet invariant (SC-365)', () => {
  const OWN = '0xb0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9';
  const STRANGER = '0xd15734e900112233445566778899aabbccddeeff';

  async function addOwnWallet(f: Fixture, address: string): Promise<void> {
    await db
      .insert(schema.userWallets)
      .values({ userId: f.userId, walletAddress: address, institutionIds: [] });
  }

  describe('ownWalletDisposals', () => {
    test('finds an UNATTRIBUTED left_control row — the one SC-350 could not see', async () => {
      const f = fixture!;
      // The production shape, with synthetic values: a USDC outflow between
      // two addresses in the same owner's `user_wallets`, answered by the raw
      // UPDATE of 2026-08-14 with neither a source nor a timestamp.
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-80.123456',
        externalId: 'sc365-1',
        kind: 'transfer_out',
        transferReview: 'left_control',
        rawPayload: { to: OWN, from: '0xa11ce0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7', hash: '0xbd05' },
      });

      const found = await service().ownWalletDisposals(f.userId);
      expect(found.map((d) => d.transactionId)).toEqual([id]);
      expect(found[0]?.answerSource).toBe('unattributed');
      expect(found[0]?.counterparty).toBe(OWN);
    });

    test.each(['user', 'repair'] as const)(
      'finds a %s-stamped left_control row too — the source is reported, never filtered on',
      async (source) => {
        const f = fixture!;
        await addOwnWallet(f, OWN);
        const id = await insertOutflow(f, {
          at: anchor(),
          quantity: '-100',
          externalId: `sc365-src-${source}`,
          kind: 'transfer_out',
          transferReview: 'left_control',
          transferReviewedAt: anchor(),
          transferReviewSource: source,
          rawPayload: { to: OWN },
        });

        const found = await service().ownWalletDisposals(f.userId);
        expect(found.map((d) => d.transactionId)).toEqual([id]);
        expect(found[0]?.answerSource).toBe(source);
      }
    );

    test('finds a SPLIT row whose left_control portion realizes onto an own wallet', async () => {
      const f = fixture!;
      // `transfer_review` is 'split' here, not 'left_control'. A predicate
      // reading that column alone calls this clean, and `CostBasisService`
      // realizes the 600 anyway — it walks portions.
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'sc365-split',
        kind: 'transfer_out',
        rawPayload: { to: OWN },
      });
      await db
        .update(schema.holdingTransactions)
        .set({
          transferReview: 'split',
          transferReviewSplit: [
            { decision: 'left_control', quantity: '600' },
            { decision: 'untracked', quantity: '400' },
          ],
        })
        .where(eq(schema.holdingTransactions.id, id));

      const found = await service().ownWalletDisposals(f.userId);
      expect(found.map((d) => d.transactionId)).toEqual([id]);
      expect(found[0]?.decision).toBe('split');
    });

    test('ignores a split with no left_control portion', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'sc365-split-clean',
        kind: 'transfer_out',
        rawPayload: { to: OWN },
      });
      await db
        .update(schema.holdingTransactions)
        .set({
          transferReview: 'split',
          transferReviewSplit: [
            { decision: 'untracked', quantity: '600' },
            {
              decision: 'internal',
              quantity: '400',
              destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
            },
          ],
        })
        .where(eq(schema.holdingTransactions.id, id));

      expect(await service().ownWalletDisposals(f.userId)).toEqual([]);
    });

    test('ignores a left_control row that went to an address the user has not registered', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-stranger',
        kind: 'transfer_out',
        transferReview: 'left_control',
        rawPayload: { to: STRANGER },
      });
      expect(await service().ownWalletDisposals(f.userId)).toEqual([]);
    });

    test.each(['internal', 'untracked'] as const)(
      'ignores a %s answer to an own wallet — it books nothing',
      async (decision) => {
        const f = fixture!;
        await addOwnWallet(f, OWN);
        await insertOutflow(f, {
          at: anchor(),
          quantity: '-100',
          externalId: `sc365-ok-${decision}`,
          kind: 'transfer_out',
          transferReview: decision,
          rawPayload: { to: OWN },
        });
        expect(await service().ownWalletDisposals(f.userId)).toEqual([]);
      }
    );

    test('reads the address from the PAYLOAD, and matches across EIP-55 casing', async () => {
      const f = fixture!;
      // Every etherscan row this was built for has `counterparty` NULL and the
      // address only in `raw_payload.to`, in mixed case.
      await addOwnWallet(f, '0xB0B1c2D3e4F5a6B7c8D9e0F1a2B3c4D5e6F7a8B9');
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-case',
        kind: 'transfer_out',
        transferReview: 'left_control',
        rawPayload: { to: '0xb0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9' },
      });
      expect((await service().ownWalletDisposals(f.userId)).map((d) => d.transactionId)).toEqual([
        id,
      ]);
    });

    test('is empty for a user who has registered no wallets', async () => {
      const f = fixture!;
      await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-nowallets',
        kind: 'transfer_out',
        transferReview: 'left_control',
        rawPayload: { to: OWN },
      });
      expect(await service().ownWalletDisposals(f.userId)).toEqual([]);
    });
  });

  describe('resolve refuses a disposal onto an own wallet', () => {
    test('left_control is refused, and the row stays in the queue', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-guard-1',
        kind: 'transfer_out',
        rawPayload: { to: OWN },
      });

      expect(await service().resolve(f.userId, id, 'left_control')).toEqual({
        ok: false,
        reason: 'own_wallet_destination',
        address: OWN,
      });
      const [row] = await db
        .select({ review: schema.holdingTransactions.transferReview })
        .from(schema.holdingTransactions)
        .where(eq(schema.holdingTransactions.id, id));
      expect(row?.review).toBeNull();
    });

    test('untracked is still allowed on the same row — it realizes nothing', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-guard-2',
        kind: 'transfer_out',
        rawPayload: { to: OWN },
      });
      expect(await service().resolve(f.userId, id, 'untracked')).toEqual({ ok: true });
    });

    test('left_control to a stranger is untouched', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-100',
        externalId: 'sc365-guard-3',
        kind: 'transfer_out',
        rawPayload: { to: STRANGER },
      });
      expect(await service().resolve(f.userId, id, 'left_control')).toEqual({ ok: true });
    });

    test('a SPLIT carrying a left_control portion is refused whole', async () => {
      const f = fixture!;
      await addOwnWallet(f, OWN);
      const id = await insertOutflow(f, {
        at: anchor(),
        quantity: '-1000',
        externalId: 'sc365-guard-4',
        kind: 'transfer_out',
        rawPayload: { to: OWN },
      });

      expect(
        await service().resolveSplit(f.userId, id, [
          { decision: 'left_control', quantity: '600' },
          { decision: 'untracked', quantity: '400' },
        ])
      ).toEqual({ ok: false, reason: 'own_wallet_destination', address: OWN });
      const [row] = await db
        .select({ review: schema.holdingTransactions.transferReview })
        .from(schema.holdingTransactions)
        .where(eq(schema.holdingTransactions.id, id));
      expect(row?.review).toBeNull();
    });
  });
});

/**
 * Standing address rules, as the queue sees them (SC-375).
 *
 * The rules themselves are written and revoked in
 * `TransferReviewRuleService.test.ts`; these are about the read that applies
 * them, so the rows go in directly. Two properties carry the whole design and
 * each has its own test: a rule changes what the queue SHOWS and never what a
 * row SAYS, and matching is exact equality against the address the queue
 * itself reads — the payload's, not the column's.
 */
describe('TransferReviewService — address rules', () => {
  const RULE_ADDRESS = '0x7A3f91B2c4D5e6F708192a3B4c5D6e7F8091A2b3';
  const RULE_LOOKALIKE = '0x7A3f91B2c4D5e6F708192a3B4c5D6e7F8091A2b4';

  async function addRule(
    f: Fixture,
    opts: {
      address: string;
      verdict: 'not_a_disposal' | 'ask_me';
      note?: string;
      userId?: string;
      revokedAt?: Date;
    }
  ): Promise<string> {
    const [row] = await db
      .insert(schema.transferReviewRules)
      .values({
        userId: opts.userId ?? f.userId,
        matchCounterparty: opts.address.trim().toLowerCase(),
        verdict: opts.verdict,
        note: opts.note ?? 'my Bybit deposit',
        ...(opts.revokedAt ? { revokedAt: opts.revokedAt } : {}),
      })
      .returning();
    if (!row) throw new Error('rule insert failed');
    return row.id;
  }

  test('a not_a_disposal rule takes the row out of the queue and puts it in the hidden list', async () => {
    const f = fixture!;
    const id = await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-1',
      rawPayload: { to: RULE_ADDRESS },
    });
    const ruleId = await addRule(f, { address: RULE_ADDRESS, verdict: 'not_a_disposal' });

    expect(await service().listPending(f.userId)).toEqual([]);
    // The count and the page are one set. A badge of 1 over an empty page is
    // the disagreement this join exists on both queries to prevent.
    expect((await service().pendingSummary(f.userId)).count).toBe(0);

    const hidden = await service().listHiddenByRule(f.userId);
    expect(hidden).toHaveLength(1);
    expect(hidden[0]?.transactionId).toBe(id);
    expect(hidden[0]?.ruleId).toBe(ruleId);
    expect(hidden[0]?.ruleNote).toBe('my Bybit deposit');
    expect(hidden[0]?.counterparty).toBe(RULE_ADDRESS);
  });

  test('a hidden row is unchanged, still answerable, and comes back when the rule is revoked', async () => {
    const f = fixture!;
    const id = await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-2',
      rawPayload: { to: RULE_ADDRESS },
    });
    const ruleId = await addRule(f, { address: RULE_ADDRESS, verdict: 'not_a_disposal' });
    expect((await service().pendingSummary(f.userId)).count).toBe(0);

    // Nothing was written to the row — which is the whole reason the undo is
    // free. There is no `transfer_review` to reopen and no repair to run.
    const [before] = await db
      .select({
        review: schema.holdingTransactions.transferReview,
        source: schema.holdingTransactions.transferReviewSource,
        reviewedAt: schema.holdingTransactions.transferReviewedAt,
        groupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, id));
    expect(before?.review).toBeNull();
    expect(before?.source).toBeNull();
    expect(before?.reviewedAt).toBeNull();
    expect(before?.groupId).toBeNull();

    // And it is still answerable: the write path's gate knows nothing about
    // rules, so a reader who opens a hidden row can answer it without having
    // to revoke the rule to reach their own transfer.
    expect(await service().resolve(f.userId, id, 'untracked')).toEqual({ ok: true });
    await db
      .update(schema.holdingTransactions)
      .set({ transferReview: null, transferReviewedAt: null, transferReviewSource: null })
      .where(eq(schema.holdingTransactions.id, id));

    await db
      .update(schema.transferReviewRules)
      .set({ revokedAt: new Date() })
      .where(eq(schema.transferReviewRules.id, ruleId));

    expect((await service().pendingSummary(f.userId)).count).toBe(1);
    expect(await service().listHiddenByRule(f.userId)).toEqual([]);
  });

  test('an ask_me rule leaves the row in the queue, wearing the note', async () => {
    const f = fixture!;
    await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-3',
      rawPayload: { to: RULE_ADDRESS },
    });
    const ruleId = await addRule(f, {
      address: RULE_ADDRESS,
      verdict: 'ask_me',
      note: 'my cold wallet — check the amount',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.matchedRule?.ruleId).toBe(ruleId);
    expect(item?.matchedRule?.note).toBe('my cold wallet — check the amount');
    expect(await service().listHiddenByRule(f.userId)).toEqual([]);
  });

  test('matching is exact and case-insensitive — a one-character lookalike does not match', async () => {
    const f = fixture!;
    await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-4a',
      rawPayload: { to: RULE_ADDRESS.toLowerCase() },
    });
    await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-4b',
      rawPayload: { to: RULE_LOOKALIKE },
    });
    await addRule(f, { address: RULE_ADDRESS, verdict: 'not_a_disposal' });

    // The rule was written in EIP-55 mixed case and the row carries the
    // lowercase form; both sides normalize, so it matches.
    const pending = await service().listPending(f.userId);
    expect(pending).toHaveLength(1);
    // Address poisoning plants exactly this: an address differing in one
    // character, on a real token contract. It is a different address and the
    // rule says nothing about it.
    expect(pending[0]?.counterparty).toBe(RULE_LOOKALIKE);
  });

  test('a revoked rule matches nothing', async () => {
    const f = fixture!;
    await insertOutflow(f, {
      at: anchor(),
      externalId: 'rule-5',
      rawPayload: { to: RULE_ADDRESS },
    });
    await addRule(f, {
      address: RULE_ADDRESS,
      verdict: 'not_a_disposal',
      revokedAt: new Date(),
    });

    expect((await service().pendingSummary(f.userId)).count).toBe(1);
    expect(await service().listHiddenByRule(f.userId)).toEqual([]);
    expect((await service().listPending(f.userId))[0]?.matchedRule).toBeNull();
  });

  test("another user's rule does not touch this queue", async () => {
    const f = fixture!;
    const [other] = await db
      .insert(schema.users)
      .values({ email: `tr-other-${randomUUID().slice(0, 8)}@scani.local`, name: 'Other' })
      .returning();
    if (!other) throw new Error('user insert failed');
    try {
      await insertOutflow(f, {
        at: anchor(),
        externalId: 'rule-6',
        rawPayload: { to: RULE_ADDRESS },
      });
      await addRule(f, {
        address: RULE_ADDRESS,
        verdict: 'not_a_disposal',
        userId: other.id,
      });

      expect((await service().pendingSummary(f.userId)).count).toBe(1);
      expect(await service().listHiddenByRule(f.userId)).toEqual([]);
    } finally {
      await db.delete(schema.users).where(eq(schema.users.id, other.id));
    }
  });

  test('the destination a rule matches on is the one the queue shows — column, payload or neither', async () => {
    const f = fixture!;
    const shapes: Array<{
      externalId: string;
      payload?: Record<string, unknown>;
      column?: string;
    }> = [
      { externalId: 'agree-1', payload: { to: RULE_ADDRESS } },
      { externalId: 'agree-2', payload: { to: `  ${RULE_ADDRESS}  ` } },
      { externalId: 'agree-3', payload: { to: '' } },
      { externalId: 'agree-4', payload: { from: RULE_ADDRESS } },
      { externalId: 'agree-5', column: RULE_ADDRESS, payload: { to: RULE_LOOKALIKE } },
      { externalId: 'agree-6' },
    ];
    for (const shape of shapes) {
      await insertOutflow(f, {
        at: anchor(),
        externalId: shape.externalId,
        ...(shape.payload ? { rawPayload: shape.payload } : {}),
        ...(shape.column ? { counterparty: shape.column } : {}),
      });
    }

    const rows = await db
      .select({
        externalId: schema.holdingTransactions.externalId,
        kind: schema.holdingTransactions.kind,
        rawPayload: schema.holdingTransactions.rawPayload,
        counterparty: schema.holdingTransactions.counterparty,
        sqlAddress: counterpartyKeySql,
      })
      .from(schema.holdingTransactions)
      .where(pendingPredicate(f.userId));

    expect(rows).toHaveLength(shapes.length);
    for (const row of rows) {
      expect({
        externalId: row.externalId,
        address: row.sqlAddress,
      }).toEqual({
        externalId: row.externalId,
        address: normalizeCounterparty(
          counterpartyFromPayload(row.kind, row.rawPayload, row.counterparty)
        ),
      });
    }
  });
});

/**
 * Undoing a pairing the system has since PROVEN false (SC-378).
 *
 * The deadlock these are about: `unlinkPair` refuses an answered group and the
 * reopen script refuses a row the queue could not answer, so seven production
 * rows — `paired` answers on groups whose two legs sit on ONE holding — could
 * not be corrected BECAUSE they had been answered. The way out is not a flag
 * that skips either check. It is that a same-holding group is provably not a
 * transfer, so the answer on it is a question being withdrawn rather than a
 * judgement being overruled.
 *
 * Every test below is either that withdrawal working, or an attempt to reach
 * it from a group where it would be an ordinary overwrite.
 */
describe('TransferReviewService — withdrawing a false pairing (SC-378)', () => {
  /** Two legs of ONE holding from two DIFFERENT Solana transactions: the
   *  production artifact shape, and the only thing the gate admits. The
   *  signature is the `external_id` prefix before the first `-`. */
  async function insertSameHoldingArtifact(
    f: Fixture,
    opts: { answer?: string } = {}
  ): Promise<{ groupId: string; outId: string; inId: string }> {
    const groupId = randomUUID();
    const sig = randomUUID().replace(/-/g, '');
    const rows = await db
      .insert(schema.holdingTransactions)
      .values([
        {
          userId: f.userId,
          holdingId: f.outHoldingId,
          tokenId: f.tokenId,
          kind: 'transfer_out',
          quantity: '-100',
          occurredAt: anchor(),
          source: 'solana',
          externalId: `${sig}a-0`,
          transferGroupId: groupId,
          ...(opts.answer
            ? {
                transferReview: opts.answer,
                transferReviewedAt: new Date(),
                transferReviewSource: 'user',
              }
            : {}),
        },
        {
          userId: f.userId,
          holdingId: f.outHoldingId,
          tokenId: f.tokenId,
          kind: 'transfer_in',
          quantity: '100',
          occurredAt: anchor(),
          source: 'solana',
          externalId: `${sig}b-0`,
          transferGroupId: groupId,
        },
      ])
      .returning();
    const [out, arrival] = rows;
    if (!out || !arrival) throw new Error('artifact insert failed');
    return { groupId, outId: out.id, inId: arrival.id };
  }

  async function legsOf(userId: string, groupId: string) {
    return db
      .select({
        id: schema.holdingTransactions.id,
        holdingId: schema.holdingTransactions.holdingId,
        source: schema.holdingTransactions.source,
        externalId: schema.holdingTransactions.externalId,
        transferReview: schema.holdingTransactions.transferReview,
        transferReviewedAt: schema.holdingTransactions.transferReviewedAt,
        transferReviewSource: schema.holdingTransactions.transferReviewSource,
        transferGroupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, userId),
          eq(schema.holdingTransactions.transferGroupId, groupId)
        )
      );
  }

  test('clears the answer, frees both legs, and puts the question back', async () => {
    const f = fixture!;
    const { groupId, outId, inId } = await insertSameHoldingArtifact(f, { answer: 'paired' });

    // The deadlock, first: neither existing operation can touch this row.
    expect(await service().unlinkPair(f.userId, outId)).toEqual({ ok: false, reason: 'reviewed' });
    expect(await service().reopenPreview(f.userId, outId)).toHaveLength(0);

    const result = await service().withdrawSameHoldingPairing(f.userId, outId);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.unlinked.sort()).toEqual([inId, outId].sort());
      expect(result.cleared).toEqual([outId]);
    }

    expect(await legsOf(f.userId, groupId)).toHaveLength(0);
    const [row] = await db
      .select({
        transferReview: schema.holdingTransactions.transferReview,
        transferReviewedAt: schema.holdingTransactions.transferReviewedAt,
        transferReviewSource: schema.holdingTransactions.transferReviewSource,
        transferGroupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferGroupId).toBeNull();
    expect(row?.transferReview).toBeNull();
    expect(row?.transferReviewedAt).toBeNull();
    // REQUIREMENT 2. Unanswered, and the record of who made it so. No other
    // writer produces this pair: `resolve` sets a decision alongside the
    // source, `reopen` nulls both.
    expect(row?.transferReviewSource).toBe('repair');

    // REQUIREMENT 3. It is a question again — and the queue can answer it with
    // no candidate at all, which is what `left_control` and `untracked` are.
    const pending = await service().listPending(f.userId);
    const item = pending.find((p) => p.transactionId === outId);
    expect(item).toBeDefined();
    expect(item?.candidates).toHaveLength(0);
    // …and it says WHY it came back, so an answer reappearing does not read as
    // the queue having lost one.
    expect(item?.answerWithdrawnBy).toBe('repair');
    expect(await service().resolve(f.userId, outId, 'untracked')).toEqual({ ok: true });
  });

  /**
   * REQUIREMENT 1, and the test that has to fail if the scope ever leaks.
   *
   * A group spanning two holdings is a real movement whoever answered it, so
   * this is the ordinary "overwrite the user" case the gate exists to refuse.
   * Nothing about the call distinguishes it from the permitted one — same
   * method, same arguments, an answered group either way — so a `not_artifact`
   * here is the whole of the scoping.
   */
  test('refuses a REAL pairing across two holdings, however it was answered', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-100',
      externalId: 'wd-real',
      kind: 'transfer_out',
    });
    const inId = await insertInflow(f, { at: anchor(), quantity: '100', externalId: 'wd-real-in' });
    expect(
      await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId })
    ).toEqual({ ok: true });

    const refused = await service().withdrawSameHoldingPairing(f.userId, outId);
    expect(refused).toMatchObject({ ok: false, reason: 'not_artifact' });

    const [row] = await db
      .select({
        transferReview: schema.holdingTransactions.transferReview,
        transferGroupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(row?.transferReview).toBe('paired');
    expect(row?.transferGroupId).not.toBeNull();
  });

  /** One upstream event with the wallet on both sides is a real no-op whose
   *  group id is load-bearing (SC-344) — same holding, same signature, and
   *  still refused. */
  test('refuses a same-holding group that is ONE upstream event', async () => {
    const f = fixture!;
    const groupId = randomUUID();
    const sig = randomUUID().replace(/-/g, '');
    const rows = await db
      .insert(schema.holdingTransactions)
      .values([
        {
          userId: f.userId,
          holdingId: f.outHoldingId,
          tokenId: f.tokenId,
          kind: 'transfer_out',
          quantity: '-100',
          occurredAt: anchor(),
          source: 'solana',
          externalId: `${sig}-0`,
          transferGroupId: groupId,
          transferReview: 'paired',
          transferReviewedAt: new Date(),
        },
        {
          userId: f.userId,
          holdingId: f.outHoldingId,
          tokenId: f.tokenId,
          kind: 'transfer_in',
          quantity: '100',
          occurredAt: anchor(),
          source: 'solana',
          externalId: `${sig}-1`,
          transferGroupId: groupId,
        },
      ])
      .returning();
    expect(await service().withdrawSameHoldingPairing(f.userId, rows[0]!.id)).toMatchObject({
      ok: false,
      reason: 'not_artifact',
    });
    expect(await legsOf(f.userId, groupId)).toHaveLength(2);
  });

  /** The other half of the disjointness: an artifact nobody answered has
   *  nothing to withdraw, and `unlinkPair` — which cannot clear answers — is
   *  the operation for it. */
  test('refuses an UNANSWERED artifact and leaves it to unlinkPair', async () => {
    const f = fixture!;
    const { groupId, outId } = await insertSameHoldingArtifact(f);
    expect(await service().withdrawSameHoldingPairing(f.userId, outId)).toMatchObject({
      ok: false,
      reason: 'no_answer',
    });
    expect(await legsOf(f.userId, groupId)).toHaveLength(2);
    expect((await service().unlinkPair(f.userId, outId)).ok).toBe(true);
  });

  test('is `gone` for an unpaired row, a missing one, and another user’s', async () => {
    const f = fixture!;
    const unpaired = await insertOutflow(f, {
      at: anchor(),
      quantity: '-5',
      externalId: 'wd-none',
    });
    expect(await service().withdrawSameHoldingPairing(f.userId, unpaired)).toEqual({
      ok: false,
      reason: 'gone',
    });
    expect(await service().withdrawSameHoldingPairing(f.userId, randomUUID())).toEqual({
      ok: false,
      reason: 'gone',
    });
    const { outId } = await insertSameHoldingArtifact(f, { answer: 'paired' });
    expect(await service().withdrawSameHoldingPairing(randomUUID(), outId)).toEqual({
      ok: false,
      reason: 'gone',
    });
  });

  /**
   * SC-376's rule, applied to the second write. The dry run reads
   * `sameHoldingRepairPlan` and the write reads `withdrawPairingRefusal`
   * inside its own transaction; this asserts they agree on rows a database
   * produced, not on a fixture built to match.
   */
  test('the plan names the write that succeeds, for both actions and for keep', async () => {
    const f = fixture!;
    const withKey = (
      rows: Awaited<ReturnType<typeof legsOf>>
    ): Array<{
      id: string;
      holdingId: string;
      source: string;
      eventKey: string | null;
      transferReview: string | null;
    }> =>
      rows.map((r) => ({
        id: r.id,
        holdingId: r.holdingId,
        source: r.source,
        eventKey: upstreamEventKey(r.source, r.externalId, null),
        transferReview: r.transferReview,
      }));

    const answered = await insertSameHoldingArtifact(f, { answer: 'paired' });
    const answeredPlan = sameHoldingRepairPlan(withKey(await legsOf(f.userId, answered.groupId)));
    expect(answeredPlan.action).toBe('withdraw');
    expect(answeredPlan.clears.map((l) => l.id)).toEqual([answered.outId]);
    expect((await service().withdrawSameHoldingPairing(f.userId, answered.outId)).ok).toBe(true);

    const clean = await insertSameHoldingArtifact(f);
    const cleanPlan = sameHoldingRepairPlan(withKey(await legsOf(f.userId, clean.groupId)));
    expect(cleanPlan.action).toBe('unlink');
    expect((await service().unlinkPair(f.userId, clean.outId)).ok).toBe(true);
  });
});

describe('TransferReviewService — bulk apply (SC-382)', () => {
  const OWN_BULK = '0xc0ffee11223344556677889900aabbccddeeff01';

  async function answersOf(ids: string[]) {
    const rows = await db
      .select({
        id: schema.holdingTransactions.id,
        review: schema.holdingTransactions.transferReview,
        source: schema.holdingTransactions.transferReviewSource,
        reviewedAt: schema.holdingTransactions.transferReviewedAt,
        groupId: schema.holdingTransactions.transferGroupId,
      })
      .from(schema.holdingTransactions)
      .where(inArray(schema.holdingTransactions.id, ids));
    return new Map(rows.map((r) => [r.id, r]));
  }

  const asks = (ids: string[], decision: 'left_control' | 'untracked' | null) =>
    ids.map((transactionId) => ({ transactionId, decision }));

  test('writes every row and stamps each one as the user’s own answer', async () => {
    const f = fixture!;
    const ids = await Promise.all([
      insertOutflow(f, { at: anchor(), externalId: 'bulk-a1' }),
      insertOutflow(f, { at: anchor(), externalId: 'bulk-a2' }),
      insertOutflow(f, { at: anchor(), externalId: 'bulk-a3' }),
    ]);

    const result = await service().bulkResolve(f.userId, asks(ids, 'left_control'));
    expect(result.ok).toBe(true);

    const after = await answersOf(ids);
    for (const id of ids) {
      const row = after.get(id);
      expect(row?.review).toBe('left_control');
      // The whole reason this is a service method: most of production's
      // answers carry neither of these two columns, and a bulk path that
      // wrote without them would be the 2026-08-14 UPDATE with a button on it.
      expect(row?.source).toBe('user');
      expect(row?.reviewedAt).not.toBeNull();
    }
    expect((await service().listPending(f.userId)).length).toBe(0);
  });

  test('returns the answer it replaced on every row, and that list undoes it exactly', async () => {
    const f = fixture!;
    const never = await insertOutflow(f, { at: anchor(), externalId: 'bulk-u1' });
    const wasUntracked = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-u2',
      transferReview: 'untracked',
      transferReviewSource: 'user',
      transferReviewedAt: anchor(),
    });

    const applied = await service().bulkResolve(
      f.userId,
      asks([never, wasUntracked], 'left_control')
    );
    if (!applied.ok) throw new Error('expected the batch to apply');
    expect(new Map(applied.applied.map((a) => [a.transactionId, a.previous]))).toEqual(
      new Map([
        [never, null],
        [wasUntracked, 'untracked'],
      ])
    );

    // The undo IS the return value handed straight back, through the one
    // helper that turns the output shape into the input shape.
    const undone = await service().bulkResolve(f.userId, undoEntriesFor(applied.applied));
    expect(undone.ok).toBe(true);

    const after = await answersOf([never, wasUntracked]);
    // Back in the queue, with no residue: `transfer_review_source` null too,
    // because the user took their own answer back and nothing is owed to a
    // later reader (this is `reopen`'s attribution, not a repair's).
    expect(after.get(never)?.review).toBeNull();
    expect(after.get(never)?.source).toBeNull();
    expect(after.get(never)?.reviewedAt).toBeNull();
    expect(after.get(wasUntracked)?.review).toBe('untracked');
    expect(after.get(wasUntracked)?.source).toBe('user');
  });

  test('refuses a row the matcher has linked — the gate the answer column does not imply', async () => {
    const f = fixture!;
    const free = await insertOutflow(f, { at: anchor(), externalId: 'bulk-l1' });
    // Unanswered AND carrying a group id: invisible to the queue, and
    // `outflowPortions` reads `transferGroupId` before `isConfirmedDisposal`,
    // so a `left_control` written here would book nothing while reading as
    // answered. 29 of production's unanswered outflows are in this state.
    const linked = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-l2',
      transferGroupId: randomUUID(),
    });

    const result = await service().bulkResolve(f.userId, asks([free, linked], 'left_control'));
    if (result.ok) throw new Error('expected a refusal');
    expect(result.refusals).toEqual([{ transactionId: linked, reason: 'linked', detail: null }]);

    // All or nothing: the row that WAS eligible is untouched.
    expect((await answersOf([free])).get(free)?.review).toBeNull();
  });

  test('refuses a paired, an internal and a split row, naming the answer in the way', async () => {
    const f = fixture!;
    const split = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-s1',
      transferReview: 'split',
    });
    const result = await service().bulkResolve(f.userId, asks([split], 'untracked'));
    if (result.ok) throw new Error('expected a refusal');
    expect(result.refusals).toEqual([
      { transactionId: split, reason: 'answered_otherwise', detail: 'split' },
    ]);
  });

  test('refuses left_control onto the caller’s own wallet, and allows untracked onto it', async () => {
    const f = fixture!;
    await db
      .insert(schema.userWallets)
      .values({ userId: f.userId, walletAddress: OWN_BULK, institutionIds: [] });
    const id = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-w1',
      kind: 'transfer_out',
      rawPayload: { to: OWN_BULK, hash: '0xbulk' },
    });

    const refused = await service().bulkResolve(f.userId, asks([id], 'left_control'));
    if (refused.ok) throw new Error('expected the own-wallet refusal');
    expect(refused.refusals).toEqual([
      { transactionId: id, reason: 'own_wallet', detail: OWN_BULK },
    ]);

    // `untracked` is the answer the reader actually means for this row, and it
    // books nothing — so it is not gated.
    expect((await service().bulkResolve(f.userId, asks([id], 'untracked'))).ok).toBe(true);
  });

  test('refuses another user’s transfer without saying it exists', async () => {
    const f = fixture!;
    const mine = await insertOutflow(f, { at: anchor(), externalId: 'bulk-x1' });
    const stranger = randomUUID();

    const result = await service().bulkResolve(f.userId, asks([mine, stranger], 'left_control'));
    if (result.ok) throw new Error('expected a refusal');
    expect(result.refusals).toEqual([{ transactionId: stranger, reason: 'gone', detail: null }]);
    expect((await answersOf([mine])).get(mine)?.review).toBeNull();
  });

  test('refuses a zero-quantity row — the address-poisoning corpus', async () => {
    const f = fixture!;
    const zero = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-z1',
      quantity: '0',
      kind: 'transfer_out',
    });
    const result = await service().bulkResolve(f.userId, asks([zero], 'left_control'));
    if (result.ok) throw new Error('expected a refusal');
    expect(result.refusals[0]?.reason).toBe('gone');
  });

  test('preview counts the money over the eligible rows and names the refusals', async () => {
    const f = fixture!;
    const ok1 = await insertOutflow(f, { at: anchor(), externalId: 'bulk-p1' });
    const ok2 = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-p2',
      transferReview: 'left_control',
    });
    const linked = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-p3',
      transferGroupId: randomUUID(),
    });

    const preview = await service().bulkPreview(f.userId, [ok1, ok2, linked], 'untracked');
    expect(preview.eligible).toEqual([ok1, ok2]);
    expect(preview.refusals).toEqual([{ transactionId: linked, reason: 'linked', detail: null }]);
    // The row that already books a disposal is reported on its own, because
    // answering it `untracked` takes that gain back OFF — the direction the
    // production rows that already book a disposal need, and the one a confirmation that only ever
    // describes additions would be silent about.
    expect(preview.alreadyDisposedCount).toBe(1);
    // No price graph in this fixture, so every eligible row is unpriced —
    // which is reported rather than folded into the total as a zero.
    expect(preview.unpricedCount).toBe(2);
    expect(preview.proceedsInBase).toBeNull();
    expect(preview.alreadyDisposedInBase).toBeNull();
  });

  test('preview only refuses an own wallet when the target is the disposal', async () => {
    const f = fixture!;
    await db
      .insert(schema.userWallets)
      .values({ userId: f.userId, walletAddress: OWN_BULK, institutionIds: [] });
    const id = await insertOutflow(f, {
      at: anchor(),
      externalId: 'bulk-p4',
      kind: 'transfer_out',
      rawPayload: { to: OWN_BULK, hash: '0xbulk2' },
    });

    expect((await service().bulkPreview(f.userId, [id], 'left_control')).refusals).toHaveLength(1);
    expect((await service().bulkPreview(f.userId, [id], 'untracked')).refusals).toEqual([]);
    expect((await service().bulkPreview(f.userId, [id], null)).refusals).toEqual([]);
  });
});

/**
 * The ownership boundary, at the surface that OFFERS a pairing (SC-463).
 *
 * This block is the reason the guard went into `candidatePairClass` rather
 * than into `LinkTransferPairsUseCase`. A linker-only guard passes every test
 * about the linker and leaves this surface recommending the same wrong pairing
 * with an accept action beside it — and a pairing a reader completes carries
 * `answerSource: 'user'`, which every downstream consumer trusts MORE than a
 * machine match. Stopping the machine while leaving the machine's
 * recommendation standing launders the error through approval.
 *
 * Money crossing between the owner's books and their company's is a real event
 * on both sets — a director's loan, a dividend, a salary — so it must be
 * classified, not paired.
 */
describe('TransferReviewService — the entity boundary', () => {
  async function makeEntity(userId: string, name: string): Promise<string> {
    const [row] = await db
      .insert(schema.entities)
      .values({ userId, name: `${name}-${randomUUID().slice(0, 6)}` })
      .returning();
    if (!row) throw new Error('entity insert failed');
    return row.id;
  }

  async function putAccountInEntity(accountId: string, entityId: string | null): Promise<void> {
    await db.update(schema.accounts).set({ entityId }).where(eq(schema.accounts.id, accountId));
  }

  /**
   * The must-be-FOUND control, run first and deliberately not folded into the
   * refusal test. It establishes that this fixture produces a candidate at all
   * — without it, a predicate that refused everything would make the assertion
   * below pass while proving nothing.
   */
  test('still offers a candidate when both accounts are in the SAME entity', async () => {
    const f = fixture!;
    const at = anchor();
    const personal = await makeEntity(f.userId, 'personal');
    await putAccountInEntity(f.outAccountId, personal);
    await putAccountInEntity(f.inAccountId, personal);

    await insertOutflow(f, { at, externalId: 'ent-ctl-1' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 5 * 60_000),
      quantity: '0.999',
      externalId: 'ent-ctl-in-1',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates).toHaveLength(1);
  });

  test('offers the candidate across the boundary, and `paired` takes it', async () => {
    const f = fixture!;
    const at = anchor();
    await putAccountInEntity(f.outAccountId, await makeEntity(f.userId, 'company'));
    await putAccountInEntity(f.inAccountId, await makeEntity(f.userId, 'personal'));

    const outId = await insertOutflow(f, { at, externalId: 'ent-1' });
    const inId = await insertInflow(f, {
      at: new Date(at.getTime() + 5 * 60_000),
      quantity: '0.999',
      externalId: 'ent-in-1',
    });

    const [item] = await service().listPending(f.userId);
    expect(item?.candidates.map((c) => c.transactionId)).toEqual([inId]);
    // One strict match is not "ambiguous": nothing else matched.
    expect(item?.candidates[0]?.reason).toBe('matches');

    const result = await service().resolve(f.userId, outId, 'paired', { matchTransactionId: inId });
    expect(result.ok).toBe(true);
    const legs = await db
      .select({ groupId: schema.holdingTransactions.transferGroupId })
      .from(schema.holdingTransactions)
      .where(inArray(schema.holdingTransactions.id, [outId, inId]));
    expect(new Set(legs.map((l) => l.groupId)).size).toBe(1);
    expect(legs[0]?.groupId).not.toBeNull();
  });

  /**
   * The half that must NOT move. Nobody answers the nightly matcher, so it
   * still refuses to pair across the boundary on its own — and the control is
   * the same fixture inside one entity, which it does pair.
   */
  test('the unattended matcher still refuses across the boundary', async () => {
    const f = fixture!;
    const at = anchor();
    await putAccountInEntity(f.outAccountId, await makeEntity(f.userId, 'company'));
    await putAccountInEntity(f.inAccountId, null);

    await insertOutflow(f, { at, externalId: 'ent-2' });
    await insertInflow(f, {
      at: new Date(at.getTime() + 5 * 60_000),
      quantity: '0.999',
      externalId: 'ent-in-2',
    });
    expect((await new LinkTransferPairsUseCase().execute({ userId: f.userId })).linked).toBe(0);

    await putAccountInEntity(f.outAccountId, null);
    expect((await new LinkTransferPairsUseCase().execute({ userId: f.userId })).linked).toBe(1);
  });

  /**
   * `ambiguous` survives where it is true: two deposits both inside the
   * matcher's tolerance.
   */
  test('two strict matches are both `ambiguous`', async () => {
    const f = fixture!;
    const at = anchor();
    await insertOutflow(f, { at, externalId: 'amb-1' });
    for (const n of [1, 2]) {
      await insertInflow(f, {
        at: new Date(at.getTime() + n * 60_000),
        quantity: '0.999',
        externalId: `amb-in-${n}`,
      });
    }
    const [item] = await service().listPending(f.userId);
    expect(item?.candidates.map((c) => c.reason)).toEqual(['ambiguous', 'ambiguous']);
  });

  /**
   * The `internal` answer is the OTHER door onto the same outcome (SC-859).
   *
   * It writes the same shared `transfer_group_id` as `paired`, and
   * `walkComponent` inherits the lots through it identically, so a guard on
   * one door and not the other refuses the answer and permits the outcome —
   * which is what SC-1364 found in the other direction.
   *
   * The control below is not the one three tests up: those run with every
   * account unassigned, so a writer that refused every `internal` answer
   * would leave all of them passing.
   */
  async function createdInflows(f: Fixture, outflowId: string) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.source, 'transfer-review'),
          eq(schema.holdingTransactions.externalId, outflowId)
        )
      );
  }

  test('writes the arrival for an `internal` answer inside ONE entity', async () => {
    const f = fixture!;
    const personal = await makeEntity(f.userId, 'personal');
    await putAccountInEntity(f.outAccountId, personal);
    await putAccountInEntity(f.inAccountId, personal);
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'ent-int-ctl',
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });
    expect(await createdInflows(f, outId)).toHaveLength(1);
  });

  test('writes the arrival for an `internal` answer ACROSS the boundary', async () => {
    const f = fixture!;
    await putAccountInEntity(f.outAccountId, await makeEntity(f.userId, 'personal'));
    await putAccountInEntity(f.inAccountId, await makeEntity(f.userId, 'company'));
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'ent-int-1',
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    expect(await createdInflows(f, outId)).toHaveLength(1);
    const [out] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outId));
    expect(out?.transferReview).toBe('internal');
    // The SHARED group id is the decision, not a side effect: it is what
    // `walkComponent` inherits the buffered lots through, so asserting it is
    // asserting that the basis carried rather than that a row appeared.
    expect(out?.transferGroupId).not.toBeNull();
    const [arrival] = await createdInflows(f, outId);
    expect(arrival?.transferGroupId).toBe(out?.transferGroupId as string);
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('writes the `internal` PORTION of a split across the boundary', async () => {
    const f = fixture!;
    await putAccountInEntity(f.outAccountId, await makeEntity(f.userId, 'personal'));
    await putAccountInEntity(f.inAccountId, await makeEntity(f.userId, 'company'));
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'ent-int-2',
    });

    expect(
      await service().resolveSplit(f.userId, outId, [
        {
          decision: 'internal',
          quantity: '3500',
          destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
        },
        { decision: 'left_control', quantity: '500' },
      ])
    ).toEqual({ ok: true });

    expect(await createdInflows(f, outId)).toHaveLength(1);
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('OFFERS a destination across the boundary', async () => {
    const f = fixture!;
    const personal = await makeEntity(f.userId, 'personal');
    await putAccountInEntity(f.outAccountId, personal);
    await putAccountInEntity(f.inAccountId, personal);
    await putAccountInEntity(f.emptyAccountId, personal);
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'ent-dest-1',
    });

    const offered = await service().listDestinations(f.userId, outId);
    expect(offered.map((d) => d.accountId)).toContain(f.inAccountId);

    // Moved to the far side, and still offered. This is the assertion that
    // flipped; every other line of this test is unchanged, which is what makes
    // the flip legible in a diff.
    await putAccountInEntity(f.inAccountId, await makeEntity(f.userId, 'company'));
    const after = await service().listDestinations(f.userId, outId);
    expect(after.map((d) => d.accountId)).toContain(f.inAccountId);
    expect(after.map((d) => d.accountId)).toContain(f.emptyAccountId);
  });

  test('an assigned source offers the UNASSIGNED destinations too', async () => {
    const f = fixture!;
    await putAccountInEntity(f.outAccountId, await makeEntity(f.userId, 'company'));
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-4000',
      externalId: 'ent-dest-2',
    });

    const assigned = await service().listDestinations(f.userId, outId);
    expect(new Set(assigned.map((d) => d.accountId)).size).toBeGreaterThan(1);
    expect(assigned.map((d) => d.accountId)).toContain(f.inAccountId);

    // The must-stay-GREEN control: assigning the source changes NOTHING about
    // the list now, so the two readings have to agree. Without it a picker
    // that had simply stopped filtering on anything would pass the assertion
    // above, and so would one that ignored `userId`.
    await putAccountInEntity(f.outAccountId, null);
    const unassigned = await service().listDestinations(f.userId, outId);
    expect(new Set(unassigned.map((d) => d.accountId))).toEqual(
      new Set(assigned.map((d) => d.accountId))
    );
  });

  test('an assigned source whose only position is the one leaving offers the others, never itself', async () => {
    const f = fixture!;
    await putAccountInEntity(f.inAccountId, await makeEntity(f.userId, 'company'));
    const offered = await service().listDestinationsForHolding(f.userId, f.inHoldingId);

    expect(offered.length).toBeGreaterThan(0);
    expect(offered.map((d) => d.accountId)).not.toContain(f.inAccountId);
  });
});

/**
 * Reopening a transfer the OWNER declared (SC-618).
 *
 * ## Why these assert balances and not the link
 *
 * The defect is invisible to every assertion about rows. Measured before the
 * fix: declaring 2000 out of a holding at 4000 into one at 500 left them at
 * 2000 and 2500, `reopen` returned `true`, both legs survived with
 * `transfer_group_id` NULL — and the two balances did not move. A test
 * asserting "the pair is unlinked" passes against that, because unlinking is
 * the one thing the bug did correctly.
 *
 * So the assertion is the number a person would see on the dashboard: 500
 * again, and 4000 again. Money that has moved with nothing saying why is the
 * whole of what was wrong.
 *
 * ## Two paths, opposite requirements — and both controls are here
 *
 * `writeInflow` (the queue) deliberately does NOT move an existing
 * destination's balance: the arrival was already observed by whatever imported
 * it, and moving it would double-count. `UpdateHoldingUseCase.moveDeclaredTransfer`
 * (declared) DOES move both anchors, because the owner is the only source of
 * truth for both sides. Undoing one must not undo the other, so:
 *
 * - a **must-be-ABSENT** control: a queue answer whose two legs are BOTH
 *   hand-entered balance edits, made at different instants, is NOT a declared
 *   pair and reopening it must move no balance. This is the case a
 *   discriminator reading `source = 'user-balance-edit'` alone gets wrong.
 * - a **must-be-FOUND** control: the declared pair itself, which must be
 *   undone.
 */
describe('TransferReviewService — reopening a transfer the OWNER declared (SC-618)', () => {
  async function balance(holdingId: string): Promise<string | undefined> {
    const [row] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, holdingId));
    return row?.balance;
  }

  async function ledgerRows(f: Fixture) {
    return await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, f.userId));
  }

  async function observationCount(holdingId: string): Promise<number> {
    const rows = await db
      .select({ id: schema.holdingBalanceObservations.id })
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
    return rows.length;
  }

  /** "I moved `amount` from the source holding to the destination holding." */
  async function declare(
    f: Fixture,
    amount: string
  ): Promise<{ outflowId: string; inflowId: string }> {
    await new RecordHoldingMovementUseCase().execute(
      {
        holdingId: f.outHoldingId,
        direction: 'transfer',
        amount,
        occurredAt: anchor().toISOString(),
        destinationAccountId: f.inAccountId,
        destinationHoldingId: f.inHoldingId,
      },
      f.userId
    );
    const rows = await ledgerRows(f);
    const outflowId = rows.find((r) => r.holdingId === f.outHoldingId)?.id;
    const inflowId = rows.find((r) => r.holdingId === f.inHoldingId)?.id;
    if (!outflowId || !inflowId) throw new Error('declared transfer did not write two legs');
    return { outflowId, inflowId };
  }

  test('the destination goes back to what it was, and so does the source', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');

    const { outflowId } = await declare(f, '2000');
    // The declaration itself, on the number a person would see.
    expect(await balance(f.outHoldingId)).toBe('2000');
    expect(await balance(f.inHoldingId)).toBe('2500');

    expect(await service().reopen(f.userId, outflowId)).toBe(true);

    // The whole of the defect. Before the fix both of these read 2000 and
    // 2500 — the money stayed moved and the link that explained it was gone.
    expect(await balance(f.outHoldingId)).toBe('4000');
    expect(await balance(f.inHoldingId)).toBe('500');
  });

  test('both legs are gone — no ungrouped deposit is left to open a fresh lot', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');
    const { outflowId } = await declare(f, '2000');
    expect(await ledgerRows(f)).toHaveLength(2);

    await service().reopen(f.userId, outflowId);

    // Leaving the deposit behind ungrouped is what invents the gain:
    // `CostBasisService.walkComponent` inherits buffered lots only across a
    // shared `transfer_group_id`, so an orphaned arrival opens a fresh lot at
    // market. Deleting it is the point, not tidiness.
    expect(await ledgerRows(f)).toHaveLength(0);
    // And the withdrawal does not come back as a question, because there is
    // no withdrawal any more.
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('a restored anchor is observed, so history is not reconstructed from a gap', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');
    const { outflowId } = await declare(f, '2000');
    const before = {
      out: await observationCount(f.outHoldingId),
      in: await observationCount(f.inHoldingId),
    };

    await service().reopen(f.userId, outflowId);

    // SC-245: a balance mutation with no observation does not degrade
    // `BalanceAtTimeService`, it makes it confidently wrong on every date
    // after the gap.
    expect(await observationCount(f.outHoldingId)).toBe(before.out + 1);
    expect(await observationCount(f.inHoldingId)).toBe(before.in + 1);
  });

  test('a queue answer restores the DESTINATION only — the source was imported', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '500');
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-2000', externalId: 'd-1' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    // Nobody syncs this destination, so `writeInflow` moved its anchor
    // (SC-856). Before that it wrote the arrival and left the 500 alone.
    expect(await balance(f.inHoldingId)).toBe('2500');

    expect(await service().reopen(f.userId, outId)).toBe(true);

    // Back where it was — otherwise reopening leaves the money moved with the
    // link that explained it gone, which is the SC-618 shape on the queue.
    expect(await balance(f.inHoldingId)).toBe('500');
    // The SOURCE is untouched on both halves. Its withdrawal came from an
    // import and no answer here ever moved it, so there is nothing to restore
    // — the asymmetry with a declared transfer, which moved both.
    expect(await balance(f.outHoldingId)).toBe('0');
    // The outflow is a question again, which is what reopen means here.
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });

  test('a declared transfer that stated a fee gives all three rows back (SC-857)', async () => {
    // The undo has to be the exact inverse of the declaration, and a
    // declaration that named a fee wrote THREE rows: a 250 withdrawal, a 1.25
    // fee, and a 250 arrival. Leaving the fee behind would strand a charge
    // explaining nothing against a source anchor restored as though it had
    // never been paid — the ledger and the balance disagreeing by 1.25, which
    // is the shape `OpeningBalanceReconciliationService` turns into a phantom
    // opening.
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');

    await Container.get(UpdateHoldingUseCase).execute(
      f.outHoldingId,
      {
        balance: '3748.75',
        editCause: 'flow',
        editOccurredAt: anchor(),
        editOutflow: {
          decision: 'internal',
          destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
          feeQuantity: '1.25',
        },
      },
      f.userId
    );

    const declared = await ledgerRows(f);
    // Must-be-FOUND. Without it the emptiness asserted below would be
    // satisfied by a declaration that never wrote a fee at all, and the test
    // would pass against the very code it exists to guard.
    expect(declared.filter((r) => r.kind === 'fee')).toHaveLength(1);
    expect(declared).toHaveLength(3);
    expect(await balance(f.inHoldingId)).toBe('750');

    const outflowId = declared.find((r) => r.kind === 'withdraw')?.id;
    expect(await service().reopen(f.userId, outflowId ?? '')).toBe(true);

    expect(await ledgerRows(f)).toHaveLength(0);
    // The whole 251.25 back, fee included — not 250.
    expect(await balance(f.outHoldingId)).toBe('4000');
    expect(await balance(f.inHoldingId)).toBe('500');
  });

  test('two hand-entered edits the QUEUE paired are not a declared pair', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');

    // Two separate balance edits, two different edit instants, later joined by
    // the queue. Both legs carry `source = 'user-balance-edit'`, which is why
    // a discriminator reading the source alone would undo them — and undoing
    // them would move two balances the user set by hand and never asked to
    // have moved.
    const [outflow] = await db
      .insert(schema.holdingTransactions)
      .values({
        userId: f.userId,
        holdingId: f.outHoldingId,
        tokenId: f.tokenId,
        kind: 'withdraw',
        quantity: '-2000',
        occurredAt: anchor(),
        source: 'user-balance-edit',
        externalId: 'manual-edit:2026-08-01T10:00:00.000Z',
      })
      .returning();
    const [inflow] = await db
      .insert(schema.holdingTransactions)
      .values({
        userId: f.userId,
        holdingId: f.inHoldingId,
        tokenId: f.tokenId,
        kind: 'deposit',
        quantity: '2000',
        occurredAt: anchor(),
        source: 'user-balance-edit',
        externalId: 'manual-edit:2026-08-02T11:30:00.000Z',
      })
      .returning();
    if (!outflow || !inflow) throw new Error('leg insert failed');

    expect(
      await service().resolve(f.userId, outflow.id, 'paired', { matchTransactionId: inflow.id })
    ).toEqual({ ok: true });

    expect(await service().reopen(f.userId, outflow.id)).toBe(true);

    // Nothing moved, and both rows survive: the user entered each of these
    // balances themselves, and reopening the pairing is a statement about the
    // LINK, not about either balance.
    expect(await balance(f.outHoldingId)).toBe('4000');
    expect(await balance(f.inHoldingId)).toBe('500');
    expect(await ledgerRows(f)).toHaveLength(2);
    expect((await service().pendingSummary(f.userId)).count).toBe(1);
  });
});

/**
 * SC-641. `writeInflow` opened its destination with a direct
 * `tx.insert(schema.holdings)` and recorded no balance observation, when
 * every other creator recorded one. SC-245's shape in a path SC-245 never
 * reached, and `HoldingService`'s own docblock predicted it: *"nothing stops
 * the next caller writing `holdings` directly."* The destination is opened by
 * `TransferDestinationOpener.open` today, which creates it through
 * `HoldingResolver` and records the opening through `SnapshotWriter.record`.
 *
 * The two branches are treated DIFFERENTLY on purpose, and the last test here
 * is why rather than a comment claiming it.
 */
describe('TransferReviewService — the opening observation of a holding it created', () => {
  async function observationsOn(holdingId: string) {
    return db
      .select()
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
  }

  test('a destination nobody syncs is opened WITH an observation of the opening', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-250', externalId: 's641-1' });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.emptyAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const holding = await createdHoldingIn(f, f.emptyAccountId);
    expect(holding.balance).toBe('250');

    // The whole of SC-641: 250 appeared and nothing recorded that it had.
    const obs = await observationsOn(holding.id);
    expect(obs).toHaveLength(1);
    expect(obs[0]?.balance).toBe('250');
  });

  test('the opening observation is marked as an opening, not as a capture', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-250', externalId: 's641-2' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.emptyAccountId, holdingId: null },
    });

    const holding = await createdHoldingIn(f, f.emptyAccountId);
    const obs = await observationsOn(holding.id);
    // Load-bearing, not cosmetic. `holdingIsUntouched` (SC-631) reads an
    // observation as evidence a person touched the row, and excludes THIS
    // source on the ground that it records nothing beyond the holding's own
    // existence. Change the string here and SC-631 stops deleting anything.
    expect(obs[0]?.source).toBe(HOLDING_OPEN_OBSERVATION_SOURCE);
    // And it is not the vocabulary a sync uses, because no sync captured it.
    expect(obs[0]?.source).not.toBe('sync-capture');
  });

  test('a SYNC-OWNED destination is opened with NO observation', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-1000', externalId: 's641-3' });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.walletSyncedAccountId, holdingId: null },
      })
    ).toEqual({ ok: true });

    const holding = await createdHoldingIn(f, f.walletSyncedAccountId);
    // No observation, so its cache is the arrival the ledger holds (A5 PR-3).
    expect(holding.balance).toBe('1000');
    // Deliberate asymmetry. The next test is the reason.
    expect(await observationsOn(holding.id)).toEqual([]);
  });

  test('opening a sync-owned row with an observation would invent a gap the ledger cannot explain', async () => {
    const f = fixture!;
    const outId = await insertOutflow(f, { at: anchor(), quantity: '-1000', externalId: 's641-4' });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.walletSyncedAccountId, holdingId: null },
    });
    const holding = await createdHoldingIn(f, f.walletSyncedAccountId);
    const holdingId = holding.id;

    // The sync's first pass, an hour later, reporting the arrival.
    await db.insert(schema.holdingBalanceObservations).values({
      userId: f.userId,
      holdingId,
      balance: '1000',
      observedAt: new Date(Date.now() + 60 * 60 * 1000),
      source: 'sync-capture',
    });

    // No gap: `findGapCandidatesForUser` needs a PAIR, and the sync
    // observation is the first one on this holding.
    const clean = await Container.get(HoldingBalanceObservationRepository).findGapCandidatesForUser(
      f.userId
    );
    expect(clean.filter((c) => c.holdingId === holdingId)).toEqual([]);

    // Now write the opening observation this path deliberately does NOT write,
    // and the pair appears. `bridge` sums transactions with
    // `occurred_at > previous_observed_at`, and the arrival is dated at the
    // TRANSFER's time — before the opening — so it falls outside the interval
    // and explains nothing. The owner would be asked to account for 1000 that
    // the ledger already accounts for.
    await db.insert(schema.holdingBalanceObservations).values({
      userId: f.userId,
      holdingId,
      balance: '0',
      observedAt: new Date(Date.now() - 60 * 1000),
      source: HOLDING_OPEN_OBSERVATION_SOURCE,
    });
    const invented = await Container.get(
      HoldingBalanceObservationRepository
    ).findGapCandidatesForUser(f.userId);
    const mine = invented.filter((c) => c.holdingId === holdingId);
    expect(mine).toHaveLength(1);
    expect(mine[0]?.explained).toBe('0');
    expect(mine[0]?.balance).toBe('1000');
    expect(mine[0]?.previousBalance).toBe('0');
  });
});

/**
 * Where an `internal` answer opens its destination (`writeInflow`), pinned on
 * today's code before that create moves onto `HoldingResolver`,
 * `HoldingCacheWriter` and `SnapshotWriter` (foundation A2). Every assertion
 * here reads the same after the move (D-1), apart from the ones the move names.
 */
describe('an internal answer’s created destination, pinned before it moves (foundation A2)', () => {
  function observationsOn(holdingId: string) {
    return db
      .select()
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
  }

  function ledgerOn(holdingId: string) {
    return db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.holdingId, holdingId));
  }

  async function outflowRow(outflowId: string) {
    const [row] = await db
      .select()
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.id, outflowId));
    if (!row) throw new Error(`outflow ${outflowId} is gone`);
    return row;
  }

  /** The row as a person and every legacy reader sees it. */
  function visibleRow(row: typeof schema.holdings.$inferSelect) {
    return {
      accountId: row.accountId,
      tokenId: row.tokenId,
      balance: row.balance,
      source: row.source,
      arrival: row.arrival,
      externalId: row.externalId,
      label: row.label,
      isActive: row.isActive,
      isHidden: row.isHidden,
      manualEditCause: row.manualEditCause,
    };
  }

  /** The arrival `writeInflow` writes, with the labels its re-label leaves. */
  async function arrivalOn(holdingId: string, outflowId: string) {
    const rows = await ledgerOn(holdingId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const outflow = await outflowRow(outflowId);
    expect(row.transferGroupId).toBe(outflow.transferGroupId ?? 'no group');
    return {
      kind: row.kind,
      quantity: row.quantity,
      occurredAt: row.occurredAt.toISOString(),
      source: row.source,
      externalId: row.externalId,
      counterparty: row.counterparty,
      description: row.description,
      sourceMetadata: row.sourceMetadata,
      inputId: row.inputId,
      ledgerKind: row.ledgerKind,
      kindOrigin: row.kindOrigin,
      groupId: row.groupId === row.transferGroupId ? 'the transfer group' : row.groupId,
    };
  }

  function arrivalOf(opts: {
    quantity: string;
    outflowId: string;
    at: Date;
    counterparty?: string;
  }) {
    return {
      kind: 'transfer_in',
      quantity: opts.quantity,
      occurredAt: opts.at.toISOString(),
      source: 'transfer-review',
      externalId: opts.outflowId,
      counterparty: opts.counterparty ?? null,
      description: 'Arrival you recorded when reviewing the transfer it came from',
      sourceMetadata: {
        outflowTransactionId: opts.outflowId,
        createdDestinationHolding: true,
        movedDestinationAnchor: false,
        arrivalFrom: opts.at.toISOString(),
        arrivalTo: new Date(opts.at.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      },
      inputId: null,
      ledgerKind: 'transfer_in',
      kindOrigin: 'person' as const,
      groupId: 'the transfer group',
    };
  }

  function expectWithin(at: Date | null | undefined, window: { before: Date; after: Date }) {
    expect(at).toBeInstanceOf(Date);
    expect(at!.getTime()).toBeGreaterThanOrEqual(window.before.getTime());
    expect(at!.getTime()).toBeLessThanOrEqual(window.after.getTime());
  }

  async function coverageOf(holdingId: string) {
    const [row] = await db
      .select({
        firstTxAt: schema.holdingCoverage.firstTxAt,
        lastTxAt: schema.holdingCoverage.lastTxAt,
      })
      .from(schema.holdingCoverage)
      .where(eq(schema.holdingCoverage.holdingId, holdingId));
    return row;
  }

  test('an unsynced account’s destination opens as a manual row at the moved amount, with one holding-open observation and one arrival', async () => {
    const f = fixture!;
    const at = anchor();
    const answered = await answerInto(f, f.emptyAccountId, {
      quantity: '250',
      externalId: 'a2-open-1',
      at,
      counterparty: 'savings pot',
    });

    const holding = await createdHoldingIn(f, f.emptyAccountId);
    expect(visibleRow(holding)).toEqual({
      accountId: f.emptyAccountId,
      tokenId: f.tokenId,
      balance: '250',
      source: 'manual',
      arrival: 'user_confirmed',
      externalId: null,
      label: null,
      isActive: true,
      isHidden: false,
      manualEditCause: null,
    });
    // Stamped by the host clock at the write, not at the withdrawal.
    expectWithin(holding.lastUpdated, answered);

    const observations = await observationsOn(holding.id);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      balance: '250',
      source: HOLDING_OPEN_OBSERVATION_SOURCE,
      sourceMetadata: { origin: 'createHoldingWithEvent', source: 'manual' },
      gapReview: null,
      gapReviewSource: null,
      gapReviewedAt: null,
      supersededAt: null,
    });
    expectWithin(observations[0]?.observedAt, answered);

    expect(await arrivalOn(holding.id, answered.outId)).toEqual(
      arrivalOf({ quantity: '250', outflowId: answered.outId, at, counterparty: 'savings pot' })
    );
    expect(await coverageOf(holding.id)).toEqual({ firstTxAt: at, lastTxAt: at });

    // What the queue shows: nothing waiting, and the answer remembers that it
    // opened the holding, so a reopen offers to take it away again.
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
    const { items } = await service().listAnswered(f.userId);
    expect(items.find((r) => r.transactionId === answered.outId)).toMatchObject({
      decision: 'internal',
      createdDestination: true,
      declared: false,
    });
  });

  test('a sync-owned account’s destination opens under the sync’s source, with no observation, its cache the arrival until the sync reads: blockchain for a wallet, sync_exchange_balances for an exchange', async () => {
    const f = fixture!;
    const at = anchor();
    for (const [accountId, source, quantity, externalId] of [
      [f.walletSyncedAccountId, 'blockchain', '1000', 'a2-open-wallet'],
      [f.exchangeSyncedAccountId, 'sync_exchange_balances', '3250', 'a2-open-cex'],
    ] as const) {
      const answered = await answerInto(f, accountId, { quantity, externalId, at });

      const holding = await createdHoldingIn(f, accountId);
      expect(visibleRow(holding)).toEqual({
        accountId,
        tokenId: f.tokenId,
        balance: quantity,
        source,
        arrival: 'user_confirmed',
        externalId: null,
        label: null,
        isActive: true,
        isHidden: false,
        manualEditCause: null,
      });
      expectWithin(holding.lastUpdated, answered);
      expect(await observationsOn(holding.id)).toEqual([]);
      expect(await arrivalOn(holding.id, answered.outId)).toEqual(
        arrivalOf({ quantity, outflowId: answered.outId, at })
      );
      expect(await coverageOf(holding.id)).toEqual({ firstTxAt: at, lastTxAt: at });
    }
    expect((await service().pendingSummary(f.userId)).count).toBe(0);
  });

  test('an opening below 1e-6 is written in plain notation, the opening and the arrival alike (N6)', async () => {
    const f = fixture!;
    const at = anchor();
    const answered = await answerInto(f, f.emptyAccountId, {
      quantity: '0.00000005',
      externalId: 'a2-open-dust',
      at,
    });

    const holding = await createdHoldingIn(f, f.emptyAccountId);
    const [observation] = await observationsOn(holding.id);
    const [arrival] = await ledgerOn(holding.id);
    expect({
      balance: holding.balance,
      observation: observation?.balance,
      arrival: arrival?.quantity,
    }).toEqual({ balance: '0.00000005', observation: '0.00000005', arrival: '0.00000005' });
    expect(arrival?.externalId).toBe(answered.outId);
  });

  test('an arrival that meets one already written keeps the first write’s metadata and takes the later amount, date and group', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: '-40', externalId: 'a2-conflict' });
    // A second writer for the same question got there first, on the same
    // destination: its row holds the key `writeInflow` inserts under.
    const firstAt = new Date(at.getTime() - 60 * 60 * 1000);
    const firstMetadata = { outflowTransactionId: outId, createdDestinationHolding: true };
    const [first] = await db
      .insert(schema.holdingTransactions)
      .values({
        userId: f.userId,
        holdingId: f.inHoldingId,
        tokenId: f.tokenId,
        kind: 'transfer_in',
        quantity: '1',
        occurredAt: firstAt,
        source: 'transfer-review',
        externalId: outId,
        sourceMetadata: firstMetadata,
        // Stated, so the later write's now() cannot fall in the same millisecond.
        updatedAt: firstAt,
      })
      .returning();
    if (!first) throw new Error('first arrival insert failed');

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    const rows = await ledgerOn(f.inHoldingId);
    expect(rows).toHaveLength(1);
    const outflow = await outflowRow(outId);
    expect(rows[0]).toMatchObject({
      id: first.id,
      quantity: '40',
      occurredAt: at,
      transferGroupId: outflow.transferGroupId,
      sourceMetadata: firstMetadata,
      inputId: null,
      ledgerKind: 'transfer_in',
      groupId: outflow.transferGroupId,
      kindOrigin: 'person',
    });
    expect(rows[0]!.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
    // The anchor nobody syncs still moves by what arrived (SC-856).
    const [destination] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, f.inHoldingId));
    expect(destination?.balance).toBe('41');
  });

  test('history across answers that open a snapshot and a feed destination and move an existing anchor reads as it did before the move', async () => {
    const f = fixture!;
    const at = anchor();
    const day = 24 * 60 * 60 * 1000;
    await answerInto(f, f.emptyAccountId, { quantity: '250', externalId: 'a2-hist-1', at });
    await answerInto(f, f.walletSyncedAccountId, {
      quantity: '1000',
      externalId: 'a2-hist-2',
      at,
    });
    const movedId = await insertOutflow(f, { at, quantity: '-40', externalId: 'a2-hist-3' });
    expect(
      await service().resolve(f.userId, movedId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });
    const opened = (await createdHoldingIn(f, f.emptyAccountId)).id;
    const openedAtZero = (await createdHoldingIn(f, f.walletSyncedAccountId)).id;

    // The source is an exchange holding, and a real one carries its balance
    // sync's reading. This fixture's has none, so give it the zero the sync
    // would read after the three withdrawals.
    await db.insert(schema.holdingBalanceObservations).values({
      userId: f.userId,
      holdingId: f.outHoldingId,
      balance: '0',
      observedAt: new Date(at.getTime() + 60 * 60 * 1000),
      source: 'sync-capture',
      sourceMetadata: { origin: 'updateHoldingBalanceWithEvent' },
    });

    // Read on the engine since A5 PR-2 (D-10). A day before the answer each
    // holding the answers opened reads absent: it starts at the arrival or the
    // withdrawal, where the old walk carried a figure back. The existing
    // anchor reads the 1 its fixture reading gives it. After it, `opened` and
    // the existing anchor read their readings; `openedAtZero` has no reading yet, so it
    // reads the 1000 the person declared arrived, where the old walk read the
    // placeholder 0 the opener stores until the sync reads.
    const now = new Date();
    const before = new Date(at.getTime() - day);
    const after = new Date(at.getTime() + day);
    const golden: Array<[string, Date, string | null]> = [
      [opened, before, null],
      [opened, after, '250'],
      [opened, now, '250'],
      [openedAtZero, before, null],
      [openedAtZero, after, '1000'],
      [openedAtZero, now, '1000'],
      [f.inHoldingId, before, '1'],
      [f.inHoldingId, after, '41'],
      [f.inHoldingId, now, '41'],
      [f.outHoldingId, before, null],
      [f.outHoldingId, after, '0'],
      [f.outHoldingId, now, '0'],
    ];
    const readings: HistoryReading[] = golden.map(([holdingId, instant, balance]) => ({
      holdingId,
      at: instant,
      balance,
      anchor: null,
    }));

    await expectHistoryUnchanged(readings);
    // The control: a figure the walk does not give is caught.
    await expect(
      expectHistoryUnchanged(readings.map((r, i) => (i === 1 ? { ...r, balance: '0' } : r)))
    ).rejects.toThrow();
  });
});

/**
 * The destination an `internal` answer opens comes from `HoldingResolver`
 * (foundation A2, D-4, D-6): a feed holding where a sync owns the account, else
 * a snapshot one, starting at the withdrawal's date. A non-zero opening is set
 * through `HoldingCacheWriter` and recorded through `SnapshotWriter`, so it is
 * the holding's first snapshot, labelled at write. The row, the ledger, the
 * cache and history are the characterization's above (D-1).
 */
describe('an internal answer’s created destination comes from the resolver and the writers (foundation A2)', () => {
  async function labelledObservations(holdingId: string) {
    const rows = await db
      .select()
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId));
    return rows.map((o) => ({
      balance: o.balance,
      source: o.source,
      sourceMetadata: o.sourceMetadata,
      role: o.role,
      authority: o.authority,
      inputId: o.inputId,
      cause: o.cause,
      gapReview: o.gapReview,
      supersededAt: o.supersededAt,
    }));
  }

  test('an unsynced account’s destination is a snapshot holding starting at the withdrawal’s date, and its opening is its first snapshot', async () => {
    const f = fixture!;
    const at = anchor();
    await answerInto(f, f.emptyAccountId, { quantity: '250', externalId: 'a2-snap', at });

    const holding = await createdHoldingIn(f, f.emptyAccountId);
    expect({ kind: holding.kind, startsAt: holding.startsAt }).toEqual({
      kind: 'snapshot',
      startsAt: at,
    });
    expect(await labelledObservations(holding.id)).toEqual([
      {
        balance: '250',
        source: HOLDING_OPEN_OBSERVATION_SOURCE,
        sourceMetadata: { origin: 'createHoldingWithEvent', source: 'manual' },
        role: 'snapshot',
        authority: 'person',
        inputId: null,
        cause: 'flow',
        gapReview: null,
        supersededAt: null,
      },
    ]);
  });

  test('a sync-owned account’s destination is a feed holding starting at the withdrawal’s date, opened with no observation, whole or as a split’s portion', async () => {
    const f = fixture!;
    const at = anchor();
    await answerInto(f, f.exchangeSyncedAccountId, {
      quantity: '3250',
      externalId: 'a2-feed-cex',
      at,
    });
    const splitId = await insertOutflow(f, { at, quantity: '-4000', externalId: 'a2-feed-split' });
    expect(
      await service().resolveSplit(f.userId, splitId, [
        {
          decision: 'internal',
          quantity: '3500',
          destination: { accountId: f.walletSyncedAccountId, holdingId: null },
        },
        { decision: 'left_control', quantity: '500' },
      ])
    ).toEqual({ ok: true });

    // Each cache is what arrived, until its sync reads (A5 PR-3).
    for (const [accountId, arrived] of [
      [f.exchangeSyncedAccountId, '3250'],
      [f.walletSyncedAccountId, '3500'],
    ] as const) {
      const holding = await createdHoldingIn(f, accountId);
      expect({ kind: holding.kind, startsAt: holding.startsAt, balance: holding.balance }).toEqual({
        kind: 'feed',
        startsAt: at,
        balance: arrived,
      });
      expect(await labelledObservations(holding.id)).toEqual([]);
    }
  });

  test('expectLabelsSettled after internal answers open a snapshot and a feed destination', async () => {
    const f = fixture!;
    const at = anchor();
    const toSnapshot = await insertOutflow(f, { at, quantity: '-250', externalId: 'a2-lbl-1' });
    const toFeed = await insertOutflow(f, { at, quantity: '-1000', externalId: 'a2-lbl-2' });
    // The fixture settled first, as the backfill leaves it.
    await Container.get(FoundationClassificationService).classify({
      apply: true,
      userId: f.userId,
    });

    for (const [outId, accountId] of [
      [toSnapshot, f.emptyAccountId],
      [toFeed, f.walletSyncedAccountId],
    ] as const) {
      expect(
        await service().resolve(f.userId, outId, 'internal', {
          destination: { accountId, holdingId: null },
        })
      ).toEqual({ ok: true });
    }

    await expectLabelsSettled(f.userId);
  });
});

/**
 * An arrival into a holding that already exists is dated at the withdrawal, so
 * it lowers the holding's start to that date wherever the start is later
 * (foundation A2, D-6), as a mirror leg's reuse does. Whether the answer moved
 * the anchor does not matter: the arrival is the write.
 */
describe('an internal answer into an existing destination lowers its start to the withdrawal’s date (foundation A2, D-6)', () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function holdingRow(holdingId: string) {
    const [row] = await db.select().from(schema.holdings).where(eq(schema.holdings.id, holdingId));
    if (!row) throw new Error(`holding ${holdingId} is gone`);
    return row;
  }

  async function heldIn(
    f: Fixture,
    accountId: string,
    values: { source: string; kind: 'snapshot' | 'feed'; startsAt: Date | null }
  ): Promise<string> {
    const [row] = await seedHoldingCache(db, (calculator) =>
      calculator
        .insert(schema.holdings)
        .values({ userId: f.userId, accountId, tokenId: f.tokenId, balance: '0', ...values })
        .returning({ id: schema.holdings.id })
    );
    if (!row) throw new Error('holding insert failed');
    return row.id;
  }

  async function answer(
    f: Fixture,
    destination: { accountId: string; holdingId: string },
    at: Date,
    externalId: string,
    observedEvent = false
  ) {
    const outId = await insertOutflow(f, { at, quantity: '-40', externalId });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination,
        ...(observedEvent ? { observedEvent } : {}),
      })
    ).toEqual({ ok: true });
  }

  test('a later start moves back to the withdrawal’s date, whether the answer moved the anchor, left it to the sync, or explained an observed event', async () => {
    const f = fixture!;
    const at = anchor();
    const later = new Date(at.getTime() + 6 * DAY);
    await seedHoldingCache(db, (calculator) =>
      calculator
        .update(schema.holdings)
        .set({ kind: 'snapshot', startsAt: later })
        .where(eq(schema.holdings.id, f.inHoldingId))
    );
    const synced = await heldIn(f, f.walletSyncedAccountId, {
      source: 'blockchain',
      kind: 'feed',
      startsAt: later,
    });
    const observed = await heldIn(f, f.emptyAccountId, {
      source: 'manual',
      kind: 'snapshot',
      startsAt: later,
    });
    // What each start means: the feed's first checkpoint, and the reading the
    // person's holding opened with (A2 Rule P).
    await seedReading(db, {
      userId: f.userId,
      holdingId: synced,
      balance: '0',
      at: later,
      authority: 'provider',
    });
    await seedReading(db, { userId: f.userId, holdingId: observed, balance: '0', at: later });

    await answer(f, { accountId: f.inAccountId, holdingId: f.inHoldingId }, at, 'd6-moved');
    await answer(f, { accountId: f.walletSyncedAccountId, holdingId: synced }, at, 'd6-synced');
    await answer(f, { accountId: f.emptyAccountId, holdingId: observed }, at, 'd6-observed', true);

    const rows = await Promise.all([f.inHoldingId, synced, observed].map(holdingRow));
    expect(rows.map((r) => r.startsAt)).toEqual([at, at, at]);
    // Which branch each took: only the anchor nobody syncs moved.
    expect(rows.map((r) => r.balance)).toEqual(['41', '0', '0']);
  });

  test('an earlier start, and a NULL one, are left as they are', async () => {
    const f = fixture!;
    const at = anchor();
    const earlier = new Date(at.getTime() - DAY);
    const synced = await heldIn(f, f.walletSyncedAccountId, {
      source: 'blockchain',
      kind: 'feed',
      startsAt: earlier,
    });

    // The fixture's destination has no start yet.
    await answer(f, { accountId: f.inAccountId, holdingId: f.inHoldingId }, at, 'd6-null');
    await answer(f, { accountId: f.walletSyncedAccountId, holdingId: synced }, at, 'd6-earlier');

    expect((await holdingRow(f.inHoldingId)).startsAt).toBeNull();
    expect((await holdingRow(synced)).startsAt).toEqual(earlier);
  });
});

/**
 * Decimals the queue writes as text are plain notation below 1e-6 too (U4,
 * R87, R89): the arrival's amount when it meets one already written, and every
 * anchor an answer moves or a reopen puts back. `toString()` writes exponent
 * text there (`5e-8`), and the data export shows the text as written.
 */
describe('the queue writes amounts below 1e-6 in plain notation (foundation A2, U4)', () => {
  const DUST = '0.00000005';

  async function balanceOf(holdingId: string) {
    const [row] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, holdingId));
    return row?.balance;
  }

  /** The newest observation's figure, which the anchor move records beside the cache. */
  async function lastObservedOn(holdingId: string) {
    const [row] = await db
      .select({ balance: schema.holdingBalanceObservations.balance })
      .from(schema.holdingBalanceObservations)
      .where(eq(schema.holdingBalanceObservations.holdingId, holdingId))
      .orderBy(desc(schema.holdingBalanceObservations.observedAt))
      .limit(1);
    return row?.balance;
  }

  async function answerIntoTheUnsyncedHolding(f: Fixture, quantity: string, externalId: string) {
    const outId = await insertOutflow(f, { at: anchor(), quantity: `-${quantity}`, externalId });
    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });
    return outId;
  }

  test('an arrival that meets one already written takes the later amount in plain notation (N6, the conflict path)', async () => {
    const f = fixture!;
    const at = anchor();
    const outId = await insertOutflow(f, { at, quantity: `-${DUST}`, externalId: 'u4-conflict' });
    await db.insert(schema.holdingTransactions).values({
      userId: f.userId,
      holdingId: f.inHoldingId,
      tokenId: f.tokenId,
      kind: 'transfer_in',
      quantity: '1',
      occurredAt: new Date(at.getTime() - 60 * 60 * 1000),
      source: 'transfer-review',
      externalId: outId,
    });

    expect(
      await service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
      })
    ).toEqual({ ok: true });

    const rows = await db
      .select({ quantity: schema.holdingTransactions.quantity })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.holdingId, f.inHoldingId));
    expect(rows).toEqual([{ quantity: DUST }]);
  });

  test('an anchor nobody syncs moves to a balance below 1e-6 in plain notation', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '0');

    await answerIntoTheUnsyncedHolding(f, DUST, 'u4-move');

    expect(await balanceOf(f.inHoldingId)).toBe(DUST);
    expect(await lastObservedOn(f.inHoldingId)).toBe(DUST);
  });

  test('reopening a queue answer puts an anchor back below 1e-6 in plain notation', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, DUST);
    const outId = await answerIntoTheUnsyncedHolding(f, '1', 'u4-reopen');
    expect(await balanceOf(f.inHoldingId)).toBe('1.00000005');

    expect(await service().reopen(f.userId, outId)).toBe(true);

    expect(await balanceOf(f.inHoldingId)).toBe(DUST);
    expect(await lastObservedOn(f.inHoldingId)).toBe(DUST);
  });

  test('reopening a declared transfer puts its destination back below 1e-6 in plain notation', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, DUST);
    await new RecordHoldingMovementUseCase().execute(
      {
        holdingId: f.outHoldingId,
        direction: 'transfer',
        amount: '1',
        occurredAt: anchor().toISOString(),
        destinationAccountId: f.inAccountId,
        destinationHoldingId: f.inHoldingId,
      },
      f.userId
    );
    expect(await balanceOf(f.inHoldingId)).toBe('1.00000005');
    const [outflow] = await db
      .select({ id: schema.holdingTransactions.id })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.holdingId, f.outHoldingId));
    if (!outflow) throw new Error('the declared transfer wrote no withdrawal');

    expect(await service().reopen(f.userId, outflow.id)).toBe(true);

    expect(await balanceOf(f.inHoldingId)).toBe(DUST);
    expect(await balanceOf(f.outHoldingId)).toBe('4000');
  });
});

/**
 * The queue's three anchor moves read the destination's balance and write it
 * back moved by one transfer (SC-1525). Read before the row lock, that is the
 * balance before a concurrent edit committed, and the edit is lost. Committed,
 * on two connections; the answer is seen blocked by the edit before it lands.
 */
describe('TransferReviewService — an anchor move racing an edit of the holding (SC-1525)', () => {
  async function balance(holdingId: string): Promise<string | undefined> {
    const [row] = await db
      .select({ balance: schema.holdings.balance })
      .from(schema.holdings)
      .where(eq(schema.holdings.id, holdingId));
    return row?.balance;
  }

  const editTo =
    (f: Fixture, holdingId: string, to: string) =>
    (tx: Parameters<Parameters<typeof raceBehind>[0]>[0]) =>
      Container.get(UpdateHoldingUseCase).execute(holdingId, { balance: to }, f.userId, tx);

  test('an internal answer of 2000 into a holding being edited 1000 -> 1200 lands on 3200', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '1000');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc1525-a',
    });

    const blocked = await raceBehind(editTo(f, f.inHoldingId, '1200'), (tx) =>
      service().resolve(f.userId, outId, 'internal', {
        destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
        transaction: tx,
      })
    );

    expect(blocked).toBe(true);
    expect(await balance(f.inHoldingId)).toBe('3200');
  });

  test('reopening that answer while the holding is edited 3000 -> 3100 puts back 2000, to 1100', async () => {
    const f = fixture!;
    await setBalance(f.inHoldingId, '1000');
    const outId = await insertOutflow(f, {
      at: anchor(),
      quantity: '-2000',
      externalId: 'sc1525-b',
    });
    await service().resolve(f.userId, outId, 'internal', {
      destination: { accountId: f.inAccountId, holdingId: f.inHoldingId },
    });
    expect(await balance(f.inHoldingId)).toBe('3000');

    const blocked = await raceBehind(editTo(f, f.inHoldingId, '3100'), (tx) =>
      service().reopen(f.userId, outId, tx)
    );

    expect(blocked).toBe(true);
    expect(await balance(f.inHoldingId)).toBe('1100');
  });

  test('reopening a declared transfer while its destination is edited 2500 -> 2600 lands on 600', async () => {
    const f = fixture!;
    await setBalance(f.outHoldingId, '4000');
    await setBalance(f.inHoldingId, '500');
    await new RecordHoldingMovementUseCase().execute(
      {
        holdingId: f.outHoldingId,
        direction: 'transfer',
        amount: '2000',
        occurredAt: anchor().toISOString(),
        destinationAccountId: f.inAccountId,
        destinationHoldingId: f.inHoldingId,
      },
      f.userId
    );
    const [outflow] = await db
      .select({ id: schema.holdingTransactions.id })
      .from(schema.holdingTransactions)
      .where(
        and(
          eq(schema.holdingTransactions.userId, f.userId),
          eq(schema.holdingTransactions.holdingId, f.outHoldingId)
        )
      );
    expect(await balance(f.inHoldingId)).toBe('2500');

    const blocked = await raceBehind(editTo(f, f.inHoldingId, '2600'), (tx) =>
      service().reopen(f.userId, outflow!.id, tx)
    );

    expect(blocked).toBe(true);
    expect(await balance(f.outHoldingId)).toBe('4000');
    expect(await balance(f.inHoldingId)).toBe('600');
  });
});
