import { type DatabaseTransaction, getDb } from '@scani/db';
import { monthlyCategoryBudgets } from '@scani/db/schema';
import {
  type CategoryBudgetSet,
  categoryBudgetCopySchema,
  categoryBudgetSetSchema,
} from '@scani/shared';
import { sql } from 'drizzle-orm';
import { Container, Service } from 'typedi';
import { lockCategoryRuleOwner } from '../../lib/category-rule-owner-lock';
import { CategoryBudgetRepository } from '../../repositories/CategoryBudgetRepository';
import { TransactionCategoryRepository } from '../../repositories/TransactionCategoryRepository';

export class CategoryBudgetError extends Error {
  constructor(
    public readonly code: 'CONFLICT' | 'NOT_FOUND' | 'BAD_REQUEST' | 'PRECONDITION_FAILED',
    message: string
  ) {
    super(message);
  }
}
@Service()
export class CategoryBudgetService {
  private readonly repo = Container.get(CategoryBudgetRepository);
  private readonly categories = Container.get(TransactionCategoryRepository);
  async set(userId: string, raw: CategoryBudgetSet, tx?: DatabaseTransaction) {
    const input = categoryBudgetSetSchema.parse(raw);
    if (input.limit === null && input.rolloverEnabled === true)
      throw new CategoryBudgetError(
        'BAD_REQUEST',
        'Removing a monthly limit cannot enable rollover.'
      );
    return this.run(userId, tx, async (db) => {
      await this.root(userId, input.categoryId, db);
      if (!(await this.repo.fiat(input.tokenId, db)))
        throw new CategoryBudgetError('NOT_FOUND', 'Currency not found.');
      await this.repo.set(userId, input, db);
      return input;
    });
  }
  async copyPrevious(userId: string, raw: { month: string }, tx?: DatabaseTransaction) {
    const { month } = categoryBudgetCopySchema.parse(raw);
    const date = new Date(`${month}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() - 1);
    const sourceMonth = date.toISOString().slice(0, 7);
    return this.run(userId, tx, async (db) => {
      if ((await this.repo.rows(userId, db, { month })).length)
        throw new CategoryBudgetError(
          'CONFLICT',
          'The destination month already has monthly limits. Refresh before trying again.'
        );
      const source = await this.repo.rows(userId, db, { month: sourceMonth });
      for (const id of [...new Set(source.map((r) => r.categoryId))].sort())
        await this.root(userId, id, db);
      for (const id of [...new Set(source.map((r) => r.tokenId))].sort())
        if (!(await this.repo.fiat(id, db)))
          throw new CategoryBudgetError('BAD_REQUEST', 'A source currency is no longer fiat.');
      if (source.length)
        await db.insert(monthlyCategoryBudgets).values(
          source.map((r) => ({
            userId,
            categoryId: r.categoryId,
            tokenId: r.tokenId,
            month: `${month}-01`,
            limit: r.limit,
          }))
        );
      return { sourceMonth, month, copied: source.length };
    });
  }
  private async root(userId: string, id: string, tx: DatabaseTransaction) {
    await this.categories.lockOwned(userId, id, tx);
    const root = await this.categories.findOwned(userId, id, tx);
    if (!root) throw new CategoryBudgetError('NOT_FOUND', 'Category not found.');
    if (root.parentId !== null)
      throw new CategoryBudgetError('BAD_REQUEST', 'Choose a root category.');
  }
  private async run<T>(
    userId: string,
    tx: DatabaseTransaction | undefined,
    work: (db: DatabaseTransaction) => Promise<T>
  ) {
    const run = async (db: DatabaseTransaction) => {
      await db.execute(sql`set local lock_timeout = '3s'`);
      await db.execute(sql`set local statement_timeout = '5s'`);
      await lockCategoryRuleOwner(db, userId);
      return work(db);
    };
    return tx
      ? tx.transaction(run)
      : getDb().transaction(run, { isolationLevel: 'read committed' });
  }
}
