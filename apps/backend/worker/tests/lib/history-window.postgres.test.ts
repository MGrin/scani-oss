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
import {
  followedWrite,
  HistoryRebuildRangeService,
  HoldingsSyncHelper,
  PortfolioValueCache,
  TransactionImportCoordinator,
} from '@scani/domain/services';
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
import type { TransactionEvent } from '@scani/providers/core/types';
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
import { requestMissedHistory } from '../../src/lib/missed-history';
import {
  boundToHistory,
  handleMemoryStop,
  RollupMemoryStop,
  runChunkedRollup,
} from '../../src/processors/portfolio-history-backfill';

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

/** A price of the token for each of the last `count` days. */
async function dailyPrices(
  tokenId: string,
  baseTokenId: string,
  count: number,
  priceAt: (daysAgo: number) => number
): Promise<void> {
  await getDb()
    .insert(schema.tokenPrices)
    .values(
      Array.from({ length: count }, (_, days) => ({
        tokenId,
        baseTokenId,
        price: String(priceAt(days)),
        timestamp: ago(days),
        granularity: 'daily',
      }))
    );
}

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
  await dailyPrices(share.id, usd.id, 71, (days) => 200 - days);
  const institution = await makeInstitution(db);
  rows.institutions.push(institution.id);

  const holding = async (
    holdingKind: Kind,
    createdDaysAgo: number,
    tokenId = share.id,
    inAccount?: string
  ) =>
    makeHolding(db, {
      userId: user.id,
      accountId:
        inAccount ?? (await makeAccount(db, { userId: user.id, institutionId: institution.id })).id,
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
  return { userId: user.id, usdId: usd.id, share, first, holding, move, read };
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
  removed: ReadonlySet<string> = new Set()
): string[] {
  const moved = new Set<string>();
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (removed.has(key.slice(key.lastIndexOf(' ') + 1))) continue;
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

/** Removes the holdings as the router does: their start read first, one rebuild queued after. */
async function remove(userId: string, ...holdingIds: string[]): Promise<string | undefined> {
  const fromDay = await Container.get(HistoryRebuildRangeService).fromRemovedHoldings(holdingIds);
  for (const id of holdingIds) await Container.get(DeleteHoldingUseCase).execute(id, userId);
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
async function expectSameAsWhole(
  userId: string,
  removed?: ReadonlySet<string>,
  // Holdings a sync opened today. A whole rebuild also writes them a row worth
  // nothing on each day before; no total reads those, so they may be missing.
  opened: ReadonlySet<string> = new Set()
): Promise<{ narrow: number; whole: number }> {
  let narrow = 0;
  for (let job = pending()[0]; job; job = pending()[0]) narrow += await rebuild(job);
  const sized = await stored(userId);
  const whole = await rebuild(wholeJob(userId));
  const all = await stored(userId);
  for (const [key, row] of all) {
    const empty = row.totalValue === '0' && row.coverageQuality === 'unknown';
    if (empty && opened.has(row.scopeId) && !sized.has(key)) all.delete(key);
  }
  expect(daysMoved(sized, all, removed)).toEqual([]);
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

/** The same numbers for the same seed, every run. */
function seeded(seed: number): () => number {
  let a = seed * 2654435761;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

describe('a late row on an older holding also moves the days before it', () => {
  type Portfolio = Awaited<ReturnType<typeof portfolio>>;
  type Token = Portfolio['share'];
  const usd = (quantity: string) => ({
    tokenIdentity: { symbol: 'USD', name: 'US Dollar' },
    quantity,
    tokenType: 'fiat',
  });
  const of = (token: Token, quantity: string) => ({
    tokenIdentity: { symbol: token.symbol, name: token.name },
    quantity,
  });
  const event = (
    kind: TransactionEvent['kind'],
    primary: TransactionEvent['primary'],
    daysAgo: number,
    more: Partial<TransactionEvent> = {}
  ): TransactionEvent => ({
    externalId: randomUUID(),
    occurredAt: ago(daysAgo),
    kind,
    primary,
    ...more,
  });
  /** A purchase paid from the account's dollars, as a broker reports it. */
  const bought = (token: Token, quantity: string, paid: string, daysAgo: number) =>
    event('buy', of(token, quantity), daysAgo, { counter: usd(`-${paid}`) });

  /** What an earlier import records of each holding it wrote rows on. */
  const recorded = (...on: Holding[]) =>
    getDb()
      .insert(schema.holdingCoverage)
      .values(on.map((h) => ({ holdingId: h.id, hasCompleteTxHistory: false })));

  const fetchedOf = (p: Portfolio, events: TransactionEvent[]) => ({
    userId: p.userId,
    accountId: p.first.accountId,
    source: 'ibkr-api',
    since: ago(60),
    routerResult: {
      events,
      fetchedAt: new Date(),
      horizonMs: undefined,
      warnings: [],
      warningDetails: [],
      hasCompleteTxHistory: false,
      historyRetractions: [],
      historyStartsAt: null,
    },
  });

  /** These rows as a sync stores them in the account, and the days it asks to rebuild. */
  const arrive = async (
    p: Portfolio,
    events: TransactionEvent[],
    readBy: 'import' | 'balance-sync' = 'balance-sync'
  ): Promise<number | undefined> => {
    const ledger = Container.get(TransactionImportCoordinator);
    const fetched = fetchedOf(p, events);
    const result = await ledger.finish(fetched, await ledger.write(fetched));
    await afterLedgerRows(fetched, result, readBy);
    return pending()[0]?.data.lookbackDays;
  };

  for (const readBy of ['balance-sync', 'import'] as const) {
    test(`before its first reading, by ${readBy}`, async () => {
      const p = await portfolio();
      await p.read(p.first, '110', 2);
      await recorded(p.first);
      await rebuild(wholeJob(p.userId));

      // Counted back from the reading, across the new row, to day 60.
      await arrive(p, [event('buy', of(p.share, '10'), 20)], readBy);
      await expectSameAsWhole(p.userId);
    });
  }

  test('control: after a reading, no day before the row is asked for', async () => {
    const p = await portfolio();
    await p.read(p.first, '100', 30);
    await p.read(p.first, '110', 2);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('buy', of(p.share, '10'), 20)]);
    // 20 days and the week every written row gets.
    expect((await expectSameAsWhole(p.userId)).narrow).toBeLessThanOrEqual(28);
  });

  test('control: with no reading at all, no day before the row is asked for', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('buy', of(p.share, '10'), 20)]);
    expect((await expectSameAsWhole(p.userId)).narrow).toBeLessThanOrEqual(28);
  });

  test('the cash an older holding paid for a late trade of a new one', async () => {
    const p = await portfolio();
    const cash = await p.holding('feed', 40, p.usdId, p.first.accountId);
    await p.move(cash, 'deposit', '5000', 40);
    await p.read(cash, '4700', 1);
    await recorded(p.first, cash);
    await rebuild(wholeJob(p.userId));
    const fresh = await makeToken(getDb());
    rows.tokens.push(fresh.id);
    await dailyPrices(fresh.id, p.usdId, 71, (days) => 90 - days);
    expect(await arrive(p, [bought(fresh, '1', '100', 3)])).toBe(PORTFOLIO_HISTORY_LOOKBACK_DAYS);
    for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
    jobs.clear();

    await arrive(p, [bought(fresh, '2', '200', 5)]);
    await expectSameAsWhole(p.userId);
  });

  test('the first row a feed writes on a holding whose history nothing recorded', async () => {
    const p = await portfolio();
    await p.read(p.first, '100', 30);
    await rebuild(wholeJob(p.userId));

    // From now on the history is known to be incomplete, on every day.
    await arrive(p, [event('buy', of(p.share, '10'), 5)]);
    await expectSameAsWhole(p.userId);
  });

  test("a feed's first row on a holding kept by hand", async () => {
    const p = await portfolio('snapshot');
    await p.move(p.first, 'buy', '20', 30);
    await p.read(p.first, '120', 10);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    // By hand the days before the reading are held flat; a feed's are counted back.
    await arrive(p, [event('buy', of(p.share, '5'), 3)]);
    await expectSameAsWhole(p.userId);
  });

  /** A hand-kept holding in another account, and the rule that books payments "to savings" there. */
  const savings = async (p: Portfolio) => {
    const kept = await p.holding('snapshot', 50);
    const [input] = await getDb()
      .insert(schema.feedInputs)
      .values({ userId: p.userId, accountId: p.first.accountId, source: 'ibkr-api' })
      .returning();
    await getDb()
      .insert(schema.feedMatchRules)
      .values({
        userId: p.userId,
        inputId: input?.id as string,
        matchField: 'description',
        pattern: 'to savings',
        destinationAccountId: kept.accountId,
        createdBy: 'person',
      });
    return kept;
  };
  const saved = (p: Portfolio, quantity: string, daysAgo: number) =>
    event('withdraw', of(p.share, `-${quantity}`), daysAgo, { description: 'To savings' });
  /** The days rebuilt for one payment to savings, once it is shown that they are enough. */
  const daysForSaved = async (p: Portfolio, kept: Holding, daysAgo: number) => {
    jobs.clear();
    await arrive(p, [saved(p, '5', daysAgo)]);
    const legs = await getDb()
      .select({ at: schema.holdingTransactions.occurredAt })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.holdingId, kept.id));
    expect(legs.map((leg) => leg.at.getTime())).toContain(ago(daysAgo).getTime());
    return (await expectSameAsWhole(p.userId)).narrow;
  };

  test("a rule's transfers into a holding kept by hand ask from their own dates", async () => {
    const p = await portfolio();
    const kept = await savings(p);
    await p.read(kept, '100', 40);
    await recorded(p.first, kept);
    await rebuild(wholeJob(p.userId));

    // Each writes a balance copy of today beside its row, which moves no day before the row.
    expect(await daysForSaved(p, kept, 20)).toBeLessThanOrEqual(28);
    expect(await daysForSaved(p, kept, 10)).toBeLessThanOrEqual(18);
  });

  test("a rule's transfer dated before the correction of a typed value", async () => {
    const p = await portfolio();
    const kept = await savings(p);
    await p.read(kept, '100', 40);
    const more = { balance: '120', at: ago(5), cause: 'correction' } as const;
    await seedReading(getDb(), { userId: p.userId, holdingId: kept.id, ...more });
    await recorded(p.first, kept);
    await rebuild(wholeJob(p.userId));

    // The correction holds from day 40, counted back across the new row; a later row it does not reach.
    expect(await daysForSaved(p, kept, 20)).toBeGreaterThan(40);
    expect(await daysForSaved(p, kept, 3)).toBeLessThanOrEqual(11);
  });

  for (const [state, known, typed] of [
    ['whose history nothing recorded', false, true],
    ['with no typed value', true, false],
  ] as const) {
    test(`a rule's first transfer into a hand-kept holding ${state}, then a second`, async () => {
      const p = await portfolio();
      const kept = await savings(p);
      await p.move(kept, 'buy', '30', 45);
      if (typed) await p.read(kept, '100', 40);
      await recorded(p.first, ...(known ? [kept] : []));
      await rebuild(wholeJob(p.userId));

      expect(await daysForSaved(p, kept, 20)).toBeGreaterThan(40);
      if (typed) expect(await daysForSaved(p, kept, 10)).toBeLessThanOrEqual(18);
      else await daysForSaved(p, kept, 10);
    });
  }

  /** A portfolio of holdings by hand and from feeds, with rows, transfers and readings. */
  const randomPortfolio = async (random: () => number) => {
    const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
    const pick = <T>(from: readonly T[]) => from[int(0, from.length - 1)] as T;
    const either = ['feed', 'snapshot'] as const;
    const mostlyFeed = ['feed', 'feed', 'snapshot'] as const;
    const p = await portfolio(pick(mostlyFeed));
    if (random() < 0.3) {
      await getDb()
        .update(schema.users)
        .set({ costBasisMethod: 'uk_section_104' })
        .where(eq(schema.users.id, p.userId));
    }
    const other = await makeToken(getDb());
    rows.tokens.push(other.id);
    await dailyPrices(other.id, p.usdId, 71, (days) => 50 + (days % 7));

    const account = p.first.accountId;
    const made = new Map([[p.first.id, 60]]);
    const held = [p.first];
    const add = async (kind: Kind, daysAgo: number, tokenId?: string, inAccount?: string) => {
      const added = await p.holding(kind, daysAgo, tokenId, inAccount);
      made.set(added.id, daysAgo);
      held.push(added);
      return added;
    };
    const cash = await add(pick(mostlyFeed), 50, p.usdId, account);
    await add(pick(either), 35, other.id, account);
    await add(pick(either), 45);
    const on = (h: Holding, daysAgo: number) =>
      Math.min(Math.max(1, daysAgo), made.get(h.id) as number);

    await p.move(cash, 'deposit', '5000', 50);
    for (let i = 0; i < int(3, 9); i++) {
      const from = pick(held);
      const day = int(1, made.get(from.id) as number);
      const what = random();
      if (what < 0.25) {
        const transferGroupId = randomUUID();
        await p.move(from, 'withdraw', `-${int(1, 20)}`, day, { transferGroupId });
        const but = held.filter((h) => h.id !== from.id);
        const likely = but.filter((h) => h.tokenId === from.tokenId || random() < 0.3);
        const to = pick([...likely, ...but.slice(0, 1)]);
        const arrival = `${int(1, 20)}`;
        await p.move(to, 'deposit', arrival, on(to, day - int(0, 6)), { transferGroupId });
      } else if (what < 0.75) {
        const kind = pick(['buy', 'reward', 'deposit', 'correction']);
        await p.move(from, kind, `${int(1, 30)}`, day);
      } else {
        await p.move(from, 'sell', `-${int(1, 20)}`, day);
      }
    }
    for (const h of held) {
      const days = new Set(
        Array.from({ length: int(0, 3) }, () => int(1, made.get(h.id) as number))
      );
      for (const day of days) {
        await p.read(h, String(int(random() < 0.15 ? -20 : 0, 200)), day);
      }
    }
    for (const h of held) if (random() < 0.85) await recorded(h);
    await rebuild(wholeJob(p.userId));
    return { p, other, int, pick };
  };

  // Of 60 seeds tried, 31 left days wrong before; these are some of them.
  for (const seed of [1, 5, 11, 14, 28, 33, 45, 58]) {
    test(`random portfolio, seed ${seed}`, async () => {
      const random = seeded(seed + 5000);
      const { p, other, int, pick } = await randomPortfolio(random);
      const late = Array.from({ length: int(1, 3) }, () => {
        const day = int(1, 30);
        const what = random();
        const token = pick([p.share, other]);
        if (what < 0.4) return bought(token, `${int(1, 9)}`, `${int(10, 400)}`, day);
        if (what < 0.5) return event('deposit', usd(`${int(1, 90)}`), day);
        if (what < 0.6) return event('withdraw', usd(`-${int(1, 90)}`), day);
        return event('buy', of(token, `${int(1, 9)}`), day);
      });
      await arrive(p, late);
      await expectSameAsWhole(p.userId);
    });
  }

  /** One hourly sync: the rows of the ledger and the balances read before it, in one transaction. */
  const synced = async (
    p: Portfolio,
    balances: ReadonlyArray<readonly [Token | { symbol: string; name: string }, string]>,
    events: TransactionEvent[] = []
  ): Promise<number | undefined> => {
    const ledger = Container.get(TransactionImportCoordinator);
    const fetched = fetchedOf(p, events);
    const at = new Date();
    const { ingested, balance } = await getDb().transaction(async (tx) => ({
      ingested: events.length > 0 ? await ledger.write(fetched, tx) : null,
      balance: await Container.get(HoldingsSyncHelper).processSnapshotsForAccount({
        userId: p.userId,
        accountId: p.first.accountId,
        inputSource: 'provider:test',
        snapshots: balances.map(([token, amount]) => ({
          externalId: token.symbol,
          balance: amount,
          capturedAt: at,
          tokenType: token.symbol === 'USD' ? 'fiat' : 'crypto',
          tokenIdentity: { symbol: token.symbol, name: token.name },
        })),
        exits: [],
        fetchedAt: at,
        typeCodes: new Set(['crypto', 'fiat']),
        holdingMatch: 'token-id',
        staleStrategy: 'preserve',
        sourceTag: 'sync_exchange_balances',
        respectHiddenForCounts: false,
        unchangedCheckpoint: 'skip',
        updateOnly: false,
        arrival: 'auto_discovered',
        tx,
      }),
    }));
    const write = followedWrite(ingested && (await ledger.finish(fetched, ingested)), {
      source: 'sync_exchange_balances',
      historyMovedFrom: balance.historyMovedFrom?.toISOString() ?? null,
    });
    if (write) await afterLedgerRows({ ...fetched, source: write.source }, write, 'balance-sync');
    return pending()[0]?.data.lookbackDays;
  };
  const DOLLARS = { symbol: 'USD', name: 'US Dollar' };

  const openedToday = async (userId: string): Promise<Set<string>> => {
    const held = await getDb()
      .select({ id: schema.holdings.id, createdAt: schema.holdings.createdAt })
      .from(schema.holdings)
      .where(eq(schema.holdings.userId, userId));
    return new Set(held.filter((h) => h.createdAt > ago(1)).map((h) => h.id));
  };
  /** Today moves with every balance, and no sync asks for it: the nightly rollup stores it. */
  const rollUpToday = (userId: string) =>
    Container.get(RollupPortfolioValueDailyUseCase).execute({ userId, lookbackDays: 1 });

  test('the first balance a provider reports for a holding, with no row', async () => {
    const p = await portfolio();
    await p.move(p.first, 'buy', '20', 30);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    // 120 by its rows: every day is counted back from 130 now.
    await synced(p, [[p.share, '130']]);
    await expectSameAsWhole(p.userId);

    // The next one holds from today on, as every hourly change does.
    jobs.clear();
    expect(await synced(p, [[p.share, '131']])).toBeUndefined();
  });

  test('a balance reported beside a holding kept by hand opens another and moves no earlier day', async () => {
    const p = await portfolio('snapshot');
    await p.read(p.first, '120', 10);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    expect(await synced(p, [[p.share, '130']])).toBeUndefined();
    const opened = await openedToday(p.userId);
    expect(opened.size).toBe(1);
    await rollUpToday(p.userId);
    await expectSameAsWhole(p.userId, undefined, opened);
  });

  test('a late row in one sync with the first reported balance, as one request', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await synced(p, [[p.share, '130']], [event('buy', of(p.share, '10'), 20)]);
    expect(jobs.size).toBe(1);
    await expectSameAsWhole(p.userId);

    // After a reported balance a row moves no day before it, with a balance beside it or not.
    jobs.clear();
    const after = event('buy', of(p.share, '2'), 0, { occurredAt: new Date() });
    expect(await synced(p, [[p.share, '132']], [after])).toBeLessThanOrEqual(9);
  });

  test('a balance edited by hand, dated before the imported row that replaces it', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await p.move(p.first, 'deposit', '10', 40, {
      source: 'user-balance-edit',
      sourceMetadata: { cause: 'flow', editedAt: ago(20).toISOString() },
    });
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('deposit', of(p.share, '10'), 21)]);
    await expectSameAsWhole(p.userId);
  });

  for (const seed of [3, 5, 8, 12, 16, 22, 25, 33]) {
    test(`balances and late rows of one sync, random portfolio, seed ${seed}`, async () => {
      const random = seeded(seed + 7000);
      const { p, other, int, pick } = await randomPortfolio(random);
      const events = Array.from({ length: int(0, 2) }, () => {
        const token = pick([p.share, other]);
        if (random() < 0.4) return bought(token, `${int(1, 9)}`, `${int(10, 400)}`, int(1, 30));
        return event('buy', of(token, `${int(1, 9)}`), int(1, 30));
      });
      const tokens = [p.share, other, DOLLARS].filter(() => random() < 0.6);
      await synced(
        p,
        tokens.map((token) => [token, String(int(1, 300))] as const),
        events
      );
      await rollUpToday(p.userId);
      await expectSameAsWhole(p.userId, undefined, await openedToday(p.userId));
    });
  }
});
