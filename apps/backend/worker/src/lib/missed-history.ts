import { HoldingRepository, PortfolioValueDailyRepository } from '@scani/domain/repositories';
import { HistoryRebuildRangeService } from '@scani/domain/services';
import { PORTFOLIO_HISTORY_LOOKBACK_DAYS, windowStartDay } from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { captureException } from '@scani/logging/sentry';
import { QueueClient } from '@scani/queue';
import { Container } from 'typedi';
import {
  enqueueHistoryRebuild,
  type NewHolding,
  newestOf,
  withoutPastDays,
} from './after-ledger-rows';
import { rebuildWillCover, widenToEarliestWrite } from './rebuild-window';

const logger = createComponentLogger('worker:missed-history');

const DAY_MS = 24 * 60 * 60 * 1000;
// A new holding whose rebuild never finished is asked for again on this many
// nights. A worker that cannot finish one is then left alone.
const NEW_HOLDING_DAYS = 7;
// Prices are looked for this far back, so one failed night loses none. A day
// computed since is not found again.
const PRICES_WRITTEN_DAYS = 2;

/**
 * The days before the nightly rollup's window that no other rebuild writes,
 * asked for once a night, after the rollup:
 *
 * - A new holding whose full rebuild never finished. The rollup stores its last
 *   days, and from then on a sync takes the holding for a known one.
 * - Prices of old days that were stored after those days were computed.
 *
 * Nightly and not in the syncs, so a rebuild that fails every time costs one
 * attempt a day, not one an hour.
 */
export async function requestMissedHistory(
  rollupDays: number,
  now: Date = new Date()
): Promise<void> {
  const rollupStart = windowStartDay({ lookbackDays: rollupDays }, now);
  const created = await Container.get(HoldingRepository).findUserIdsWithHoldingsCreatedAfter(
    new Date(now.getTime() - NEW_HOLDING_DAYS * DAY_MS)
  );
  for (const userId of created) {
    await forUser(userId, () => requestForNewHoldings(userId, rollupStart, now));
  }
  const daily = Container.get(PortfolioValueDailyRepository);
  const priced = await daily.findComputedBeforePrices({
    writtenSince: new Date(now.getTime() - PRICES_WRITTEN_DAYS * DAY_MS),
    before: rollupStart,
  });
  for (const { userId, fromDay, writtenAt } of priced) {
    await forUser(userId, async () => {
      const queue = Container.get(QueueClient).get();
      if (await rebuildWillCover(queue, userId, fromDay, writtenAt, now)) return;
      const lookbackDays = await daily.findHistoryLookbackDays(
        userId,
        PORTFOLIO_HISTORY_LOOKBACK_DAYS
      );
      await enqueueHistoryRebuild(userId, lookbackDays, fromDay);
      logger.info({ userId, fromDay }, 'Old days priced late; history rebuild requested');
    });
  }
}

async function requestForNewHoldings(
  userId: string,
  rollupStart: string,
  now: Date
): Promise<void> {
  // No stored day at all: the first rebuild of a new user, which a sync asks for.
  if (!(await Container.get(PortfolioValueDailyRepository).findLatestSnapshotDate(userId))) return;
  const added = await Container.get(HoldingRepository).findRolledUpCreatedAfter(
    userId,
    new Date(now.getTime() - NEW_HOLDING_DAYS * DAY_MS)
  );
  const { firstDay, lost } = await withoutOldestDays(userId, added, now);
  const [oldest] = lost.map((h) => h.start).sort();
  if (!oldest) return;
  // The rollup has stored every day of one with no older record: a balance sync
  // finds most new holdings that way.
  if (oldest >= rollupStart) return;
  const queue = Container.get(QueueClient).get();
  const reach = oldest < firstDay ? oldest : firstDay;
  if (await rebuildWillCover(queue, userId, reach, newestOf(lost), now)) return;
  // Full, as the one that was lost: its rows can also move older holdings. And
  // as far as the oldest record, which an import can have brought from before.
  const lookbackDays = widenToEarliestWrite(PORTFOLIO_HISTORY_LOOKBACK_DAYS, oldest, now);
  await enqueueHistoryRebuild(userId, lookbackDays);
  logger.info(
    { userId, holdings: lost.length },
    'New holding without its past days; history rebuild requested'
  );
}

/**
 * The new holdings with no stored row by the first day of a full window, or by
 * their own start where that is older. A sync asks for the full window only, and
 * a rebuild stores its newest days first, so a row on the window's first day
 * does not say that the days before it are there.
 */
async function withoutOldestDays(
  userId: string,
  added: readonly NewHolding[],
  now: Date
): Promise<{ firstDay: string; lost: Array<NewHolding & { start: string }> }> {
  const daily = Container.get(PortfolioValueDailyRepository);
  const range = Container.get(HistoryRebuildRangeService);
  const { firstDay, missing } = await withoutPastDays(userId, added, now);
  // No rebuild writes a day before the user's first record, so a holding said to
  // start earlier would be asked for every night.
  const firstRecord = (await daily.findEarliestRecordDay(userId)) ?? firstDay;
  const lost: Array<NewHolding & { start: string }> = [];
  for (const holding of added) {
    const from = (await range.fromWholeHoldings([holding.id])) ?? firstDay;
    const start = from > firstRecord ? from : firstRecord;
    const absent =
      missing.includes(holding) ||
      (start < firstDay &&
        (await daily.findHoldingIdsNotStoredBy(userId, [holding.id], start)).length > 0);
    if (absent) lost.push({ ...holding, start });
  }
  return { firstDay, lost };
}

async function forUser(userId: string, request: () => Promise<void>): Promise<void> {
  try {
    await request();
  } catch (error) {
    logger.error(
      { userId, err: error instanceof Error ? error.message : String(error) },
      'Could not ask for missed history; the next night asks again'
    );
    captureException(error, { component: 'worker', kind: 'missed-history', userId });
  }
}
