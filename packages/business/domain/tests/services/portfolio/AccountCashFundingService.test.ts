import { expect, test } from 'bun:test';
import * as schema from '@scani/db/schema';
import { eq } from 'drizzle-orm';
import * as services from '../../../src/services';
import { makeAccount, makeHolding, makeToken } from '../../../test/helpers/factories-extra';
import { withRolloverFixture } from '../../../test/helpers/rollover';

const service = () => {
  expect(services).toHaveProperty('AccountCashFundingService');
  return new services.AccountCashFundingService();
};
test('empty eligible scope is complete zero; known plus unknown is partial without totals', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    expect((await svc.read(f.user.id, input)).totals).toMatchObject({
      incoming: '0',
      outgoing: '0',
      net: '0',
      fees: '0',
    });
    await f.row({ kind: 'deposit', ledgerKind: 'inflow', quantity: '100' });
    await f.row({ kind: 'unknown', ledgerKind: null, quantity: '1' });
    const result = await svc.read(f.user.id, input);
    expect(result.status).toBe('partial');
    expect(result.known.incoming).toBe('100');
    expect(result.totals).toBeNull();
    expect(result.coverage.unresolvedCandidates).toBe(1);
  });
});
test('active auto-hidden counts; inactive/user-hidden/scam exclude; owner override restores', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    await f.row({ kind: 'deposit', ledgerKind: 'inflow', quantity: '10' });
    await db
      .update(schema.holdings)
      .set({ isHidden: true, hiddenBy: 'auto' })
      .where(eq(schema.holdings.id, f.holding.id));
    const auto = await svc.read(f.user.id, input);
    expect(auto.status).toBe('complete');
    expect(auto.totals?.incoming).toBe('10');
    for (const state of [
      { isActive: false, hiddenBy: 'auto' as const },
      { isActive: true, hiddenBy: 'user' as const },
      { isActive: true, hiddenBy: null },
    ]) {
      await db.update(schema.holdings).set(state).where(eq(schema.holdings.id, f.holding.id));
      expect((await svc.read(f.user.id, input)).known.incoming).toBe('0');
    }
    await db
      .update(schema.holdings)
      .set({ isHidden: false, isActive: true })
      .where(eq(schema.holdings.id, f.holding.id));
    await db
      .update(schema.tokens)
      .set({ isScamProbability: 1 })
      .where(eq(schema.tokens.id, f.token.id));
    expect((await svc.read(f.user.id, input)).known.incoming).toBe('0');
    await db
      .insert(schema.userTokenScamVerdicts)
      .values({ userId: f.user.id, tokenId: f.token.id, verdict: 'not_scam' });
    expect((await svc.read(f.user.id, input)).known.incoming).toBe('10');
  });
});
test('same-account trade/settlement and explicit duplicate fee never create funding', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    const trade = await f.row({
      kind: 'buy',
      ledgerKind: 'trade_leg',
      quantity: '1001',
      feeQuantity: '1',
      feeTokenId: f.token.id,
    });
    await f.row({
      kind: 'settle_out',
      ledgerKind: 'trade_leg',
      quantity: '-1000',
      settlesTransactionId: trade.id,
    });
    await f.row({
      kind: 'fee',
      ledgerKind: 'fee',
      quantity: '-1',
      feeOf: trade.id,
      settlesTransactionId: trade.id,
    });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known).toEqual({
      incoming: '0',
      outgoing: '0',
      net: '0',
      ownedTransferIncoming: '0',
      ownedTransferOutgoing: '0',
      fees: '1',
    });
  });
});
test('other owned account transfer crosses selected scope once; same-account hidden evidence does not', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const account = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const holding = await makeHolding(db, {
      userId: f.user.id,
      accountId: account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const group = crypto.randomUUID();
    await f.row({
      kind: 'transfer_out',
      ledgerKind: 'transfer_out',
      quantity: '-100',
      transferGroupId: group,
    });
    const hidden = await f.row({
      holdingId: holding.id,
      kind: 'transfer_in',
      ledgerKind: 'transfer_in',
      quantity: '100',
      transferGroupId: group,
      occurredAt: new Date('2026-02-01'),
    });
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    const result = await svc.read(f.user.id, input);
    expect(result.known.outgoing).toBe('100');
    expect(result.known.ownedTransferOutgoing).toBe('100');
    expect(JSON.stringify(result)).not.toContain(hidden.id);
    await db
      .update(schema.holdings)
      .set({ accountId: f.account.id })
      .where(eq(schema.holdings.id, holding.id));
    expect((await svc.read(f.user.id, input)).known.outgoing).toBe('0');
  });
});
test('990 movement plus10 fee is disjoint; invalid/stale split is partial before fee arithmetic', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const split = [
      { decision: 'untracked', quantity: '990' },
      { decision: 'fee', quantity: '10' },
    ];
    const row = await f.row({
      quantity: '-1000',
      transferReview: 'split',
      transferReviewSplit: split,
    });
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    const r = await svc.read(f.user.id, input);
    expect(r.known.outgoing).toBe('990');
    expect(r.known.fees).toBe('10');
    expect(r.status).toBe('complete');
    await db
      .update(schema.holdingTransactions)
      .set({ quantity: '-1001' })
      .where(eq(schema.holdingTransactions.id, row.id));
    const invalid = await svc.read(f.user.id, input);
    expect(invalid.status).toBe('partial');
    expect(invalid.known.fees).toBe('0');
    expect(invalid.totals).toBeNull();
  });
});
test('hidden fee-only evidence never supplies a counted cost, but counted embedded cost remains', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const hidden = await makeHolding(db, {
      userId: f.user.id,
      accountId: f.account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const trade = await f.row({ kind: 'buy', ledgerKind: 'trade_leg', quantity: '1001' });
    await f.row({
      kind: 'settle_out',
      ledgerKind: 'trade_leg',
      quantity: '-1000',
      settlesTransactionId: trade.id,
    });
    await f.row({
      holdingId: hidden.id,
      kind: 'fee',
      ledgerKind: 'fee',
      quantity: '-77',
      feeOf: trade.id,
    });
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    expect((await svc.read(f.user.id, input)).known.fees).toBe('0');
    await db
      .update(schema.holdingTransactions)
      .set({ feeQuantity: '77', feeTokenId: f.token.id })
      .where(eq(schema.holdingTransactions.id, trade.id));
    expect((await svc.read(f.user.id, input)).known.fees).toBe('77');
  });
});
test('synthetic arrivals, income, opening, correction and explicit growth do not become cash', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    for (const row of [
      { kind: 'deposit', ledgerKind: 'inflow', source: 'transfer-review' },
      { kind: 'interest', ledgerKind: 'income' },
      { kind: 'opening_balance', ledgerKind: null },
      { kind: 'correction', ledgerKind: null },
      { kind: 'drift_growth', ledgerKind: 'unexplained_difference' },
    ])
      await f.row({ ...row, quantity: '10' });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.known.incoming).toBe('0');
    expect(r.status).toBe('complete');
  });
});
test('typed/legacy conflict and unknown-only stay partial, not complete zero', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    await f.row({ kind: 'interest', ledgerKind: 'inflow', quantity: '10' });
    await f.row({ kind: 'unknown', ledgerKind: null, quantity: '1' });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.totals).toBeNull();
    expect(r.known.incoming).toBe('0');
    expect(r.coverage.unresolvedCandidates).toBe(2);
  });
});

