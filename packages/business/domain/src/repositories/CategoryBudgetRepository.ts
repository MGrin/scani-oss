import { createHash } from 'node:crypto';
import type { DatabaseTransaction } from '@scani/db';
import { monthlyCategoryBudgets as b, tokens, tokenTypes } from '@scani/db/schema';
import type { CategoryBudgetPreview } from '@scani/shared';
import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm';
import { Service } from 'typedi';

@Service()
export class CategoryBudgetRepository {
  async rows(
    userId: string,
    tx: DatabaseTransaction,
    scope: { month?: string; categoryId?: string } = {}
  ) {
    return tx
      .select({
        ...getTableColumns(b),
        updatedAtExact: sql<string>`to_char(${b.updatedAt} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US')`,
      })
      .from(b)
      .where(
        and(
          eq(b.userId, userId),
          scope.month ? eq(b.month, `${scope.month}-01`) : undefined,
          scope.categoryId ? eq(b.categoryId, scope.categoryId) : undefined
        )
      )
      .orderBy(asc(b.id));
  }
  async fiat(tokenId: string, tx: DatabaseTransaction) {
    const [token] = await tx
      .select({ id: tokens.id })
      .from(tokens)
      .innerJoin(tokenTypes, eq(tokens.typeId, tokenTypes.id))
      .where(and(eq(tokens.id, tokenId), eq(tokenTypes.code, 'fiat')))
      .for('share', { of: tokens });
    return Boolean(token);
  }
  async set(
    userId: string,
    input: {
      month: string;
      categoryId: string;
      tokenId: string;
      limit: string | null;
      rolloverEnabled?: boolean;
    },
    tx: DatabaseTransaction
  ) {
    const where = and(
      eq(b.userId, userId),
      eq(b.month, `${input.month}-01`),
      eq(b.categoryId, input.categoryId),
      eq(b.tokenId, input.tokenId)
    );
    if (input.limit === null) {
      await tx.delete(b).where(where);
      return;
    }
    await tx
      .insert(b)
      .values({ ...input, limit: input.limit, userId, month: `${input.month}-01` })
      .onConflictDoUpdate({
        target: [b.userId, b.month, b.categoryId, b.tokenId],
        set: {
          limit: input.limit,
          updatedAt: sql`clock_timestamp()`,
          ...(input.rolloverEnabled === undefined
            ? {}
            : { rolloverEnabled: input.rolloverEnabled }),
        },
      });
  }
  preview(rows: Awaited<ReturnType<CategoryBudgetRepository['rows']>>): CategoryBudgetPreview {
    return {
      count: rows.length,
      months: [...new Set(rows.map((r) => r.month.slice(0, 7)))].sort(),
      fingerprint: createHash('sha256')
        .update(
          JSON.stringify(
            rows.map((r) => [
              r.id,
              r.month,
              r.tokenId,
              r.limit,
              r.rolloverEnabled,
              r.updatedAtExact,
            ])
          )
        )
        .digest('hex'),
    };
  }
  async removeCategory(userId: string, categoryId: string, tx: DatabaseTransaction) {
    await tx.delete(b).where(and(eq(b.userId, userId), eq(b.categoryId, categoryId)));
  }
}
