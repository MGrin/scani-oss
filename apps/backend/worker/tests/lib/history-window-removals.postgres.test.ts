import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { RollupPortfolioValueDailyUseCase } from '@scani/domain/use-cases';
import { PORTFOLIO_HISTORY_LOOKBACK_DAYS, rebuildWindowDays } from '@scani/jobs';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { makeToken } from '../../../../../packages/business/domain/test/helpers/factories-extra';
import {
  boundToHistory,
  handleMemoryStop,
  RollupMemoryStop,
  runChunkedRollup,
} from '../../src/processors/portfolio-history-backfill';
import {
  ago,
  dailyPrices,
  daysMoved,
  expectSameAsWhole,
  type Holding,
  historyTests,
  type Job,
  pending,
  portfolio,
  queue,
  rebuild,
  remove,
  rows,
  seeded,
  stored,
  utcDay,
  wholeJob,
} from './history-window';

historyTests();

describe('a removal rebuilds from the first day it moves, and no day is left behind', () => {
  test('a holding shares were sent to and sent on from', async () => {
    const p = await portfolio();
    const through = await p.holding('snapshot', 20);
    const last = await p.holding('feed', 10);
    const [into, out] = [randomUUID(), randomUUID()];
    await p.move(p.first, 'withdraw', '-40', 20, { transferGroupId: into });
    await p.move(through, 'deposit', '40', 20, { transferGroupId: into });
    await p.move(through, 'withdraw', '-30', 10, { transferGroupId: out });
    await p.move(last, 'deposit', '30', 10, { transferGroupId: out });
    await rebuild(wholeJob(p.userId));
    const before = await stored(p.userId);

    expect(await remove(p.userId, through.id)).toBe(utcDay(ago(20)));
    const days = await expectSameAsWhole(p.userId);

    const moved = daysMoved(before, await stored(p.userId), new Set([through.id]));
    expect(moved[0]).toBe(utcDay(ago(20)));
    // The cost the shares brought with them is gone from the holding they went to.
    const cost = (at: Awaited<ReturnType<typeof stored>>) =>
      at.get(`${utcDay(ago(5))} holding ${last.id}`)?.costBasis;
    expect(cost(await stored(p.userId))).not.toBe(cost(before));
    expect(days).toEqual({ narrow: 21, whole: 62 });
  });

  test('a holding whose first record is the arrival of money that left days before', async () => {
    const p = await portfolio();
    const late = await p.holding('feed', 8);
    const transferGroupId = randomUUID();
    await p.move(p.first, 'withdraw', '-40', 12, {
      transferGroupId,
      transferReview: 'internal',
      transferReviewSource: 'user',
    });
    await p.move(late, 'deposit', '40', 8, { transferGroupId });
    await rebuild(wholeJob(p.userId));
    const before = await stored(p.userId);

    // In transit from day 12, so the days before its own first record move too.
    const fromDay = await remove(p.userId, late.id);
    await expectSameAsWhole(p.userId);
    expect(daysMoved(before, await stored(p.userId), new Set([late.id]))[0]).toBe(utcDay(ago(12)));
    expect(fromDay).toBe(utcDay(ago(12)));
  });

  test('a holding whose trade was paid from a cash holding', async () => {
    const p = await portfolio();
    const cash = await p.holding('feed', 40, p.usdId);
    await p.move(cash, 'deposit', '5000', 40);
    const bought = await p.holding('snapshot', 15);
    const trade = await p.move(bought, 'buy', '10', 15);
    await p.move(cash, 'settle_out', '-1850', 15, { settlesTransactionId: trade.id });
    await p.read(cash, '3150', 5);
    await rebuild(wholeJob(p.userId));
    const before = await stored(p.userId);

    // The payment goes with the trade, and the cash before it is counted back across it.
    const fromDay = await remove(p.userId, bought.id);
    await expectSameAsWhole(p.userId);
    expect(daysMoved(before, await stored(p.userId), new Set([bought.id]))[0]).toBe(
      utcDay(ago(40))
    );
    expect(fromDay).toBe(utcDay(ago(40)));
  });

  test('a holding with no dated rows, from the day it was made', async () => {
    const p = await portfolio();
    const bare = await p.holding('snapshot', 9);
    await rebuild(wholeJob(p.userId));

    expect(await remove(p.userId, bare.id)).toBe(utcDay(ago(9)));
    expect((await expectSameAsWhole(p.userId)).narrow).toBe(10);
  });

  test('the oldest holding, whose days before the next one go', async () => {
    const p = await portfolio('snapshot');
    const next = await p.holding('feed', 7);
    await p.move(next, 'buy', '5', 7);
    await rebuild(wholeJob(p.userId));

    await remove(p.userId, p.first.id);
    await expectSameAsWhole(p.userId);
    const oldest = [...(await stored(p.userId)).keys()].sort()[0]?.slice(0, 10);
    expect(oldest).toBe(utcDay(ago(8)));
  });

  test('two removed while a rebuild runs', async () => {
    const p = await portfolio();
    const older = await p.holding('feed', 35);
    await p.move(older, 'buy', '5', 35);
    const newer = await p.holding('snapshot', 6);
    await p.move(newer, 'buy', '3', 6);
    const running = wholeJob(p.userId);

    await rebuild(running, async (daysDone) => {
      if (daysDone !== 30) return;
      await remove(p.userId, newer.id);
      await remove(p.userId, older.id);
    });

    expect(await expectSameAsWhole(p.userId)).toEqual({ narrow: 7 + 36, whole: 62 });
  });
});