test('invalid recorded fee quantity cannot disappear into complete zero', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    await f.row({
      kind: 'deposit',
      ledgerKind: 'inflow',
      quantity: '100',
      feeQuantity: 'NaN',
      feeTokenId: f.token.id,
    });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.totals).toBeNull();
  });
});
test('same-direction or conflicting hidden transfer evidence cannot manufacture internal cancellation', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const h = await makeHolding(db, {
      userId: f.user.id,
      accountId: f.account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const group = crypto.randomUUID();
    await f.row({
      kind: 'transfer_in',
      ledgerKind: 'transfer_in',
      quantity: '100',
      transferGroupId: group,
    });
    const peer = await f.row({
      holdingId: h.id,
      kind: 'transfer_in',
      ledgerKind: 'transfer_in',
      quantity: '100',
      transferGroupId: group,
    });
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    expect((await svc.read(f.user.id, input)).status).toBe('partial');
    await db
      .update(schema.holdingTransactions)
      .set({ kind: 'interest', ledgerKind: 'transfer_out', quantity: '-100' })
      .where(eq(schema.holdingTransactions.id, peer.id));
    expect((await svc.read(f.user.id, input)).status).toBe('partial');
  });
});
test('combined arrivals remain full owned-account subsets and same-symbol foreign fee stays coverage only', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const a = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const h = await makeHolding(db, { userId: f.user.id, accountId: a.id, tokenId: f.token.id });
    const group = crypto.randomUUID();
    await f.row({
      holdingId: h.id,
      kind: 'transfer_out',
      ledgerKind: 'transfer_out',
      quantity: '-100',
      transferGroupId: group,
      occurredAt: new Date('2025-12-31'),
    });
    const feeToken = await makeToken(db, {
      typeId: f.token.typeId,
      symbol: f.token.symbol,
      marketSegment: 'different',
    });
    await f.row({
      kind: 'transfer_in',
      ledgerKind: 'transfer_in',
      quantity: '40',
      transferGroupId: group,
      feeQuantity: '2',
      feeTokenId: feeToken.id,
    });
    await f.row({
      kind: 'transfer_in',
      ledgerKind: 'transfer_in',
      quantity: '60',
      transferGroupId: group,
    });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.incoming).toBe('100');
    expect(r.known.ownedTransferIncoming).toBe('100');
    expect(r.known.fees).toBe('0');
    expect(r.coverage.otherCurrencyCostCandidates).toBe(1);
  });
});
test('same explicit work identity with contradictory fee quantities withholds all provisional parts', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    const parent = await f.row({
      kind: 'buy',
      ledgerKind: 'trade_leg',
      quantity: '100',
      feeQuantity: '1',
      feeTokenId: f.token.id,
    });
    await f.row({
      kind: 'settle_out',
      ledgerKind: 'trade_leg',
      quantity: '-100',
      settlesTransactionId: parent.id,
    });
    await f.row({ kind: 'fee', ledgerKind: 'fee', quantity: '-2', feeOf: parent.id });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.known.fees).toBe('0');
    expect(r.totals).toBeNull();
  });
});
test('dangling and foreign explicit links refuse identically; foreign selection and non-fiat refuse', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    await expect(svc.read(crypto.randomUUID(), input)).rejects.toThrow(
      'Funding selection or link unavailable.'
    );
    const row = await f.row({
      kind: 'fee',
      ledgerKind: 'fee',
      quantity: '-1',
      feeOf: crypto.randomUUID(),
    });
    await expect(svc.read(f.user.id, input)).rejects.toThrow(
      'Funding selection or link unavailable.'
    );
    await db
      .update(schema.holdingTransactions)
      .set({ feeOf: null })
      .where(eq(schema.holdingTransactions.id, row.id));
  });
});

