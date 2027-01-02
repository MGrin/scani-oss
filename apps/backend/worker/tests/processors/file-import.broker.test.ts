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
  TransferReviewService,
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
import { UpdateHoldingUseCase } from '@scani/domain/use-cases';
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

      const first = await upload(owner, csv);
      // A trade is one transaction, though its cash and fee are rows of their own.
      expect(first.newTransactionCount).toBe(first.transactionCount);
      const held = { [currency]: cash, [owner.isin]: '6' };
      expect(await balancesOf(owner.accountId)).toEqual(held);
      const ledger = await ledgerOf(owner.userId);
      expect(ledger.map((row) => row.kind)).toEqual(
        expect.arrayContaining(['deposit', 'buy', 'sell', 'reward', 'fee'])
      );

      // A later export of the same account: other bytes, the same rows.
      const second = await upload(owner, `${csv}\n`);
      expect({ sent: second.transactionCount, added: second.newTransactionCount }).toEqual({
        sent: first.transactionCount,
        added: 0,
      });
      expect(await ledgerOf(owner.userId)).toEqual(ledger);
      expect(await balancesOf(owner.accountId)).toEqual(held);
    }
  );

  /** The rows without what differs by account: a dividend's id can hold the ISIN. */
  const said = (rows: Awaited<ReturnType<typeof ledgerOf>>, isin: string) =>
    rows.map(({ externalId, kind, quantity }) => ({
      externalId: externalId.replace(isin, FIXTURE_ISIN),
      kind,
      quantity,
    }));

  /** The columns a Trade Republic file was read by as a bank's CSV, before 0.57. */
  const PLAIN = {
    date: 'date',
    description: 'description',
    amount: 'amount',
    currency: 'currency',
    fee: 'fee',
  };
  /** The columns a person could choose for a Trading 212 file. */
  const PLAIN_212 = {
    date: 'Time (UTC)',
    description: 'Action',
    amount: 'Total',
    currency: 'Currency (Total)',
  };

  const fixtureFor = (file: string) => async (isin: string) =>
    (await Bun.file(join(FIXTURES, file)).text()).replaceAll(FIXTURE_ISIN, isin);

  /** A Trade Republic export of made-up rows, each naming only the cells it needs. */
  const tradeRepublic = async (
    isin: string,
    rows: ReadonlyArray<Record<string, string>>
  ): Promise<string> => {
    const [header = ''] = (await Bun.file(join(FIXTURES, 'trade-republic.csv')).text()).split('\n');
    const columns = header.split(',').map((name) => name.replaceAll('"', ''));
    return [
      header,
      ...rows.map((row, i) => {
        const date = `2026-03-${String(i + 2).padStart(2, '0')}`;
        const cells: Record<string, string> = {
          datetime: `${date}T09:00:00Z`,
          date,
          account_type: 'DEFAULT',
          category: 'CASH',
          currency: 'EUR',
          transaction_id: `row-${i}`,
          ...(row.shares ? { asset_class: 'STOCK', name: 'Example Corp', symbol: isin } : {}),
          ...row,
        };
        return columns.map((name) => `"${cells[name] ?? ''}"`).join(',');
      }),
    ].join('\n');
  };

  const DEPOSIT = { type: 'CUSTOMER_INBOUND', amount: '1000.00', description: 'Deposit' };
  const BUY = {
    category: 'TRADING',
    type: 'BUY',
    shares: '10.00',
    amount: '-200.00',
    fee: '-1.00',
    description: 'Example order',
  };
  const PAID_OUT = {
    type: 'CUSTOMER_OUTBOUND_REQUEST',
    amount: '-30.00',
    description: 'To my savings',
  };

  test.each([
    { type: 'TRANSFER_IN', moved: '4', shares: '14' },
    { type: 'TRANSFER_OUT', moved: '-4', shares: '6' },
  ])(
    'an amount beside delivered shares adds no cash, and the import says so: $type',
    async (row) => {
      const owner = await seed('EUR');
      const csv = await tradeRepublic(owner.isin, [
        DEPOSIT,
        BUY,
        { category: 'DELIVERY', type: row.type, shares: row.moved, amount: '200.00' },
      ]);
      const held = { EUR: '799', [owner.isin]: row.shares };
      for (const file of [csv, `${csv}\n`]) {
        const { warnings } = await upload(owner, file);
        expect(await balancesOf(owner.accountId)).toEqual(held);
        expect(warnings).toContainEqual(
          expect.stringMatching(new RegExp(`'${row.type}' .* not added to your cash`))
        );
      }
      const ledger = await ledgerOf(owner.userId);
      expect(ledger.filter((entry) => entry.externalId.startsWith('trade-republic:row-2'))).toEqual(
        [expect.objectContaining({ externalId: 'trade-republic:row-2', quantity: row.moved })]
      );
    }
  );

  const REREAD: Array<{
    what: string;
    csvFor: (isin: string) => Promise<string>;
    currency: string;
    mapping: NonNullable<FileImportJob['customMapping']>;
    cash: string;
    shares: string;
  }> = [
    {
      what: 'a Trade Republic file, with the charge',
      csvFor: fixtureFor('trade-republic.csv'),
      currency: 'EUR',
      mapping: PLAIN,
      cash: '900',
      shares: '6',
    },
    {
      what: 'a Trade Republic file, without the charge',
      csvFor: fixtureFor('trade-republic.csv'),
      currency: 'EUR',
      mapping: { ...PLAIN, fee: undefined },
      cash: '900',
      shares: '6',
    },
    {
      what: 'a Trading 212 file, whose buys were read as money in',
      csvFor: fixtureFor('trading212.csv'),
      currency: 'GBP',
      mapping: PLAIN_212,
      cash: '903',
      shares: '6',
    },
    {
      what: 'a corporate action with shares and an amount',
      csvFor: (isin) =>
        tradeRepublic(isin, [
          DEPOSIT,
          BUY,
          { category: 'CORPORATE_ACTION', type: 'REDEMPTION', shares: '-4.00', amount: '300.00' },
          { category: 'CORPORATE_ACTION', type: 'SPINOFF', shares: '2.00', amount: '5.00' },
        ]),
      currency: 'EUR',
      mapping: PLAIN,
      cash: '1104',
      shares: '8',
    },
    {
      what: 'two rows with one id, only the second with a charge',
      csvFor: (isin) =>
        tradeRepublic(isin, [
          DEPOSIT,
          BUY,
          { type: 'CARD_TRANSACTION', amount: '-10.00', transaction_id: 'twice' },
          { type: 'CARD_TRANSACTION', amount: '-20.00', fee: '-1.00', transaction_id: 'twice' },
        ]),
      currency: 'EUR',
      mapping: PLAIN,
      cash: '768',
      shares: '10',
    },
  ];

  // The reading before 0.57 knew a broker's file only as money, by these columns.
  test.each(REREAD)(
    '$what, once read as plain cash, is not counted twice',
    async ({ csvFor, currency, mapping, cash, shares }) => {
      const fresh = await seed(currency);
      await upload(fresh, await csvFor(fresh.isin));
      const expected = said(await ledgerOf(fresh.userId), fresh.isin);
      expect(await balancesOf(fresh.accountId)).toEqual({ [currency]: cash, [fresh.isin]: shares });

      const owner = await seed(currency);
      const csv = await csvFor(owner.isin);
      await upload(owner, csv, mapping);
      const before = await ledgerOf(owner.userId);
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((row) => row.externalId.startsWith('synthetic:'))).toBe(true);

      const { warnings } = await upload(owner, `${csv}\n`);
      expect(warnings.filter((warning) => warning.includes('counted twice'))).toEqual([]);
      const after = await ledgerOf(owner.userId);
      expect(said(after, owner.isin)).toEqual(expected);
      const kept = new Set(after.map((row) => row.id));
      expect(before.filter((row) => !kept.has(row.id))).toEqual([]);
      expect(await balancesOf(owner.accountId)).toEqual({ [currency]: cash, [owner.isin]: shares });

      await upload(owner, `${csv}\n\n`);
      expect(await ledgerOf(owner.userId)).toEqual(after);
    }
  );

  test('a row read twice as plain cash is matched once, and the one left over is named', async () => {
    const owner = await seed('EUR');
    const csv = await fixtureFor('trade-republic.csv')(owner.isin);
    const [header, , ...later] = csv.trimEnd().split('\n');
    await upload(owner, csv, { ...PLAIN, fee: undefined });
    await upload(owner, [header, ...later].join('\n'), { ...PLAIN, fee: undefined });
    const before = await ledgerOf(owner.userId);

    const { warnings } = await upload(owner, `${csv}\n`);
    expect(warnings).toEqual([expect.stringMatching(/^3 entries .* may be counted twice/)]);
    const after = await ledgerOf(owner.userId);
    expect(after.filter((row) => row.externalId.startsWith('synthetic:'))).toHaveLength(3);
    const kept = new Set(after.map((row) => row.id));
    expect(before.filter((row) => !kept.has(row.id))).toEqual([]);
  });

  test('one Trading 212 ID on two events in two files does not turn the first into the second', async () => {
    const owner = await seed('GBP');
    const [header = '', deposit = ''] = (await fixtureFor('trading212.csv')(owner.isin)).split(
      '\n'
    );
    await upload(owner, `${header}\n${deposit}\n`, PLAIN_212);
    expect(await balancesOf(owner.accountId)).toEqual({ GBP: '1000' });

    const withdrawal = deposit
      .replace('Deposit', 'Withdrawal')
      .replace('2026-03-02', '2026-05-06')
      .replace('1000.00', '-40.00');
    const { warnings } = await upload(owner, `${header}\n${withdrawal}\n`);
    expect(await balancesOf(owner.accountId)).toEqual({ GBP: '960' });
    expect(warnings).toEqual([expect.stringMatching(/may be counted twice/)]);

    // Either file again, in other bytes: both events are there already.
    const ledger = await ledgerOf(owner.userId);
    for (const [i, again] of [deposit, deposit, withdrawal, deposit].entries()) {
      await upload(owner, `${header}\n${again}\n${'\n'.repeat(i + 1)}`);
      expect(await balancesOf(owner.accountId)).toEqual({ GBP: '960' });
    }
    expect(await ledgerOf(owner.userId)).toEqual(ledger);
  });

  test('a file that holds both events of one ID says that one may be counted twice', async () => {
    const owner = await seed('GBP');
    const [header = '', deposit = ''] = (await fixtureFor('trading212.csv')(owner.isin)).split(
      '\n'
    );
    const withdrawal = deposit
      .replace('Deposit', 'Withdrawal')
      .replace('2026-03-02', '2026-05-06')
      .replace('1000.00', '-40.00');
    await upload(owner, `${header}\n${deposit}\n`, PLAIN_212);
    await upload(owner, `${header}\n${withdrawal}\n`);
    const { warnings } = await upload(owner, `${header}\n${deposit}\n${withdrawal}\n`);
    expect(warnings).toEqual([expect.stringMatching(/^1 entry .* may be counted twice/)]);
  });

  test('two payments of one amount on two days under one ID are both kept', async () => {
    const owner = await seed('GBP');
    const [header = '', line = ''] = (await fixtureFor('trading212.csv')(owner.isin)).split('\n');
    const march = line.replace('1000.00', '40.00');
    const april = line
      .replace('Deposit', 'Withdrawal')
      .replace('2026-03-02', '2026-04-06')
      .replace('1000.00', '-25.00');
    // The column of the time has another name in the older file, so its cell says nothing.
    const older = header.replace('Time (UTC)', 'Time');
    await upload(owner, `${older}\n${march}\n`, { ...PLAIN_212, date: 'Time' });
    await upload(owner, `${header}\n${april}\n`);
    expect(await balancesOf(owner.accountId)).toEqual({ GBP: '15' });

    const may = march.replace('2026-03-02', '2026-05-06');
    const { warnings } = await upload(owner, `${header}\n${may}\n`);
    // The May payment takes the key from April's: one ID is one stored row.
    expect(await balancesOf(owner.accountId)).toEqual({ GBP: '80' });
    expect(warnings).toEqual([expect.stringMatching(/may be counted twice/)]);
  });

  test('an equal charge does not make two events under one ID the same', async () => {
    const owner = await seed('EUR');
    const card = { type: 'CARD_TRANSACTION', fee: '-1.00', transaction_id: 'twice' };
    const first = await tradeRepublic(owner.isin, [DEPOSIT, { ...card, amount: '-10.00' }]);
    await upload(owner, first, PLAIN);
    expect(await balancesOf(owner.accountId)).toEqual({ EUR: '989' });

    const second = await tradeRepublic(owner.isin, [
      { ...card, amount: '-40.00', datetime: '2026-05-06T09:00:00Z', date: '2026-05-06' },
    ]);
    const { warnings } = await upload(owner, second);
    expect(await balancesOf(owner.accountId)).toEqual({ EUR: '948' });
    expect(warnings).toContainEqual(expect.stringMatching(/^2 entries .* may be counted twice/));
  });

  describe('where the old reading had been told where the money went', () => {
    const SECOND_BUY = { ...BUY, shares: '5.00', amount: '-300.00', fee: '' };

    async function readAsPlainCash(
      rows: ReadonlyArray<Record<string, string>> = [DEPOSIT, PAID_OUT, BUY]
    ) {
      const owner = await seed('EUR');
      const savings = await getDb().transaction((tx) =>
        makeAccount(tx, { userId: owner.userId, institutionId: owner.institutionId })
      );
      const csv = await tradeRepublic(owner.isin, rows);
      await upload(owner, csv, PLAIN);
      const rowOf = async (quantity: string) => {
        const rows = await getDb()
          .select()
          .from(schema.holdingTransactions)
          .where(eq(schema.holdingTransactions.userId, owner.userId));
        const row = rows.find((r) => Number(r.quantity) === Number(quantity));
        if (!row) throw new Error(`no row of ${quantity}`);
        return row;
      };
      const toSavings = async (quantity: string) => {
        const { id } = await rowOf(quantity);
        expect(
          await Container.get(TransferReviewService).resolve(owner.userId, id, 'internal', {
            destination: { accountId: savings.id, holdingId: null },
          })
        ).toEqual({ ok: true });
      };
      return { owner, savings, csv, rowOf, toSavings };
    }

    test.each([
      { order: ['-30', '-200'], opened: 'the real transfer' },
      { order: ['-200', '-30'], opened: 'the payment' },
    ])(
      'a payment for shares takes its arrival back and a real transfer keeps its own, when $opened opened the holding',
      async ({ order }) => {
        const { owner, savings, csv, rowOf, toSavings } = await readAsPlainCash();
        for (const quantity of order) await toSavings(quantity);
        expect(await balancesOf(savings.id)).toEqual({ EUR: '230' });

        const { warnings } = await upload(owner, `${csv}\n`);
        expect(warnings).toEqual([
          expect.stringMatching(/^1 answer or rule .* was taken off again/),
        ]);
        expect(warnings[0]).toContain(`"${savings.name}"`);
        expect(await balancesOf(savings.id)).toEqual({ EUR: '30' });
        expect(await balancesOf(owner.accountId)).toEqual({ EUR: '769', [owner.isin]: '10' });
        expect(await rowOf('-30')).toMatchObject({ transferReview: 'internal' });
        expect(await rowOf('-200')).toMatchObject({
          kind: 'settle_out',
          transferReview: null,
          transferGroupId: null,
        });
      }
    );

    test('two payments answered into one new account leave nothing in it', async () => {
      const { owner, savings, csv, toSavings } = await readAsPlainCash([DEPOSIT, BUY, SECOND_BUY]);
      for (const quantity of ['-200', '-300']) await toSavings(quantity);
      expect(await balancesOf(savings.id)).toEqual({ EUR: '500' });

      const { warnings } = await upload(owner, `${csv}\n`);
      expect(warnings).toEqual([expect.stringMatching(/^2 answers or rules /)]);
      expect(await balancesOf(savings.id)).toEqual({ EUR: '0' });
    });

    test('a balance typed after the answer stays, and the import says so', async () => {
      const { owner, savings, csv, toSavings } = await readAsPlainCash();
      for (const quantity of ['-30', '-200']) await toSavings(quantity);
      const [held] = await getDb()
        .select({ id: schema.holdings.id })
        .from(schema.holdings)
        .where(eq(schema.holdings.accountId, savings.id));
      if (!held) throw new Error('the answers opened no holding');
      await Container.get(UpdateHoldingUseCase).execute(held.id, { balance: '30' }, owner.userId);

      const { warnings } = await upload(owner, `${csv}\n`);
      expect(await balancesOf(savings.id)).toEqual({ EUR: '30' });
      expect(warnings).toEqual([
        expect.stringMatching(/^1 answer or rule .*took them back\.$/),
        expect.stringContaining(`The balance in "${savings.name}" may still hold`),
      ]);
    });

    test('shares once stored as moved out, and answered so, come back when they were sold', async () => {
      const owner = await seed('EUR');
      const savings = await getDb().transaction((tx) =>
        makeAccount(tx, { userId: owner.userId, institutionId: owner.institutionId })
      );
      const redeemed = { category: 'CORPORATE_ACTION', type: 'REDEMPTION' };
      const csv = await tradeRepublic(owner.isin, [
        DEPOSIT,
        BUY,
        { ...redeemed, shares: '-4.00', amount: '300.00' },
      ]);
      await upload(owner, csv);
      // As 0.57.0 to 0.58.1 stored it: shares that left, and no money for them.
      const t = schema.holdingTransactions;
      const key = and(eq(t.userId, owner.userId), eq(t.externalId, 'trade-republic:row-2'));
      await getDb()
        .delete(t)
        .where(and(eq(t.userId, owner.userId), eq(t.externalId, 'trade-republic:row-2:settle')));
      const [row] = await getDb()
        .update(t)
        .set({
          kind: 'transfer_out',
          ledgerKind: 'transfer_out',
          groupId: null,
          counterTokenId: null,
          counterQuantity: null,
        })
        .where(key)
        .returning({ id: t.id });
      if (!row) throw new Error('the redemption was not stored');
      expect(
        await Container.get(TransferReviewService).resolve(owner.userId, row.id, 'internal', {
          destination: { accountId: savings.id, holdingId: null },
        })
      ).toEqual({ ok: true });
      expect(await balancesOf(savings.id)).toEqual({ [owner.isin]: '4' });

      await upload(owner, `${csv}\n`);
      expect(await balancesOf(savings.id)).toEqual({});
      expect(await balancesOf(owner.accountId)).toEqual({ EUR: '1099', [owner.isin]: '6' });
      const [after] = await getDb().select().from(t).where(key);
      expect(after).toMatchObject({
        kind: 'sell',
        transferReview: null,
        transferGroupId: null,
        ledgerKind: 'trade_leg',
      });
    });

    const RULED: Array<{
      payments: string;
      rows: ReadonlyArray<Record<string, string>>;
      added: string;
      left: Record<string, string>;
      cash: string;
      shares: string;
    }> = [
      {
        payments: 'one payment',
        rows: [DEPOSIT, BUY],
        added: '200',
        left: {},
        cash: '799',
        shares: '10',
      },
      {
        payments: 'two payments',
        rows: [DEPOSIT, BUY, SECOND_BUY],
        added: '500',
        left: { EUR: '0' },
        cash: '499',
        shares: '15',
      },
    ];
    test.each(RULED)(
      'what a feed rule added for $payments goes',
      async ({ rows, added, left, cash, shares }) => {
        const { owner, savings, csv, rowOf } = await readAsPlainCash(rows);
        const { inputId, counterparty } = await rowOf('-200');
        if (!inputId || !counterparty) throw new Error('the row has no input or no counterparty');
        await getDb().insert(schema.feedMatchRules).values({
          userId: owner.userId,
          inputId,
          matchField: 'counterparty',
          pattern: counterparty,
          destinationAccountId: savings.id,
          createdBy: 'person',
        });
        await upload(owner, `${csv}\n`, PLAIN);
        expect(await balancesOf(savings.id)).toEqual({ EUR: added });

        await upload(owner, `${csv}\n\n`);
        expect(await balancesOf(savings.id)).toEqual(left);
        expect(await balancesOf(owner.accountId)).toEqual({ EUR: cash, [owner.isin]: shares });
      }
    );

    test('the label a feed rule gave the payment does not stay on it', async () => {
      const { owner, csv, rowOf } = await readAsPlainCash();
      const { inputId, counterparty } = await rowOf('-200');
      if (!inputId || !counterparty) throw new Error('the row has no input or no counterparty');
      await getDb().insert(schema.feedMatchRules).values({
        userId: owner.userId,
        inputId,
        matchField: 'counterparty',
        pattern: counterparty,
        ledgerKind: 'transfer_out',
        createdBy: 'person',
      });
      await upload(owner, `${csv}\n`, PLAIN);
      expect(await rowOf('-200')).toMatchObject({ ledgerKind: 'transfer_out', kindOrigin: 'rule' });

      await upload(owner, `${csv}\n\n`);
      expect(await rowOf('-200')).toMatchObject({
        kind: 'settle_out',
        ledgerKind: 'trade_leg',
        kindOrigin: 'source',
      });
    });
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
