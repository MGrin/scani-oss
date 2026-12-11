import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { CategoryBudgetError } from '../../../src/services/categories/CategoryBudgetService';
import {
  CategorySpendingDataError,
  CategorySpendingNotFoundError,
  CategorySpendingService,
} from '../../../src/services/categories/CategorySpendingService';
import { spendingFixture } from '../../../test/helpers/category-spending';
import { makeAccount, makeHolding, makeToken } from '../../../test/helpers/factories-extra';

const fixtures: Awaited<ReturnType<typeof spendingFixture>>[] = [];
const extraTokens: string[] = [];
afterEach(async () => {
  setSystemTime();
  if (fixtures.length === 0) return;
  const db = getDb();
  await db.delete(schema.users).where(
    inArray(
      schema.users.id,
      fixtures.map((f) => f.user.id)
    )
  );
  await db
    .delete(schema.tokens)
    .where(inArray(schema.tokens.id, [...fixtures.map((f) => f.token.id), ...extraTokens]));
  await db.delete(schema.institutions).where(
    inArray(
      schema.institutions.id,
      fixtures.map((f) => f.account.institutionId)
    )
  );
  fixtures.length = 0;
  extraTokens.length = 0;
});
const service = () => new CategorySpendingService();
const input = { month: '2026-03', compareMonth: '2026-02' };
async function fixture() {
  const fixture = await spendingFixture(getDb());
  fixtures.push(fixture);
  return fixture;
}

test('March primary remains uncapped across February and January with exact inclusive and exclusive edges', async () => {
  const f = await fixture();
  setSystemTime(new Date('2026-03-31T12:00:00Z'));
  await f.row({
    quantity: '-12.000000000000000001',
    occurredAt: new Date('2026-03-30T00:00:00Z'),
    categoryId: f.child.id,
  });
  await f.row({ quantity: '-5', occurredAt: new Date('2026-03-31T12:00:00Z') });
  await f.row({ quantity: '-99', occurredAt: new Date('2026-03-31T12:00:00.001Z') });
  await f.row({
    quantity: '-10',
    occurredAt: new Date('2026-02-28T23:59:59.999Z'),
    categoryId: f.food.id,
  });
  await f.row({ quantity: '-8', occurredAt: new Date('2026-01-31T12:00:00Z') });
  await f.row({ quantity: '-99', occurredAt: new Date('2026-01-31T12:00:00.001Z') });
  const feb = await service().readComparison(f.user.id, input);
  const jan = await service().readComparison(f.user.id, { ...input, compareMonth: '2026-01' });
  expect(feb.primaryWindow).toEqual(jan.primaryWindow);
  expect(feb.primaryWindow).toMatchObject({
    effectiveTo: '2026-03-31T12:00:00.000Z',
    effectiveToInclusive: true,
    durationMs: 30.5 * 86400000,
  });
  expect(feb.comparisonWindow).toMatchObject({
    effectiveTo: '2026-03-01T00:00:00.000Z',
    effectiveToInclusive: false,
    durationMs: 28 * 86400000,
  });
  expect(jan.comparisonWindow).toMatchObject({
    effectiveTo: '2026-01-31T12:00:00.000Z',
    effectiveToInclusive: true,
    durationMs: 30.5 * 86400000,
  });
  expect(feb).toMatchObject({
    comparisonCapped: true,
    unequalDurations: true,
    windowMode: 'month-to-date',
  });
  expect(jan).toMatchObject({ comparisonCapped: false, unequalDurations: false });
  expect(feb.currencies[0]).toMatchObject({
    primaryTotal: '17.000000000000000001',
    comparisonTotal: '10',
    delta: '7.000000000000000001',
    primaryCount: 2,
    comparisonCount: 1,
  });
  expect(jan.currencies[0]).toMatchObject({
    primaryTotal: '17.000000000000000001',
    comparisonTotal: '8',
  });
  expect(feb.currencies[0]?.categories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        categoryId: f.food.id,
        primaryTotal: '12.000000000000000001',
        comparisonTotal: '10',
        delta: '2.000000000000000001',
        primaryUnreviewedCount: 1,
      }),
      expect.objectContaining({
        categoryId: null,
        primaryTotal: '5',
        comparisonTotal: '0',
        delta: '5',
      }),
    ])
  );
  expect(jan.currencies[0]?.categories.find((c) => c.categoryId === null)?.delta).toBe('-3');
});

