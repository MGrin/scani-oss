/**
 * What the history-window tests share.
 *
 * A rebuild sized from what changed must leave every stored day as a rebuild of
 * the whole history would. Each case rebuilds the window the change
 * asks for, keeps the rows, rebuilds everything, and compares the two.
 *
 * The rollup autocommits under its advisory lock, so the rows are committed and
 * removed after each test.
 */
import { afterEach, beforeEach, expect } from 'bun:test';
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
import { boundToHistory, runChunkedRollup } from '../../src/processors/portfolio-history-backfill';

export const DAY = 86_400_000;
// Noon UTC, so no record sits on a day boundary.
const NOON = Math.floor(Date.now() / DAY) * DAY + DAY / 2;
export const ago = (days: number) => new Date(NOON - days * DAY);
export const utcDay = (at: Date) => at.toISOString().slice(0, 10);

export type Holding = typeof schema.holdings.$inferSelect;
export type Kind = 'feed' | 'snapshot';

export const rows = committedRows();
const daily = () => Container.get(PortfolioValueDailyRepository);

export interface Job {
  data: PortfolioHistoryBackfillJob;
  state: 'delayed' | 'active' | 'completed';
}
export let jobs: Map<string, Job>;

/** The queue as the enqueue service leaves it: a live id keeps its job, a finished one is replaced. */
export function queue(): BackfillQueue {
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

export const pending = () => [...jobs.values()].filter((job) => job.state === 'delayed');

/** Call once at the top of a test file: a queue of its own for each test, and the rows it committed removed after it. */
export function historyTests(): void {
  restoreContainerAfterAll();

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
}

/** A price of the token for each of the last `count` days. */
export async function dailyPrices(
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
export async function portfolio(kind: Kind = 'feed') {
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

export async function stored(userId: string) {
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
export function daysMoved(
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
export async function rebuild(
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

export const wholeJob = (userId: string): Job => ({
  data: {
    userId,
    requestId: 'whole',
    tokenIds: [],
    lookbackDays: PORTFOLIO_HISTORY_LOOKBACK_DAYS,
  },
  state: 'delayed',
});

/** Removes the holdings as the router does: their start read first, one rebuild queued after. */
export async function remove(userId: string, ...holdingIds: string[]): Promise<string | undefined> {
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
export async function expectSameAsWhole(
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

/** The same numbers for the same seed, every run. */
export function seeded(seed: number): () => number {
  let a = seed * 2654435761;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
