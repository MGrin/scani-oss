import { spyOn } from 'bun:test';
import { getDb } from '@scani/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
};
export function metadataWork(plan: PlanNode): { lookups: number; rows: number } {
  const own = plan['Relation Name'] === 'monthly_category_budgets';
  const children = (plan.Plans ?? []).map(metadataWork);
  return {
    lookups: (own ? plan['Actual Loops'] : 0) + children.reduce((sum, p) => sum + p.lookups, 0),
    rows:
      (own
        ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops']
        : 0) + children.reduce((sum, p) => sum + p.rows, 0),
  };
}

/** How often each scan of `relation` in the plan ran. */
export function relationLoops(plan: PlanNode, relation: string): number[] {
  const own = plan['Relation Name'] === relation ? [plan['Actual Loops']] : [];
  return [...own, ...(plan.Plans ?? []).flatMap((child) => relationLoops(child, relation))];
}

export async function observeRollover<T>(work: () => Promise<T>) {
  const db = getDb();
  const original = db.transaction.bind(db);
  const queries: { text: string; result: unknown[]; plan?: PlanNode; duration: number }[] = [];
  const transaction = spyOn(db, 'transaction').mockImplementation((callback, config) =>
    original(async (tx) => {
      const execute = tx.execute.bind(tx);
      spyOn(tx, 'execute').mockImplementation((async (query: Parameters<typeof tx.execute>[0]) => {
        const text = new PgDialect().sqlToQuery(
          typeof query === 'string' ? sql.raw(query) : query.getSQL()
        ).sql;
        const started = performance.now();
        const result = await execute(query);
        const duration = performance.now() - started;
        let plan: PlanNode | undefined;
        if (text.includes('with recursive rollover_cursor')) {
          const explained = await execute(
            sql`explain(analyze,buffers,timing off,summary off,format json) ${typeof query === 'string' ? sql.raw(query) : query.getSQL()}`
          );
          plan = (explained[0]!['QUERY PLAN'] as { Plan: PlanNode }[])[0]!.Plan;
        }
        queries.push({ text, result: [...result], plan, duration });
        return result;
      }) as unknown as typeof tx.execute);
      return callback(tx);
    }, config)
  );
  try {
    return { report: await work(), queries };
  } finally {
    transaction.mockRestore();
  }
}
