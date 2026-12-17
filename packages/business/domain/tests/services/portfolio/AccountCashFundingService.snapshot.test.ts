import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { client } from '@scani/db/connection';
import * as schema from '@scani/db/schema';
import { eq, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { HoldingTransactionRepository } from '../../../src/repositories/HoldingTransactionRepository';
import { AccountCashFundingService } from '../../../src/services/portfolio/AccountCashFundingService';
import { makeAccount, makeHolding } from '../../../test/helpers/factories-extra';
import { withRolloverFixture } from '../../../test/helpers/rollover';

afterEach(() => setSystemTime());
for (const change of ['import', 'hide', 'scam', 'match'] as const)
  test(`committed separate-connection ${change} yields one old or new snapshot`, async () => {
    await withRolloverFixture(async (f, db) => {
      const group = crypto.randomUUID();
      const other = await makeAccount(db, {
        userId: f.user.id,
        institutionId: f.account.institutionId,
        typeId: f.account.typeId,
      });
      const holding = await makeHolding(db, {
        userId: f.user.id,
        accountId: other.id,
        tokenId: f.token.id,
      });
      await f.row({
        kind: 'transfer_out',
        ledgerKind: 'transfer_out',
        quantity: '-100',
        transferGroupId: group,
      });
      await f.row({
        kind: 'transfer_in',
        ledgerKind: 'transfer_in',
        quantity: '100',
        transferGroupId: group,
        holdingId: holding.id,
        occurredAt: new Date('2025-12-15'),
      });
      const repo = Container.get(HoldingTransactionRepository);
      const original = repo.findCashFundingCandidates.bind(repo);
      let fired = false,
        readerPid = 0,
        writerPid = 0;
      const spy = spyOn(repo, 'findCashFundingCandidates').mockImplementation(async (input, tx) => {
        const [mode] = await tx.execute(
          sql`select pg_backend_pid() pid,current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') read_only`
        );
        readerPid = Number(mode!.pid);
        expect(mode).toMatchObject({ isolation: 'repeatable read', read_only: 'on' });
        const result = await original(input, tx);
        if (!fired) {
          fired = true;
          await db.transaction(async (writer) => {
            writerPid = Number((await writer.execute(sql`select pg_backend_pid() pid`))[0]!.pid);
            expect(writerPid).not.toBe(readerPid);
            if (change === 'import')
              await writer.insert(schema.holdingTransactions).values({
                userId: f.user.id,
                holdingId: f.holding.id,
                tokenId: f.token.id,
                kind: 'deposit',
                ledgerKind: 'inflow',
                quantity: '900',
                source: 'file-import',
                externalId: crypto.randomUUID(),
                occurredAt: new Date('2026-01-15T00:00:00Z'),
              });
            if (change === 'hide')
              await writer
                .update(schema.holdings)
                .set({ isHidden: true, hiddenBy: 'user' })
                .where(eq(schema.holdings.id, f.holding.id));
            if (change === 'scam')
              await writer
                .insert(schema.userTokenScamVerdicts)
                .values({ userId: f.user.id, tokenId: f.token.id, verdict: 'scam' });
            if (change === 'match')
              await writer
                .update(schema.holdings)
                .set({ accountId: f.account.id })
                .where(eq(schema.holdings.id, holding.id));
          });
        }
        return result;
      });
      const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
      try {
        const old = await new AccountCashFundingService().read(f.user.id, input);
        expect(fired).toBe(true);
        expect(old.known.outgoing).toBe('100');
        expect(old.known.ownedTransferOutgoing).toBe('100');
        expect(old.known.incoming).toBe('0');
      } finally {
        spy.mockRestore();
      }
      const fresh = await new AccountCashFundingService().read(f.user.id, input);
      expect(fresh.known.outgoing).toBe(change === 'import' ? '100' : '0');
      expect(fresh.known.incoming).toBe(change === 'import' ? '900' : '0');
    });
  });
test('current UTC capture includes T, excludes future, and preserves month-start/end semantics', async () => {
  setSystemTime(new Date('2026-03-01T00:00:00Z'));
  await withRolloverFixture(async (f) => {
    await f.row({
      kind: 'deposit',
      ledgerKind: 'inflow',
      quantity: '3',
      occurredAt: new Date('2026-03-01T00:00:00Z'),
    });
    await f.row({
      kind: 'deposit',
      ledgerKind: 'inflow',
      quantity: '99',
      occurredAt: new Date('2026-03-01T00:00:00.001Z'),
    });
    await f.row({
      kind: 'deposit',
      ledgerKind: 'inflow',
      quantity: '7',
      occurredAt: new Date('2024-02-29T23:59:59.999Z'),
    });
    const svc = new AccountCashFundingService();
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-03' };
    const current = await svc.read(f.user.id, input);
    expect(current.known.incoming).toBe('3');
    expect(current.window.durationMs).toBe(0);
    expect(current.window.effectiveToInclusive).toBe(true);
    const historical = await svc.read(f.user.id, { ...input, month: '2024-02' });
    expect(historical.known.incoming).toBe('7');
    expect(historical.window.durationMs).toBe(29 * 86400000);
    expect(historical.window.effectiveToInclusive).toBe(false);
  });
});
test('actual blocked statement refuses within read deadline plus bounded cleanup; shared pool remains healthy', async () => {
  await withRolloverFixture(async (f) => {
    const repo = Container.get(HoldingTransactionRepository);
    let pid = 0;
    const spy = spyOn(repo, 'findCashFundingCandidates').mockImplementation(async (_input, tx) => {
      pid = Number((await tx.execute(sql`select pg_backend_pid() pid`))[0]!.pid);
      await tx.execute(sql`select pg_sleep(30)`);
      return [];
    });
    const start = performance.now();
    try {
      await expect(
        new AccountCashFundingService().read(f.user.id, {
          accountId: f.account.id,
          currencyId: f.token.id,
          month: '2026-01',
        })
      ).rejects.toThrow('Recorded funding is unavailable. Please try again.');
    } finally {
      spy.mockRestore();
    }
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(6000);
    expect(
      (await client`select exists(select 1 from pg_stat_activity where pid=${pid}) present`)[0]!
        .present
    ).toBe(false);
    expect((await client`select 1 healthy`)[0]!.healthy).toBe(1);
    expect(
      (
        await new AccountCashFundingService().read(f.user.id, {
          accountId: f.account.id,
          currencyId: f.token.id,
          month: '2026-01',
        })
      ).status
    ).toBe('complete');
    console.log(
      JSON.stringify({
        control: 'actual-service-deadline',
        elapsedMs: elapsed,
        pidReleased: true,
        healthyNext: true,
        readMs: 5000,
        cleanupReserveMs: 1000,
      })
    );
  });
});
test('actual service starts while every shared pool slot is reserved', async () => {
  await withRolloverFixture(async (f) => {
    const held = await Promise.all(
      Array.from({ length: client.options.max }, () => client.reserve())
    );
    try {
      const r = await new AccountCashFundingService().read(f.user.id, {
        accountId: f.account.id,
        currencyId: f.token.id,
        month: '2026-01',
      });
      expect(r.status).toBe('complete');
    } finally {
      for (const h of held) h.release();
    }
  });
});
test('work W is complete; W+1 refuses instead of reporting truncated cash', async () => {
  await withRolloverFixture(async (f, db) => {
    await db.execute(sql`insert into holding_transactions(user_id,holding_id,token_id,kind,quantity,occurred_at,external_id,source,ledger_kind)
   select ${f.user.id}::uuid,${f.holding.id}::uuid,${f.token.id}::uuid,'deposit','1','2026-01-15'::timestamptz,'dense-'||g,repeat('x',4096),'inflow' from generate_series(1,4096) g`);
    const svc = new AccountCashFundingService();
    const input = { accountId: f.account.id, currencyId: f.token.id, month: '2026-01' };
    const start = performance.now();
    const r = await svc.read(f.user.id, input);
    expect(r.status).toBe('complete');
    expect(r.known.incoming).toBe('4096');
    const ms = performance.now() - start;
    expect(ms).toBeLessThan(5000);
    await f.row({ kind: 'deposit', ledgerKind: 'inflow', quantity: '1' });
    await expect(svc.read(f.user.id, input)).rejects.toThrow(
      'Recorded funding is unavailable. Please try again.'
    );
    console.log(
      JSON.stringify({
        control: 'full-service-dense-W4096',
        elapsedMs: ms,
        completeAmount: '4096',
        overflowRefused: true,
      })
    );
  });
}, 30000);