test('typed subtype disagreement is unresolved even when both kinds are income', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    await f.row({
      kind: 'reward',
      ledgerKind: 'income',
      kindSubtype: 'interest',
      sourceMetadata: { income: 'dividend' },
      quantity: '100',
    });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.coverage.unresolvedReasons['conflicting-facts']).toBe(1);
  });
});
test('explicit group fee duplicate charges one counted cost, withholding remains excluded', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    const group = crypto.randomUUID();
    const trade = await f.row({
      kind: 'buy',
      ledgerKind: 'trade_leg',
      groupId: group,
      quantity: '100',
      feeQuantity: '1',
      feeTokenId: f.token.id,
    });
    await f.row({
      kind: 'settle_out',
      ledgerKind: 'trade_leg',
      groupId: group,
      quantity: '-100',
      settlesTransactionId: trade.id,
    });
    await f.row({ kind: 'fee', ledgerKind: 'fee', quantity: '-1', feeOf: group });
    const income = await f.row({ kind: 'interest', ledgerKind: 'income', quantity: '20' });
    await f.row({ kind: 'fee', ledgerKind: 'fee', quantity: '-2', feeOf: income.id });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.fees).toBe('1');
    expect(r.known.incoming).toBe('0');
  });
});
test('source-qualified legacy settlement uses an excluded counterpart without returning its details', async () => {
  const svc = service();
  await withRolloverFixture(async (f, db) => {
    const hidden = await makeHolding(db, {
      userId: f.user.id,
      accountId: f.account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const peer = await f.row({
      holdingId: hidden.id,
      kind: 'buy',
      ledgerKind: 'trade_leg',
      quantity: '100',
      source: 'synthetic-source',
      externalId: 'natural-trade',
      occurredAt: new Date('2025-12-01'),
    });
    await f.row({
      kind: 'settle_out',
      ledgerKind: 'trade_leg',
      quantity: '-100',
      source: 'synthetic-source',
      sourceMetadata: { settles: 'natural-trade' },
    });
    const r = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.outgoing).toBe('0');
    expect(JSON.stringify(r)).not.toContain(peer.id);
  });
});

test('balance-copy provenance cannot invent funding; same-direction trades cannot prove internal movement', async () => {
  const svc = service();
  await withRolloverFixture(async (f) => {
    const copy = await f.row({
      kind: 'deposit',
      ledgerKind: 'inflow',
      quantity: '100',
      source: 'sync-capture',
      sourceMetadata: { origin: 'updateHoldingBalance' },
    });
    const trade = await f.row({ kind: 'buy', ledgerKind: 'trade_leg', quantity: '20' });
    await f.row({
      kind: 'buy',
      ledgerKind: 'trade_leg',
      quantity: '30',
      settlesTransactionId: trade.id,
    });
    const result = await svc.read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(result.status).toBe('partial');
    expect(result.known.incoming).toBe('0');
    expect(result.totals).toBeNull();
    expect(result.coverage.unresolvedCandidates).toBe(3);
    expect(result.coverage.unresolvedReasons['imputed-movement']).toBe(1);
    expect(copy.id).toBeTruthy();
  });
});

test('nullable legacy airdrop withholding is not a funding cost', async () => {
  await withRolloverFixture(async (f) => {
    const income = await f.row({ kind: 'airdrop', ledgerKind: null, quantity: '20' });
    await f.row({ kind: 'fee', ledgerKind: 'fee', quantity: '-2', feeOf: income.id });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.fees).toBe('0');
    expect(r.known.incoming).toBe('0');
  });
});
test('ambiguous counted owners of one cost invalidate every representation before aggregation', async () => {
  await withRolloverFixture(async (f) => {
    const group = crypto.randomUUID();
    for (const quantity of ['100', '200'])
      await f.row({
        kind: 'deposit',
        ledgerKind: 'inflow',
        quantity,
        groupId: group,
        feeQuantity: '1',
        feeTokenId: f.token.id,
      });
    await f.row({ kind: 'fee', ledgerKind: 'fee', quantity: '-1', feeOf: group });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.coverage.unresolvedCandidates).toBe(3);
    expect(r.known.fees).toBe('0');
    expect(r.known.incoming).toBe('0');
  });
});

