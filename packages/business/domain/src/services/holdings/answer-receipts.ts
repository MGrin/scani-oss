import type { DatabaseTransaction, getDb } from '@scani/db';
import type { HoldingBalanceObservation } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import type { TransferDestinationRef } from '@scani/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { Container } from 'typedi';
import {
  GAP_ANSWER_ROW_SOURCES,
  type GapAnswerReceipt,
  gapAnswerRowIds,
  readGapAnswerReceipt,
} from '../../lib/balances/gap-answer-receipt';
import { HoldingBalanceObservationRepository } from '../../repositories/HoldingBalanceObservationRepository';
import { HoldingRepository } from '../../repositories/HoldingRepository';
import { manualEditFeeExternalId } from './ManualBalanceEditService';

/**
 * The answered or asked observation, locked, after every holding its answer's
 * rows and transfer reach, and `reaches`, which a new answer names
 * (`HoldingRepository.lockInIdOrder` has the order). `writesRows` is for an
 * answer that will write ledger rows into the observation's own holding.
 */
export async function lockAnswer(
  transaction: DatabaseTransaction,
  userId: string,
  observationId: string,
  next: { reaches?: readonly TransferDestinationRef[]; writesRows?: boolean } = {}
): Promise<HoldingBalanceObservation | null> {
  const observations = Container.get(HoldingBalanceObservationRepository);
  const holdings = Container.get(HoldingRepository);
  const seen = await observations.findById(observationId, transaction);
  if (!seen || seen.userId !== userId) return null;
  const receipt = (await answerReceipts(transaction, userId, [seen])).get(observationId);
  await holdings.lockInIdOrder(
    userId,
    [
      seen.holdingId,
      ...(await holdings.findIdsOfTransfers(userId, gapAnswerRowIds(receipt), transaction)),
      ...(await holdings.findIdsAtDestinations(
        userId,
        seen.holdingId,
        next.reaches ?? [],
        transaction
      )),
    ],
    new Set(next.writesRows ? [seen.holdingId] : []),
    transaction
  );
  return observations.lockForGapAnswer(observationId, userId, transaction);
}

/** The external id a balance edit gave its row before answers kept a receipt. */
const legacyAnswerExternalId = (observedAt: Date) => `manual-edit:${observedAt.toISOString()}`;

/** The answers that wrote a row. Growth and "I don't know" wrote none. */
const ROW_WRITING_ANSWERS: readonly (string | null)[] = ['flow', 'correction'];

/**
 * Each answered observation's receipt. An answer given through
 * `BalanceGapService.answer` carries one in `source_metadata.gapAnswer`; one
 * given as a balance edit before that existed carries none, and its row, with
 * the fee row carved out of it, is found by the external id the edit stamped
 * from the observation's own time.
 * Undoing an answer and retiring it both read this, so they find the same rows.
 */
export async function answerReceipts(
  database: DatabaseTransaction | ReturnType<typeof getDb>,
  userId: string,
  observations: ReadonlyArray<{
    id: string;
    holdingId: string;
    observedAt: Date;
    sourceMetadata: unknown;
    gapReview: string | null;
    gapReviewedAt: Date | null;
  }>
): Promise<Map<string, GapAnswerReceipt>> {
  const receipts = new Map<string, GapAnswerReceipt>();
  const legacy = observations.filter((observation) => {
    const receipt = readGapAnswerReceipt(observation.sourceMetadata);
    if (receipt) receipts.set(observation.id, receipt);
    return !receipt && ROW_WRITING_ANSWERS.includes(observation.gapReview);
  });
  if (legacy.length === 0) return receipts;
  const rows = await database
    .select({
      id: schema.holdingTransactions.id,
      holdingId: schema.holdingTransactions.holdingId,
      externalId: schema.holdingTransactions.externalId,
    })
    .from(schema.holdingTransactions)
    .where(
      and(
        eq(schema.holdingTransactions.userId, userId),
        inArray(schema.holdingTransactions.source, [...GAP_ANSWER_ROW_SOURCES]),
        inArray(
          schema.holdingTransactions.externalId,
          legacy.flatMap((observation) => {
            const key = legacyAnswerExternalId(observation.observedAt);
            return [key, manualEditFeeExternalId(key)];
          })
        )
      )
    );
  for (const observation of legacy) {
    const key = legacyAnswerExternalId(observation.observedAt);
    const rowUnder = (externalId: string) =>
      rows.find(
        (candidate) =>
          candidate.holdingId === observation.holdingId && candidate.externalId === externalId
      );
    const row = rowUnder(key);
    if (row)
      receipts.set(observation.id, {
        transactionId: row.id,
        feeTransactionId: rowUnder(manualEditFeeExternalId(key))?.id ?? null,
        answeredAt: observation.gapReviewedAt?.toISOString(),
      });
  }
  return receipts;
}
