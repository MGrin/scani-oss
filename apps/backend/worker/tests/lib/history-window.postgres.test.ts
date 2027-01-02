/**
 * A rebuild sized from what changed must leave every stored day as a rebuild of
 * the whole history would. Each case rebuilds the window the change
 * asks for, keeps the rows, rebuilds everything, and compares the two.
 *
 * The rollup autocommits under its advisory lock, so the rows are committed and
 * removed after each test.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { PortfolioValueDailyRepository } from '@scani/domain/repositories';
import { HistoryRebuildRangeService, PortfolioValueCache } from '@scani/domain/services';
import {
  DeleteHoldingUseCase,
  ReconcilePaymentsUseCase,
  RollupPortfolioValueDailyUseCase,
} from '@scani/domain/use-cases';
import {
  type BackfillQueue,
  enqueueCoalescedBackfill,
  PORTFOLIO_HISTORY_BACKFILL,
  PORTFOLIO_HISTORY_LOOKBACK_DAYS,
  type PortfolioHistoryBackfillJob,
  rebuildWindowDays,
  withFromDay,
} from '@scani/jobs';
import { BullMqEnqueueService, QueueClient } from '@scani/queue';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import {
  committedRows,
  dropPricesOf,
} from '../../../../../packages/business/domain/test/helpers/committed-rows';
import { restoreContainerAfterAll } from '../../../../../packages/business/domain/test/helpers/container';
import {
  makeInstitution,
  makeUser,
} from '../../../../../packages/business/domain/test/helpers/factories';
import {
  makeAccount,
  makeHolding,
  makeHoldingTransaction,
  makeToken,
  seedReading,
} from '../../../../../packages/business/domain/test/helpers/factories-extra';
import { afterLedgerRows } from '../../src/lib/after-ledger-rows';
import { boundToHistory, runChunkedRollup } from '../../src/processors/portfolio-history-backfill';

restoreContainerAfterAll();

const DAY = 86_400_000;
// Noon UTC, so no record sits on a day boundary.
const NOON = Math.floor(Date.now() / DAY) * DAY + DAY / 2;
const ago = (days: number) => new Date(NOON - days * DAY);
const utcDay = (at: Date) => at.toISOString().slice(0, 10);

type Holding = typeof schema.holdings.$inferSelect;
type Kind = 'feed' | 'snapshot';

const rows = committedRows();
const daily = () => Container.get(PortfolioValueDailyRepository);

interface Job {
  data: PortfolioHistoryBackfillJob;
  state: 'delayed' | 'active' | 'completed';
}
let jobs: Map<string, Job>;

/** The queue as the enqueue service leaves it: a live id keeps its job, a finished one is replaced. */
function queue(): BackfillQueue {
  return {
    add: async (descriptor, data) => {
      const id = descriptor.computeJobId(data);
      if (!jobs.has(id) || jobs.get(id)?.state === 'completed')
        jobs.set(id, { data, state: 'delayed' });
    },
    getJobState: async (id) => jobs.get(id)?.state ?? 'unknown',
    getJobData: async (id) => jobs.get(id)?.data,
    updateJobData: async (id, data) => {
      const job = jobs.get(id);
      if (job) job.data = data;
    },
  };
}

const pending = () => [...jobs.values()].filter((job) => job.state === 'delayed');

beforeEach(() => {
  jobs = new Map();
  const fake = queue();
  Container.set(BullMqEnqueueService, { add: fake.add } as unknown as BullMqEnqueueService);
  Container.set(QueueClient, {
    get: () => ({
      getJobState: fake.getJobState,
      getJob: async (id: string) => {
        const job = jobs.get(id);
        return (
          job && { data: job.data, updateData: (data: never) => fake.updateJobData?.(id, data) }
        );
      },
      getJobs: async (states: string[]) =>
        [...jobs.values()]
          .filter((job) => states.includes(job.state))
          .map((job) => ({ name: PORTFOLIO_HISTORY_BACKFILL.name, data: job.data })),
    }),
  } as unknown as QueueClient);
  Container.set(PortfolioValueCache, { bust: async () => {} } as unknown as PortfolioValueCache);
  Container.set(ReconcilePaymentsUseCase, {
    execute: async () => ({ scanned: 0, matched: 0 }),
  } as unknown as ReconcilePaymentsUseCase);
});