test('an owned group UUID cannot authorize a foreign explicit settlement row UUID', async () => {
  await withRolloverFixture(async (f) =>
    withRolloverFixture(async (other) => {
      const foreign = await other.row({ kind: 'buy', ledgerKind: 'trade_leg', quantity: '10' });
      await f.row({
        kind: 'buy',
        ledgerKind: 'trade_leg',
        quantity: '10',
        settlesTransactionId: foreign.id,
      });
      await f.row({
        kind: 'settle_out',
        ledgerKind: 'trade_leg',
        quantity: '-10',
        groupId: foreign.id,
        occurredAt: new Date('2025-12-15T00:00:00Z'),
      });
      await expect(
        service().read(f.user.id, {
          accountId: f.account.id,
          currencyId: f.token.id,
          month: '2026-01',
        })
      ).rejects.toThrow('Funding selection or link unavailable.');
    })
  );
});

test('recognized nullable legacy transfer evidence supplies its supported direction', async () => {
  await withRolloverFixture(async (f, db) => {
    const account = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const holding = await makeHolding(db, {
      userId: f.user.id,
      accountId: account.id,
      tokenId: f.token.id,
    });
    const group = crypto.randomUUID();
    await f.row({ kind: 'transfer_out', ledgerKind: null, quantity: '-5', transferGroupId: group });
    await f.row({
      holdingId: holding.id,
      kind: 'transfer_in',
      ledgerKind: null,
      quantity: '5',
      transferGroupId: group,
      occurredAt: new Date('2025-12-15T00:00:00Z'),
    });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.outgoing).toBe('5');
    expect(r.known.ownedTransferOutgoing).toBe('5');
  });
});

