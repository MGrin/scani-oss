import { expect, test } from 'bun:test';
import * as schema from '@scani/db/schema';
import { eq, sql } from 'drizzle-orm';
import { HoldingTransactionRepository } from '../../src/repositories/HoldingTransactionRepository';
import { spendingFixture } from '../../test/helpers/category-spending';
import { withTestDb } from '../../test/helpers/db';

const window = {
  fromInclusive: '2026-01-01T00:00:00.000Z',
  monthEndExclusive: '2026-02-01T00:00:00.000Z',
  effectiveTo: '2026-02-01T00:00:00.000Z',
  effectiveToInclusive: false,
  durationMs: 2678400000,
};
test('counted scope uses active auto-hidden membership and exact month edges', async () => {
  const repo = new HoldingTransactionRepository();
  expect(repo).toHaveProperty('findCashFundingCandidates');
  await withTestDb(async (tx) => {
    const f = await spendingFixture(tx);
    const input = {
      userId: f.user.id,
      accountId: f.account.id,
      currencyId: f.token.id,
      window,
      limit: 20,
    };
    await f.row({ quantity: '100', occurredAt: new Date(window.fromInclusive) });
    await f.row({ quantity: '999', occurredAt: new Date(window.monthEndExclusive) });
    await tx
      .update(schema.holdings)
      .set({ isHidden: true, hiddenBy: 'auto', isActive: true })
      .where(eq(schema.holdings.id, f.holding.id));
    const a = await repo.findCashFundingCandidates(input, tx);
    expect(a).toHaveLength(1);
    expect(a[0]!.quantity).toBe('100');
    for (const state of [
      { hiddenBy: 'user' as const, isActive: true },
      { hiddenBy: null, isActive: true },
      { hiddenBy: 'auto' as const, isActive: false },
    ]) {
      await tx.update(schema.holdings).set(state).where(eq(schema.holdings.id, f.holding.id));
      expect(await repo.findCashFundingCandidates(input, tx)).toHaveLength(0);
    }
  });
});
test('direct hidden/out-of-window evidence is internal, deduplicated and owner-qualified', async () => {
  const repo = new HoldingTransactionRepository();
  expect(repo).toHaveProperty('findCashFundingEvidence');
  await withTestDb(async (tx) => {
    const f = await spendingFixture(tx);
    const row = await f.row({ occurredAt: new Date('2025-12-01') });
    await tx
      .update(schema.holdings)
      .set({ isHidden: true, hiddenBy: 'user' })
      .where(eq(schema.holdings.id, f.holding.id));
    const input = {
      userId: f.user.id,
      keys: { rowIds: [row.id, row.id], groupIds: [], naturalKeys: [] },
      seenIds: [],
      at: new Date('2026-03-01'),
      limit: 2,
    };
    const a = await repo.findCashFundingEvidence(input, tx);
    expect(a).toHaveLength(1);
    expect(a[0]!.included).toBe(false);
    expect(a[0]).not.toHaveProperty('description');
    expect(a[0]).not.toHaveProperty('rawPayload');
    expect(await repo.findCashFundingEvidence({ ...input, seenIds: [row.id] }, tx)).toHaveLength(0);
    await expect(
      repo.findCashFundingEvidence({ ...input, userId: crypto.randomUUID() }, tx)
    ).rejects.toThrow('Funding link unavailable.');
    await expect(
      repo.findCashFundingEvidence(
        { ...input, keys: { ...input.keys, rowIds: [crypto.randomUUID()] } },
        tx
      )
    ).rejects.toThrow('Funding link unavailable.');
  });
});
test('exact split equality, invalid markers and native aggregation retain tiny coefficients', async () => {
  const repo = new HoldingTransactionRepository();
  expect(repo).toHaveProperty('sumCashFundingParts');
  await withTestDb(async (tx) => {
    const f = await spendingFixture(tx);
    const quantity = '999999999999999.000000000000000001';
    await f.row({
      quantity: '-' + quantity,
      transferReview: 'split',
      transferReviewSplit: [
        { decision: 'untracked', quantity: '999999999999999' },
        { decision: 'fee', quantity: '0.000000000000000001' },
      ],
    });
    const input = {
      userId: f.user.id,
      accountId: f.account.id,
      currencyId: f.token.id,
      window,
      limit: 3,
    };
    const rows = await repo.findCashFundingCandidates(input, tx);
    expect(rows[0]!.splitSumMatches).toBe(true);
    await tx
      .update(schema.holdingTransactions)
      .set({
        transferReviewSplit: [
          { decision: 'untracked', quantity: '999999999999998' },
          { decision: 'fee', quantity: '0.000000000000000001' },
        ],
      })
      .where(eq(schema.holdingTransactions.id, rows[0]!.id));
    expect((await repo.findCashFundingCandidates(input, tx))[0]!.splitSumMatches).toBe(false);
    const parts = [
      {
        candidateId: rows[0]!.id,
        portion: 'all',
        incoming: quantity,
        outgoing: '999999999999999',
        ownedTransferIncoming: '0',
        ownedTransferOutgoing: '0',
        fees: '0',
      },
    ];
    expect(await repo.sumCashFundingParts(parts, tx)).toEqual({
      incoming: quantity,
      outgoing: '999999999999999',
      net: '0.000000000000000001',
      ownedTransferIncoming: '0',
      ownedTransferOutgoing: '0',
      fees: '0',
    });
    await tx.execute(
      sql`update holding_transactions set source_metadata=jsonb_build_object('settles',repeat('x',4097)) where id=${rows[0]!.id}::uuid`
    );
    const bad = (await repo.findCashFundingCandidates(input, tx))[0]!;
    expect(bad.invalidFact).toBe(true);
    expect(bad.metadataSettles).toBeNull();
  });
});

test('owner-specific scam override, hidden accounts and foreign selections stay scoped', async () => {
  await withTestDb(async (tx) => {
    const f = await spendingFixture(tx);
    await f.row();
    const repo = new HoldingTransactionRepository();
    const input = {
      userId: f.user.id,
      accountId: f.account.id,
      currencyId: f.token.id,
      window,
      limit: 10,
    };
    await tx
      .update(schema.tokens)
      .set({ isScamProbability: 1 })
      .where(eq(schema.tokens.id, f.token.id));
    expect(await repo.findCashFundingCandidates(input, tx)).toHaveLength(0);
    await tx
      .insert(schema.userTokenScamVerdicts)
      .values({ userId: f.user.id, tokenId: f.token.id, verdict: 'not_scam' });
    expect(await repo.findCashFundingCandidates(input, tx)).toHaveLength(1);
    expect(
      await repo.findCashFundingCandidates({ ...input, userId: crypto.randomUUID() }, tx)
    ).toHaveLength(0);
    expect(
      await repo.findCashFundingCandidates({ ...input, currencyId: crypto.randomUUID() }, tx)
    ).toHaveLength(0);
    await tx
      .update(schema.accounts)
      .set({ isHidden: true })
      .where(eq(schema.accounts.id, f.account.id));
    expect(await repo.findCashFundingCandidates(input, tx)).toHaveLength(0);
  });
});
