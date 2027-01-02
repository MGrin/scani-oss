import { describe, expect, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { RollupPortfolioValueDailyUseCase } from '@scani/domain/use-cases';
import { PORTFOLIO_HISTORY_LOOKBACK_DAYS, rebuildWindowDays } from '@scani/jobs';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { makeToken } from '../../../../../packages/business/domain/test/helpers/factories-extra';
import { afterLedgerRows } from '../../src/lib/after-ledger-rows';
import { requestMissedHistory } from '../../src/lib/missed-history';
import {
  ago,
  DAY,
  daysMoved,
  expectSameAsWhole,
  historyTests,
  type Job,
  jobs,
  pending,
  portfolio,
  rebuild,
  rows,
  seeded,
  stored,
  utcDay,
  wholeJob,
} from './history-window';

historyTests();

describe('the night asks for old days that no other rebuild writes', () => {
  type Portfolio = Awaited<ReturnType<typeof portfolio>>;
  const ROLLUP_DAYS = 30;
  /** The nightly rollup of this user and what it asks for after it: the days of each request. */
  const night = async (p: Portfolio, now = new Date()): Promise<number[]> => {
    await Container.get(RollupPortfolioValueDailyUseCase).execute({
      userId: p.userId,
      lookbackDays: ROLLUP_DAYS,
    });
    const known = new Set(jobs.keys());
    await requestMissedHistory(ROLLUP_DAYS, now);
    return [...jobs]
      .filter(([id, job]) => !known.has(id) && job.data.userId === p.userId)
      .map(([, { data }]) => rebuildWindowDays(data.lookbackDays, data.fromDay, now));
  };
  /** Found by a sync yesterday, with a purchase 45 days back, and never rebuilt since. */
  const unfinished = async (p: Portfolio) => {
    const added = await p.holding('feed', 1);
    await p.move(added, 'buy', '2', 45);
    return added;
  };
  const token = async () => {
    const made = await makeToken(getDb());
    rows.tokens.push(made.id);
    return made;
  };
  /** Prices of the days from `from` to `to` days ago, at each day's end. */
  const closes = (tokenId: string, baseTokenId: string, from: number, to: number, price = 90) =>
    getDb()
      .insert(schema.tokenPrices)
      .values(
        Array.from({ length: from - to + 1 }, (_, i) => ({
          tokenId,
          baseTokenId,
          price: String(price + i),
          timestamp: new Date(ago(from - i).getTime() + DAY / 2 - 1),
          granularity: 'daily',
        }))
      );
  /** Runs what was asked for, expects a whole rebuild to move nothing, and a second night to ask nothing. */
  const expectSettled = async (p: Portfolio): Promise<number> => {
    for (const [id, job] of jobs) if (job.data.userId !== p.userId) jobs.delete(id);
    const { narrow } = await expectSameAsWhole(p.userId);
    jobs.clear();
    expect(await night(p)).toEqual([]);
    return narrow;
  };

  test('a new holding whose rebuild never finished', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    await unfinished(p);

    expect(await night(p)).toEqual([PORTFOLIO_HISTORY_LOOKBACK_DAYS]);
    await expectSettled(p);
  });

  test('a new holding with a record older than the full window', async () => {
    const p = await portfolio();
    const old = await token();
    await closes(old.id, p.usdId, 430, 1);
    await rebuild(wholeJob(p.userId));
    await p.move(await p.holding('feed', 1, old.id), 'buy', '2', 420);
    // Ends 20 days after that record, so it does not stand for the rebuild asked for.
    const waiting = wholeJob(p.userId);
    jobs.set('waiting', waiting);

    expect(await night(p)).toEqual([428]);
    jobs.delete('waiting');
    for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
    const sized = await stored(p.userId);
    await rebuild({ ...waiting, data: { ...waiting.data, lookbackDays: 500 } });
    expect(daysMoved(sized, await stored(p.userId))).toEqual([]);
  }, 60_000);

  describe('records older than the full window', () => {
    /** Found yesterday, with a purchase 480 days back. */
    const longAgo = async (startsAt?: Date) => {
      const p = await portfolio();
      const old = await token();
      await closes(old.id, p.usdId, 490, 1);
      await rebuild(wholeJob(p.userId));
      const added = await p.holding('feed', 1, old.id);
      if (startsAt) {
        await getDb()
          .update(schema.holdings)
          .set({ startsAt })
          .where(eq(schema.holdings.id, added.id));
      }
      await p.move(added, 'buy', '2', 480);
      return { p, added };
    };
    /** Runs what was asked for; a rebuild past every record moves nothing, and no later night asks. */
    const expectHealedOnce = async (p: Portfolio) => {
      for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
      jobs.clear();
      for (const nights of [0, 5]) {
        expect(await night(p, new Date(Date.now() + nights * DAY))).toEqual([]);
      }
      const sized = await stored(p.userId);
      const whole = wholeJob(p.userId);
      await rebuild({ ...whole, data: { ...whole.data, lookbackDays: 700 } });
      const all = await stored(p.userId);
      expect([...all.keys()].sort()[0]?.slice(0, 10)).toBe(utcDay(ago(481)));
      expect(daysMoved(sized, all)).toEqual([]);
    };

    test('a sync rebuilds the full window before the night comes', async () => {
      const { p, added } = await longAgo();
      await getDb()
        .update(schema.holdings)
        .set({ createdAt: new Date() })
        .where(eq(schema.holdings.id, added.id));
      await afterLedgerRows(
        { userId: p.userId, accountId: 'account', source: 'test' },
        {
          transactions: 1,
          earliestWrittenAt: new Date().toISOString(),
          warnings: [],
          warningDetails: [],
        },
        'balance-sync'
      );
      expect(pending().map((job) => job.data.lookbackDays)).toEqual([
        PORTFOLIO_HISTORY_LOOKBACK_DAYS,
      ]);
      for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
      jobs.clear();

      expect(await night(p)).toEqual([488]);
      await expectHealedOnce(p);
    }, 120_000);

    test('the rebuild the night asked for stops for good past the full window', async () => {
      const { p } = await longAgo();
      expect(await night(p)).toEqual([488]);
      const [stopped] = pending();
      await rebuild({ ...(stopped as Job), data: { ...(stopped as Job).data, lookbackDays: 420 } });
      jobs.clear();

      expect(await night(p)).toEqual([488]);
      await expectHealedOnce(p);
    }, 120_000);

    test('a start older than every record is not asked for again', async () => {
      const { p } = await longAgo(ago(600));

      expect(await night(p)).toEqual([488]);
      await expectHealedOnce(p);
    }, 120_000);
  });

  test('a rebuild that fails every time is asked for once a night, for a week', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    const added = await unfinished(p);
    await getDb()
      .update(schema.holdings)
      .set({ createdAt: new Date(Date.now() - DAY - DAY / 24) })
      .where(eq(schema.holdings.id, added.id));

    const asked: number[] = [];
    for (let nights = 0; nights < 10; nights++) {
      asked.push((await night(p, new Date(Date.now() + nights * DAY))).length);
      jobs.clear();
    }
    expect(asked).toEqual([1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
  });

  test('a rebuild that runs or waits is not asked for twice', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    await unfinished(p);
    jobs.set('waiting', wholeJob(p.userId));

    expect(await night(p)).toEqual([]);
    await expectSettled(p);
  });

  test('control: a new holding with no older record asks for nothing', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    await p.read(await p.holding('feed', 1), '5', 1);

    expect(await night(p)).toEqual([]);
  });

  test('a new holding whose prices came a day after its rebuild', async () => {
    const p = await portfolio();
    const late = await token();
    await p.move(await p.holding('feed', 1, late.id), 'buy', '2', 45);
    await rebuild(wholeJob(p.userId));
    await closes(late.id, p.usdId, 50, 1);

    // From its first record: on the days before it the price is worth nothing.
    expect(await night(p)).toEqual([46]);
    expect(await expectSettled(p)).toBe(46);
  });

  test('a gap in the prices of an older holding, from its first day on', async () => {
    const p = await portfolio();
    const gapped = await token();
    const held = await p.holding('feed', 50, gapped.id);
    await p.move(held, 'buy', '2', 50);
    await closes(gapped.id, p.usdId, 50, 44);
    await closes(gapped.id, p.usdId, 36, 1);
    await rebuild(wholeJob(p.userId));
    await closes(gapped.id, p.usdId, 41, 37, 300);

    expect(await night(p)).toEqual([42]);
    await expectSettled(p);
  });

  test('a price of the last day before a holding, which holds on its days without one', async () => {
    const p = await portfolio();
    const sparse = await token();
    await p.move(await p.holding('feed', 40, sparse.id), 'buy', '2', 40);
    await closes(sparse.id, p.usdId, 34, 1);
    await rebuild(wholeJob(p.userId));
    await closes(sparse.id, p.usdId, 42, 42);

    expect(await night(p)).toEqual([41]);
    await expectSettled(p);
  });

  test('prices of the currency the user reads in', async () => {
    const p = await portfolio();
    const currency = await token();
    await getDb()
      .update(schema.users)
      .set({ baseCurrencyId: currency.id })
      .where(eq(schema.users.id, p.userId));
    await closes(currency.id, p.usdId, 20, 1, 2);
    await rebuild(wholeJob(p.userId));
    await closes(currency.id, p.usdId, 60, 21, 2);

    expect(await night(p)).toEqual([61]);
    await expectSettled(p);
  });

  test('control: prices a rebuild has read, or of days nobody held the token, ask for nothing', async () => {
    const p = await portfolio();
    const older = await token();
    await p.move(await p.holding('feed', 40, older.id), 'buy', '2', 40);
    await closes(older.id, p.usdId, 41, 1);
    await rebuild(wholeJob(p.userId));
    await closes(older.id, p.usdId, 70, 42);

    expect(await night(p)).toEqual([]);
    await expectSettled(p);
  });

  // In the last three a holding is sold whole at a price that came late.
  for (const seed of [1, 2, 3, 4, 5, 69, 93, 96]) {
    test(`prices that come late in random gaps, seed ${seed}`, async () => {
      const random = seeded(seed + 9000);
      const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
      const p = await portfolio();
      const late: Array<() => Promise<unknown>> = [];
      for (let i = 0; i < 3; i++) {
        const made = await token();
        const from = int(32, 58);
        const held = await p.holding(random() < 0.7 ? 'feed' : 'snapshot', from, made.id);
        await p.move(held, 'buy', `${int(5, 20)}`, from);
        for (let n = 0; n < int(0, 3); n++) {
          await p.move(held, random() < 0.6 ? 'buy' : 'sell', `${int(1, 4)}`, int(1, from));
        }
        if (random() < 0.4) await p.move(held, 'sell', '-5', int(1, from));
        if (random() < 0.5) await p.read(held, `${int(0, 20)}`, int(1, from));
        // Runs of days: some priced from the start, some only later, some never.
        for (let day = 65; day >= 1; ) {
          const until = Math.max(1, day - int(0, 9));
          const [start, what, price] = [day, random(), int(10, 400)];
          if (what < 0.5) await closes(made.id, p.usdId, start, until, price);
          else if (what < 0.8) late.push(() => closes(made.id, p.usdId, start, until, price));
          day = until - 1;
        }
      }
      await rebuild(wholeJob(p.userId));
      for (const write of late) await write();
      await night(p);
      for (const [id, job] of jobs) if (job.data.userId !== p.userId) jobs.delete(id);
      await expectSameAsWhole(p.userId);
    });
  }
});