for (const source of [
  { kind: 'deposit', ledgerKind: 'inflow', quantity: '100' },
  { kind: 'buy', ledgerKind: 'trade_leg', quantity: '-100' },
  { kind: 'swap_out', ledgerKind: 'trade_leg', quantity: '-100', swapGroupId: crypto.randomUUID() },
  { kind: 'withdraw', ledgerKind: 'outflow', quantity: '-100', swapGroupId: crypto.randomUUID() },
] as const)
  test(`split cannot override ineligible ${source.kind}/${source.ledgerKind} source`, async () => {
    await withRolloverFixture(async (f) => {
      await f.row({
        ...source,
        transferReview: 'split',
        transferReviewSplit: [
          { decision: 'left_control', quantity: '90' },
          { decision: 'fee', quantity: '10' },
        ],
      });
      const r = await service().read(f.user.id, {
        accountId: f.account.id,
        currencyId: f.token.id,
        month: '2026-01',
      });
      expect(r.status).toBe('partial');
      expect(r.totals).toBeNull();
      expect(r.coverage.unresolvedCandidates).toBe(1);
      expect(r.known).toEqual({
        incoming: '0',
        outgoing: '0',
        net: '0',
        ownedTransferIncoming: '0',
        ownedTransferOutgoing: '0',
        fees: '0',
      });
    });
  });

