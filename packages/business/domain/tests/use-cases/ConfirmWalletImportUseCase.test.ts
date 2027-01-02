/**
 * A confirmed wallet review is imported once, whatever happens around it: a
 * second confirmation while the first writes, a worker stopped after the
 * commit, a discard that came first. Against Postgres and committed, since the
 * claim is a row lock and the import opens its own transaction.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { UserJobRepository } from '../../src/repositories/UserJobRepository';
import { FeedIngestService } from '../../src/services/feeds/FeedIngestService';
import { PriceWarmupService } from '../../src/services/pricing/PriceWarmupService';
import {
  ConfirmWalletImportUseCase,
  WalletReviewClosedError,
} from '../../src/use-cases/ConfirmWalletImportUseCase';
import { ImportWalletAddressUseCase } from '../../src/use-cases/ImportWalletAddressUseCase';
import { committedRows } from '../../test/helpers/committed-rows';
import { commitChainOwner } from '../../test/helpers/committed-seeds';
import { restoreContainerAfterAll } from '../../test/helpers/container';
import { slowIngest } from '../../test/helpers/slow-ingest';

restoreContainerAfterAll();

const rows = committedRows();
const restores: Array<() => void> = [];
let warmed: string[][] = [];

beforeEach(() => {
  warmed = [];
  Container.set(PriceWarmupService, {
    warm: async ({ tokenIds }: { tokenIds: string[] }) => {
      warmed.push(tokenIds);
      return new Map();
    },
  } as unknown as PriceWarmupService);
  Container.set(ImportWalletAddressUseCase, new ImportWalletAddressUseCase());
  Container.set(ConfirmWalletImportUseCase, new ConfirmWalletImportUseCase());
});

afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  await rows.drop();
});

const jobs = () => Container.get(UserJobRepository);
const confirm = (input: Parameters<ConfirmWalletImportUseCase['execute']>[0]) =>
  Container.get(ConfirmWalletImportUseCase).execute(input);

/** A finished `wallet-import` job offering two tokens on one chain. */
async function review() {
  const { userId, institutionId, institutionName } = await commitChainOwner(rows);
  const db = getDb();
  const [tokenType] = await db
    .select()
    .from(schema.tokenTypes)
    .where(eq(schema.tokenTypes.code, 'crypto'));
  const [accountType] = await db
    .select()
    .from(schema.accountTypes)
    .where(eq(schema.accountTypes.code, 'crypto'));
  const made = await Promise.all(
    ['KEEP', 'DROP'].map(async (prefix) => {
      const symbol = `${prefix}${randomUUID().slice(0, 8).toUpperCase()}`;
      const [token] = await db
        .insert(schema.tokens)
        .values({ symbol, name: symbol, typeId: tokenType!.id })
        .returning();
      rows.tokens.push(token!.id);
      return symbol;
    })
  );
  const pickerJobId = `wallet-import_${userId}_${randomUUID()}`;
  await jobs().insertEnqueued({
    jobId: pickerJobId,
    userId,
    jobName: 'wallet-import',
    payloadSummary: {},
    attemptsAllowed: 3,
  });
  await jobs().markCompleted(pickerJobId, {
    needsReview: true,
    address: `0x${randomUUID().replace(/-/g, '')}`,
    walletId: '',
    userBaseCurrencyId: null,
    cryptoTokenTypeId: tokenType!.id,
    walletAccountTypeId: accountType!.id,
    chains: [
      {
        institutionId,
        institutionName,
        institutionCode: 'ethereum',
        chainId: '1',
        accountName: 'Main wallet',
        snapshots: made.map((symbol) => ({
          externalId: symbol,
          balance: '2',
          capturedAt: '2026-12-01T00:00:00.000Z',
          tokenIdentity: { symbol, name: symbol },
        })),
      },
    ],
  });
  const kept = [{ institutionId, externalId: made[0]! }];
  return { userId, institutionId, pickerJobId, kept, dropped: made[1]! };
}

const holdingsOf = (userId: string) =>
  getDb().select().from(schema.holdings).where(eq(schema.holdings.userId, userId));
const accountsOf = (userId: string) =>
  getDb().select().from(schema.accounts).where(eq(schema.accounts.userId, userId));

/** Every feed write from here on, counted. */
function countIngests() {
  const spy = spyOn(FeedIngestService.prototype, 'ingest');
  restores.push(() => spy.mockRestore());
  return spy;
}

