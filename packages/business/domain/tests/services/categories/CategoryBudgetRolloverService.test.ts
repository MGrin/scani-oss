import { afterEach, expect, setSystemTime, test } from 'bun:test';
import * as schema from '@scani/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { CategoryBudgetError } from '../../../src/services/categories/CategoryBudgetService';
import { CategorySpendingService } from '../../../src/services/categories/CategorySpendingService';
import { seedRolloverChain, withRolloverFixture } from '../../../test/helpers/rollover';

const read = (userId: string, month: string) =>
  new CategorySpendingService().read(userId, { month, budgetContract: 'rollover-v1' });

test('receiving settings fold 100/80 into 120/140 and live 90 into 110/130 without refund replenishment', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.insert(schema.monthlyCategoryBudgets).values(
      ['01', '02', '03'].map((month) => ({
        userId: f.user.id,
        categoryId: f.food.id,
        tokenId: f.token.id,
        month: `2026-${month}-01`,
        limit: '100',
        rolloverEnabled: month !== '01',
      }))
    );
    const first = await f.row({ categoryId: f.child.id, quantity: '-80' });
    await f.row({
      categoryId: f.food.id,
      quantity: '-80',
      occurredAt: new Date('2026-02-15T00:00:00Z'),
    });
    await f.row({ categoryId: f.food.id, quantity: '40', kind: 'deposit', ledgerKind: 'inflow' });
    expect((await read(f.user.id, '2026-02')).budgetState).toMatchObject({
      status: 'ok',
      rows: [
        {
          limit: '100',
          carryIn: '20',
          available: '120',
          actual: '80',
          remaining: '40',
          chainStartMonth: '2026-01',
          chainMonthCount: 2,
        },
      ],
    });
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ carryIn: '40', available: '140', remaining: '140', chainMonthCount: 3 }],
    });
    await db
      .update(schema.holdingTransactions)
      .set({ quantity: '-90' })
      .where(eq(schema.holdingTransactions.id, first.id));
    expect((await read(f.user.id, '2026-02')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ available: '110' }],
    });
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ available: '130' }],
    });
    await expect(
      new CategorySpendingService().read(f.user.id, { month: '2026-03' })
    ).rejects.toBeInstanceOf(CategoryBudgetError);
  });
});

afterEach(() => setSystemTime());

test('zero receives carry, disabling resets earlier influence, absence breaks and overspend never carries debt', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.insert(schema.monthlyCategoryBudgets).values(
      ['01', '02', '03'].map((month) => ({
        userId: f.user.id,
        categoryId: f.food.id,
        tokenId: f.token.id,
        month: `2026-${month}-01`,
        limit: month === '03' ? '0' : '100',
        rolloverEnabled: true,
      }))
    );
    await f.row({ quantity: '-80', categoryId: f.food.id });
    await f.row({
      quantity: '-80',
      categoryId: f.food.id,
      occurredAt: new Date('2026-02-15T00:00:00Z'),
    });
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ limit: '0', carryIn: '40', available: '40' }],
    });
    await db
      .update(schema.monthlyCategoryBudgets)
      .set({ rolloverEnabled: false })
      .where(
        and(
          eq(schema.monthlyCategoryBudgets.userId, f.user.id),
          eq(schema.monthlyCategoryBudgets.month, '2026-02-01')
        )
      );
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ available: '20', chainStartMonth: '2026-02', chainMonthCount: 2 }],
    });
    await db
      .delete(schema.monthlyCategoryBudgets)
      .where(
        and(
          eq(schema.monthlyCategoryBudgets.userId, f.user.id),
          eq(schema.monthlyCategoryBudgets.month, '2026-02-01')
        )
      );
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ available: '0', chainStartMonth: '2026-03', chainMonthCount: 1 }],
    });
    await db.insert(schema.monthlyCategoryBudgets).values({
      userId: f.user.id,
      categoryId: f.food.id,
      tokenId: f.token.id,
      month: '2026-02-01',
      limit: '1',
      rolloverEnabled: true,
    });
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ carryIn: '0', remaining: '0' }],
    });
    expect((await read(f.user.id, '2026-04')).budgetState).toEqual({ status: 'ok', rows: [] });
  });
});

