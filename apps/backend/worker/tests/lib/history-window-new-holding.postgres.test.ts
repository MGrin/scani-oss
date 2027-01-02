import { describe, expect, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { PORTFOLIO_HISTORY_LOOKBACK_DAYS } from '@scani/jobs';
import { eq } from 'drizzle-orm';
import { makeToken } from '../../../../../packages/business/domain/test/helpers/factories-extra';
import { afterLedgerRows } from '../../src/lib/after-ledger-rows';
import {
  ago,
  dailyPrices,
  expectSameAsWhole,
  historyTests,
  type Job,
  jobs,
  pending,
  portfolio,
  rebuild,
  rows,
  wholeJob,
} from './history-window';

historyTests();

describe('a new holding is rebuilt in full once', () => {
  const ledgerWrite = async (
    userId: string,
    earliest: Date | null = new Date(),
    readBy: 'import' | 'balance-sync' = 'balance-sync'
  ) => {
    const known = new Set(jobs.keys());
    await afterLedgerRows(
      { userId, accountId: 'account', source: 'test' },
      {
        transactions: 1,
        earliestWrittenAt: earliest?.toISOString() ?? null,
        warnings: [],
        warningDetails: [],
      },
      readBy
    );
    return [...jobs].filter(([id]) => !known.has(id)).map(([, job]) => job);
  };
  type Portfolio = Awaited<ReturnType<typeof portfolio>>;
  /** A feed holding made now, as a sync or an import finds it. */
  const found = async (p: Portfolio, tokenId?: string) => {
    const added = await p.holding('feed', 0, tokenId);
    await getDb()
      .update(schema.holdings)
      .set({ createdAt: new Date() })
      .where(eq(schema.holdings.id, added.id));
    return added;
  };
  /** Runs what is queued, then forgets it, as an hour that passed would. */
  const runQueued = async () => {
    for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
    jobs.clear();
  };

  test('the next sync of the same day reaches back to its first record only', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    const added = await found(p);
    await p.move(added, 'buy', '2', 30);

    const [once] = await ledgerWrite(p.userId);
    expect(once?.data.lookbackDays).toBe(PORTFOLIO_HISTORY_LOOKBACK_DAYS);
    // While it waits, and while it runs, the same rebuild is not asked for twice.
    expect(await ledgerWrite(p.userId)).toEqual([]);
    let during: Job[] = [];
    await rebuild(once as Job, async (daysDone) => {
      if (daysDone === 30) during = await ledgerWrite(p.userId);
    });
    expect(during.map((job) => job.data.lookbackDays)).toEqual([38]);
    for (const job of pending()) await rebuild(job);

    jobs.clear();
    const [next] = await ledgerWrite(p.userId);
    // 30 days back to its first record, and the week every written row gets.
    expect(next?.data.lookbackDays).toBe(38);
    await expectSameAsWhole(p.userId);
  });

  test('one whose first record is a day old asks for a few days', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    const added = await found(p);
    await p.move(added, 'buy', '2', 1);
    expect((await ledgerWrite(p.userId, ago(1)))[0]?.data.lookbackDays).toBe(
      PORTFOLIO_HISTORY_LOOKBACK_DAYS
    );
    await runQueued();

    const [next] = await ledgerWrite(p.userId);
    expect(next?.data.lookbackDays).toBe(9);
    await expectSameAsWhole(p.userId);
  });

  test('its rows come after its rebuild, and the retry that finds them writes none', async () => {
    const p = await portfolio();
    const added = await found(p);
    await rebuild(wholeJob(p.userId));
    // The first attempt stored them and stopped before it asked for a rebuild.
    await p.move(added, 'buy', '2', 30);

    await ledgerWrite(p.userId, null, 'import');
    expect((await expectSameAsWhole(p.userId)).narrow).toBe(38);
  });

  for (const readBy of ['balance-sync', 'import'] as const) {
    test(`a row between its records comes later, by ${readBy}`, async () => {
      const p = await portfolio();
      const added = await found(p);
      await p.move(added, 'buy', '7', 40);
      await p.read(added, '10', 0);
      await ledgerWrite(p.userId, ago(40), readBy);
      await runQueued();
      // The balance before the reading is counted back across it, to day 40.
      await p.move(added, 'buy', '3', 5);

      await ledgerWrite(p.userId, ago(5), readBy);
      expect((await expectSameAsWhole(p.userId)).narrow).toBe(48);
    });
  }

  test('its prices come after its rebuild, from before its first record on', async () => {
    const p = await portfolio();
    const token = await makeToken(getDb());
    rows.tokens.push(token.id);
    const added = await found(p, token.id);
    await p.move(added, 'buy', '2', 40);
    await ledgerWrite(p.userId, ago(40));
    await runQueued();
    await dailyPrices(token.id, p.usdId, 50, (days) => 90 - days);
    await p.move(added, 'buy', '1', 1);

    await ledgerWrite(p.userId, ago(1));
    expect((await expectSameAsWhole(p.userId)).narrow).toBe(48);
  });

  test('control: one added after a rebuild began still gets its own', async () => {
    const p = await portfolio();
    let asked: Job[] = [];
    await rebuild(wholeJob(p.userId));
    const running = wholeJob(p.userId);
    jobs.set('running', running);
    await rebuild(running, async (daysDone) => {
      if (daysDone !== 30) return;
      const added = await found(p);
      await p.move(added, 'buy', '2', 50);
      asked = await ledgerWrite(p.userId);
    });
    expect(asked.map((job) => job.data.lookbackDays)).toEqual([PORTFOLIO_HISTORY_LOOKBACK_DAYS]);
    await expectSameAsWhole(p.userId);
  });
});
