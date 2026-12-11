import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { CategoryBudgetError } from '../../../src/services/categories/CategoryBudgetService';
import { CategorySpendingService } from '../../../src/services/categories/CategorySpendingService';
import { makeAccount } from '../../../test/helpers/factories-extra';
import { withRolloverFixture } from '../../../test/helpers/rollover';

test('supplied READ COMMITTED refuses before financial reads', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.transaction(
      async (tx) => {
        await expect(
          new CategorySpendingService().read(f.user.id, { month: '2026-01' }, tx)
        ).rejects.toBeInstanceOf(CategoryBudgetError);
      },
      { accessMode: 'read only', isolationLevel: 'read committed' }
    );
  });
});

test('supplied writable repeatable-read refuses before financial reads', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.transaction(
      async (tx) => {
        await expect(
          new CategorySpendingService().read(f.user.id, { month: '2026-01' }, tx)
        ).rejects.toBeInstanceOf(CategoryBudgetError);
      },
      { isolationLevel: 'repeatable read' }
    );
  });
});

afterEach(() => setSystemTime());

test('wire parsing across UTC month entry uses one transaction-captured T for eligibility and cutoff', async () => {
  await withRolloverFixture(async (f, db) => {
    await f.row({ quantity: '-7', occurredAt: new Date('2026-04-01T00:00:00Z') });
    await f.row({ quantity: '-99', occurredAt: new Date('2026-04-01T00:00:00.001Z') });
    const original = db.transaction.bind(db);
    const transaction = spyOn(db, 'transaction').mockImplementation((work, config) => {
      setSystemTime(new Date('2026-04-01T00:00:00Z'));
      return original(async (tx) => {
        const execute = tx.execute.bind(tx);
        spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof tx.execute>[0]
        ) => {
          if (
            new PgDialect()
              .sqlToQuery(typeof query === 'string' ? sql.raw(query) : query.getSQL())
              .sql.includes('with owned_accounts')
          )
            setSystemTime(new Date('2026-05-01T00:00:00Z'));
          return execute(query);
        }) as unknown as typeof tx.execute);
        return work(tx);
      }, config);
    });
    setSystemTime(new Date('2026-03-31T23:59:59.999Z'));
    try {
      const report = await new CategorySpendingService().read(f.user.id, {
        month: '2026-04',
        budgetContract: 'rollover-v1',
      });
      expect(report.generatedAt).toBe('2026-04-01T00:00:00.000Z');
      expect(report.effectiveTo).toBe(report.generatedAt);
      expect(report.currencies[0]?.total).toBe('7');
    } finally {
      transaction.mockRestore();
    }
  });
});

test('production overview keeps bases mode ledger attribution identity and visibility in one committed two-session snapshot', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.insert(schema.monthlyCategoryBudgets).values(
      ['02', '03'].map((month) => ({
        userId: f.user.id,
        categoryId: f.food.id,
        tokenId: f.token.id,
        month: `2026-${month}-01`,
        limit: '100',
        rolloverEnabled: month === '03',
      }))
    );
    const prior = await f.row({
      quantity: '-80',
      categoryId: f.food.id,
      occurredAt: new Date('2026-02-15T00:00:00Z'),
    });
    const current = await f.row({
      quantity: '-10',
      categoryId: f.child.id,
      occurredAt: new Date('2026-03-15T00:00:00Z'),
    });
    const visible = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const [nextRoot] = await db
      .insert(schema.transactionCategories)
      .values({ userId: f.user.id, name: 'New root' })
      .returning();
    const original = db.transaction.bind(db);
    let readerPid = 0,
      writerPid = 0,
      barrier = false;
    const transaction = spyOn(db, 'transaction').mockImplementation((work, config) =>
      original(async (tx) => {
        const execute = tx.execute.bind(tx);
        const [session] = await execute(
          sql`select pg_backend_pid() pid,current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') read_only`
        );
        readerPid = Number(session!.pid);
        expect(session).toMatchObject({ isolation: 'repeatable read', read_only: 'on' });
        spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof tx.execute>[0]
        ) => {
          const text = new PgDialect().sqlToQuery(
            typeof query === 'string' ? sql.raw(query) : query.getSQL()
          ).sql;
          if (text.includes('from monthly_category_budgets b') && !barrier) {
            barrier = true;
            await original(async (writer) => {
              const [session] = await writer.execute(sql`select pg_backend_pid() pid`);
              writerPid = Number(session!.pid);
              expect(writerPid).not.toBe(readerPid);
              await writer
                .update(schema.monthlyCategoryBudgets)
                .set({ limit: '200', rolloverEnabled: false })
                .where(eq(schema.monthlyCategoryBudgets.userId, f.user.id));
              await writer
                .update(schema.holdingTransactions)
                .set({ quantity: '-90' })
                .where(eq(schema.holdingTransactions.id, prior.id));
              await writer
                .update(schema.holdingTransactions)
                .set({ quantity: '-20' })
                .where(eq(schema.holdingTransactions.id, current.id));
              await writer
                .update(schema.transactionCategories)
                .set({ parentId: nextRoot!.id })
                .where(eq(schema.transactionCategories.id, f.child.id));
              await writer
                .update(schema.transactionCategories)
                .set({ name: 'Renamed' })
                .where(eq(schema.transactionCategories.id, f.food.id));
              await writer
                .update(schema.accounts)
                .set({ isHidden: true })
                .where(eq(schema.accounts.id, visible.id));
            });
          }
          return execute(query);
        }) as unknown as typeof tx.execute);
        return work(tx);
      }, config)
    );
    try {
      const report = await new CategorySpendingService().read(f.user.id, {
        month: '2026-03',
        budgetContract: 'rollover-v1',
      });
      expect(barrier).toBe(true);
      expect(report.budgetState).toMatchObject({
        status: 'ok',
        rows: [
          {
            categoryName: 'Food',
            rolloverEnabled: true,
            limit: '100',
            carryIn: '20',
            available: '120',
            actual: '10',
            remaining: '110',
          },
        ],
      });
      expect(report.accounts.some((a) => a.id === visible.id)).toBe(true);
      console.info(
        'rollover-snapshot-evidence',
        JSON.stringify({
          readerPid,
          writerPid,
          isolation: 'repeatable read',
          readOnly: true,
          barrier,
          remaining: '110',
        })
      );
    } finally {
      transaction.mockRestore();
    }
    const fresh = await new CategorySpendingService().read(f.user.id, {
      month: '2026-03',
      budgetContract: 'rollover-v1',
    });
    expect(fresh.budgetState).toMatchObject({
      status: 'ok',
      rows: [
        {
          categoryName: 'Renamed',
          rolloverEnabled: false,
          limit: '200',
          carryIn: '0',
          actual: '0',
          remaining: '200',
        },
      ],
    });
    expect(fresh.currencies[0]?.categories[0]?.categoryId).toBe(nextRoot!.id);
    expect(fresh.accounts.some((a) => a.id === visible.id)).toBe(false);
  });
});

