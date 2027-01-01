import type { DatabaseTransaction } from '@scani/db';
import * as schema from '@scani/db/schema';
import { withTransaction } from '@scani/db/transaction';
import { createComponentLogger } from '@scani/logging';
import {
  collidingHoldingTokens,
  type ManualEditCause,
  type ManualOutflowAnswer,
  type TransferDestinationRef,
} from '@scani/shared';
import Decimal from 'decimal.js';
import { and, eq } from 'drizzle-orm';
import Container, { Service } from 'typedi';
import { movedBalance } from '../lib/balances/moved-balance';
import { MOVED_BY_TRANSFER } from '../lib/created-destination';
import { HoldingRepository } from '../repositories/HoldingRepository';
import { VaultService } from '../services';
import { HoldingCacheWriter } from '../services/feeds/HoldingCacheWriter';
import { SnapshotWriter } from '../services/feeds/SnapshotWriter';
import { DeclaredTransferService } from '../services/holdings/DeclaredTransferService';
import {
  ManualBalanceEditService,
  manualEditFlowLeg,
} from '../services/holdings/ManualBalanceEditService';
import { TransferReviewService } from '../services/TransferReviewService';
import { LinkTransferPairsUseCase } from './LinkTransferPairsUseCase';

const logger = createComponentLogger('use-case:update-holding');

/**
 * A rename that would leave two rows in one account reading identically.
 *
 * Separate from `DuplicateHoldingTokenError` because the sentence a reader
 * needs is different — that one says "this payload creates a second RUB row",
 * this one says "another RUB row here is already called Savings". The RULE is
 * not duplicated: both go through `collidingHoldingTokens` in `@scani/shared`,
 * which is the thing that must never drift.
 */
export class HoldingLabelTakenError extends Error {
  constructor(
    readonly label: string,
    readonly holdingId: string
  ) {
    super(`Another holding for this token in the same account is already called "${label}"`);
    this.name = 'HoldingLabelTakenError';
  }
}

/**
 * The destination a balance edit named could not be answered onto (SC-606).
 *
 * Raised rather than swallowed, and it rolls the whole edit back. The
 * alternative — commit the balance and drop the answer — leaves a `withdraw`
 * sitting in the transfer-review queue, which is precisely the second prompt
 * this ticket exists to remove, arriving on the one path where the user did
 * everything right.
 */
export class ManualOutflowAnswerRefused extends Error {
  constructor(readonly reason: string) {
    super(`The destination for this balance change could not be recorded: ${reason}`);
    this.name = 'ManualOutflowAnswerRefused';
  }
}

export interface UpdateHoldingInput {
  balance?: string;
  lastUpdated?: Date;
  isActive?: boolean;
  /**
   * What the user calls this pot (SC-330), on a holding that already exists
   * (SC-564).
   *
   * `undefined` leaves the name alone; `null` or `''` clears it. Everything
   * else is stored trimmed, because the position key trims and a name that
   * keys one way and displays another is two names.
   *
   * Deliberately NOT routed through `ManualBalanceEditService`: naming a pot
   * is not a claim about its balance. See the guard in `run` below.
   */
  label?: string | null;
  /**
   * What the balance edit MEANT (SC-510). Resolved by the caller — derived
   * for a holding whose token type carries its own price channel, answered by
   * the user otherwise. Absent means "do not synthesize", which is what an
   * `isActive` toggle and every pre-SC-510 caller are.
   */
  editCause?: ManualEditCause;
  /**
   * When a `flow` actually happened, per the user. Ignored for the other two
   * causes and defaulted to the edit instant when omitted.
   */
  editOccurredAt?: Date;
  /**
   * The instant of the EDIT, as opposed to of the money moving (SC-607).
   *
   * Defaulted to now, which is what every caller before this wanted. It is
   * settable because `ManualBalanceEditService` builds the synthesized row's
   * dedup key from it — `manual-edit:<iso>` — so a caller that supplies it can
   * address the row afterwards by its natural key, and two legs written under
   * one instant collapse onto their own rows when a submission is retried.
   *
   * `RecordHoldingMovementUseCase` is the only caller that supplies one: it
   * links a declared transfer's two legs afterwards, and addresses them by the
   * key this instant produces.
   */
  editedAt?: Date;
  /**
   * Where the money went, for a `flow` that takes the balance DOWN (SC-606).
   *
   * Settled in the same transaction as the `withdraw` it describes, so the row
   * is never visible unanswered. Absent means "leave it for the queue", which
   * is what every caller written before this did.
   */
  editOutflow?: ManualOutflowAnswer;
  /**
   * How much of a DOWNWARD `flow` was a charge rather than a movement, for a
   * caller with no `editOutflow` to carry it in (SC-889).
   *
   * `RecordHoldingMovementUseCase`'s `transfer` direction is the only such
   * caller and the only one that can be: it writes both legs itself and links
   * them as `paired`, so it never sends the `internal` answer that
   * `editOutflow.feeQuantity` rides on. SC-857 built the fee on that answer
   * and left this surface unable to say the same thing.
   *
   * Domain-only — deliberately absent from `UpdateHoldingDto`, so no HTTP
   * caller can reach it and `editOutflow.feeQuantity` stays the one wire
   * spelling on this endpoint.
   *
   * Read by `ManualBalanceEditService` under exactly the rules
   * `editOutflow.feeQuantity` is read under, because it is resolved into the
   * same single `fee` below rather than into a second argument.
   */
  editFee?: Decimal;
  /**
   * The balance is moved by a transfer's arrival or its undo, and nobody typed
   * it. Recorded, so a later undo can tell it from a balance a person stated.
   */
  movedByTransfer?: true;
}