afterEach(async () => {
  await dropPricesOf(rows.tokens);
  await rows.drop();
});

/** A user with a share priced a little higher each day, and a holding of it bought 60 days ago. */
async function portfolio(kind: Kind = 'feed') {
  const db = getDb();
  const [usd] = await db
    .select({ id: schema.tokens.id })
    .from(schema.tokens)
    .where(eq(schema.tokens.symbol, 'USD'))
    .limit(1);
  if (!usd) throw new Error('USD token not seeded');
  const user = await makeUser(db, { baseCurrencyId: usd.id });
  rows.users.push(user.id);
  const share = await makeToken(db);
  rows.tokens.push(share.id);
  await db.insert(schema.tokenPrices).values(
    Array.from({ length: 71 }, (_, days) => ({
      tokenId: share.id,
      baseTokenId: usd.id,
      price: String(200 - days),
      timestamp: ago(days),
      granularity: 'daily',
    }))
  );
  const institution = await makeInstitution(db);
  rows.institutions.push(institution.id);

  const holding = async (holdingKind: Kind, createdDaysAgo: number, tokenId = share.id) =>
    makeHolding(db, {
      userId: user.id,
      accountId: (await makeAccount(db, { userId: user.id, institutionId: institution.id })).id,
      tokenId,
      kind: holdingKind,
      source: holdingKind === 'feed' ? 'sync_exchange_balances' : 'manual',
      createdAt: ago(createdDaysAgo),
    });
  const move = (
    on: Holding,
    kind: string,
    quantity: string,
    daysAgo: number,
    more: Partial<typeof schema.holdingTransactions.$inferInsert> = {}
  ) =>
    makeHoldingTransaction(db, {
      userId: user.id,
      holdingId: on.id,
      kind,
      quantity,
      occurredAt: ago(daysAgo),
      ...more,
    });
  const read = (on: Holding, balance: string, daysAgo: number) =>
    seedReading(db, {
      userId: user.id,
      holdingId: on.id,
      balance,
      at: ago(daysAgo),
      authority: on.kind === 'feed' ? 'provider' : 'person',
    });

  const first = await holding(kind, 60);
  await move(first, 'buy', '100', 60);
  return { userId: user.id, usdId: usd.id, first, holding, move, read };
}

async function stored(userId: string) {
  const found = await getDb()
    .select()
    .from(schema.portfolioValueDaily)
    .where(eq(schema.portfolioValueDaily.userId, userId));
  return new Map(
    found.map(({ computedAt: _when, ...row }) => [
      `${row.snapshotDate} ${row.scopeKind} ${row.scopeId}`,
      row,
    ])
  );
}

/** The days on which the stored rows of two readings differ, oldest first. */
function daysMoved(
  a: Awaited<ReturnType<typeof stored>>,
  b: Awaited<ReturnType<typeof stored>>,
  // A removed holding's own rows go with it, on every day.
  removedId?: string
): string[] {
  const moved = new Set<string>();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (removedId && key.endsWith(removedId)) continue;
    if (!Bun.deepEquals(a.get(key), b.get(key))) moved.add(key.slice(0, 10));
  }
  return [...moved].sort();
}

/** Runs a job's window as the worker does, and returns the days it walked. */
async function rebuild(
  job: Job,
  onChunk: (daysDone: number) => Promise<void> = async () => {}
): Promise<number> {
  job.state = 'active';
  const anchor = new Date();
  const data = await boundToHistory(job.data);
  const days = rebuildWindowDays(data.lookbackDays, data.fromDay, anchor);
  const out = await runChunkedRollup(
    data.userId,
    days,
    { anchor: anchor.toISOString(), nextDayOffset: 0 },
    {
      rollup: (opts) => Container.get(RollupPortfolioValueDailyUseCase).execute(opts),
      saveProgress: async (rollupProgress) => {
        job.data = { ...data, rollupProgress };
      },
      onChunk,
    }
  );
  expect(out.errors).toEqual([]);
  job.state = 'completed';
  return out.daysComputed;
}

