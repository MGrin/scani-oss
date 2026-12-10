import type { DatabaseTransaction } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq } from 'drizzle-orm';
import { makeInstitution, makeUser } from './factories';
import { makeAccount, makeHolding, makeHoldingTransaction, makeToken } from './factories-extra';

export async function spendingFixture(tx: DatabaseTransaction) {
  const user = await makeUser(tx);
  const institution = await makeInstitution(tx);
  const [type] = await tx
    .select()
    .from(schema.accountTypes)
    .where(eq(schema.accountTypes.code, 'checking'));
  const [fiat] = await tx
    .select()
    .from(schema.tokenTypes)
    .where(eq(schema.tokenTypes.code, 'fiat'));
  if (!type || !fiat) throw new Error('Missing migrated reference data');
  const token = await makeToken(tx, { typeId: fiat.id });
  const account = await makeAccount(tx, {
    userId: user.id,
    institutionId: institution.id,
    typeId: type.id,
  });
  const holding = await makeHolding(tx, {
    userId: user.id,
    accountId: account.id,
    tokenId: token.id,
  });
  const [food] = await tx
    .insert(schema.transactionCategories)
    .values({ userId: user.id, name: 'Food' })
    .returning();
  if (!food) throw new Error('Missing category');
  const [child] = await tx
    .insert(schema.transactionCategories)
    .values({ userId: user.id, parentId: food.id, name: 'Groceries' })
    .returning();
  if (!child) throw new Error('Missing child');
  const row = (overrides: Partial<typeof schema.holdingTransactions.$inferInsert> = {}) =>
    makeHoldingTransaction(tx, {
      userId: user.id,
      holdingId: holding.id,
      tokenId: token.id,
      occurredAt: new Date('2026-01-15T12:00:00Z'),
      quantity: '-1',
      kind: 'withdraw',
      ledgerKind: 'outflow',
      ...overrides,
    });
  return { user, token, account, holding, food, child, row };
}
