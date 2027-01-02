import { HoldingRepository, PortfolioValueDailyRepository } from '@scani/domain/repositories';
import {
  HistoryRebuildRangeService,
  noteOnResult,
  PortfolioValueCache,
} from '@scani/domain/services';
import { ReconcilePaymentsUseCase } from '@scani/domain/use-cases';
import {
  backfillQueueOf,
  enqueueCoalescedBackfill,
  PORTFOLIO_HISTORY_LOOKBACK_DAYS,
  windowStartDay,
  withFromDay,
} from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { captureException } from '@scani/logging/sentry';
import { BullMqEnqueueService, QueueClient } from '@scani/queue';
import { emitEntityChange } from '@scani/realtime';
import { Container } from 'typedi';
import { LOOKBACK_SAFETY_PAD_DAYS, rebuildWillCover, widenToEarliestWrite } from './rebuild-window';

const logger = createComponentLogger('worker:after-ledger-rows');

// Hard ceiling; a fresh user (no rollup rows yet) backfills the full
// chart window. Shares PORTFOLIO_HISTORY_LOOKBACK_DAYS so the post-
// import backfill reaches at least as deep as the 1Y chart range.
const LOOKBACK_DEFAULT_DAYS = PORTFOLIO_HISTORY_LOOKBACK_DAYS;
const LOOKBACK_MIN_DAYS = 1;

interface LedgerRowsWritten {
  transactions: number;
  earliestWrittenAt: string | null;
  warnings: string[];
  warningDetails: Parameters<typeof noteOnResult>[0]['warningDetails'];
}

/** Under one id per user, so a request joins one that waits and a running one gets a single follow-up. */
export async function enqueueHistoryRebuild(
  userId: string,
  lookbackDays: number,
  fromDay?: string
): Promise<void> {
  await enqueueCoalescedBackfill(
    backfillQueueOf(Container.get(BullMqEnqueueService), Container.get(QueueClient).get()),
    'tx-import',
    (requestId) => withFromDay({ userId, requestId, tokenIds: [], lookbackDays }, fromDay)
  );
}

/**
 * What follows a ledger write that produced rows, wherever the rows were read:
 * a transaction import, or a balance sync that read the ledger with the
 * balance (SC-1665). The chart rebuild, the live update, the cache and the
 * bills all depend on the rows, never on which job wrote them.
 */
export async function afterLedgerRows(
  job: { userId: string; accountId: string; source: string },
  result: LedgerRowsWritten,
  readBy: 'import' | 'balance-sync' = 'import'
): Promise<void> {
  // If the ingester actually produced rows, enqueue a per-user history
  // backfill under one stable id. A trigger while a rebuild is waiting joins
  // it and widens it; one while a rebuild runs queues a single follow-up. A
  // 5-minute bucket id made every hourly sync during a ~18-minute run a new
  // job, so rebuilds ran back to back (SC-1725).
  //
  // A balance sync re-reads an overlap of rows already stored, and counts them
  // in `transactions`. Unchanged, they leave every past day as it was, so they
  // queue nothing: IBKR's 48-hour overlap rebuilt a history every hour. An
  // import still rebuilds, since a retry finds its first attempt's rows stored.
  // The first balance a provider reports moves earlier days with no row at all.
  const historyChanged =
    readBy === 'import' ? result.transactions > 0 : result.earliestWrittenAt !== null;
  if (historyChanged) {
    const snapshotWindow = await computeLookbackDays(job.userId);
    const lookbackDays = widenToEarliestWrite(snapshotWindow, result.earliestWrittenAt);
    try {
      await enqueueHistoryRebuild(job.userId, lookbackDays);
    } catch (error) {
      // Backfill enqueue failures don't fail the parent tx-import
      // (the ledger rows are already persisted), but they DO leave
      // the user's chart un-updated until the next nightly cron.
      // Surface to Sentry so they don't sit silent in `result.warnings`
      // forever — the warnings field surfaces in /jobs but rarely gets
      // looked at unless the user reports a missing chart range.
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        {
          userId: job.userId,
          accountId: job.accountId,
          err: message,
        },
        'PORTFOLIO_HISTORY_BACKFILL enqueue failed; chart will fill in via the nightly cron'
      );
      captureException(error, {
        component: 'worker',
        processor: 'ingest-transactions',
        kind: 'backfill-enqueue-failure',
        userId: job.userId,
      });
      noteOnResult(result, `Backfill enqueue failed: ${message}`);
    }
  }

  if (result.transactions > 0) {
    emitEntityChange({
      entityType: 'holding',
      operationType: 'sync',
      userId: job.userId,
      data: {
        reason: 'transaction_import',
        accountId: job.accountId,
        source: job.source,
        transactions: result.transactions,
      },
    });

    // Imported transactions changed holding balances — drop the user's
    // cached portfolio valuation so the next read recomputes.
    await Container.get(PortfolioValueCache).bust(job.userId);

    // An expected income or bill these rows pay is marked paid (SC-1665).
    // Non-fatal: the rows are written, and the next import retries.
    try {
      await Container.get(ReconcilePaymentsUseCase).execute(job.userId);
    } catch (error) {
      logger.warn(
        { userId: job.userId, err: error instanceof Error ? error.message : String(error) },
        'Matching imported rows to bills failed; the next import retries'
      );
    }
  }
}