const wholeJob = (userId: string): Job => ({
  data: {
    userId,
    requestId: 'whole',
    tokenIds: [],
    lookbackDays: PORTFOLIO_HISTORY_LOOKBACK_DAYS,
  },
  state: 'delayed',
});

/** Removes the holding as the router does: its start read first, one rebuild queued after. */
async function remove(userId: string, holdingId: string): Promise<string | undefined> {
  const fromDay = await Container.get(HistoryRebuildRangeService).fromRemovedHoldings([holdingId]);
  await Container.get(DeleteHoldingUseCase).execute(holdingId, userId);
  const lookbackDays = await daily().findHistoryLookbackDays(
    userId,
    PORTFOLIO_HISTORY_LOOKBACK_DAYS
  );
  await enqueueCoalescedBackfill(queue(), `mutation-${randomUUID()}`, (requestId) =>
    withFromDay({ userId, requestId, tokenIds: [], lookbackDays }, fromDay)
  );
  return fromDay;
}

/** Runs every queued rebuild, then a whole one, and expects the whole one to move nothing. */
async function expectSameAsWhole(userId: string): Promise<{ narrow: number; whole: number }> {
  let narrow = 0;
  for (let job = pending()[0]; job; job = pending()[0]) narrow += await rebuild(job);
  const sized = await stored(userId);
  const whole = await rebuild(wholeJob(userId));
  expect(daysMoved(sized, await stored(userId))).toEqual([]);
  return { narrow, whole };
}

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

    const moved = daysMoved(before, await stored(p.userId), through.id);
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
    expect(daysMoved(before, await stored(p.userId), late.id)[0]).toBe(utcDay(ago(12)));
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
    expect(daysMoved(before, await stored(p.userId), bought.id)[0]).toBe(utcDay(ago(40)));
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

describe('a new holding is rebuilt in full once', () => {
  const ledgerWrite = async (userId: string) => {
    const known = new Set(jobs.keys());
    await afterLedgerRows(
      { userId, accountId: 'account', source: 'test' },
      {
        transactions: 1,
        earliestWrittenAt: new Date().toISOString(),
        warnings: [],
        warningDetails: [],
      },
      'balance-sync'
    );
    return [...jobs].filter(([id]) => !known.has(id)).map(([, job]) => job);
  };

  test('the next sync of the same day asks only for the last days', async () => {
    const p = await portfolio();
    await rebuild(wholeJob(p.userId));
    const added = await p.holding('feed', 0);
    await getDb()
      .update(schema.holdings)
      .set({ createdAt: new Date() })
      .where(eq(schema.holdings.id, added.id));
    await p.move(added, 'buy', '2', 30);

    const [once] = await ledgerWrite(p.userId);
    expect(once?.data.lookbackDays).toBe(PORTFOLIO_HISTORY_LOOKBACK_DAYS);
    // While it waits, and while it runs, the same rebuild is not asked for twice.
    expect(await ledgerWrite(p.userId)).toEqual([]);
    let during: Job[] = [];
    await rebuild(once as Job, async (daysDone) => {
      if (daysDone === 30) during = await ledgerWrite(p.userId);
    });
    expect(during.map((job) => job.data.lookbackDays)).toEqual([8]);
    for (const job of pending()) await rebuild(job);

    jobs.clear();
    const [next] = await ledgerWrite(p.userId);
    expect(next?.data.lookbackDays).toBe(8);
    await expectSameAsWhole(p.userId);
  });

  test('control: one added after a rebuild began still gets its own', async () => {
    const p = await portfolio();
    let asked: Job[] = [];
    await rebuild(wholeJob(p.userId));
    const running = wholeJob(p.userId);
    jobs.set('running', running);
    await rebuild(running, async (daysDone) => {
      if (daysDone !== 30) return;
      const added = await p.holding('feed', 0);
      await getDb()
        .update(schema.holdings)
        .set({ createdAt: new Date() })
        .where(eq(schema.holdings.id, added.id));
      await p.move(added, 'buy', '2', 50);
      asked = await ledgerWrite(p.userId);
    });
    expect(asked.map((job) => job.data.lookbackDays)).toEqual([PORTFOLIO_HISTORY_LOOKBACK_DAYS]);
    await expectSameAsWhole(p.userId);
  });
});