test('completed leap windows and zero-duration inclusive starts preserve native UUID identities', async () => {
  const f = await fixture();
  await f.row({ quantity: '-0.000000000000000001', occurredAt: new Date('2024-03-01T00:00:00Z') });
  await f.row({ quantity: '-2', occurredAt: new Date('2024-02-01T00:00:00Z') });
  await f.row({
    quantity: '-123456789012345678901234567890.004',
    occurredAt: new Date('2024-02-29T23:59:59.999Z'),
  });
  setSystemTime(new Date('2024-03-01T00:00:00Z'));
  const start = await service().readComparison(f.user.id, {
    month: '2024-03',
    compareMonth: '2024-02',
  });
  expect(start.primaryWindow.durationMs).toBe(0);
  expect(start.currencies[0]?.primaryTotal).toBe('0.000000000000000001');
  expect(start.currencies[0]?.comparisonTotal).toBe('2');
  expect(start.comparisonWindow.durationMs).toBe(0);
  expect(start.comparisonWindow.effectiveToInclusive).toBe(true);
  setSystemTime(new Date('2024-04-01T00:00:00Z'));
  const full = await service().readComparison(f.user.id, {
    month: '2024-03',
    compareMonth: '2024-02',
  });
  expect(full.windowMode).toBe('full-months');
  expect(full.primaryWindow.durationMs).toBe(31 * 86400000);
  expect(full.comparisonWindow.durationMs).toBe(29 * 86400000);
  expect(full.currencies[0]?.delta).toBe('-123456789012345678901234567892.003999999999999999');
  const twin = await makeToken(getDb(), {
    symbol: f.token.symbol,
    typeId: f.token.typeId,
    marketSegment: crypto.randomUUID(),
  });
  extraTokens.push(twin.id);
  await f.row({ tokenId: twin.id, quantity: '-99' });
  const other = await fixture();
  await expect(
    service().readComparison(f.user.id, {
      month: '2024-03',
      compareMonth: '2024-02',
      accountId: other.account.id,
    })
  ).rejects.toBeInstanceOf(CategorySpendingNotFoundError);
});

test('comparison cap includes exact month-end equality and preserves adjacent financial cutoffs', async () => {
  const f = await fixture();
  for (const [occurredAt, quantity] of [
    ['2026-03-01T00:00:00.000Z', '-1'],
    ['2026-03-28T23:59:59.999Z', '-2'],
    ['2026-03-29T00:00:00.000Z', '-4'],
    ['2026-03-29T00:00:00.001Z', '-8'],
    ['2026-03-29T00:00:00.002Z', '-16'],
    ['2026-02-01T00:00:00.000Z', '-10'],
    ['2026-02-28T23:59:59.999Z', '-20'],
  ] as const)
    await f.row({ occurredAt: new Date(occurredAt), quantity });
  for (const [at, capped, unequal, total, count, duration] of [
    ['2026-03-28T23:59:59.999Z', false, false, '3', 2, 2419199999],
    ['2026-03-29T00:00:00.000Z', true, false, '7', 3, 2419200000],
    ['2026-03-29T00:00:00.001Z', true, true, '15', 4, 2419200001],
  ] as const) {
    setSystemTime(new Date(at));
    const pair = await service().readComparison(f.user.id, input);
    expect(pair).toMatchObject({
      comparisonCapped: capped,
      unequalDurations: unequal,
      windowMode: 'month-to-date',
    });
    expect(pair.primaryWindow).toMatchObject({
      effectiveTo: at,
      effectiveToInclusive: true,
      durationMs: duration,
    });
    expect(pair.comparisonWindow).toMatchObject({
      effectiveTo: capped ? '2026-03-01T00:00:00.000Z' : '2026-02-28T23:59:59.999Z',
      effectiveToInclusive: !capped,
      durationMs: Math.min(duration, 2419200000),
    });
    expect(pair.currencies[0]).toMatchObject({
      primaryTotal: total,
      primaryCount: count,
      comparisonTotal: '30',
      comparisonCount: 2,
    });
  }
  const completed = await service().readComparison(f.user.id, {
    month: '2026-02',
    compareMonth: '2026-01',
  });
  expect(completed).toMatchObject({
    comparisonCapped: false,
    windowMode: 'full-months',
    unequalDurations: true,
  });
  expect(completed.comparisonWindow).toMatchObject({
    effectiveTo: '2026-02-01T00:00:00.000Z',
    effectiveToInclusive: false,
  });
});