describe('ConfirmWalletImportUseCase', () => {
  test('writes the kept rows, remembers the dropped ones and answers the review', async () => {
    const { userId, institutionId, pickerJobId, kept, dropped } = await review();

    const imported = await confirm({ userId, pickerJobId, kept });

    expect(imported.holdingsCreated).toBe(1);
    expect(imported.accounts).toHaveLength(1);
    expect((await holdingsOf(userId)).map((h) => [h.externalId, h.balance])).toEqual([
      [kept[0]!.externalId, '2'],
    ]);
    const exclusions = await getDb()
      .select()
      .from(schema.holdingExclusions)
      .where(eq(schema.holdingExclusions.userId, userId));
    expect(exclusions.map((e) => [e.institutionId, e.externalId])).toEqual([
      [institutionId, dropped],
    ]);
    const answered = await jobs().findOneMine(userId, pickerJobId);
    expect(answered?.reviewOutcome).toBe('imported');
    expect(answered?.actionTakenAt).toBeInstanceOf(Date);
    // The payload is still there beside the record.
    expect(answered?.result).toMatchObject({ needsReview: true, landed: { holdingsCreated: 1 } });
  });

  test('a second run imports nothing, so a holding deleted since stays deleted', async () => {
    const { userId, pickerJobId, kept } = await review();
    const first = await confirm({ userId, pickerJobId, kept });
    await getDb().delete(schema.holdings).where(eq(schema.holdings.userId, userId));
    const ingests = countIngests();

    const second = await confirm({ userId, pickerJobId, kept });

    expect(ingests).not.toHaveBeenCalled();
    expect(await holdingsOf(userId)).toEqual([]);
    expect(second.accounts).toEqual(first.accounts);
    expect(second.holdingsCreated).toBe(1);
  });

  test('two runs at once import once', async () => {
    const { userId, pickerJobId, kept } = await review();
    const ingests = countIngests();

    const both = await Promise.all([
      confirm({ userId, pickerJobId, kept }),
      confirm({ userId, pickerJobId, kept }),
    ]);

    expect(ingests).toHaveBeenCalledTimes(1);
    expect(both.map((run) => run.holdingsCreated)).toEqual([1, 1]);
    expect(await holdingsOf(userId)).toHaveLength(1);
    expect(await accountsOf(userId)).toHaveLength(1);
  });

  test('a run after the worker stopped past the commit finishes without importing', async () => {
    const { userId, pickerJobId, kept } = await review();
    const ingests = countIngests();
    const stop = spyOn(
      Container.get(ImportWalletAddressUseCase),
      'finishImport'
    ).mockRejectedValueOnce(new Error('the worker stopped'));
    restores.push(() => stop.mockRestore());

    await expect(confirm({ userId, pickerJobId, kept })).rejects.toThrow('the worker stopped');
    expect(warmed).toEqual([]);
    const resumed = await confirm({ userId, pickerJobId, kept });

    expect(ingests).toHaveBeenCalledTimes(1);
    expect(resumed.holdingsCreated).toBe(1);
    const [holding] = await holdingsOf(userId);
    expect(warmed).toEqual([[holding!.tokenId]]);
  });

  test('an import that takes four minutes is saved', async () => {
    const { userId, pickerJobId, kept } = await review();
    restores.push(slowIngest(4 * 60_000));

    expect((await confirm({ userId, pickerJobId, kept })).holdingsCreated).toBe(1);
    expect(await holdingsOf(userId)).toHaveLength(1);
  });

  test('an import that fails writes nothing and leaves the review open', async () => {
    const { userId, pickerJobId, kept } = await review();
    const broken = spyOn(FeedIngestService.prototype, 'ingest').mockRejectedValueOnce(
      new Error('no balances today')
    );
    restores.push(() => broken.mockRestore());

    await expect(confirm({ userId, pickerJobId, kept })).rejects.toThrow('no balances today');

    expect(await accountsOf(userId)).toEqual([]);
    expect((await jobs().findOneMine(userId, pickerJobId))?.actionTakenAt).toBeNull();
    expect((await confirm({ userId, pickerJobId, kept })).holdingsCreated).toBe(1);
  });

  test('a discarded review is not imported', async () => {
    const { userId, pickerJobId, kept } = await review();
    await jobs().markActionTaken(userId, pickerJobId, 'discarded');

    await expect(confirm({ userId, pickerJobId, kept })).rejects.toBeInstanceOf(
      WalletReviewClosedError
    );
    expect(await accountsOf(userId)).toEqual([]);
  });

  test("another person's review is not imported, and not answered", async () => {
    const { userId, pickerJobId, kept } = await review();
    const stranger = await commitChainOwner(rows);

    await expect(confirm({ userId: stranger.userId, pickerJobId, kept })).rejects.toBeInstanceOf(
      WalletReviewClosedError
    );
    expect(await accountsOf(stranger.userId)).toEqual([]);
    expect((await jobs().findOneMine(userId, pickerJobId))?.actionTakenAt).toBeNull();
  });
});