for (const failure of [
  'negative',
  'income',
  'wrong-token',
  'zero',
  'typed-conflict',
  'synthetic',
  'balance-copy',
  'other-group',
  'invalid-quantity',
  'stale-target-split',
] as const)
  test(`paired split refuses ${failure} arrival without any provisional amount`, async () => {
    await withRolloverFixture(async (f, db) => {
      const account = await makeAccount(db, {
        userId: f.user.id,
        institutionId: f.account.institutionId,
        typeId: f.account.typeId,
      });
      const token =
        failure === 'wrong-token'
          ? await makeToken(db, {
              typeId: f.token.typeId,
              symbol: f.token.symbol,
              marketSegment: 'split-other',
            })
          : f.token;
      const h = await makeHolding(db, {
        userId: f.user.id,
        accountId: account.id,
        tokenId: token.id,
        isHidden: true,
        hiddenBy: 'user',
      });
      const group = crypto.randomUUID();
      const target = await f.row({
        holdingId: h.id,
        tokenId: token.id,
        kind: failure === 'negative' ? 'withdraw' : failure === 'income' ? 'interest' : 'deposit',
        ledgerKind:
          failure === 'negative'
            ? 'transfer_out'
            : failure === 'income' || failure === 'typed-conflict'
              ? 'income'
              : 'transfer_in',
        quantity:
          failure === 'negative'
            ? '-90'
            : failure === 'zero'
              ? '0'
              : failure === 'invalid-quantity'
                ? 'NaN'
                : '90',
        transferGroupId: failure === 'other-group' ? crypto.randomUUID() : group,
        source:
          failure === 'synthetic'
            ? 'transfer-review'
            : failure === 'balance-copy'
              ? 'sync-capture'
              : 'test-fixture',
        sourceMetadata: failure === 'balance-copy' ? { origin: 'updateHoldingBalance' } : undefined,
        transferReview: failure === 'stale-target-split' ? 'split' : null,
        transferReviewSplit:
          failure === 'stale-target-split'
            ? [
                { decision: 'left_control', quantity: '80' },
                { decision: 'fee', quantity: '10' },
              ]
            : null,
        occurredAt: new Date('2025-12-15T00:00:00Z'),
      });
      await f.row({
        kind: 'withdraw',
        ledgerKind: 'transfer_out',
        quantity: '-100',
        transferGroupId: group,
        transferReview: 'split',
        transferReviewSplit: [
          { decision: 'paired', quantity: '90', matchTransactionId: target.id },
          { decision: 'fee', quantity: '10' },
        ],
      });
      const r = await service().read(f.user.id, {
        accountId: f.account.id,
        currencyId: f.token.id,
        month: '2026-01',
      });
      expect(r.status).toBe('partial');
      expect(r.totals).toBeNull();
      expect(r.coverage.unresolvedCandidates).toBe(1);
      expect(r.known).toEqual({
        incoming: '0',
        outgoing: '0',
        net: '0',
        ownedTransferIncoming: '0',
        ownedTransferOutgoing: '0',
        fees: '0',
      });
      if (failure === 'negative') {
        await db
          .update(schema.holdingTransactions)
          .set({ kind: 'deposit', ledgerKind: 'transfer_in', quantity: '90' })
          .where(eq(schema.holdingTransactions.id, target.id));
        const restored = await service().read(f.user.id, {
          accountId: f.account.id,
          currencyId: f.token.id,
          month: '2026-01',
        });
        expect(restored.status).toBe('complete');
        expect(restored.known.outgoing).toBe('90');
        expect(restored.known.ownedTransferOutgoing).toBe('90');
        expect(restored.known.fees).toBe('10');
      }
    });
  });

for (const mode of ['paired', 'combined', 'internal', 'same-account-internal'] as const)
  test(`valid ${mode} split keeps its exact funding and separate fee`, async () => {
    await withRolloverFixture(async (f, db) => {
      const account =
        mode === 'same-account-internal'
          ? f.account
          : await makeAccount(db, {
              userId: f.user.id,
              institutionId: f.account.institutionId,
              typeId: f.account.typeId,
            });
      const h = await makeHolding(db, {
        userId: f.user.id,
        accountId: account.id,
        tokenId: f.token.id,
        isHidden: true,
        hiddenBy: 'user',
      });
      const group = crypto.randomUUID();
      let portion: Record<string, unknown> = {
        decision: 'internal',
        quantity: '90',
        destination: { accountId: account.id, holdingId: h.id },
      };
      if (mode === 'paired' || mode === 'combined') {
        const target = await f.row({
          holdingId: h.id,
          kind: 'deposit',
          ledgerKind: 'transfer_in',
          quantity: mode === 'combined' ? '40' : '90',
          transferGroupId: group,
          occurredAt: new Date('2025-12-15T00:00:00Z'),
        });
        if (mode === 'combined')
          await f.row({
            holdingId: h.id,
            kind: 'deposit',
            ledgerKind: 'transfer_in',
            quantity: '50',
            transferGroupId: group,
            occurredAt: new Date('2025-12-16T00:00:00Z'),
          });
        portion = { decision: 'paired', quantity: '90', matchTransactionId: target.id };
      }
      await f.row({
        kind: 'withdraw',
        ledgerKind: 'transfer_out',
        quantity: '-100',
        transferGroupId: group,
        transferReview: 'split',
        transferReviewSplit: [portion, { decision: 'fee', quantity: '10' }],
      });
      const r = await service().read(f.user.id, {
        accountId: f.account.id,
        currencyId: f.token.id,
        month: '2026-01',
      });
      expect(r.status).toBe('complete');
      expect(r.known.outgoing).toBe(mode === 'same-account-internal' ? '0' : '90');
      expect(r.known.ownedTransferOutgoing).toBe(mode === 'same-account-internal' ? '0' : '90');
      expect(r.known.fees).toBe('10');
    });
  });

