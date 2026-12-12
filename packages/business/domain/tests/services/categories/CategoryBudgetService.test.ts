import { expect, spyOn, test } from 'bun:test';
import type { DatabaseTransaction } from '@scani/db';
import * as schema from '@scani/db/schema';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { CategoryBudgetRepository } from '../../../src/repositories/CategoryBudgetRepository';
import { TransactionCategoryRepository } from '../../../src/repositories/TransactionCategoryRepository';
import { CategoryBudgetService } from '../../../src/services/categories/CategoryBudgetService';
import { TransactionCategoryService } from '../../../src/services/categories/TransactionCategoryService';
import { restoreContainerAfterAll } from '../../../test/helpers/container';
import { withTestDb } from '../../../test/helpers/db';
import { makeInstitution, makeUser } from '../../../test/helpers/factories';
import {
  makeAccount,
  makeHolding,
  makeHoldingTransaction,
  makeToken,
} from '../../../test/helpers/factories-extra';

restoreContainerAfterAll();

test('set preserves exact normalized strings and zero; null removes only the explicit tuple', async () => {
  await withTestDb(async (tx) => {
    const user = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, { typeId: fiat!.id });
    const [root] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: user.id, name: 'Food' })
      .returning();
    const service = new CategoryBudgetService();
    const input = {
      month: '2026-01',
      categoryId: root!.id,
      tokenId: token.id,
      limit: '000001.000000000000000001',
    };
    expect(await service.set(user.id, input, tx)).toEqual({
      ...input,
      limit: '1.000000000000000001',
    });
    expect(await service.set(user.id, { ...input, limit: '0' }, tx)).toEqual({
      ...input,
      limit: '0',
    });
    expect(await service.copyPrevious(user.id, { month: '2026-02' }, tx)).toEqual({
      sourceMonth: '2026-01',
      month: '2026-02',
      copied: 1,
    });
    await expect(service.copyPrevious(user.id, { month: '2026-02' }, tx)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await service.set(user.id, { ...input, limit: null }, tx);
    const rows = await tx
      .select()
      .from(schema.monthlyCategoryBudgets)
      .where(eq(schema.monthlyCategoryBudgets.userId, user.id));
    expect(rows).toMatchObject([{ month: '2026-02-01', limit: '0' }]);
  });
});

test('strict input refuses future months, exponent, negative, oversized, unknown owner fields and earliest copy', async () => {
  const service = new CategoryBudgetService();
  const input = {
    month: '2026-01',
    categoryId: crypto.randomUUID(),
    tokenId: crypto.randomUUID(),
    limit: '1',
  };
  for (const patch of [
    { month: '2999-01' },
    { month: '1899-12' },
    { limit: '1e3' },
    { limit: '-1' },
    { limit: 'NaN' },
    { limit: '1000000000000000' },
    { limit: '1.1234567890123456789' },
    { userId: crypto.randomUUID() },
  ]) {
    await expect(service.set(crypto.randomUUID(), { ...input, ...patch })).rejects.toBeDefined();
  }
  await expect(
    service.copyPrevious(crypto.randomUUID(), { month: '1900-01' })
  ).rejects.toBeDefined();
});

