import { expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { CategorySpendingService } from '../../../src/services/categories/CategorySpendingService';
import { seedRolloverChain, withRolloverFixture } from '../../../test/helpers/rollover';
import {
  metadataWork,
  observeRollover,
  relationLoops,
} from '../../../test/helpers/rollover-queries';

for (const work of [9999, 10000, 10001])
  for (const dense of [false, true])
    test(`${work === 10001 ? 'work limit refuses before predecessor probe 10001' : `admits ${work} predecessor keys`} with ${dense ? 'dense' : 'sparse'} gross history`, async () => {
      await withRolloverFixture(async (f, db) => {
        const lengths = Array.from({ length: 10 }, (_, i) => (i === 9 ? work - 9000 : 1000));
        const roots = await seedRolloverChain(f, lengths);
        if (dense)
          await db.execute(sql`
        insert into holding_transactions(user_id,holding_id,token_id,category_id,occurred_at,quantity,kind,ledger_kind,source,external_id)
        select b.user_id,${f.holding.id}::uuid,b.token_id,b.category_id,b.month::timestamptz+interval '1 day','-1','withdraw','outflow','synthetic',gen_random_uuid()::text
        from monthly_category_budgets b where b.user_id=${f.user.id}
      `);
        const { report, queries } = await observeRollover(() =>
          new CategorySpendingService().read(f.user.id, {
            month: '2026-03',
            budgetContract: 'rollover-v1',
          })
        );
        const cursors = queries.filter((q) => q.text.includes('with recursive rollover_cursor'));
        expect(cursors).toHaveLength(1);
        const cursor = cursors[0]!;
        const metadata = (
          cursor.result[0] as {
            metadata: {
              target: number;
              month: string;
              found: boolean;
              probe: boolean;
              overflow: boolean;
            }[];
          }
        ).metadata;
        const admitted = metadata.filter((row) => row.probe && !row.overflow);
        const keys = new Set(
          admitted.map((row) => `${roots[row.target]!.id}/${f.token.id}/${row.month}`)
        );
        expect(keys.size).toBe(Math.min(work, 10000));
        expect(admitted.length).toBe(keys.size);
        const actual = metadataWork(cursor.plan!);
        expect(actual.lookups).toBe(Math.min(work, 10000));
        expect(actual.rows).toBe(Math.min(work, 10000));
        const aggregate = queries.filter((q) => q.text.includes('historical_actuals as'));
        expect(aggregate).toHaveLength(work > 10000 ? 0 : 1);
        expect(report.budgets).toBeNull();
        expect(report.budgetState?.status).toBe(work > 10000 ? 'work-limit' : 'ok');
        if (work > 10000) {
          expect(metadata.filter((row) => row.overflow)).toHaveLength(1);
          expect(report.budgetState).toMatchObject({ workLimit: 10000, bases: expect.any(Array) });
        }
        for (const query of queries) expect(query.duration).toBeLessThan(5000);
        console.info(
          'rollover-work-evidence',
          JSON.stringify({
            fixture: dense ? 'dense' : 'sparse',
            plannedUniqueKeys: work,
            admittedKeys: keys.size,
            missingKeys: 0,
            duplicateKeys: admitted.length - keys.size,
            metadataQueries: cursors.length,
            metadataRowsExamined: actual.rows,
            metadataIndexLoops: actual.lookups,
            historicalAggregateQueries: aggregate.length,
            historicalPairs: work > 10000 ? 0 : keys.size,
            overflowSentinelLookups: actual.lookups - keys.size,
            statementTimeoutMs: 5000,
            outcome: report.budgetState?.status,
            queryDurations: queries.map((q) => q.duration),
            plan: cursor.plan,
          })
        );
      });
    });

test('missing probes consume work once and final-LIMIT broad scan fails the same actual-work assertion', async () => {
  await withRolloverFixture(async (f, db) => {
    await seedRolloverChain(f, [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1001]);
    const explained =
      await db.execute(sql`explain(analyze,buffers,timing off,summary off,format json)
      with all_history as materialized(select * from monthly_category_budgets where user_id=${f.user.id})
      select * from all_history order by month,category_id limit 10000`);
    const broad = metadataWork(
      (
        explained[0]!['QUERY PLAN'] as Parameters<typeof metadataWork>[0] extends infer P
          ? { Plan: P }[]
          : never
      )[0]!.Plan
    );
    expect(broad.rows).toBeGreaterThan(10000);
    expect(() => expect(broad.rows).toBeLessThanOrEqual(10000)).toThrow();
    await db.execute(
      sql`delete from monthly_category_budgets where user_id=${f.user.id} and month<'2026-03-01'`
    );
    const { report, queries } = await observeRollover(() =>
      new CategorySpendingService().read(f.user.id, {
        month: '2026-03',
        budgetContract: 'rollover-v1',
      })
    );
    const cursor = queries.find((q) => q.plan)!;
    expect(metadataWork(cursor.plan!).lookups).toBe(10);
    expect(metadataWork(cursor.plan!).rows).toBe(0);
    expect(report.budgetState).toMatchObject({
      status: 'ok',
      rows: expect.arrayContaining([expect.objectContaining({ carryIn: '0', available: '100' })]),
    });
    console.info(
      'rollover-final-limit-scoring-control',
      JSON.stringify({ broadRowsExamined: broad.rows, missingProbes: 10, boundedPlan: cursor.plan })
    );
  });
});

test('comparison account and detail reads execute zero budget SQL despite an overflowing budget chain', async () => {
  await withRolloverFixture(async (f) => {
    await seedRolloverChain(f, [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1001]);
    await f.row({
      quantity: '-4',
      categoryId: f.food.id,
      occurredAt: new Date('2026-03-15T00:00:00Z'),
    });
    const service = new CategorySpendingService();
    const { queries } = await observeRollover(async () => {
      const comparison = await service.readComparison(f.user.id, {
        month: '2026-03',
        compareMonth: '2026-02',
      });
      expect(comparison.currencies[0]?.primaryTotal).toBe('4');
      expect(
        (await service.read(f.user.id, { month: '2026-03', accountId: f.account.id })).budgets
      ).toBeNull();
      expect(
        (
          await service.read(f.user.id, {
            month: '2026-03',
            detail: { tokenId: f.token.id, category: 'all', offset: 0 },
          })
        ).budgets
      ).toBeNull();
    });
    expect(queries.length).toBeGreaterThan(3);
    expect(
      queries.some((q) =>
        /monthly_category_budgets|rollover_cursor|historical_actuals/.test(q.text)
      )
    ).toBe(false);
  });
});

test('10001 absent predecessors stop at 10000 real probes without an overflow lookup', async () => {
  await withRolloverFixture(async (f, db) => {
    await seedRolloverChain(
      f,
      Array.from({ length: 10001 }, () => 0)
    );
    await db.execute(
      sql`update monthly_category_budgets set rollover_enabled=true where user_id=${f.user.id}`
    );
    const { report, queries } = await observeRollover(() =>
      new CategorySpendingService().read(f.user.id, {
        month: '2026-03',
        budgetContract: 'rollover-v1',
      })
    );
    const cursor = queries.find((q) => q.plan)!;
    const work = metadataWork(cursor.plan!);
    expect(work).toEqual({ lookups: 10000, rows: 0 });
    expect(report.budgetState).toMatchObject({ status: 'work-limit', workLimit: 10000 });
    expect(queries.some((q) => q.text.includes('historical_actuals as'))).toBe(false);
    console.info(
      'rollover-absent-capacity',
      JSON.stringify({
        plannedUniqueKeys: 10001,
        admittedKeys: 10000,
        missingKeys: 10000,
        metadataIndexLoops: work.lookups,
        metadataRowsExamined: work.rows,
        overflowSentinelLookups: 0,
        historicalAggregateQueries: 0,
        duration: cursor.duration,
        plan: cursor.plan,
      })
    );
  });
});

test('the budgets of a month read the categories once, whatever plan the statistics suggest', async () => {
  await withRolloverFixture(async (f, db) => {
    await seedRolloverChain(
      f,
      Array.from({ length: 20 }, () => 0)
    );
    const loops = await db.transaction(
      async (tx) => {
        // Statistics taken before the rows arrived make a nested loop look cheapest. Taking the
        // other joins away forces that choice here instead of waiting for an unlucky autovacuum.
        await tx.execute(
          sql`select set_config('enable_hashjoin','off',true),set_config('enable_mergejoin','off',true)`
        );
        const execute = tx.execute.bind(tx);
        const spy = spyOn(tx, 'execute');
        const report = await new CategorySpendingService().read(
          f.user.id,
          { month: '2026-03', budgetContract: 'rollover-v1' },
          tx
        );
        expect(report.budgetState).toMatchObject({ status: 'ok' });
        expect(report.budgetState?.status === 'ok' && report.budgetState.rows).toHaveLength(20);
        const read = spy.mock.calls
          .map(([query]) => (typeof query === 'string' ? sql.raw(query) : query.getSQL()))
          .find((query) => new PgDialect().sqlToQuery(query).sql.includes('"categoryColor"'))!;
        spy.mockRestore();
        const explained = await execute(
          sql`explain(analyze,timing off,summary off,format json) ${read}`
        );
        const { Plan } = (
          explained[0]!['QUERY PLAN'] as { Plan: Parameters<typeof relationLoops>[0] }[]
        )[0]!;
        return relationLoops(Plan, 'transaction_categories');
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
    expect(loops).toEqual([1]);
  });
});