test('real statement timeout aborts the snapshot and returns no editable partial report', async () => {
  await withRolloverFixture(async (f, db) => {
    const original = db.transaction.bind(db);
    let attempted = false;
    const transaction = spyOn(db, 'transaction').mockImplementation((work, config) =>
      original(async (tx) => {
        const execute = tx.execute.bind(tx);
        spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof tx.execute>[0]
        ) => {
          if (
            new PgDialect()
              .sqlToQuery(typeof query === 'string' ? sql.raw(query) : query.getSQL())
              .sql.includes('from monthly_category_budgets b')
          ) {
            attempted = true;
            await execute(sql`select pg_sleep(5.1)`);
          }
          return execute(query);
        }) as unknown as typeof tx.execute);
        return work(tx);
      }, config)
    );
    try {
      await expect(
        new CategorySpendingService().read(f.user.id, {
          month: '2026-03',
          budgetContract: 'rollover-v1',
        })
      ).rejects.toMatchObject({ cause: { code: '57014' } });
      expect(attempted).toBe(true);
    } finally {
      transaction.mockRestore();
    }
    expect(
      (
        await new CategorySpendingService().read(f.user.id, {
          month: '2026-03',
          budgetContract: 'rollover-v1',
        })
      ).budgetState
    ).toEqual({ status: 'ok', rows: [] });
  });
});

test('duplicate target results deduplicate before metadata admission and actual aggregation', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.insert(schema.monthlyCategoryBudgets).values({
      userId: f.user.id,
      categoryId: f.food.id,
      tokenId: f.token.id,
      month: '2026-03-01',
      limit: '100',
      rolloverEnabled: true,
    });
    const original = db.transaction.bind(db);
    let probes = 0,
      duplicates = 0;
    const transaction = spyOn(db, 'transaction').mockImplementation((work, config) =>
      original(async (tx) => {
        const execute = tx.execute.bind(tx);
        spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof tx.execute>[0]
        ) => {
          const text = new PgDialect().sqlToQuery(
            typeof query === 'string' ? sql.raw(query) : query.getSQL()
          ).sql;
          const result = await execute(query);
          if (text.includes('select b.category_id')) {
            duplicates++;
            return [...result, result[0]];
          }
          if (text.includes('with recursive rollover_cursor'))
            probes = (result[0] as { metadata: { probe: boolean }[] }).metadata.filter(
              (row) => row.probe
            ).length;
          return result;
        }) as unknown as typeof tx.execute);
        return work(tx);
      }, config)
    );
    try {
      const report = await new CategorySpendingService().read(f.user.id, {
        month: '2026-03',
        budgetContract: 'rollover-v1',
      });
      expect(duplicates).toBe(1);
      expect(probes).toBe(1);
      expect(report.budgetState).toMatchObject({
        status: 'ok',
        rows: [{ carryIn: '0', available: '100' }],
      });
    } finally {
      transaction.mockRestore();
    }
  });
});