test('paired SQL bypasses malformed budget data before execution and refuses a failed side', async () => {
  const f = await fixture();
  await f.row({ quantity: '-2' });
  const crypto = await makeToken(getDb(), { typeId: f.token.typeId });
  extraTokens.push(crypto.id);
  await getDb().insert(schema.monthlyCategoryBudgets).values({
    userId: f.user.id,
    categoryId: f.food.id,
    tokenId: crypto.id,
    month: '2026-01-01',
    limit: '5',
  });
  const [cryptoType] = await getDb()
    .select()
    .from(schema.tokenTypes)
    .where(eq(schema.tokenTypes.code, 'crypto'));
  await getDb()
    .update(schema.tokens)
    .set({ typeId: cryptoType!.id })
    .where(eq(schema.tokens.id, crypto.id));
  await expect(service().read(f.user.id, { month: '2026-01' })).rejects.toBeInstanceOf(
    CategoryBudgetError
  );
  const db = getDb();
  const original = db.transaction.bind(db);
  const queries: string[] = [];
  const transaction = spyOn(db, 'transaction').mockImplementation((work, config) =>
    original(async (tx) => {
      const execute = tx.execute.bind(tx);
      spyOn(tx, 'execute').mockImplementation((query) => {
        queries.push(
          new PgDialect().sqlToQuery(typeof query === 'string' ? sql.raw(query) : query.getSQL())
            .sql
        );
        return execute(query);
      });
      return work(tx);
    }, config)
  );
  try {
    const pair = await service().readComparison(f.user.id, {
      month: '2026-02',
      compareMonth: '2026-01',
    });
    expect(pair.currencies[0]).toMatchObject({
      primaryTotal: '0',
      comparisonTotal: '2',
      delta: '-2',
    });
    expect(queries).toHaveLength(3);
    expect(queries.join('\n')).not.toContain('monthly_category_budgets');
    expect(queries[2]).not.toMatch(/\b(holding_transactions|accounts|transaction_categories)\b/);
    await f.row({ quantity: 'NaN' });
    await expect(
      service().readComparison(f.user.id, { month: '2026-02', compareMonth: '2026-01' })
    ).rejects.toBeInstanceOf(CategorySpendingDataError);
  } finally {
    transaction.mockRestore();
  }
});