describe('rebuilds stopped by low memory', () => {
  /** A job as the worker runs it: on from its saved offset, and after `stopAt` days out of memory. */
  const run = async (job: Job, stopAt?: number): Promise<number> => {
    job.state = 'active';
    const data = await boundToHistory(job.data);
    const start = data.rollupProgress ?? { anchor: new Date().toISOString(), nextDayOffset: 0 };
    const days = rebuildWindowDays(data.lookbackDays, data.fromDay, new Date(start.anchor));
    const walked = await runChunkedRollup(data.userId, days, start, {
      rollup: (opts) => Container.get(RollupPortfolioValueDailyUseCase).execute(opts),
      saveProgress: async () => {},
      onChunk: async () => {},
      memoryStopReason: (from) => (from === stopAt ? 'worker RSS is over' : null),
    }).catch(async (error: unknown) => {
      if (!(error instanceof RollupMemoryStop)) throw error;
      await handleMemoryStop(data, start.anchor, error, queue());
      return { daysComputed: error.nextDayOffset };
    });
    job.state = 'completed';
    return walked.daysComputed;
  };

  test('two of one user, each with days of its own left, leave no day behind', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    const late = await p.holding('feed', 55);
    await p.move(late, 'buy', '3', 55);
    const asked = (requestId: string, lookbackDays: number): Job => ({
      data: { userId: p.userId, requestId, tokenIds: [], lookbackDays },
      state: 'delayed',
    });

    // The narrow one stops first, and the whole one before the rest of that has run.
    await run(asked('tx-import', 45), 30);
    await run(asked('mutation-1', PORTFOLIO_HISTORY_LOOKBACK_DAYS), 30);

    let walked = 0;
    for (let job = pending()[0]; job; job = pending()[0]) walked += await run(job);
    expect(walked).toBe(32);
    await expectSameAsWhole(p.userId);
  });
});

describe('a removal from a random portfolio leaves no day behind', () => {
  // Of 180 seeds tried, those where the start day used before left days wrong.
  for (const seed of [16, 43, 87, 93, 103, 113, 120, 165, 176]) {
    test(`seed ${seed}`, async () => {
      const random = seeded(seed);
      const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
      const pick = <T>(from: readonly T[]) => from[int(0, from.length - 1)] as T;
      const db = getDb();
      const p = await portfolio(pick(['feed', 'snapshot'] as const));
      if (random() < 0.3) {
        await db
          .update(schema.users)
          .set({ costBasisMethod: 'uk_section_104' })
          .where(eq(schema.users.id, p.userId));
      }
      const other = await makeToken(db);
      rows.tokens.push(other.id);
      await dailyPrices(other.id, p.usdId, 71, (days) => 50 + (days % 7));

      // The first three are old, the rest young: a young one is removed.
      const holdings: Holding[] = [p.first];
      const made = new Map([[p.first.id, 60]]);
      const count = int(3, 6);
      for (let i = 0; i < count; i++) {
        const daysAgo = i < 2 ? int(25, 55) : int(3, 14);
        const kind = pick(['feed', 'snapshot'] as const);
        const tokenId = i === 0 ? p.usdId : pick([undefined, undefined, other.id, p.usdId]);
        const holding = await p.holding(kind, daysAgo, tokenId);
        made.set(holding.id, daysAgo);
        holdings.push(holding);
      }
      const but = (one: Holding) => holdings.filter((h) => h.id !== one.id);
      /** That day, or the day the holding was made when that is later. */
      const on = (h: Holding, daysAgo: number) =>
        Math.min(Math.max(1, daysAgo), made.get(h.id) as number);

      for (let i = 0; i < int(5, 11); i++) {
        const from = pick(holdings);
        const day = on(from, int(1, 50));
        const amount = int(1, 30);
        const what = random();
        if (what < 0.35) {
          const likely = but(from).filter((h) => h.tokenId === from.tokenId || random() < 0.2);
          const to = pick([...likely, ...but(from).slice(0, 1)]);
          const transferGroupId = randomUUID();
          const answer =
            random() < 0.5 ? { transferReview: 'internal', transferReviewSource: 'user' } : {};
          await p.move(from, 'withdraw', `-${amount}`, day, { transferGroupId, ...answer });
          await p.move(to, 'deposit', `${amount}`, on(to, day - int(-1, 9)), { transferGroupId });
        } else if (what < 0.65) {
          const cash = pick(but(from));
          const trade = await p.move(from, 'buy', `${amount}`, day);
          const settles = { settlesTransactionId: trade.id };
          await p.move(cash, 'settle_out', `-${amount * 9}`, on(cash, day - int(0, 2)), settles);
          if (random() < 0.3) await p.move(pick(but(from)), 'fee', '-1', day, settles);
        } else if (what < 0.85) {
          const kind = pick(['buy', 'reward', 'deposit', 'opening_balance', 'correction']);
          await p.move(from, kind, `${amount}`, day);
        } else {
          await p.move(from, 'sell', `-${amount}`, day);
        }
      }
      for (const h of holdings) {
        const days = new Set(Array.from({ length: int(0, 2) }, () => on(h, int(1, 45))));
        for (const day of days) {
          await p.read(h, String(int(random() < 0.15 ? -20 : 0, 200)), day);
        }
      }
      await rebuild(wholeJob(p.userId));

      const gone = new Set(Array.from({ length: int(1, 2) }, () => pick(holdings.slice(3)).id));
      await remove(p.userId, ...gone);
      await expectSameAsWhole(p.userId, gone);
    });
  }
});
