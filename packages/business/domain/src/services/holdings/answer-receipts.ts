import type { DatabaseTransaction, getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import {
  GAP_ANSWER_ROW_SOURCES,
  type GapAnswerReceipt,
  readGapAnswerReceipt,
} from '../../lib/balances/gap-answer-receipt';

/** The external id a balance edit gave its row before answers kept a receipt. */
const legacyAnswerExternalId = (observedAt: Date) => `manual-edit:${observedAt.toISOString()}`;

/** The answers that wrote a row. Growth and "I don't know" wrote none. */
const ROW_WRITING_ANSWERS: readonly (string | null)[] = ['flow', 'correction'];

/**
 * Each answered observation's receipt. An answer given through
 * `BalanceGapService.answer` carries one in `source_metadata.gapAnswer`; one
 * given as a balance edit before that existed carries none, and its row is
 * found by the external id the edit stamped from the observation's own time.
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
          legacy.map((observation) => legacyAnswerExternalId(observation.observedAt))
        )
      )
    );
  for (const observation of legacy) {
    const row = rows.find(
      (candidate) =>
        candidate.holdingId === observation.holdingId &&
        candidate.externalId === legacyAnswerExternalId(observation.observedAt)
    );
    if (row)
      receipts.set(observation.id, {
        transactionId: row.id,
        answeredAt: observation.gapReviewedAt?.toISOString(),
      });
  }
  return receipts;
}