/**
 * The only path a user can edit a MANUAL holding's balance through — the
 * app's "edit the balance directly" flow, via `holdings.update`.
 *
 * Every write is scoped by `userId` as well as `holdingId`, which is the
 * ownership check. The balance goes through `HoldingCacheWriter` and the
 * observation through `SnapshotWriter.record` (foundation A2), and both scope
 * the same way; `HoldingService.updateHoldingBalance` keys on `holdingId`
 * alone, which is why this path never used it.
 *
 * Until SC-245 it skipped the sync-capture observation `HoldingService`
 * appends on every other balance mutation, so every manual balance edit made
 * before then is missing from `holding_balance_observations` — several
 * holdings and a material amount of drift on production when it was found,
 * against zero across every synced holding.
 *
 * That is worse than a bookkeeping gap because of how the trail is read:
 * `BalanceAtTimeService` anchors a past-date balance on the nearest
 * observation before or after, and reports full confidence whenever it
 * finds one. A missing observation does not degrade the answer, it
 * produces a confident wrong one — into historical PnL and both exports.
 *
 * The `options.baseCurrencyId` parameter is gone. It gated a block that
 * SELECTed the token and the account and then only logged *"Created
 * holding_update portfolio event"* — a message about an event no code
 * emitted, its own comment admitting the wiring "never landed". Two
 * queries per balance edit to log something untrue.
 */
@Service()
export class UpdateHoldingUseCase {
  private readonly vaultService = Container.get(VaultService);
  private readonly holdingRepository = Container.get(HoldingRepository);
  private readonly cacheWriter = Container.get(HoldingCacheWriter);
  private readonly snapshotWriter = Container.get(SnapshotWriter);
  private readonly manualBalanceEditService = Container.get(ManualBalanceEditService);
  private readonly transferReviews = Container.get(TransferReviewService);
  private readonly declaredTransfers = Container.get(DeclaredTransferService);
  private readonly linkTransferPairs = Container.get(LinkTransferPairsUseCase);