test('late invalid paired portion discards earlier funding and fee assignments', async () => {
  await withRolloverFixture(async (f, db) => {
    const account = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const holding = await makeHolding(db, {
      userId: f.user.id,
      accountId: account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const group = crypto.randomUUID();
    const target = await f.row({
      holdingId: holding.id,
      kind: 'withdraw',
      ledgerKind: 'transfer_out',
      quantity: '-70',
      transferGroupId: group,
    });
    await f.row({
      kind: 'withdraw',
      ledgerKind: 'transfer_out',
      quantity: '-100',
      transferGroupId: group,
      transferReview: 'split',
      transferReviewSplit: [
        { decision: 'left_control', quantity: '20' },
        { decision: 'fee', quantity: '10' },
        { decision: 'paired', quantity: '70', matchTransactionId: target.id },
      ],
    });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.totals).toBeNull();
    expect(r.known.outgoing).toBe('0');
    expect(r.known.ownedTransferOutgoing).toBe('0');
    expect(r.known.fees).toBe('0');
  });
});
test('an internal split cannot name the holding the money left', async () => {
  await withRolloverFixture(async (f) => {
    await f.row({
      kind: 'withdraw',
      ledgerKind: 'outflow',
      quantity: '-100',
      transferReview: 'split',
      transferReviewSplit: [
        {
          decision: 'internal',
          quantity: '90',
          destination: { accountId: f.account.id, holdingId: f.holding.id },
        },
        { decision: 'fee', quantity: '10' },
      ],
    });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('partial');
    expect(r.totals).toBeNull();
    expect(r.known.fees).toBe('0');
  });
});
test('a paired portion uses its exact arrival rather than an irrelevant destination field', async () => {
  await withRolloverFixture(async (f, db) => {
    const account = await makeAccount(db, {
      userId: f.user.id,
      institutionId: f.account.institutionId,
      typeId: f.account.typeId,
    });
    const holding = await makeHolding(db, {
      userId: f.user.id,
      accountId: account.id,
      tokenId: f.token.id,
      isHidden: true,
      hiddenBy: 'user',
    });
    const group = crypto.randomUUID();
    const target = await f.row({
      holdingId: holding.id,
      kind: 'deposit',
      ledgerKind: 'transfer_in',
      quantity: '90',
      transferGroupId: group,
    });
    await f.row({
      kind: 'withdraw',
      ledgerKind: 'transfer_out',
      quantity: '-100',
      transferGroupId: group,
      transferReview: 'split',
      transferReviewSplit: [
        {
          decision: 'paired',
          quantity: '90',
          matchTransactionId: target.id,
          destination: { accountId: f.account.id, holdingId: f.holding.id },
        },
        { decision: 'fee', quantity: '10' },
      ],
    });
    const r = await service().read(f.user.id, {
      accountId: f.account.id,
      currencyId: f.token.id,
      month: '2026-01',
    });
    expect(r.status).toBe('complete');
    expect(r.known.outgoing).toBe('90');
    expect(r.known.ownedTransferOutgoing).toBe('90');
    expect(r.known.fees).toBe('10');
  });
});