test('both windows reuse monthly eligibility and distinguish same-symbol currencies, duplicate child names and missing buckets', async () => {
  const db = getDb();
  const f = await fixture();
  const twin = await makeToken(db, {
    typeId: f.token.typeId,
    symbol: f.token.symbol,
    name: f.token.name,
    marketSegment: crypto.randomUUID(),
  });
  extraTokens.push(twin.id);
  const holding = await makeHolding(db, {
    userId: f.user.id,
    tokenId: twin.id,
    accountId: f.account.id,
  });
  const [root] = await db
    .insert(schema.transactionCategories)
    .values({ userId: f.user.id, name: 'Other' })
    .returning();
  const [duplicateChild] = await db
    .insert(schema.transactionCategories)
    .values({ userId: f.user.id, name: f.child.name, parentId: root!.id })
    .returning();
  for (const month of ['2026-01', '2026-02']) {
    const occurredAt = new Date(`${month}-15T00:00:00Z`);
    await f.row({ occurredAt, quantity: '-4', categoryId: f.child.id });
    await f.row({ occurredAt, quantity: '-2', kind: 'fee', ledgerKind: 'fee' });
    await f.row({ occurredAt, quantity: '-3', categoryId: duplicateChild!.id });
    await f.row({ occurredAt, quantity: '50', kind: 'deposit', ledgerKind: 'inflow' });
    for (const excluded of [
      { quantity: '-99', transferGroupId: crypto.randomUUID() },
      { quantity: '-99', swapGroupId: crypto.randomUUID() },
      { quantity: '-99', kind: 'fee', ledgerKind: 'fee', sourceMetadata: { settles: null } },
      { quantity: '-99', transferReview: 'internal' },
      { quantity: '-99', transferReview: 'split' },
      { quantity: '-99', ledgerKind: null },
      { quantity: 'not-an-amount', kind: 'buy', ledgerKind: 'trade_leg' },
      { quantity: '-99', tokenId: twin.id },
    ] as const)
      await f.row({ ...excluded, occurredAt });
  }
  await f.row({
    occurredAt: new Date('2026-01-15T00:00:00Z'),
    quantity: '-0.000000000000000001',
    holdingId: holding.id,
    tokenId: twin.id,
  });
  const pair = await service().readComparison(f.user.id, {
    month: '2026-02',
    compareMonth: '2026-01',
  });
  expect(pair.currencies).toHaveLength(2);
  expect(pair.currencies.find((c) => c.tokenId === twin.id)).toMatchObject({
    primaryTotal: '0',
    comparisonTotal: '0.000000000000000001',
    delta: '-0.000000000000000001',
  });
  const native = pair.currencies.find((c) => c.tokenId === f.token.id)!;
  expect(native).toMatchObject({
    primaryTotal: '9',
    comparisonTotal: '9',
    delta: '0',
    primaryCount: 3,
    comparisonCount: 3,
    primaryUnreviewedCount: 2,
    comparisonUnreviewedCount: 2,
  });
  expect(native.categories).toHaveLength(3);
  expect(
    new Set(native.categories.filter((c) => c.categoryId !== null).map((c) => c.categoryId))
  ).toEqual(new Set([f.food.id, root!.id]));
  expect(pair.primaryExclusions).toEqual({ splitCount: 1, unclassifiedCount: 1 });
  expect(pair.comparisonExclusions).toEqual(pair.primaryExclusions);
  await db
    .update(schema.holdings)
    .set({ isHidden: true, hiddenBy: 'user' })
    .where(eq(schema.holdings.id, f.holding.id));
  const hidden = await service().readComparison(f.user.id, {
    month: '2026-02',
    compareMonth: '2026-01',
  });
  expect(hidden.currencies.map((c) => c.tokenId)).toEqual([twin.id]);
  await db
    .update(schema.holdings)
    .set({ hiddenBy: 'auto', isActive: false })
    .where(eq(schema.holdings.id, f.holding.id));
  expect(
    (await service().readComparison(f.user.id, { month: '2026-02', compareMonth: '2026-01' }))
      .currencies
  ).toEqual(pair.currencies);
  await db
    .update(schema.accounts)
    .set({ isHidden: true })
    .where(eq(schema.accounts.id, f.account.id));
  await expect(
    service().readComparison(f.user.id, {
      month: '2026-02',
      compareMonth: '2026-01',
      accountId: f.account.id,
    })
  ).rejects.toBeInstanceOf(CategorySpendingNotFoundError);
});

