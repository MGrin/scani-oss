/**
 * Is anything at all recorded against this holding? (SC-631)
 *
 * The question a reopen has to answer before deleting the holding its answer
 * created. Every table below is `ON DELETE CASCADE` on `holdings.id`, so the
 * database will not refuse — the refusal has to be here, and it has to be
 * exhaustive, because what cascades away is a fact somebody put there.
 *
 * ## Why the ledger is not the whole test
 *
 * A `growth` balance edit writes an OBSERVATION and no ledger row at all
 * (`ManualBalanceEditService` returns before the transaction insert). So a
 * holding with zero `holding_transactions` can still be carrying a figure the
 * owner typed, and a predicate that asked only about the ledger would delete
 * it. The same is true of an APY rate, a group membership and a vault
 * allocation: none of them is a transaction and all of them are somebody's
 * intent.
 *
 * ## The one exclusion, and why it is not an oversight
 *
 * `holding_coverage` is DERIVED — `syncTxBoundsFromLedger` recomputes it from
 * the ledger, and `writeInflow` calls that on the row it just created, so
 * every created destination has one before anybody could have touched it.
 * Counting it would make this predicate answer `false` always, which is a
 * fix-shaped thing: the code would look like it deletes and never would.
 *
 * ## Why the list is stated rather than derived
 *
 * A new table with an FK to `holdings` is a new way to lose a fact here, and
 * nothing about adding one prompts anybody to come and read this file.
 * `tests/lib/holding-untouched.test.ts` asks Postgres for every foreign key
 * referencing `holdings` and fails if the answer is not exactly this list plus
 * the derived one — so the decision is forced at the moment the table is
 * added, and defaults to safe rather than to silence.
 */

import type { DatabaseTransaction } from '@scani/db';
import * as schema from '@scani/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { HOLDING_OPEN_OBSERVATION_SOURCE } from '../services/holdings/HoldingService';

/** Every table whose rows are somebody's intent about a holding. Deleting the
 *  holding cascades them away, so a row in any one of them is a refusal. */
/**
 * The one observation that is NOT intent (SC-641).
 *
 * `holding_balance_observations` stays in the intent list — an observation is
 * normally the record of somebody saying what a balance was, and losing one is
 * losing a fact. The row a holding is OPENED with is the exception: it records
 * nothing beyond the holding's own existence, which is exactly the ground
 * `holding_coverage` is excluded on, and it is written by the create itself
 * rather than by anybody's later act.
 *
 * This exclusion is what lets SC-641 be fixed without turning SC-631 off. When
 * `writeInflow` records an opening — which it now does on the branch where the
 * opening is a claim — every holding this predicate is asked about carries one
 * from birth. Counting it would make the answer "touched" for all of them and
 * the reopen would delete nothing, forever, while every test stayed green
 * except the one that checks the money.
 *
 * Excluded by VALUE rather than by the writing method's name on purpose:
 * `HOLDING_OPEN_OBSERVATION_SOURCE` is a constant both ends share, so a rename
 * moves both together. Matching a string like `'createHoldingWithEvent'` in
 * `source_metadata` would let a refactor silently stop matching, and a
 * silently-stopped exclusion here reads exactly like a working one.
 */
export const HOLDING_INTENT_TABLES = [
  'holding_transactions',
  'holding_balance_observations',
  'holding_apy_configs',
  'holding_groups',
  'holding_group_exclusions',
  'vault_holdings',
  'retired_gap_answers',
] as const;

/** Records nothing that a delete could lose. `holding_coverage` is derived from
 *  the ledger and rebuilt on demand; `engine_shadow_differences` is a nightly
 *  comparison report whose FK is SET NULL, so a delete clears the reference and
 *  the difference stands. `_sc357_solana_rekey_20260817` is a repair
 *  migration's copy of rows it rewrote; it cascades so that deleting the
 *  holding deletes the copy too (SC-1753), and nobody's intent lives in it.
 *  `_sc1634_apy_balance_copies_20261017` archives balance copies the engine
 *  never read, which mean nothing once their holding is gone, and cascades the
 *  same way. See the docblock — this is the exclusion the FK test checks
 *  against, not an omission. */
export const HOLDING_DERIVED_TABLES = [
  'holding_coverage',
  'engine_shadow_differences',
  '_sc357_solana_rekey_20260817',
  '_sc1634_apy_balance_copies_20261017',
] as const;

/**
 * True when nothing in `HOLDING_INTENT_TABLES` references this holding.
 *
 * Scoped to `userId` on the holding itself rather than on each child, because
 * the children inherit the holding's owner through the FK and a caller that
 * has the wrong user must get `false` for the holding, not a per-table answer.
 *
 * `leavingOut` names ledger rows to judge the holding without, for a caller
 * that asks before it deletes them.
 */
export async function holdingIsUntouched(
  tx: DatabaseTransaction,
  userId: string,
  holdingId: string,
  leavingOut: readonly string[] = []
): Promise<boolean> {
  const [owned] = await tx
    .select({ id: schema.holdings.id })
    .from(schema.holdings)
    .where(and(eq(schema.holdings.id, holdingId), eq(schema.holdings.userId, userId)))
    .limit(1);
  if (!owned) return false;

  const others = leavingOut.length
    ? sql`and id not in (${sql.join(
        leavingOut.map((id) => sql`${id}::uuid`),
        sql`, `
      )})`
    : sql``;
  const [row] = await tx.execute<{ touched: boolean }>(sql`
    select exists (
      select 1 from holding_transactions where holding_id = ${holdingId} ${others}
      union all
      select 1 from holding_balance_observations
       where holding_id = ${holdingId}
         and source <> ${HOLDING_OPEN_OBSERVATION_SOURCE}
      union all
      select 1 from holding_apy_configs where holding_id = ${holdingId}
      union all
      select 1 from holding_groups where holding_id = ${holdingId}
      union all
      select 1 from holding_group_exclusions where holding_id = ${holdingId}
      union all
      select 1 from vault_holdings where holding_id = ${holdingId}
    ) as touched
  `);
  return row?.touched === false;
}
