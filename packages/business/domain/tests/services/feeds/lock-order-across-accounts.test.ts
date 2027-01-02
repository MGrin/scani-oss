/**
 * Two writers reach holdings of several accounts in one transaction: the price
 * refresh and the import from a budget app. Both take them in id order
 * (`HoldingRepository.lockInIdOrder`), whatever the order of the rows or of the
 * file, so neither can hold a holding another writer needs while it waits for
 * one that writer has.
 *
 * In each test another transaction has one holding. The writer under test is
 * seen waiting for it, and a holding after it in id order must still be free.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { type DatabaseTransaction, getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { HoldingCacheWriter } from '../../../src/services/feeds/HoldingCacheWriter';
import { BudgetAppImportService } from '../../../src/services/imports/BudgetAppImportService';
import { committedRows } from '../../../test/helpers/committed-rows';
import { makeInstitution, makeUser } from '../../../test/helpers/factories';
import { makeAccount, makeHolding, makeToken } from '../../../test/helpers/factories-extra';
import { backendPid, latch, outcomeOf, waitUntilBlocked } from '../../../test/helpers/lock-wait';

const created = committedRows();
afterEach(created.drop);

const LONG_AGO = new Date('2026-08-01T00:00:00Z');

/** One account and one holding for each id, written in the order given, all of one token. */
async function holdingsInAccounts(ids: readonly string[]) {
  return await getDb().transaction(async (tx) => {
    const user = await makeUser(tx);
    const institution = await makeInstitution(tx);
    const token = await makeToken(tx, {
      symbol: `S${randomUUID().replace(/-/g, '')}`.toUpperCase(),
    });
    created.users.push(user.id);
    created.institutions.push(institution.id);
    created.tokens.push(token.id);
    const accountOf = new Map<string, string>();
    for (const id of ids) {
      const account = await makeAccount(tx, { userId: user.id, institutionId: institution.id });
      await makeHolding(tx, {
        id,
        userId: user.id,
        accountId: account.id,
        tokenId: token.id,
        balance: '500',
        source: 'statement-import',
        kind: 'feed',
        startsAt: LONG_AGO,
      });
      accountOf.set(id, account.id);
    }
    return { userId: user.id, token, accountOf };
  });
}

const isFree = async (id: string): Promise<boolean> =>
  (await getDb().execute(sql`SELECT 1 FROM holdings WHERE id = ${id}::uuid FOR UPDATE SKIP LOCKED`))
    .length === 1;

/** Runs `write` while another transaction has the holding `held`. */
async function whileAnotherHas(
  held: string,
  later: string,
  write: (tx: DatabaseTransaction) => Promise<unknown>
) {
  const taken = latch();
  const release = latch();
  let holderPid: number | undefined;
  let writerPid: number | undefined;
  const holder = getDb().transaction(async (tx) => {
    holderPid = await backendPid(tx);
    await tx.execute(sql`SELECT 1 FROM holdings WHERE id = ${held}::uuid FOR NO KEY UPDATE`);
    taken.open();
    await release.passed;
  });
  let writer: Promise<unknown> = Promise.resolve();
  let waited = false;
  let laterIsFree = false;
  try {
    await Promise.race([taken.passed, holder]);
    writer = getDb().transaction(async (tx) => {
      writerPid = await backendPid(tx);
      await write(tx);
    });
    waited = await waitUntilBlocked({ pid: () => writerPid, settled: writer }, holderPid!);
    laterIsFree = await isFree(later);
  } finally {
    release.open();
  }
  const outcomes = (await Promise.allSettled([holder, writer])).map(outcomeOf);
  return { waited, laterIsFree, outcomes };
}

const IN_ORDER = { waited: true, laterIsFree: true, outcomes: ['fulfilled', 'fulfilled'] };

describe('the order of locks across accounts', () => {
  test('a price refresh takes the holdings of a person in id order', async () => {
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    const { userId, token } = await holdingsInAccounts([high, low]);
    await getDb()
      .update(schema.users)
      .set({ baseCurrencyId: token.id })
      .where(eq(schema.users.id, userId));

    const seen = await whileAnotherHas(low, high, (tx) =>
      Container.get(HoldingCacheWriter).revalue(userId, [high, low], new Date(), tx)
    );

    expect(seen).toEqual(IN_ORDER);
  });

  test('and so it does when a change of currency leaves it only the quotes to clear', async () => {
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    const { userId, token } = await holdingsInAccounts([high, low]);
    await getDb()
      .update(schema.users)
      .set({ baseCurrencyId: token.id })
      .where(eq(schema.users.id, userId));
    const writer = Container.get(HoldingCacheWriter);
    await getDb().transaction((tx) => writer.revalue(userId, [high, low], new Date(), tx));
    const busy = latch();
    const done = latch();
    const currencyWriter = getDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
      busy.open();
      await done.passed;
    });

    let seen: unknown;
    try {
      await Promise.race([busy.passed, currencyWriter]);
      seen = await whileAnotherHas(low, high, (tx) =>
        writer.revalue(userId, [high, low], new Date(), tx)
      );
    } finally {
      done.open();
    }
    await currencyWriter;

    expect(seen).toEqual(IN_ORDER);
  });

  test('an import from a budget app takes the holdings of all its accounts before the first, not in the order of the file', async () => {
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    const { userId, token, accountOf } = await holdingsInAccounts([low, high]);
    const accounts = [high, low].map((id, i) => ({
      name: `Account ${i}`,
      target: { kind: 'existing' as const, accountId: accountOf.get(id)! },
    }));
    const row = (line: number) => ({
      date: new Date('2026-08-14T00:00:00Z'),
      amount: '-10',
      payee: 'Shop',
      memo: null,
      category: 'Everyday: Food',
      cleared: 'Cleared' as const,
      flag: null,
      transferAccount: null,
      line,
    });

    const seen = await whileAnotherHas(low, high, (tx) =>
      Container.get(BudgetAppImportService).importRegister(
        {
          userId,
          app: 'ynab',
          uploadRef: randomUUID(),
          fetchedAt: new Date('2026-10-09T12:00:00Z'),
          currency: token.symbol,
          accounts,
          skippedRows: [],
        },
        accounts.map(({ name }, i) => ({ name, rows: [row(i + 2)] })),
        tx
      )
    );

    expect(seen).toEqual(IN_ORDER);
  });
});