for (const negative of [false, true])
  test(`committed two-session snapshot ${negative ? 'READ COMMITTED scoring control observes mixed 10/16' : 'keeps 10/8 then sees 20/16'}`, async () => {
    const db = getDb();
    const f = await fixture();
    const visibleAccount = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const primary = await f.row({
      quantity: '-10',
      categoryId: f.child.id,
      occurredAt: new Date('2026-03-10T00:00:00Z'),
    });
    const comparison = await f.row({
      quantity: '-8',
      categoryId: f.child.id,
      occurredAt: new Date('2026-02-10T00:00:00Z'),
    });
    const [newRoot] = await db
      .insert(schema.transactionCategories)
      .values({ userId: f.user.id, name: 'After' })
      .returning();
    const original = db.transaction.bind(db);
    let observed = false;
    let statements = 0;
    let readerPid = 0;
    let writerPid = 0;
    let isolation = '';
    const transaction = spyOn(db, 'transaction').mockImplementation((work, config) =>
      original(
        async (tx) => {
          expect(config?.accessMode).toBe('read only');
          const execute = tx.execute.bind(tx);
          const [session] = await execute(
            sql`select pg_backend_pid() pid, current_setting('transaction_isolation') isolation, current_setting('transaction_read_only') read_only`
          );
          readerPid = Number(session!.pid);
          isolation = String(session!.isolation);
          expect(session!.read_only).toBe('on');
          // Drizzle's lazy query is Promise-like; the test barrier must await a committed writer.
          spyOn(tx, 'execute').mockImplementation((async (
            query: Parameters<typeof tx.execute>[0]
          ) => {
            statements++;
            if (statements === 2) {
              observed = true;
              await original(async (writer) => {
                const [session] = await writer.execute(
                  sql`select pg_backend_pid() pid, current_setting('transaction_read_only') read_only`
                );
                writerPid = Number(session!.pid);
                expect(writerPid).not.toBe(readerPid);
                expect(session!.read_only).toBe('off');
                await writer
                  .update(schema.holdingTransactions)
                  .set({ quantity: '-20' })
                  .where(eq(schema.holdingTransactions.id, primary.id));
                await writer
                  .update(schema.holdingTransactions)
                  .set({ quantity: '-16' })
                  .where(eq(schema.holdingTransactions.id, comparison.id));
                await writer
                  .update(schema.transactionCategories)
                  .set({ parentId: newRoot!.id })
                  .where(eq(schema.transactionCategories.id, f.child.id));
                await writer
                  .update(schema.transactionCategories)
                  .set({ name: 'Renamed' })
                  .where(eq(schema.transactionCategories.id, f.food.id));
                await writer
                  .update(schema.accounts)
                  .set({ isActive: false })
                  .where(eq(schema.accounts.id, f.account.id));
                await writer
                  .update(schema.accounts)
                  .set({ isHidden: true })
                  .where(eq(schema.accounts.id, visibleAccount.id));
              });
              setSystemTime(new Date('2026-05-01T00:00:00Z'));
            }
            return execute(query);
          }) as unknown as typeof tx.execute);
          return work(tx);
        },
        negative ? { ...config, isolationLevel: 'read committed' } : config
      )
    );
    setSystemTime(new Date('2026-03-31T12:00:00Z'));
    try {
      const held = await service().readComparison(f.user.id, input);
      console.info(
        'paired-snapshot-control',
        JSON.stringify({
          negative,
          readerPid,
          writerPid,
          isolation,
          barrierBeforeSecondRead: observed,
          primary: held.currencies[0]?.primaryTotal,
          comparison: held.currencies[0]?.comparisonTotal,
          delta: held.currencies[0]?.delta,
        })
      );
      expect(observed).toBe(true);
      expect(held.generatedAt).toBe('2026-03-31T12:00:00.000Z');
      expect(held.currencies[0]).toMatchObject({
        primaryTotal: '10',
        comparisonTotal: negative ? '16' : '8',
        delta: negative ? '-6' : '2',
      });
      expect(held.accounts.find((a) => a.id === f.account.id)?.isActive).toBe(true);
      expect(held.accounts.some((a) => a.id === visibleAccount.id)).toBe(true);
      expect(isolation).toBe(negative ? 'read committed' : 'repeatable read');
    } finally {
      transaction.mockRestore();
    }
    const fresh = await service().readComparison(f.user.id, input);
    expect(fresh.currencies[0]).toMatchObject({
      primaryTotal: '20',
      comparisonTotal: '16',
      delta: '4',
    });
    expect(fresh.currencies[0]?.categories[0]).toMatchObject({
      categoryId: newRoot!.id,
      name: 'After',
    });
    expect(fresh.accounts.find((a) => a.id === f.account.id)?.isActive).toBe(false);
    expect(fresh.accounts.some((a) => a.id === visibleAccount.id)).toBe(false);
  });