test('supports 121 predecessor months and the January 1900 floor without age truncation', async () => {
  await withRolloverFixture(async (f, db) => {
    await seedRolloverChain(f, [121]);
    expect((await read(f.user.id, '2026-03')).budgetState).toMatchObject({
      status: 'ok',
      rows: [
        { carryIn: '12100', available: '12200', chainStartMonth: '2016-02', chainMonthCount: 122 },
      ],
    });
    await db.insert(schema.monthlyCategoryBudgets).values({
      userId: f.user.id,
      categoryId: f.food.id,
      tokenId: f.token.id,
      month: '1900-01-01',
      limit: '0.000000000000000001',
      rolloverEnabled: true,
    });
    expect((await read(f.user.id, '1900-01')).budgetState).toMatchObject({
      status: 'ok',
      rows: [{ carryIn: '0', available: '0.000000000000000001', chainMonthCount: 1 }],
    });
    await expect(
      new CategorySpendingService().read(f.user.id, { month: '1900-01' })
    ).rejects.toBeInstanceOf(CategoryBudgetError);
  });
});

for (const corruption of ['invalid-quantity', 'overflow', 'foreign-category'] as const)
  test(`historical ${corruption} fails safely instead of silently omitting carry inputs`, async () => {
    await withRolloverFixture(async (f, db) => {
      await db.insert(schema.monthlyCategoryBudgets).values(
        ['01', '02'].map((month) => ({
          userId: f.user.id,
          categoryId: f.food.id,
          tokenId: f.token.id,
          month: `2026-${month}-01`,
          limit: '100',
          rolloverEnabled: month === '02',
        }))
      );
      const row = await f.row({
        quantity:
          corruption === 'invalid-quantity'
            ? 'invalid'
            : corruption === 'overflow'
              ? '-1e999999999'
              : '-5',
        categoryId: f.food.id,
      });
      if (corruption === 'foreign-category')
        await withRolloverFixture(async (other) => {
          await db.transaction(async (tx) => {
            await tx.execute(sql`set local session_replication_role=replica`);
            await tx
              .update(schema.holdingTransactions)
              .set({ categoryId: other.food.id })
              .where(eq(schema.holdingTransactions.id, row.id));
          });
          await expect(read(f.user.id, '2026-02')).rejects.toBeInstanceOf(CategoryBudgetError);
          await db
            .update(schema.holdingTransactions)
            .set({ categoryId: f.food.id })
            .where(eq(schema.holdingTransactions.id, row.id));
        });
      else await expect(read(f.user.id, '2026-02')).rejects.toBeInstanceOf(CategoryBudgetError);
    });
  });

test('owner and native UUID isolate chains even when symbols match', async () => {
  await withRolloverFixture(async (f, db) =>
    withRolloverFixture(async (other) => {
      await db
        .update(schema.tokens)
        .set({ symbol: f.token.symbol, marketSegment: 'rollover-other' })
        .where(eq(schema.tokens.id, other.token.id));
      await db.insert(schema.monthlyCategoryBudgets).values([
        {
          userId: f.user.id,
          categoryId: f.food.id,
          tokenId: f.token.id,
          month: '2026-01-01',
          limit: '100',
          rolloverEnabled: false,
        },
        {
          userId: f.user.id,
          categoryId: f.food.id,
          tokenId: f.token.id,
          month: '2026-02-01',
          limit: '100',
          rolloverEnabled: true,
        },
        {
          userId: f.user.id,
          categoryId: f.food.id,
          tokenId: other.token.id,
          month: '2026-02-01',
          limit: '7',
          rolloverEnabled: true,
        },
        {
          userId: other.user.id,
          categoryId: other.food.id,
          tokenId: other.token.id,
          month: '2026-01-01',
          limit: '999',
          rolloverEnabled: false,
        },
        {
          userId: other.user.id,
          categoryId: other.food.id,
          tokenId: other.token.id,
          month: '2026-02-01',
          limit: '999',
          rolloverEnabled: true,
        },
      ]);
      await f.row({ quantity: '-80', categoryId: f.child.id });
      await other.row({ quantity: '-1', categoryId: other.food.id });
      const state = (await read(f.user.id, '2026-02')).budgetState;
      expect(state?.status).toBe('ok');
      if (state?.status !== 'ok') throw new Error('Expected complete report');
      expect(state.rows).toHaveLength(2);
      expect(state.rows.find((row) => row.tokenId === f.token.id)).toMatchObject({
        carryIn: '20',
        available: '120',
      });
      expect(state.rows.find((row) => row.tokenId === other.token.id)).toMatchObject({
        carryIn: '0',
        available: '7',
      });
      await db
        .delete(schema.monthlyCategoryBudgets)
        .where(
          and(
            eq(schema.monthlyCategoryBudgets.userId, f.user.id),
            eq(schema.monthlyCategoryBudgets.tokenId, other.token.id)
          )
        );
    })
  );
});
