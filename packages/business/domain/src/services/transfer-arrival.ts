import type { DatabaseTransaction } from '@scani/db';
import * as schema from '@scani/db/schema';
import { Decimal } from '@scani/shared';
import { and, eq, gte, isNull, lte, type SQL, sql } from 'drizzle-orm';
import type { HoldingKind } from '../engine/types';
import { type AdoptedBalanceEdit, MOVED_BY_TRANSFER } from '../lib/created-destination';
import { MANUAL_EDIT_FLOW_SOURCE } from '../lib/person-authored-sources';
import { holdingKindOf } from './holdings/balance-sync-sources';
import { HOLDING_OPEN_OBSERVATION_SOURCE } from './holdings/HoldingService';

/**
 * How an arrival written for a transfer meets a destination that is already
 * there: the queue's `internal` answer (`TransferReviewService`) and a feed's
 * mirror leg (`MirrorLegWriter`) apply this one rule, so the two cannot come
 * to disagree about what the destination's balance does. A destination that
 * is not there yet is opened by `TransferDestinationOpener`, for both.
 */

/** The source of a feed's mirror leg, the arrival `MirrorLegWriter` writes. */
export const MIRROR_LEG_SOURCE = 'feed-mirror';

/** How far a typed deposit may sit from the transfer and still be its arrival. */
const TYPED_DEPOSIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function adoptTypedDeposit(
  tx: DatabaseTransaction,
  userId: string,
  holdingId: string,
  tokenId: string,
  quantity: Decimal,
  outflowAt: Date
): Promise<AdoptedBalanceEdit | null> {
  const from = new Date(outflowAt.getTime() - TYPED_DEPOSIT_WINDOW_MS);
  const to = new Date(outflowAt.getTime() + TYPED_DEPOSIT_WINDOW_MS);
  const candidates = await tx
    .select()
    .from(schema.holdingTransactions)
    .where(
      and(
        eq(schema.holdingTransactions.userId, userId),
        eq(schema.holdingTransactions.holdingId, holdingId),
        eq(schema.holdingTransactions.tokenId, tokenId),
        eq(schema.holdingTransactions.source, MANUAL_EDIT_FLOW_SOURCE),
        eq(schema.holdingTransactions.kind, 'deposit'),
        isNull(schema.holdingTransactions.transferGroupId),
        gte(schema.holdingTransactions.occurredAt, from),
        lte(schema.holdingTransactions.occurredAt, to)
      )
    );
  const matching = candidates.filter((row) => new Decimal(row.quantity).eq(quantity));
  // Two typed deposits of the same amount that close are ambiguous; taking
  // either would be a guess about which one the person meant.
  if (matching.length !== 1) return null;
  const row = matching[0]!;
  await tx.delete(schema.holdingTransactions).where(eq(schema.holdingTransactions.id, row.id));
  return {
    holdingId: row.holdingId,
    tokenId: row.tokenId,
    kind: row.kind,
    quantity: row.quantity,
    occurredAt: row.occurredAt.toISOString(),
    source: row.source,
    externalId: row.externalId,
    counterparty: row.counterparty,
    description: row.description,
    sourceMetadata: row.sourceMetadata,
  };
}

/**
 * Whether an arrival moves the destination's anchor: on a snapshot, a person's
 * number nobody else will restate (SC-856); a feed holding waits for its feed,
 * whatever its source and whoever owns its account (A5 #2).
 */
export function anchorIsUnobserved(holding: { kind: HoldingKind | null; source: string }): boolean {
  return holdingKindOf(holding) === 'snapshot';
}

/**
 * That no transfer wrote balance observation `o`. One written before
 * `MOVED_BY_TRANSFER` existed is told by its arrival, which the same
 * transaction wrote, so both carry one `created_at`.
 */
export const NOT_MOVED_BY_TRANSFER: SQL = sql`(
  o.source_metadata->>'movedBy' IS DISTINCT FROM ${MOVED_BY_TRANSFER.movedBy}
  AND NOT EXISTS (SELECT 1 FROM holding_transactions m
    WHERE m.holding_id = o.holding_id
      AND m.created_at = o.created_at
      AND m.source_metadata ? 'movedDestinationAnchor'))`;