  /**
   * Refuse a rename that would make two rows in one account read identically.
   *
   * The rule is `collidingHoldingTokens`, not a second copy of it: the review
   * screen, the create use case and this all have to refuse the same thing,
   * and the direction two implementations drift in is a form that submits and
   * then fails.
   *
   * **Only a non-empty name is guarded, and that is not laziness.** Clearing a
   * name returns the row to the unnamed population it came from, which is an
   * ambiguity that already exists rather than a new one — production holds four
   * unnamed RUB rows in one account today. Guarding the empty string would key
   * every one of them to the same position and refuse the fifth, which is the
   * exact trap `collidingHoldingTokens` documents avoiding on the create side:
   * a user who names one pot could then never un-name it, and would be stuck
   * in a state their own edit created. So this guard stays meaningful for as
   * long as naming is the act that distinguishes, which is the premise the
   * whole feature rests on — if a future change ever makes the empty string
   * distinguishing, this comment is what has to be argued with first.
   *
   * Compared against the account's other UNSYNCED rows for the token, matching
   * `findUnsyncedByAccountAndTokens`: an importer owns its own row and
   * overwrites it every sync, so a hand-named pot beside a synced one is two
   * positions rather than one duplicated (the Airwallex shape).
   */
  private async refuseIfLabelTaken(
    label: string,
    holdingId: string,
    previous: { accountId: string; tokenId: string },
    userId: string,
    tx: DatabaseTransaction
  ): Promise<void> {
    const siblings = await this.holdingRepository.findUnsyncedByAccountAndTokens(
      previous.accountId,
      [previous.tokenId],
      userId,
      tx
    );
    const taken = collidingHoldingTokens(
      [{ tokenId: previous.tokenId, label }],
      // Excluding itself, or renaming a pot to the name it already has would
      // collide with its own row and refuse a no-op.
      siblings.filter((row) => row.id !== holdingId)
    );
    if (taken.size > 0) {
      throw new HoldingLabelTakenError(label, holdingId);
    }
  }

  /**
   * The arrival leg of a transfer the OWNER declared (SC-614).
   *
   * ## Why it goes back through `execute`
   *
   * Because every reason `RecordHoldingMovementUseCase` gives for doing the
   * same thing holds here: `ManualBalanceEditService` decides the arrival
   * row's kind, source, dedup key and date, `flowRoleOf` nets it out of
   * return, and the ownership-scoped update, the balance observation and the
   * vault recalculation come along for free. A second writer with its own
   * `UPDATE holdings SET balance` would have re-created SC-245 — five holdings
   * and 29,746.55 of drift missing from the observation trail — on this path.
   *
   * The recursion terminates in one step: this leg carries no `editOutflow`,
   * so nothing here runs again for it.
   *
   * ## Why the balance is stated rather than added to
   *
   * `holdings.balance` is an ANCHOR, not a sum, so inserting a dated ledger
   * row does not move today's figure. Each leg has to state the balance it
   * leaves behind, and both legs of a transfer must do it, or the destination
   * reads short by exactly the amount that arrived — which was the defect.
   *
   * ## Why `linkDeclaredPair` and not the matcher
   *
   * `LinkTransferPairsUseCase.execute` exists to guess at pairs nobody stated,
   * and its ±1% / ±30-minute tolerances would let a coincidental third row win
   * a pair we were told about. `linkDeclaredPair` writes the shared group id
   * for two rows this transaction just created, and stamps the outflow
   * `paired` in the same method — `paired` rather than `internal` because both
   * legs exist, and `internal` is the answer that means "nothing imported the
   * arrival, write it for me".
   */
  private async moveDeclaredTransfer(
    source: { id: string; tokenId: string },
    destination: TransferDestinationRef,
    quantity: Decimal,
    when: { occurredAt: Date; editedAt: Date },
    userId: string,
    tx: DatabaseTransaction
  ): Promise<void> {
    const arrived = await this.declaredTransfers.destinationHolding(
      destination,
      source,
      userId,
      when.occurredAt,
      tx
    );
    // Same sentence the queue gives for the same fact, so the two surfaces do
    // not describe one missing destination two ways.
    if (!arrived) throw new ManualOutflowAnswerRefused('destination_gone');
    // Both legs on one holding is not a transfer. Refused here rather than
    // left to `linkDeclaredPair`, which would find one row where it demands
    // two and roll the edit back with a message about half-made pairings.
    if (arrived.id === source.id) {
      throw new ManualOutflowAnswerRefused('a transfer cannot arrive in the holding it left');
    }

    await this.execute(
      arrived.id,
      {
        // From the engine's balance, as the edit that sizes it reads it (A5 D-15).
        balance: movedBalance(
          await this.cacheWriter.engineBalance(userId, arrived.id, tx),
          quantity
        ),
        editCause: 'flow',
        // The date the WITHDRAWAL was stamped with, not the edit instant: two
        // legs of one movement dated apart would leave each of them explaining
        // an interval the other one opened.
        editOccurredAt: when.occurredAt,
        editedAt: when.editedAt,
      },
      userId,
      tx
    );

    await this.linkTransferPairs.linkDeclaredPair(
      {
        outflow: manualEditFlowLeg(source.id, when.editedAt),
        inflow: manualEditFlowLeg(arrived.id, when.editedAt),
        userId,
      },
      tx
    );
  }