test('cleanup requires fresh opt-in, preserves replacement limits and vetoes even disabled saved rules', async () => {
  await withTestDb(async (tx) => {
    const user = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, { typeId: fiat!.id });
    const roots = await tx
      .insert(schema.transactionCategories)
      .values([
        { userId: user.id, name: 'Food' },
        { userId: user.id, name: 'Keep' },
      ])
      .returning();
    const [root, keep] = roots;
    const input = { month: '2026-01', categoryId: root!.id, tokenId: token.id, limit: '1' };
    const budgets = new CategoryBudgetService(),
      categories = new TransactionCategoryService();
    await budgets.set(user.id, input, tx);
    await budgets.set(user.id, { ...input, categoryId: keep!.id, limit: '9' }, tx);
    const preview = await categories.deletionPreview(user.id, root!.id, tx);
    expect(preview).toMatchObject({ count: 1, months: ['2026-01'] });
    expect(Object.keys(preview).sort()).toEqual(['count', 'fingerprint', 'months']);
    await expect(categories.remove(user.id, root!.id, keep!.id, tx)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await budgets.set(user.id, { ...input, limit: '2' }, tx);
    await expect(
      categories.remove(user.id, root!.id, keep!.id, tx, {
        removeBudgets: true,
        budgetFingerprint: preview.fingerprint,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const institution = await makeInstitution(tx);
    const account = await makeAccount(tx, { userId: user.id, institutionId: institution.id });
    const holding = await makeHolding(tx, {
      userId: user.id,
      accountId: account.id,
      tokenId: token.id,
    });
    const ledger = await makeHoldingTransaction(tx, {
      userId: user.id,
      holdingId: holding.id,
      tokenId: token.id,
      categoryId: root!.id,
      quantity: '-2',
      kind: 'withdraw',
      ledgerKind: 'outflow',
    });
    const [rule] = await tx
      .insert(schema.transactionCategoryRules)
      .values({
        userId: user.id,
        accountId: account.id,
        categoryId: root!.id,
        payeeKey: 'disabled-rule',
        enabled: false,
      })
      .returning();
    const blocked = await categories.deletionPreview(user.id, root!.id, tx);
    await expect(
      categories.remove(user.id, root!.id, keep!.id, tx, {
        removeBudgets: true,
        budgetFingerprint: blocked.fingerprint,
      })
    ).rejects.toMatchObject({ name: 'CategoryRuleInUseError' });
    expect(
      (
        await tx
          .select()
          .from(schema.holdingTransactions)
          .where(eq(schema.holdingTransactions.id, ledger.id))
      )[0]!.categoryId
    ).toBe(root!.id);
    expect((await categories.deletionPreview(user.id, root!.id, tx)).fingerprint).toBe(
      blocked.fingerprint
    );
    await tx
      .delete(schema.transactionCategoryRules)
      .where(eq(schema.transactionCategoryRules.id, rule!.id));
    const beforeRepo = Container.get(TransactionCategoryRepository);
    class FailingDelete extends TransactionCategoryRepository {
      override async deleteOwned() {
        throw new Error('injected-after-budget-and-ledger-cleanup');
      }
    }
    Container.set(TransactionCategoryRepository, new FailingDelete());
    try {
      await expect(
        new TransactionCategoryService().remove(user.id, root!.id, keep!.id, tx, {
          removeBudgets: true,
          budgetFingerprint: blocked.fingerprint,
        })
      ).rejects.toThrow('injected-after-budget-and-ledger-cleanup');
      expect((await categories.deletionPreview(user.id, root!.id, tx)).fingerprint).toBe(
        blocked.fingerprint
      );
      expect(
        (
          await tx
            .select()
            .from(schema.holdingTransactions)
            .where(eq(schema.holdingTransactions.id, ledger.id))
        )[0]!.categoryId
      ).toBe(root!.id);
    } finally {
      Container.set(TransactionCategoryRepository, beforeRepo);
    }
    const fresh = await categories.deletionPreview(user.id, root!.id, tx);
    await categories.remove(user.id, root!.id, keep!.id, tx, {
      removeBudgets: true,
      budgetFingerprint: fresh.fingerprint,
    });
    expect(
      await tx
        .select()
        .from(schema.monthlyCategoryBudgets)
        .where(eq(schema.monthlyCategoryBudgets.userId, user.id))
    ).toMatchObject([{ categoryId: keep!.id, limit: '9' }]);
  });
});

test('cross-year copying preserves inactive globally visible fiat; an empty source creates no limits', async () => {
  await withTestDb(async (tx) => {
    const user = await makeUser(tx),
      creator = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, {
      typeId: fiat!.id,
      isActive: false,
      createdByUserId: creator.id,
    });
    const [root] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: user.id, name: 'Cross year' })
      .returning();
    const service = new CategoryBudgetService();
    await service.set(
      user.id,
      { month: '2024-12', categoryId: root!.id, tokenId: token.id, limit: '0' },
      tx
    );
    expect(await service.copyPrevious(user.id, { month: '2025-01' }, tx)).toEqual({
      month: '2025-01',
      sourceMonth: '2024-12',
      copied: 1,
    });
    expect(await service.copyPrevious(user.id, { month: '2025-03' }, tx)).toEqual({
      month: '2025-03',
      sourceMonth: '2025-02',
      copied: 0,
    });
    await expect(
      service.set(
        creator.id,
        { month: '2025-01', categoryId: root!.id, tokenId: token.id, limit: '1' },
        tx
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const rows = await tx
      .select()
      .from(schema.monthlyCategoryBudgets)
      .where(eq(schema.monthlyCategoryBudgets.userId, user.id));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.limit === '0' && r.tokenId === token.id)).toBe(true);
  });
});

