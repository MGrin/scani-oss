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
import { eq, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { UserJobRepository } from '../../src/repositories/UserJobRepository';
import { FeedIngestService } from '../../src/services/feeds/FeedIngestService';
import { HoldingResolver } from '../../src/services/feeds/HoldingResolver';
import { IntegrationImportService } from '../../src/services/holdings/IntegrationImportService';
import { PriceWarmupService } from '../../src/services/pricing/PriceWarmupService';
import {
  ConfirmWalletImportUseCase,
  WalletImportCancelledError,
  WalletReviewClosedError,
} from '../../src/use-cases/ConfirmWalletImportUseCase';
import { DeleteAccountUseCase } from '../../src/use-cases/DeleteAccountUseCase';
import { DeleteAllUserDataUseCase } from '../../src/use-cases/DeleteAllUserDataUseCase';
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

/** The import's own job, taken by a worker. */
async function queueImport(userId: string, jobId: string) {
  await jobs().insertEnqueued({
    jobId,
    userId,
    jobName: 'wallet-import-confirm',
    payloadSummary: {},
    attemptsAllowed: 3,
  });
  await jobs().markActive(jobId, 1);
}

/** Runs `beside` once the import has written its rows and not committed them. */
function besideTheImport(beside: () => Promise<unknown>) {
  const ingest = FeedIngestService.prototype.ingest;
  const spy = spyOn(FeedIngestService.prototype, 'ingest').mockImplementation(async function (
    this: FeedIngestService,
    ...args: Parameters<typeof ingest>
  ) {
    const written = await ingest.apply(this, args);
    await beside();
    return written;
  });
  restores.push(() => spy.mockRestore());
}

/** Until another connection waits for a lock this test's transaction holds. */
async function someoneWaits() {
  for (let tries = 0; tries < 200; tries += 1) {
    const [row] = await getDb().execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_locks where not granted`
    );
    if ((row?.waiting ?? 0) > 0) return;
    await Bun.sleep(25);
  }
  throw new Error('nobody waits for a lock');
}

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
  const importJobId = `wallet-import-confirm_${userId}_${pickerJobId}`;
  await queueImport(userId, importJobId);
  return {
    userId,
    institutionId,
    institutionName,
    pickerJobId,
    importJobId,
    kept,
    dropped: made[1]!,
  };
}

const holdingsOf = (userId: string) =>
  getDb().select().from(schema.holdings).where(eq(schema.holdings.userId, userId));
const usersWith = (userId: string) =>
  getDb().select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId));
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
    const { userId, institutionId, pickerJobId, importJobId, kept, dropped } = await review();

    const imported = await confirm({ userId, pickerJobId, importJobId, kept });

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
    const { userId, pickerJobId, importJobId, kept } = await review();
    const first = await confirm({ userId, pickerJobId, importJobId, kept });
    await getDb().delete(schema.holdings).where(eq(schema.holdings.userId, userId));
    const ingests = countIngests();

    const second = await confirm({ userId, pickerJobId, importJobId, kept });

    expect(ingests).not.toHaveBeenCalled();
    expect(await holdingsOf(userId)).toEqual([]);
    expect(second.accounts).toEqual(first.accounts);
    expect(second.holdingsCreated).toBe(1);
  });

  test('two runs at once import once', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    const ingests = countIngests();

    const both = await Promise.all([
      confirm({ userId, pickerJobId, importJobId, kept }),
      confirm({ userId, pickerJobId, importJobId, kept }),
    ]);

    expect(ingests).toHaveBeenCalledTimes(1);
    expect(both.map((run) => run.holdingsCreated)).toEqual([1, 1]);
    expect(await holdingsOf(userId)).toHaveLength(1);
    expect(await accountsOf(userId)).toHaveLength(1);
  });

  test('a run after the worker stopped past the commit finishes without importing', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    const ingests = countIngests();
    const stop = spyOn(
      Container.get(ImportWalletAddressUseCase),
      'finishImport'
    ).mockRejectedValueOnce(new Error('the worker stopped'));
    restores.push(() => stop.mockRestore());

    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toThrow(
      'the worker stopped'
    );
    expect(warmed).toEqual([]);
    const resumed = await confirm({ userId, pickerJobId, importJobId, kept });

    expect(ingests).toHaveBeenCalledTimes(1);
    expect(resumed.holdingsCreated).toBe(1);
    const [holding] = await holdingsOf(userId);
    expect(warmed).toEqual([[holding!.tokenId]]);
  });

  test('an import that takes four minutes is saved', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    restores.push(slowIngest(4 * 60_000));

    expect((await confirm({ userId, pickerJobId, importJobId, kept })).holdingsCreated).toBe(1);
    expect(await holdingsOf(userId)).toHaveLength(1);
  });

  test('an import that fails writes nothing and leaves the review open', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    const broken = spyOn(FeedIngestService.prototype, 'ingest').mockRejectedValueOnce(
      new Error('no balances today')
    );
    restores.push(() => broken.mockRestore());

    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toThrow(
      'no balances today'
    );

    expect(await accountsOf(userId)).toEqual([]);
    expect((await jobs().findOneMine(userId, pickerJobId))?.actionTakenAt).toBeNull();
    expect((await confirm({ userId, pickerJobId, importJobId, kept })).holdingsCreated).toBe(1);
  });

  test('a discarded review is not imported', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    await jobs().markActionTaken(userId, pickerJobId, 'discarded');

    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toBeInstanceOf(
      WalletReviewClosedError
    );
    expect(await accountsOf(userId)).toEqual([]);
  });

  test("another person's review is not imported, and not answered", async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    const stranger = await commitChainOwner(rows);

    await expect(
      confirm({ userId: stranger.userId, pickerJobId, importJobId, kept })
    ).rejects.toBeInstanceOf(WalletReviewClosedError);
    expect(await accountsOf(stranger.userId)).toEqual([]);
    expect((await jobs().findOneMine(userId, pickerJobId))?.actionTakenAt).toBeNull();
  });

  test('cancelled while it writes: nothing is added and the review stays open', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    let accepted: boolean | undefined;
    besideTheImport(async () => {
      accepted = await jobs().markCancelled(userId, importJobId);
    });

    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toBeInstanceOf(
      WalletImportCancelledError
    );

    expect(accepted).toBe(true);
    expect(await accountsOf(userId)).toEqual([]);
    expect(await holdingsOf(userId)).toEqual([]);
    expect((await jobs().findOneMine(userId, pickerJobId))?.actionTakenAt).toBeNull();
    expect((await jobs().findOneMine(userId, importJobId))?.failureReason).toBe('cancelled');
  });

  test('cancelled as it commits, or after: refused, and the import says it is done', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    const answers: Array<Promise<boolean>> = [];
    const lock = UserJobRepository.prototype.lockMine;
    const asItCommits = spyOn(UserJobRepository.prototype, 'lockMine').mockImplementation(
      async function (this: UserJobRepository, ...args: Parameters<typeof lock>) {
        const row = await lock.apply(this, args);
        if (args[1] === importJobId) {
          answers.push(jobs().markCancelled(userId, importJobId));
          await someoneWaits();
        }
        return row;
      }
    );
    const finishing = spyOn(
      Container.get(ImportWalletAddressUseCase),
      'finishImport'
    ).mockImplementation(async () => {
      answers.push(jobs().markCancelled(userId, importJobId));
      return new Map();
    });
    restores.push(
      () => asItCommits.mockRestore(),
      () => finishing.mockRestore()
    );

    await confirm({ userId, pickerJobId, importJobId, kept });

    expect(await Promise.all(answers)).toEqual([false, false]);
    expect(await holdingsOf(userId)).toHaveLength(1);
    const own = await jobs().findOneMine(userId, importJobId);
    expect([own?.state, own?.failureReason]).toEqual(['completed', null]);
    expect(own?.result).toEqual({ accountsCreated: 1, holdingsCreated: 1, errors: [] });
  });

  test('an import confirmed again as it ended cannot be cancelled while it finishes', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    await confirm({ userId, pickerJobId, importJobId, kept });
    await queueImport(userId, importJobId);
    let accepted: boolean | undefined;
    const finishing = spyOn(
      Container.get(ImportWalletAddressUseCase),
      'finishImport'
    ).mockImplementation(async () => {
      accepted = await jobs().markCancelled(userId, importJobId);
      return new Map();
    });
    restores.push(() => finishing.mockRestore());

    await confirm({ userId, pickerJobId, importJobId, kept });

    expect(accepted).toBe(false);
    expect((await jobs().findOneMine(userId, importJobId))?.state).toBe('completed');
  });

  test("an erasure of the person's data beside it waits, and erases what it added", async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    let erased: Promise<unknown> | undefined;
    besideTheImport(async () => {
      erased = getDb().transaction((tx) =>
        Container.get(DeleteAllUserDataUseCase).deleteRows(tx, userId)
      );
      erased.catch(() => undefined);
      await someoneWaits();
    });

    // Neither ends the other: the erasure is done, and what follows an import stops.
    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toBeInstanceOf(
      WalletReviewClosedError
    );
    await erased;

    expect(await holdingsOf(userId)).toEqual([]);
    expect(await accountsOf(userId)).toEqual([]);
    expect(await jobs().findOneMine(userId, pickerJobId)).toBeNull();
  });

  test('the account deleted as it begins to write: both end, and nothing is left', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    let deleted: Promise<{ deleted: boolean }> | undefined;
    // The import holds its review here and has not yet touched the users row.
    const proto = IntegrationImportService.prototype as unknown as {
      processTarget: (...args: unknown[]) => Promise<unknown>;
    };
    const processTarget = proto.processTarget;
    const spy = spyOn(proto, 'processTarget').mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (!deleted) {
        deleted = Container.get(DeleteAccountUseCase).execute(userId);
        deleted.catch(() => undefined);
        await someoneWaits();
      }
      return processTarget.apply(this, args);
    });
    restores.push(() => spy.mockRestore());

    await expect(confirm({ userId, pickerJobId, importJobId, kept })).rejects.toBeInstanceOf(
      WalletReviewClosedError
    );

    expect((await deleted)?.deleted).toBe(true);
    expect(await usersWith(userId)).toEqual([]);
    expect(await holdingsOf(userId)).toEqual([]);
    expect(await accountsOf(userId)).toEqual([]);
  });

  test('begun while the account is being deleted: it waits, then finds its review gone', async () => {
    const { userId, pickerJobId, importJobId, kept } = await review();
    let imported: Promise<unknown> | undefined;
    const deleteRows = DeleteAllUserDataUseCase.prototype.deleteRows;
    const spy = spyOn(DeleteAllUserDataUseCase.prototype, 'deleteRows').mockImplementation(
      async function (this: DeleteAllUserDataUseCase, ...args: Parameters<typeof deleteRows>) {
        imported = confirm({ userId, pickerJobId, importJobId, kept });
        imported.catch(() => undefined);
        await someoneWaits();
        return deleteRows.apply(this, args);
      }
    );
    restores.push(() => spy.mockRestore());

    expect((await Container.get(DeleteAccountUseCase).execute(userId)).deleted).toBe(true);

    await expect(imported).rejects.toBeInstanceOf(WalletReviewClosedError);
    expect(await usersWith(userId)).toEqual([]);
    expect(await holdingsOf(userId)).toEqual([]);
  });

  test('what the database said about a part left out goes to the log, not to the person', async () => {
    const { userId, institutionName, pickerJobId, importJobId, kept } = await review();
    const landed = spyOn(HoldingResolver.prototype, 'resolveFeedHolding').mockImplementationOnce(
      async (_request, tx) => {
        await tx.execute(sql`select 1 / 0`);
        throw new Error('not reached');
      }
    );
    restores.push(() => landed.mockRestore());

    const { errors } = await confirm({ userId, pickerJobId, importJobId, kept });

    expect(errors).toEqual([
      {
        chainId: '1',
        chainName: institutionName,
        error: `${kept[0]!.externalId} could not be saved. Import this wallet again to add it.`,
      },
    ]);
  });
});