  async execute(
    holdingId: string,
    data: UpdateHoldingInput,
    userId: string,
    transaction?: DatabaseTransaction
  ): Promise<typeof schema.holdings.$inferSelect> {
    logger.debug({ userId, holdingId, data }, 'Updating holding');

    const run = async (tx: DatabaseTransaction) => {
      const {
        editCause,
        editOccurredAt,
        editedAt: requestedEditedAt,
        editOutflow,
        editFee,
        movedByTransfer,
        label: requestedLabel,
        balance,
        lastUpdated: statedLastUpdated,
        ...columns
      } = data;
      const editedAt = requestedEditedAt ?? new Date();
      if (editOutflow?.decision === 'internal' && editOutflow.destination) {
        await this.declaredTransfers.lockEnds(holdingId, editOutflow.destination, userId, tx);
      }

      // One fee, whichever surface stated it (SC-889). The balance editor
      // carries it inside the outflow answer it is already sending; the
      // movement form has no answer object, because its transfer direction
      // writes both legs itself. Resolved to a single value HERE rather than
      // branched on at the call to `record`, so there is one thing to reason
      // about downstream and no ordering between two fields to get wrong.
      //
      // They cannot both be set: `editFee` is off the wire and reachable only
      // from the movement form's transfer branch, which sends no `editOutflow`
      // at all.
      const fee =
        editFee ?? (editOutflow?.feeQuantity ? new Decimal(editOutflow.feeQuantity) : undefined);

      // Read BEFORE the update, in the same transaction, because the delta a
      // synthesized transaction has to explain is `new - previous` and the
      // previous value is gone the moment the UPDATE lands. Scoped by userId
      // like the update itself, so a mismatched owner reads nothing rather
      // than leaking a balance.
      //
      // A balance edit reads it under the row lock, so a concurrent edit of
      // the holding commits before this one reads (SC-1525). An edit whose
      // cause can write a ledger row takes FOR UPDATE, the level that row's
      // upsert takes, so that lock is never an upgrade (R82). Asked of the
      // cause alone, because the rest of `record`'s rule needs the balance this
      // read returns: an edit that turns out to move nothing holds FOR UPDATE
      // it did not need. Any other balance edit takes the cache write's
      // NO KEY UPDATE (R76).
      const previousQuery = tx
        .select({
          balance: schema.holdings.balance,
          lastUpdated: schema.holdings.lastUpdated,
          accountId: schema.holdings.accountId,
          tokenId: schema.holdings.tokenId,
        })
        .from(schema.holdings)
        .where(and(eq(schema.holdings.id, holdingId), eq(schema.holdings.userId, userId)))
        .limit(1);
      const [previous] =
        balance === undefined
          ? await previousQuery
          : await previousQuery.for(
              editCause && this.manualBalanceEditService.causeCanWriteRow(editCause)
                ? 'update'
                : 'no key update'
            );
      if (!previous) {
        throw new Error('Holding not found');
      }

      // Empty is not a name, it is the absence of one, and the position key
      // already treats it that way — same normalisation the create path
      // applies, so a row named through either arrives identically.
      const label =
        requestedLabel === undefined
          ? undefined
          : requestedLabel?.trim()
            ? requestedLabel.trim()
            : null;

      if (label) {
        await this.refuseIfLabelTaken(label, holdingId, previous, userId, tx);
      }

      // `lastUpdated` answers "when did this balance last move" — the sync
      // path deliberately skips writing it when a poll returns an unchanged
      // balance, so `MAX(last_updated)` means the last real move rather than
      // the last attempt. A rename is not a move: bumping it here would put a
      // fresh timestamp under a figure nobody re-checked, on exactly the rows
      // (four pots for one token) where the reader is already unsure which
      // number belongs to what.
      const claimsTheBalanceMoved = balance !== undefined || data.isActive !== undefined;
      const lastUpdated = statedLastUpdated || editedAt;

      // What the engine says the balance is before this edit: the figure a
      // flow is sized against (A5 D-15), not the cache column, which a writer
      // that left the cache behind could have left stale. Concurrent edits of
      // one holding serialize on the row lock `previous` was read under (R72).
      const before =
        balance === undefined
          ? undefined
          : await this.cacheWriter.engineBalance(userId, holdingId, tx);

      const fields = {
        ...columns,
        ...(label === undefined ? {} : { label }),
        ...(balance === undefined && (statedLastUpdated || claimsTheBalanceMoved)
          ? { lastUpdated }
          : {}),
        // Remember the answer as this holding's default for next time, and
        // only when a human could have given one. A derived cause on a priced
        // holding is re-derived every time and would only put a misleading
        // pre-selection on a control the user never sees.
        ...(editCause ? { manualEditCause: editCause } : {}),
      };
      const owned = and(eq(schema.holdings.id, holdingId), eq(schema.holdings.userId, userId));
      // A balance-only edit has nothing left to set, and its row lock is
      // already held from the read of `previous`.
      const [updated] =
        balance !== undefined && Object.values(fields).every((value) => value === undefined)
          ? await tx.select().from(schema.holdings).where(owned).limit(1)
          : await tx.update(schema.holdings).set(fields).where(owned).returning();

      if (!updated) {
        throw new Error('Holding not found');
      }

      // Before the observation below, not after: a `correction` is dated at
      // the moment the figure it supersedes entered the record, and that is
      // the LAST observation before this edit. Appending this edit's own
      // observation first would make the correction supersede itself and
      // restate an interval one millisecond long.
      const written =
        balance !== undefined && editCause
          ? await this.manualBalanceEditService.record(
              {
                // Stamped with this edit's instant, which the cache write
                // below sets: a correction on a holding with no observation is
                // dated from it (A5 D-15 moved that write after this one).
                holding: { ...updated, lastUpdated },
                previousBalance: before ?? previous.balance,
                newBalance: balance,
                cause: editCause,
                occurredAt: editOccurredAt ?? editedAt,
                editedAt,
                // Carved out of the withdrawal by `record`, so the two rows it
                // writes still sum to the delta this anchor moved by (SC-857).
                // Passed unconditionally: `record` honours it only on a
                // negative `flow`, which is the one shape a fee can describe,
                // and one authority for that rule beats two.
                ...(fee ? { fee } : {}),
              },
              tx
            )
          : null;

      // Where it went, settled onto the row that was just written and in the
      // same transaction (SC-606).
      //
      // Answering the queue's question here is the whole point: without it the
      // `withdraw` this edit synthesized is an unanswered outflow, so the act
      // of explaining the balance change is what puts the next question in
      // front of the person who just explained it.
      //
      // Guarded on the KIND rather than on the caller's word: `record`
      // synthesizes a `withdraw` only for a negative `flow`, and a destination
      // arriving beside a `correction`, a `growth` or a deposit has no outflow
      // to describe. Refusing loudly rather than ignoring it, because a client
      // that sends one has a bug and silently dropping the field would leave
      // the user believing they answered.
      if (editOutflow) {
        if (written?.kind !== 'withdraw' || written.transactionId === null) {
          throw new ManualOutflowAnswerRefused(
            `this edit wrote ${written?.kind ?? 'no'} row, and a destination describes a withdrawal`
          );
        }
        // An `internal` answer is written HERE and not by
        // `TransferReviewService.resolve`, and that split is the whole of
        // SC-614 (mgrin, 2026-08-25).
        //
        // `resolve` settles it through `writeInflow`, which inserts the
        // arrival row and leaves an existing destination's `balance` alone.
        // That is correct in the queue — the outflow came from an import and
        // whatever produced the destination's balance already observed the
        // arrival, so moving the anchor would count the money twice — and
        // wrong here, where the owner is the only source of truth for both
        // sides and only one of them has moved. One function cannot mean both
        // things, and an intent flag was rejected for the same reason: every
        // future caller would have to reason correctly about which behaviour
        // it wanted, and getting it wrong is silent in both directions.
        //
        // So the queue keeps `writeInflow` untouched and this path writes both
        // legs, which is what `RecordHoldingMovementUseCase` has always done.
        // The other two answers a balance edit can give — `left_control` and
        // `untracked` — write no arrival at all and still go through `resolve`,
        // where the queue's own refusals live (SC-350).
        if (editOutflow.decision === 'internal' && editOutflow.destination) {
          await this.moveDeclaredTransfer(
            { id: holdingId, tokenId: updated.tokenId },
            editOutflow.destination,
            // What ARRIVED, which is what left minus the fee (SC-857). Read
            // off `written` rather than off `editOutflow`, so a fee `record`
            // declined to honour cannot shrink the arrival: the two numbers
            // come from the same decision or neither does.
            written.delta.abs().minus(written.fee?.quantity ?? 0),
            { occurredAt: written.occurredAt ?? editedAt, editedAt },
            userId,
            tx
          );
        } else {
          const settled = await this.transferReviews.resolve(
            userId,
            written.transactionId,
            editOutflow.decision,
            {
              ...(editOutflow.destination ? { destination: editOutflow.destination } : {}),
              transaction: tx,
            }
          );
          if (!settled.ok) throw new ManualOutflowAnswerRefused(settled.reason);
        }
      }

      // In the same transaction as the write it describes, and only when
      // the balance actually moved — an `isActive` toggle is not a balance
      // observation. Labelled by Rule P with the edit's cause (D-5, D-6,
      // R85); its legacy source and origin are today's, because readers
      // still key on them. Stamped now, as it always was, so a same-instant
      // value from the same source is dropped by the key, as it always was
      // (R8). It carries what the person typed; the cache is then the
      // engine's reading of it (A5 D-15, D-20).
      if (balance !== undefined) {
        const recorded = await this.snapshotWriter.record(
          {
            userId,
            holdingId,
            amount: balance,
            at: new Date(),
            cause: editCause ?? null,
            legacySource: 'sync-capture',
            legacyMeta: {
              origin: 'updateHolding',
              ...(movedByTransfer ? MOVED_BY_TRANSFER : {}),
            },
            // The person said what this change was, so the interval closing on
            // this observation is answered and the balance-gap queue must not
            // ask again (SC-606).
            //
            // This is NOT what `BalanceGapService`'s `owner-stated` suppression
            // does, and the difference is why the third prompt existed. That one
            // tests `source !== 'sync-capture'`, and every observation this
            // path writes carries `sync-capture`, so it has never fired here
            // however confidently its docblock says SC-510 already asked.
            //
            // What actually left the gap open was the DATE. A `flow` is stamped
            // at the day the user gave; the client pre-fills today, a date-only
            // value becomes LOCAL midnight, and in any zone east of UTC that
            // instant is yesterday — so the row lands outside `(previous
            // observation, this one]` and stops explaining the very interval it
            // was written for. Measured 2026-08-25 on a UTC+12 box: an
            // observation 12h old gave three prompts, one 72h old gave two, with
            // nothing else changed.
            //
            // Stamping the cause rather than suppressing the row keeps the
            // answer readable: the observation says a person called this a flow,
            // in the vocabulary the queue itself writes.
            ...(editCause ? { attestation: { answer: editCause, at: editedAt } } : {}),
          },
          { cache: 'unchanged' },
          tx
        );
        for (const notice of recorded.notices) {
          logger.warn({ userId, holdingId }, notice);
        }
        await this.cacheWriter.apply(userId, [{ holdingId, balance, lastUpdated }], tx);
      }

      const [result] =
        balance === undefined
          ? [updated]
          : await tx.select().from(schema.holdings).where(owned).limit(1);
      if (!result) {
        throw new Error('Holding not found');
      }

      logger.info(
        {
          holdingId: result.id,
          accountId: result.accountId,
          tokenId: result.tokenId,
          balance: result.balance,
        },
        'Holding updated successfully'
      );

      return result;
    };

    // An explicit transaction makes this composable into a larger unit of
    // work, which is what lets the observation be asserted under the
    // rollback-per-test helper rather than against a live database.
    const updatedHolding = transaction
      ? await run(transaction)
      : await withTransaction(run, { name: 'update-holding', timeout: 10000 });

    try {
      await this.vaultService.recalculateVaultsForHolding(holdingId);
    } catch (vaultError) {
      logger.warn(
        { holdingId, error: vaultError },
        'Failed to recalculate vaults after holding update'
      );
    }

    return updatedHolding;
  }
}