test('removal with true refuses BAD_REQUEST before owner reads', async () => {
  let ownerReads = 0,
    targetWrites = 0;
  const repo = Container.get(CategoryBudgetRepository);
  const write = spyOn(repo, 'set').mockImplementation(async () => {
    targetWrites++;
  });
  const tx = {
    transaction: async () => {
      ownerReads++;
      throw new Error('owner-access-tripwire');
    },
  } as unknown as DatabaseTransaction;
  const service = new CategoryBudgetService();
  const input = {
    month: '2025-01',
    categoryId: crypto.randomUUID(),
    tokenId: crypto.randomUUID(),
    limit: '100',
  };
  try {
    await expect(service.set(crypto.randomUUID(), input, tx)).rejects.toThrow(
      'owner-access-tripwire'
    );
    expect(ownerReads).toBe(1);
    ownerReads = 0;
    for (const limit of [null]) {
      let refusal: unknown;
      try {
        await service.set(crypto.randomUUID(), { ...input, limit, rolloverEnabled: true }, tx);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ code: 'BAD_REQUEST' });
      expect(ownerReads).toBe(0);
      expect(targetWrites).toBe(0);
    }
  } finally {
    write.mockRestore();
  }
});

test('true saves atomically; omitted settings preserve true, false disables and copied bases remain off', async () => {
  await withTestDb(async (tx) => {
    const user = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, { typeId: fiat!.id });
    const [root] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: user.id, name: 'Synthetic rollover' })
      .returning();
    const input = { month: '2025-01', categoryId: root!.id, tokenId: token.id, limit: '100' };
    const service = new CategoryBudgetService(),
      repo = new CategoryBudgetRepository();
    await service.set(user.id, input, tx);
    const [off] = await repo.rows(user.id, tx);
    expect(off!.rolloverEnabled).toBe(false);
    await service.set(user.id, { ...input, rolloverEnabled: true }, tx);
    const before = await repo.rows(user.id, tx);
    expect(before).toMatchObject([{ limit: '100', rolloverEnabled: true }]);
    expect(repo.preview(before).fingerprint).not.toBe(repo.preview([off!]).fingerprint);
    await service.set(user.id, { ...input, limit: '125' }, tx);
    expect(await repo.rows(user.id, tx)).toMatchObject([{ limit: '125', rolloverEnabled: true }]);
    await service.copyPrevious(user.id, { month: '2025-02' }, tx);
    expect(await repo.rows(user.id, tx, { month: '2025-02' })).toMatchObject([
      { limit: '125', rolloverEnabled: false },
    ]);
    await service.set(user.id, { ...input, month: '2025-02', limit: '0' }, tx);
    await expect(service.copyPrevious(user.id, { month: '2025-02' }, tx)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const enabled = await repo.rows(user.id, tx, { month: '2025-01' });
    const preview = await new TransactionCategoryService().deletionPreview(user.id, root!.id, tx);
    await service.set(user.id, { ...input, limit: '125', rolloverEnabled: false }, tx);
    const disabled = await repo.rows(user.id, tx, { month: '2025-01' });
    expect(disabled[0]!).toMatchObject({ limit: '125', rolloverEnabled: false });
    expect(disabled[0]!.updatedAtExact).not.toBe(enabled[0]!.updatedAtExact);
    await expect(
      new TransactionCategoryService().remove(user.id, root!.id, undefined, tx, {
        removeBudgets: true,
        budgetFingerprint: preview.fingerprint,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await service.set(user.id, { ...input, limit: null }, tx);
    expect(await repo.rows(user.id, tx, { month: '2025-01' })).toEqual([]);
    expect(await repo.rows(user.id, tx, { month: '2025-02' })).toMatchObject([
      { limit: '0', rolloverEnabled: false },
    ]);
  });
});

test('true writes retain owner, root and native fiat UUID validation', async () => {
  await withTestDb(async (tx) => {
    const owner = await makeUser(tx),
      other = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, { typeId: fiat!.id });
    const [root] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: owner.id, name: 'Synthetic root' })
      .returning();
    const [child] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: owner.id, parentId: root!.id, name: 'Synthetic child' })
      .returning();
    const service = new CategoryBudgetService();
    const input = {
      month: '2026-01',
      categoryId: root!.id,
      tokenId: token.id,
      limit: '100',
      rolloverEnabled: true,
    };
    await expect(service.set(other.id, input, tx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      service.set(owner.id, { ...input, categoryId: child!.id }, tx)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      service.set(owner.id, { ...input, tokenId: crypto.randomUUID() }, tx)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.set(owner.id, { ...input, tokenId: 'USD' }, tx)).rejects.toBeDefined();
    expect(
      await tx
        .select()
        .from(schema.monthlyCategoryBudgets)
        .where(eq(schema.monthlyCategoryBudgets.userId, owner.id))
    ).toEqual([]);
  });
});
