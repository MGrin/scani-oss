/**
 * A broker's export end to end against Postgres: the shares, the cash and what
 * a second upload of the same rows adds. Beside `file-import.test.ts`, which
 * holds the bank statements and their own catalog of made-up currencies.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { StorageFacade } from '@scani/cloud-client/facades/storage-facade';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { UserJobRepository } from '@scani/domain/repositories';
import {
  DocumentRetentionService,
  LearnedCategoryRules,
  UploadedFileService,
} from '@scani/domain/services';
import {
  makeAccount,
  makeInstitution,
  makeInstitutionType,
  makeToken,
  makeUser,
  restoreContainerAfterAll,
} from '@scani/domain/test-helpers';
import type { FileImportJob } from '@scani/jobs';
import { BullMqEnqueueService, type ProcessorContext, userFacingMessage } from '@scani/queue';
import { RedisRealtimeUpdatesService } from '@scani/realtime';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { FileImportProcessor } from '../../src/processors/file-import';

restoreContainerAfterAll();

const objects = new Map<string, Buffer>();
Container.set(StorageFacade, {
  read: async (key: string) => {
    const found = objects.get(key);
    if (!found) throw new Error(`no object at ${key}`);
    return found;
  },
  write: async (key: string, bytes: Uint8Array) => {
    objects.set(key, Buffer.from(bytes));
  },
} as unknown as StorageFacade);
Container.set(DocumentRetentionService, new DocumentRetentionService());
Container.set(UploadedFileService, new UploadedFileService());
Container.set(LearnedCategoryRules, {
  afterImport: async () => undefined,
} as unknown as LearnedCategoryRules);
Container.set(RedisRealtimeUpdatesService, {
  broadcast: () => undefined,
} as unknown as RedisRealtimeUpdatesService);
Container.set(BullMqEnqueueService, {
  add: async () => 'queued',
} as unknown as BullMqEnqueueService);
Container.set(UserJobRepository, {
  markActionTaken: async () => undefined,
} as unknown as UserJobRepository);

class TestableProcessor extends FileImportProcessor {
  run(data: FileImportJob) {
    return this.handle(data, {
      job: { id: `job-${randomUUID()}` },
      reportProgress: async () => undefined,
      reportStatus: async () => undefined,
    } as unknown as ProcessorContext);
  }
}

const FIXTURES = join(
  import.meta.dir,
  '../../../../../packages/business/file-import/tests/fixtures/broker'
);
const FIXTURE_ISIN = 'XX0000000019';

const BROKERS: Array<{ file: string; currency: string; cash: string }> = [
  { file: 'trade-republic.csv', currency: 'EUR', cash: '900' },
  { file: 'trading212.csv', currency: 'GBP', cash: '903' },
  { file: 'degiro-account.csv', currency: 'EUR', cash: '902' },
];

describe('FileImportProcessor: a broker export', () => {
  const created = { users: [] as string[], tokens: [] as string[], institutions: [] as string[] };
  const isins: string[] = [];

  afterEach(async () => {
    objects.clear();
    const db = getDb();
    const users = created.users.splice(0);
    const tokens = created.tokens.splice(0);
    const symbols = isins.splice(0);
    const institutions = created.institutions.splice(0);
    // Users first: their holdings are what keep the tokens restricted.
    if (users.length) await db.delete(schema.users).where(inArray(schema.users.id, users));
    if (symbols.length) {
      await db.delete(schema.tokens).where(inArray(schema.tokens.symbol, symbols));
    }
    if (tokens.length) await db.delete(schema.tokens).where(inArray(schema.tokens.id, tokens));
    if (institutions.length) {
      await db.delete(schema.institutions).where(inArray(schema.institutions.id, institutions));
    }
  });

  async function seed(currency: string) {
    const isin = `XX${Math.floor(Math.random() * 1e10)
      .toString()
      .padStart(10, '0')}`;
    isins.push(isin);
    const owner = await getDb().transaction(async (tx) => {
      const broker = await makeInstitutionType(tx, { code: 'broker' });
      const user = await makeUser(tx);
      const institution = await makeInstitution(tx, { typeId: broker.id });
      const account = await makeAccount(tx, { userId: user.id, institutionId: institution.id });
      const types = await tx
        .insert(schema.tokenTypes)
        .values(['fiat', 'stock'].map((code) => ({ code, name: code })))
        .onConflictDoUpdate({ target: schema.tokenTypes.code, set: { code: sql`excluded.code` } })
        .returning();
      const fiat = types.find((type) => type.code === 'fiat');
      if (!fiat) throw new Error('the fiat token type was not written');
      const [known] = await tx
        .select()
        .from(schema.tokens)
        .where(and(eq(schema.tokens.symbol, currency), eq(schema.tokens.typeId, fiat.id)));
      if (!known) {
        const made = await makeToken(tx, { symbol: currency, name: currency, typeId: fiat.id });
        created.tokens.push(made.id);
      }
      return { userId: user.id, accountId: account.id, institutionId: institution.id };
    });
    created.users.push(owner.userId);
    created.institutions.push(owner.institutionId);
    return { ...owner, isin };
  }

  function upload(
    owner: { userId: string; accountId: string },
    csv: string,
    customMapping?: FileImportJob['customMapping']
  ) {
    const r2Key = `temp/file-import/${owner.userId}/${randomUUID()}.csv`;
    objects.set(r2Key, Buffer.from(csv));
    return new TestableProcessor().run({
      userId: owner.userId,
      requestId: randomUUID(),
      r2Key,
      originalFilename: 'export.csv',
      fileType: 'csv',
      accountId: owner.accountId,
      enrich: false,
      customMapping,
    });
  }

  const balancesOf = async (accountId: string) =>
    Object.fromEntries(
      (
        await getDb()
          .select({ symbol: schema.tokens.symbol, balance: schema.holdings.balance })
          .from(schema.holdings)
          .innerJoin(schema.tokens, eq(schema.holdings.tokenId, schema.tokens.id))
          .where(eq(schema.holdings.accountId, accountId))
      ).map(({ symbol, balance }) => [symbol, balance])
    );

  const ledgerOf = (userId: string) =>
    getDb()
      .select({
        id: schema.holdingTransactions.id,
        externalId: schema.holdingTransactions.externalId,
        kind: schema.holdingTransactions.kind,
        quantity: schema.holdingTransactions.quantity,
      })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.userId, userId))
      .orderBy(asc(schema.holdingTransactions.externalId));

  test.each(BROKERS)(
    '$file gives the shares and the cash, and a second upload adds nothing',
    async ({ file, currency, cash }) => {
      const owner = await seed(currency);
      const csv = (await Bun.file(join(FIXTURES, file)).text()).replaceAll(
        FIXTURE_ISIN,
        owner.isin
      );

      await upload(owner, csv);
      const held = { [currency]: cash, [owner.isin]: '6' };
      expect(await balancesOf(owner.accountId)).toEqual(held);
      const ledger = await ledgerOf(owner.userId);
      expect(ledger.map((row) => row.kind)).toEqual(
        expect.arrayContaining(['deposit', 'buy', 'sell', 'reward', 'fee'])
      );

      // A later export of the same account: other bytes, the same rows.
      await upload(owner, `${csv}\n`);
      expect(await ledgerOf(owner.userId)).toEqual(ledger);
      expect(await balancesOf(owner.accountId)).toEqual(held);
    }
  );

  // Up to 0.57 the file was read as a bank's CSV, by these columns.
  test.each([
    ['with the charge', { fee: 'fee' }],
    ['without the charge', {}],
  ])('a Trade Republic file once read as plain cash, %s, is not counted twice', async (_, fee) => {
    const csvFor = async (isin: string) =>
      (await Bun.file(join(FIXTURES, 'trade-republic.csv')).text()).replaceAll(FIXTURE_ISIN, isin);
    const fresh = await seed('EUR');
    await upload(fresh, await csvFor(fresh.isin));
    const said = (rows: Awaited<ReturnType<typeof ledgerOf>>) =>
      rows.map(({ externalId, kind, quantity }) => ({ externalId, kind, quantity }));
    const expected = said(await ledgerOf(fresh.userId));

    const owner = await seed('EUR');
    const csv = await csvFor(owner.isin);
    await upload(owner, csv, {
      date: 'date',
      description: 'description',
      amount: 'amount',
      currency: 'currency',
      ...fee,
    });
    const before = await ledgerOf(owner.userId);
    expect(before.every((row) => row.externalId.startsWith('synthetic:'))).toBe(true);

    await upload(owner, `${csv}\n`);
    const after = await ledgerOf(owner.userId);
    expect(said(after)).toEqual(expected);
    const kept = new Set(after.map((row) => row.id));
    expect(before.filter((row) => !kept.has(row.id))).toEqual([]);
    expect(await balancesOf(owner.accountId)).toEqual({ EUR: '900', [owner.isin]: '6' });

    await upload(owner, `${csv}\n\n`);
    expect(await ledgerOf(owner.userId)).toEqual(after);
  });

  test.each(BROKERS)(
    '$file with an unknown column is refused by its name and writes nothing',
    async ({ file, currency }) => {
      const owner = await seed(currency);
      const [header, ...rows] = (await Bun.file(join(FIXTURES, file)).text()).trimEnd().split('\n');
      const csv = [`${header},Mystery`, ...rows.map((row) => `${row},1`)].join('\n');

      const refusal = await upload(owner, csv).then(
        () => null,
        (error: unknown) => userFacingMessage(error)
      );
      expect(refusal).toContain('a column Scani does not know: "Mystery"');
      expect(refusal).toContain('Nothing was imported.');
      expect(await balancesOf(owner.accountId)).toEqual({});
    }
  );
});