// Adaptive lookback. First-ever rollup for a user → the full window. Steady
// state → days since the last rollup + safety pad, instead of every holding on
// every day after each import (the multi-hour incident of 2026-05-02).
//
// A holding the last rollup did not know has no rows on past days, and a short
// window never writes them. The balance syncs create such holdings without a
// rebuild of their own, so it gets the full window here — once.
//
// That one rebuild reads what is there when it runs. Rows and prices of the
// same import can land after it, also where no row counts as written (a retry
// of an import that stopped before it asked for a rebuild), and a late row moves
// the days before it too. So while the holding is new, each window still reaches
// its earliest record.
async function computeLookbackDays(userId: string): Promise<number> {
  try {
    const repo = Container.get(PortfolioValueDailyRepository);
    const latest = await repo.findLatestSnapshotDate(userId);
    if (!latest) return LOOKBACK_DEFAULT_DAYS;

    const latestDate = new Date(`${latest}T00:00:00Z`);
    const now = new Date();
    const ageDays = Math.floor((now.getTime() - latestDate.getTime()) / (24 * 60 * 60 * 1000));

    const added = await Container.get(HoldingRepository).findRolledUpCreatedAfter(
      userId,
      latestDate
    );
    if (added.length > 0 && !(await pastDaysCovered(userId, added, now))) {
      return LOOKBACK_DEFAULT_DAYS;
    }

    const sinceLast = Math.max(ageDays + LOOKBACK_SAFETY_PAD_DAYS, LOOKBACK_MIN_DAYS);
    if (added.length === 0) return Math.min(sinceLast, LOOKBACK_DEFAULT_DAYS);
    const earliest = await Container.get(HistoryRebuildRangeService).fromWholeHoldings(
      added.map((h) => h.id)
    );
    if (!earliest) return LOOKBACK_DEFAULT_DAYS;
    // Padded like a written row: the job can date an opening or link a transfer
    // just before the earliest record, and asks prices for its own window only.
    return Math.min(widenToEarliestWrite(sinceLast, earliest, now), LOOKBACK_DEFAULT_DAYS);
  } catch {
    // If the lookup itself fails, fall back to the safe default rather
    // than skipping the backfill.
    return LOOKBACK_DEFAULT_DAYS;
  }
}

/**
 * Whether the full window is already written for these new holdings, or a
 * rebuild that is queued or running will write it. Their creation date alone
 * stays newer than the newest day's 00:00 UTC until midnight, so every hourly
 * sync asked for the full window again.
 */
async function pastDaysCovered(userId: string, added: NewHolding[], now: Date): Promise<boolean> {
  const { firstDay, missing } = await withoutPastDays(userId, added, now);
  if (missing.length === 0) return true;
  return rebuildWillCover(
    Container.get(QueueClient).get(),
    userId,
    firstDay,
    newestOf(missing),
    now
  );
}

export interface NewHolding {
  id: string;
  createdAt: Date;
}

export function newestOf(holdings: readonly NewHolding[]): Date {
  return holdings.reduce((at, h) => (h.createdAt > at ? h.createdAt : at), new Date(0));
}

/** The first day the worker walks for a full window (`boundToHistory`), and those with no row by then. */
export async function withoutPastDays(
  userId: string,
  added: readonly NewHolding[],
  now: Date
): Promise<{ firstDay: string; missing: NewHolding[] }> {
  const repo = Container.get(PortfolioValueDailyRepository);
  const historyDays = await repo.findHistoryLookbackDays(userId, LOOKBACK_MIN_DAYS);
  const firstDay = windowStartDay(
    { lookbackDays: Math.min(historyDays, LOOKBACK_DEFAULT_DAYS) },
    now
  );
  const ids = new Set(
    await repo.findHoldingIdsNotStoredBy(
      userId,
      added.map((h) => h.id),
      firstDay
    )
  );
  return { firstDay, missing: added.filter((h) => ids.has(h.id)) };
}