/** On a balance observation: the transfers taken back while it was the holding's newest. */
const UNDONE_TRANSFERS_KEY = 'undoneTransfers';

/**
 * The payment a transfer left by, named twice: its row, which keeps its id when
 * a file is read anew, and its natural key, which stays when a balance gap is
 * answered again and the withdrawal is written as a new row.
 */
const paymentKey = sql`(t.holding_id::text || '|' || t.source || '|' || t.external_id)`;

/**
 * Taking an arrival back writes down whether its amount came out of the
 * holding's balance or stayed in it. The next answer about the same payment
 * puts in exactly what came out (`amountTakenOut`), so an undo and the same
 * answer again always give the balance there was before.
 */
export async function noteUndoneArrival(
  tx: DatabaseTransaction,
  holdingId: string,
  outflowId: string,
  takenOut: boolean
): Promise<void> {
  await tx.execute(sql`
    UPDATE holding_balance_observations o
    SET source_metadata = o.source_metadata || jsonb_build_object(${UNDONE_TRANSFERS_KEY}::text,
      coalesce((SELECT jsonb_agg(note) FROM jsonb_array_elements(o.source_metadata->${UNDONE_TRANSFERS_KEY}::text) note
        WHERE note->>'row' <> t.id::text AND note->>'payment' <> ${paymentKey}), '[]'::jsonb)
      || jsonb_build_array(jsonb_build_object(
        'row', t.id, 'payment', ${paymentKey}, 'takenOut', ${takenOut}::boolean)))
    FROM holding_transactions t
    WHERE t.id = ${outflowId}::uuid
      AND o.id = (SELECT newest.id FROM holding_balance_observations newest
        WHERE newest.holding_id = ${holdingId}::uuid
        ORDER BY newest.created_at DESC, newest.observed_at DESC, newest.id DESC LIMIT 1)
  `);
}

/**
 * For each holding of the payment's owner this payment was taken back from:
 * whether its amount came out of the balance then. A holding with no note is
 * absent, and the ordinary rule holds there.
 *
 * A person's new balance ends a note, since it was stated without the transfer.
 * A change they called money in or out, or growth, does not: it builds on the
 * balance before it, and so do a transfer, an import and the same number typed
 * again. What they called it while typing (`cause`) still says so once that
 * explanation is undone; one given later in Review (`gap_review`) comes first.
 */
export async function amountTakenOut(
  tx: Pick<DatabaseTransaction, 'execute'>,
  outflowId: string,
  holdingId?: string
): Promise<Map<string, boolean>> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT ON (n.holding_id) n.holding_id AS "holdingId", (note->>'takenOut')::boolean AS "takenOut"
    FROM holding_transactions t
    JOIN holding_balance_observations n ON n.user_id = t.user_id
      ${holdingId ? sql`AND n.holding_id = ${holdingId}::uuid` : sql``}
      AND n.source_metadata ? ${UNDONE_TRANSFERS_KEY}::text
    CROSS JOIN LATERAL jsonb_array_elements(n.source_metadata->${UNDONE_TRANSFERS_KEY}::text) note
    WHERE t.id = ${outflowId}::uuid
      AND (note->>'row' = t.id::text OR note->>'payment' = ${paymentKey})
      AND NOT EXISTS (SELECT 1 FROM holding_balance_observations o
        WHERE o.holding_id = n.holding_id
          AND o.created_at > n.created_at
          AND o.authority = 'person'
          AND o.source <> ${HOLDING_OPEN_OBSERVATION_SOURCE}
          AND o.balance_moved
          AND coalesce(o.gap_review, o.cause, '') NOT IN ('flow', 'growth')
          AND ${NOT_MOVED_BY_TRANSFER})
    ORDER BY n.holding_id, n.created_at DESC, n.observed_at DESC
  `)) as unknown as Array<{ holdingId: string; takenOut: boolean }>;
  return new Map(rows.map((row) => [row.holdingId, row.takenOut]));
}
