import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq, sql } from 'drizzle-orm';
import { spendingFixture } from './category-spending';

export async function withRolloverFixture<T>(
  work: (
    fixture: Awaited<ReturnType<typeof spendingFixture>>,
    db: ReturnType<typeof getDb>
  ) => Promise<T>
): Promise<T> {
  const db = getDb();
  const fixture = await spendingFixture(db);
  try {
    return await work(fixture, db);
  } finally {
    await db.delete(schema.users).where(eq(schema.users.id, fixture.user.id));
    await db.delete(schema.tokens).where(eq(schema.tokens.id, fixture.token.id));
    await db
      .delete(schema.institutions)
      .where(eq(schema.institutions.id, fixture.account.institutionId));
  }
}

export async function seedRolloverChain(
  fixture: Awaited<ReturnType<typeof spendingFixture>>,
  lengths: number[],
  month = '2026-03'
) {
  const db = getDb();
  const roots = await db
    .insert(schema.transactionCategories)
    .values(lengths.map((_, index) => ({ userId: fixture.user.id, name: `Chain ${index}` })))
    .returning();
  await db.execute(sql`
    insert into monthly_category_budgets(user_id,category_id,token_id,month,"limit",rollover_enabled)
    select ${fixture.user.id}::uuid,r.id,${fixture.token.id}::uuid,
      (${`${month}-01`}::date - make_interval(months => n))::date,'100',n<r.length
    from jsonb_to_recordset(${JSON.stringify(roots.map((root, index) => ({ id: root.id, length: lengths[index] })))}::jsonb)
      r(id uuid,length int) cross join lateral generate_series(0,r.length) n
  `);
  return roots;
}

export async function withCommittedSpendingDb<T>(
  work: (db: ReturnType<typeof getDb>) => Promise<T>
): Promise<T> {
  return work(getDb());
}
