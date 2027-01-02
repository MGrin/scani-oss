import type { DatabaseTransaction } from '@scani/db';
import { getDb as getDbConnection } from '@scani/db/connection';
import type { UserJob, UserJobState } from '@scani/db/schema';
import * as schema from '@scani/db/schema';
import {
  type JobOutcome,
  OUTCOME_JOB_NAMES,
  REVIEWABLE_JOB_NAMES,
  type ReviewOutcome,
  readJobOutcome,
} from '@scani/shared';
import {
  aliasedTable,
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
} from 'drizzle-orm';
import { Service } from 'typedi';

/** See `UserJobRepository.findFullImportHistory`. */
export interface FullImportHistory {
  claimed: boolean;
  lastFullAttemptAt: Date;
  lastWindowFailureAt: Date | null;
}

/**
 * Durable mirror of user-initiated BullMQ jobs.
 *
 * The backend's `enqueueJob` helper inserts a row here *before* calling
 * `queue.add`, so the worker's lifecycle writes (below) always find their
 * target row. Worker writes go DB-first and only then publish the WS event:
 * inverting that order would leak phantom-completed events to UI clients
 * while the row still says `active`.
 *
 * Enum binding: `schema.userJobStateEnum` is declared as a `pgEnum` so that
 * `eq(userJobs.state, 'active')` binds `$1` as `user_job_state` instead of
 * `text`. Without that binding Postgres refuses `user_job_state = text`
 * (same trap that bit the credentials reconciler in migration 0046).
 */
@Service()
export class UserJobRepository {
  private getDb(transaction?: DatabaseTransaction) {
    return transaction ?? getDbConnection();
  }

  /**
   * Insert a newly-enqueued job. Idempotent on `job_id` (PK) because BullMQ
   * dedupes `queue.add` calls with the same jobId — the wrapper may retry
   * the enqueue and we don't want the second call to 409.
   */
  async insertEnqueued(
    input: {
      jobId: string;
      userId: string;
      jobName: string;
      payloadSummary: Record<string, unknown>;
      attemptsAllowed: number;
    },
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const db = this.getDb(transaction);
    await db
      .insert(schema.userJobs)
      .values({
        jobId: input.jobId,
        userId: input.userId,
        jobName: input.jobName,
        state: 'queued',
        payloadSummary: input.payloadSummary,
        attemptsAllowed: input.attemptsAllowed,
      })
      // BullMQ reuses a job id once the job with it has finished: a lock-held
      // retry re-arms under the same one. A finished row is a new job's, so it
      // starts over; otherwise its first start and last finish read as one
      // long run, and a reused cancelled id could never be marked active
      // (SC-1707). A row still pending or running is the same job, left alone.
      .onConflictDoUpdate({
        target: schema.userJobs.jobId,
        set: {
          state: 'queued',
          progress: 0,
          result: null,
          error: null,
          userFacingError: null,
          attemptsMade: 0,
          attemptsAllowed: input.attemptsAllowed,
          payloadSummary: input.payloadSummary,
          createdAt: new Date(),
          startedAt: null,
          finishedAt: null,
          updatedAt: new Date(),
          actionTakenAt: null,
          reviewOutcome: null,
          deadAt: null,
          failureReason: null,
          dismissedAt: null,
        },
        setWhere: sql`${schema.userJobs.state} IN ('completed','failed')`,
      });
  }

  /** Worker picked up the job; mark active + stamp startedAt. */
  async markActive(
    jobId: string,
    attemptsMade: number,
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const db = this.getDb(transaction);
    await db
      .update(schema.userJobs)
      .set({
        state: 'active',
        attemptsMade,
        startedAt: sql`COALESCE(${schema.userJobs.startedAt}, now())`,
        updatedAt: new Date(),
      })
      // A retry may revive a failed row; a cancel is the user's decision and
      // its next attempt must not undo it (SC-1607). A completed row stays too:
      // what it did is written, and an attempt after it only finishes the rest.
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          ne(schema.userJobs.state, 'completed'),
          sql`${schema.userJobs.failureReason} IS DISTINCT FROM 'cancelled'`
        )
      );
  }

  async updateProgress(
    jobId: string,
    progress: number,
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const clamped = Math.max(0, Math.min(1, progress));
    const db = this.getDb(transaction);
    await db
      .update(schema.userJobs)
      .set({
        state: 'progress',
        progress: clamped,
        updatedAt: new Date(),
      })
      // Only while the attempt is in flight. A cancelled job ran on and wrote
      // its row back to 'progress', and Returns then read a rebuild in flight
      // for 16 hours with nothing left to finish (SC-1607).
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          sql`${schema.userJobs.state} IN ('queued','active','progress')`
        )
      );
  }

  async markCompleted(
    jobId: string,
    result: unknown,
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const db = this.getDb(transaction);
    await db
      .update(schema.userJobs)
      .set({
        state: 'completed',
        progress: 1,
        // biome-ignore lint/suspicious/noExplicitAny: jsonb accepts any JSON-serializable value
        result: result as any,
        error: null,
        // A job that finished is not dead. `markRequeued` already clears these
        // for the app's own Retry, but a job can reach `completed` by other
        // routes — a retry issued against the queue directly, or an attempt
        // that lands after the terminal write — and the stamp is what the
        // review feed reads. Left set, a SUCCEEDED job sits in Review saying
        // it failed, and the only way out is Dismiss, which asserts the user
        // dealt with a failure that never happened.
        deadAt: null,
        failureReason: null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      // Skip when state is already terminal — protects user-initiated
      // cancellation (markCancelled sets state='failed') from being
      // overwritten by a worker that finishes after the user clicks
      // Cancel.
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          inArray(schema.userJobs.state, ['queued', 'active', 'progress'])
        )
      );
  }

  async markFailed(
    jobId: string,
    error: string,
    meta: { attemptsMade: number; attemptsAllowed: number; userFacingError?: string | null },
    transaction?: DatabaseTransaction
  ): Promise<void> {
    const db = this.getDb(transaction);
    await db
      .update(schema.userJobs)
      .set({
        state: 'failed',
        error: error.slice(0, 4000), // keep row small; full error lives in worker logs / Sentry
        // Written on every attempt, including back to null: a retry that fails
        // for a different, unmarked reason must not leave the previous
        // attempt's vouched-for sentence standing over it (SC-551).
        userFacingError: meta.userFacingError?.slice(0, 4000) ?? null,
        attemptsMade: meta.attemptsMade,
        attemptsAllowed: meta.attemptsAllowed,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      // See note on markCompleted — same guard so a post-cancel worker
      // failure doesn't overwrite the cancellation reason.
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          inArray(schema.userJobs.state, ['queued', 'active', 'progress'])
        )
      );
  }

  /**
   * "The queue has given up on this job" (SC-153) — the write `markFailed`
   * could never make, because it fires on every failed attempt and cannot
   * see whether another is coming.
   *
   * Three things make this deliberately unlike `markFailed`:
   *
   * 1. **Any state but `completed`.** By the time this runs the row is normally already
   *    `failed` from the last attempt's write, so the usual
   *    `state IN ('queued','active','progress')` filter would drop it. It
   *    sets `state` too, because the row it most needs to correct is the one
   *    still reading `queued` — a payload that fails validation throws
   *    before any lifecycle event fires at all.
   * 2. **`dead_at IS NULL` instead.** First terminal write wins, which is
   *    what keeps a user's cancellation from being relabelled
   *    "retries_exhausted" by a worker that dies moments later.
   * 3. **`error` is only filled in if empty.** The per-attempt message is
   *    usually the more specific one.
   */
  async markDead(
    jobId: string,
    meta: {
      reason: string;
      error: string;
      userFacingError?: string | null;
      attemptsMade: number;
      attemptsAllowed: number;
    },
    transaction?: DatabaseTransaction
  ): Promise<boolean> {
    const db = this.getDb(transaction);
    const now = new Date();
    const updated = await db
      .update(schema.userJobs)
      .set({
        state: 'failed',
        deadAt: now,
        failureReason: meta.reason,
        error: sql`COALESCE(${schema.userJobs.error}, ${meta.error.slice(0, 4000)})`,
        // Same `COALESCE` rule as `error` directly above, and for the same
        // reason: the per-attempt write is the more specific one, so a terminal
        // event must not overwrite a sentence the last attempt already vouched
        // for. It still fills the gap for a job that died before any attempt
        // wrote a row — a payload that fails validation gets only this write.
        userFacingError: sql`COALESCE(${schema.userJobs.userFacingError}, ${meta.userFacingError?.slice(0, 4000) ?? null})`,
        attemptsMade: meta.attemptsMade,
        attemptsAllowed: meta.attemptsAllowed,
        finishedAt: sql`COALESCE(${schema.userJobs.finishedAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          ne(schema.userJobs.state, 'completed'),
          isNull(schema.userJobs.deadAt)
        )
      )
      .returning({ jobId: schema.userJobs.jobId });
    return updated.length > 0;
  }

  /**
   * Dead jobs the user has not yet dealt with — the review feed's query.
   * Cancellations are excluded at the source rather than by the caller:
   * `markCancelled` stamps `action_taken_at` on its way through, so a job
   * the user stopped on purpose can never come back asking about itself.
   */
  async findDeadUnacknowledged(
    userId: string,
    limit = 50,
    transaction?: DatabaseTransaction
  ): Promise<UserJob[]> {
    const db = this.getDb(transaction);
    // Self-join: the subquery below compares one `user_jobs` row against
    // others, so the inner reference needs a name of its own.
    const laterRun = aliasedTable(schema.userJobs, 'later_run');
    const rows = await db
      .select()
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          isNotNull(schema.userJobs.deadAt),
          // Belt to `markCompleted`'s braces: a row that reads `completed`
          // is not a failure whatever its stamp says, and this filter fixes
          // every row already written that way without waiting for a repair.
          ne(schema.userJobs.state, 'completed'),
          isNull(schema.userJobs.actionTakenAt),
          // Dismissing IS dealing with it — the feed must not ask again
          // (SC-292). Same reasoning as the `markCancelled` exclusion above.
          isNull(schema.userJobs.dismissedAt),
          // …and a later run of the same job, for the same user, that reached
          // `completed` has already answered the question this row is asking
          // (SC-1303). The record stays TRUE and stays readable through
          // `findOneMine`; it stops being something to ACT on.
          //
          // NOT the line above it. That one is about a row whose own stamp had
          // become false (SC-1296). Here each daily import is its own row and
          // each of these genuinely failed — what was missing is that a true
          // failure record has no expiry. Six `transaction-import` rows sat in
          // two users' feeds for ten weeks over a Bybit window-cap defect fixed
          // hours after the last one died (SC-1302), and the only control the
          // feed offered was Dismiss, which writes `dismissed_at` — a claim the
          // USER dealt with a failure. They did not; we fixed it.
          //
          // Three narrowings, each a way to be wrong if dropped:
          //   `gt(created_at)`  an EARLIER success says nothing about a failure
          //                     that followed it.
          //   same `user_id`    another user's success is about their
          //                     credentials and their exchange account.
          //   same `job_name`   a wallet import completing is not evidence
          //                     about a transaction import.
          //
          // `>` is strict, so runs that tie retire nothing and the dead job
          // stays visible. That is the safe direction, and it is the one a
          // test inside a single transaction hits: `created_at` defaults to
          // `now()`, which is transaction-start time.
          notExists(
            db
              .select({ one: sql`1` })
              .from(laterRun)
              .where(
                and(
                  eq(laterRun.userId, schema.userJobs.userId),
                  eq(laterRun.jobName, schema.userJobs.jobName),
                  eq(laterRun.state, 'completed'),
                  gt(laterRun.createdAt, schema.userJobs.createdAt)
                )
              )
          )
        )
      )
      // `created_at` breaks the tie: two jobs killed by the same worker
      // shutdown share a `dead_at` to the millisecond, and an unstable sort
      // makes the feed reshuffle itself between refetches.
      .orderBy(desc(schema.userJobs.deadAt), desc(schema.userJobs.createdAt))
      .limit(limit);
    return rows as UserJob[];
  }

  /**
   * Was this job cancelled by its owner? Keyed on `failure_reason` rather than
   * `state`, because `markCancelled` writes `state='failed'` and so does an
   * ordinary failure — only `failure_reason = 'cancelled'` distinguishes a
   * deliberate stop from a job that simply failed and is due a retry.
   *
   * Read by `UserJobProcessor` before each attempt. See the note on
   * `LifecycleMirror.isCancelled` for why this replaced `Job#discard()`.
   */
  async isCancelled(jobId: string, transaction?: DatabaseTransaction): Promise<boolean> {
    const db = this.getDb(transaction);
    const rows = await db
      .select({ failureReason: schema.userJobs.failureReason })
      .from(schema.userJobs)
      .where(and(eq(schema.userJobs.jobId, jobId), eq(schema.userJobs.failureReason, 'cancelled')))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * User-initiated cancellation. Locks the row into state='failed' with
   * a sentinel error message. Returns true on success, false when the
   * job is already in a terminal state (so the API can return a clear
   * "already finished" message).
   */
  async markCancelled(
    userId: string,
    jobId: string,
    transaction?: DatabaseTransaction
  ): Promise<boolean> {
    const db = this.getDb(transaction);
    const updated = await db
      .update(schema.userJobs)
      .set({
        state: 'failed',
        error: 'Cancelled by user',
        finishedAt: new Date(),
        updatedAt: new Date(),
        // Terminal, and terminal for a reason the user already knows —
        // stamped here so a worker that fails moments later cannot relabel
        // a deliberate stop as "we tried three times" (SC-153).
        deadAt: new Date(),
        failureReason: 'cancelled',
        // Stamp action_taken_at too so the cancelled row drops out of
        // the "needs review" sidebar bucket immediately.
        actionTakenAt: sql`COALESCE(${schema.userJobs.actionTakenAt}, now())`,
      })
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          eq(schema.userJobs.userId, userId),
          inArray(schema.userJobs.state, ['queued', 'active', 'progress'])
        )
      )
      .returning({ jobId: schema.userJobs.jobId });
    return updated.length > 0;
  }

  /**
   * Paginated list of jobs for a user; most recent first.
   *
   * **Without `result`, in SQL.** The list surfaces — the top-nav badge, the
   * jobs page rows — render none of it, and `jobs.listMine` has always
   * stripped the field before it reached the client. It stripped it in
   * TypeScript: `SELECT *` still detoasted up to 50 jsonb payloads per call
   * so the router could drop them, and that call is invalidated on **every
   * WS event during a recompute**. A wallet-import result for a large wallet
   * measures hundreds of kilobytes (SC-145), so the discarded read was worth
   * megabytes out of Neon per invalidation.
   *
   * That read is the concrete cost SC-155 set out to remove, and removing it
   * needs a column list rather than a second datastore — see the ticket's
   * resolution. `findOneMine` and `findPendingReview` still select `result`
   * because both actually read it.
   *
   * **Except where it decides the outcome (SC-1527).** A completed screenshot
   * parse that read none of its files is a failure, and only its `result` says
   * so — without it the list badged "Completed" over a page that said
   * "Failed". So the result is read for completed rows of the job names in
   * `OUTCOME_JOB_NAMES` only, reduced to two counts here, and never returned.
   * A wallet import — the payload SC-145 measured — is not among them and
   * stays unread.
   */
  async findMine(
    userId: string,
    options: { state?: UserJobState; limit?: number; offset?: number },
    transaction?: DatabaseTransaction
  ): Promise<Array<Omit<UserJob, 'result'> & { outcome: JobOutcome | null }>> {
    const db = this.getDb(transaction);
    // A dismissed row is hidden, not gone. The user asked for it out of their
    // list and that is honoured here; `findOneMine` still returns it (SC-292).
    const conditions = [eq(schema.userJobs.userId, userId), isNull(schema.userJobs.dismissedAt)];
    if (options.state) {
      conditions.push(eq(schema.userJobs.state, options.state));
    }
    const { result: _result, ...columns } = getTableColumns(schema.userJobs);
    const rows = await db
      .select({
        ...columns,
        outcomeResult: sql<unknown>`CASE WHEN ${schema.userJobs.state} = 'completed' AND ${inArray(schema.userJobs.jobName, [...OUTCOME_JOB_NAMES])} THEN ${schema.userJobs.result} END`,
      })
      .from(schema.userJobs)
      .where(and(...conditions))
      .orderBy(desc(schema.userJobs.createdAt))
      .limit(options.limit ?? 50)
      .offset(options.offset ?? 0);
    return rows.map(({ outcomeResult, ...row }) => ({
      ...(row as Omit<UserJob, 'result'>),
      outcome: readJobOutcome(row.jobName, outcomeResult),
    }));
  }

  /** Ownership-gated single-row lookup — for the /jobs/:jobId detail page. */
  async findOneMine(
    userId: string,
    jobId: string,
    transaction?: DatabaseTransaction
  ): Promise<UserJob | null> {
    const db = this.getDb(transaction);
    const [row] = await db
      .select()
      .from(schema.userJobs)
      .where(and(eq(schema.userJobs.jobId, jobId), eq(schema.userJobs.userId, userId)))
      .limit(1);
    return (row as UserJob | undefined) ?? null;
  }

  /** The same row held until the transaction ends, so one answer to it is written at a time. */
  async lockMine(
    userId: string,
    jobId: string,
    transaction: DatabaseTransaction
  ): Promise<UserJob | null> {
    const [row] = await transaction
      .select()
      .from(schema.userJobs)
      .where(and(eq(schema.userJobs.jobId, jobId), eq(schema.userJobs.userId, userId)))
      .for('update');
    return (row as UserJob | undefined) ?? null;
  }

  /**
   * The person's wallet reviews and their imports, held until the transaction
   * ends. An erasure takes them before any holding, as an import does, and the
   * review before its import: that is the order they were made in.
   */
  async lockWalletImports(userId: string, transaction: DatabaseTransaction): Promise<void> {
    await transaction
      .select({ jobId: schema.userJobs.jobId })
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          inArray(schema.userJobs.jobName, ['wallet-import', 'wallet-import-confirm'])
        )
      )
      .orderBy(schema.userJobs.createdAt)
      .for('update');
  }

  /**
   * Stamp a review as imported and keep what the import wrote beside its
   * payload, in the import's own transaction: a run that finds the record has
   * nothing left to import.
   */
  async settleImported(
    userId: string,
    jobId: string,
    record: Record<string, unknown>,
    transaction: DatabaseTransaction
  ): Promise<void> {
    await this.markActionTaken(userId, jobId, 'imported', transaction);
    await transaction
      .update(schema.userJobs)
      // Through text: postgres.js would encode the string a second time for a
      // parameter it is told is jsonb.
      .set({ result: sql`${schema.userJobs.result} || ${JSON.stringify(record)}::text::jsonb` })
      .where(and(eq(schema.userJobs.jobId, jobId), eq(schema.userJobs.userId, userId)));
  }

  /**
   * Completed jobs of a reviewable kind that the user has not yet acted
   * on. Ordering matches the rest of the job surfaces: newest first.
   */
  async findPendingReview(
    userId: string,
    limit = 50,
    transaction?: DatabaseTransaction
  ): Promise<UserJob[]> {
    const db = this.getDb(transaction);
    const rows = await db
      .select()
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          eq(schema.userJobs.state, 'completed'),
          isNull(schema.userJobs.actionTakenAt),
          inArray(schema.userJobs.jobName, [...REVIEWABLE_JOB_NAMES])
        )
      )
      .orderBy(desc(schema.userJobs.createdAt))
      .limit(limit);
    return rows as UserJob[];
  }

  /**
   * One-shot stamp when the user consumes the follow-up action on a
   * job — either confirming the extracted holdings or discarding the
   * parse outright (SC-138). Idempotent: subsequent calls are no-ops
   * because of the `action_taken_at IS NULL` guard in the WHERE clause —
   * prevents double-imports even under rapid double-click, and means a
   * discard can never overwrite a completed import's outcome.
   *
   * Returns the stamp actually persisted (whether from this call or a
   * prior one), or `null` if the job isn't owned by this user.
   */
  async markActionTaken(
    userId: string,
    jobId: string,
    outcome: ReviewOutcome = 'imported',
    transaction?: DatabaseTransaction
  ): Promise<Date | null> {
    const db = this.getDb(transaction);
    const [updated] = await db
      .update(schema.userJobs)
      .set({ actionTakenAt: new Date(), reviewOutcome: outcome, updatedAt: new Date() })
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          eq(schema.userJobs.userId, userId),
          sql`${schema.userJobs.actionTakenAt} IS NULL`
        )
      )
      .returning({ actionTakenAt: schema.userJobs.actionTakenAt });
    if (updated?.actionTakenAt) return updated.actionTakenAt;
    // Either already-stamped or not-my-job — re-read to disambiguate.
    const current = await this.findOneMine(userId, jobId, transaction);
    return current?.actionTakenAt ?? null;
  }

  /**
   * Reset a row back to `queued` — called by the tRPC retry endpoint
   * right after BullMQ's `job.retry()` moves the job back to the
   * waiting set. Clears the terminal timestamp + error so the /jobs UI
   * flips out of the "failed" bucket immediately; the worker's
   * processor-wrapper will overwrite state + timestamps on the next
   * attempt (markActive → markCompleted/markFailed).
   */
  async markRequeued(jobId: string, transaction?: DatabaseTransaction): Promise<void> {
    const db = this.getDb(transaction);
    await db
      .update(schema.userJobs)
      .set({
        state: 'queued',
        progress: 0,
        error: null,
        result: null,
        finishedAt: null,
        startedAt: null,
        updatedAt: new Date(),
        // A job that is running again is not dead. Leaving these set would
        // keep it in the review feed and on the "won't retry" chip while it
        // is visibly working (SC-153).
        deadAt: null,
        failureReason: null,
      })
      .where(eq(schema.userJobs.jobId, jobId));
  }

  /**
   * Delete a failed job's mirror row. The /jobs UI exposes this so a
   * permanently-failing job can be cleared off the list rather than
   * just retried. Ownership-gated and limited to `state='failed'` so a
   * stray click can't drop an active job's row out from under the
   * worker's lifecycle writes.
   */
  /**
   * The user has cleared a failed job out of their list (SC-292).
   *
   * This was a hard DELETE, and that is how two `document-parse` failures on
   * 2026-08-11 came to have no record at all: four DLQ entries, two documents,
   * and not one matching row. Every `document-parse` row in the table is
   * `completed` — not because the job has never failed, but because the rows
   * that recorded failures were removed.
   *
   * Deleting made a dismissal indistinguishable from an upload that never
   * happened, and the user still holds the document. If they knew the parse
   * had failed they would upload it again; silence reads as "I already did
   * that one".
   *
   * So the row is kept and stamped. The user still gets the empty failed list
   * they asked for — `findMine` and `findDeadUnacknowledged` hide dismissed
   * rows — but `findOneMine` still returns it, so the record is retrievable
   * rather than destroyed.
   *
   * Still gated on `state = 'failed'` and on `dismissed_at IS NULL`: the
   * second makes it idempotent, and keeps a re-dismissal from overwriting the
   * original timestamp with a later one.
   */
  async dismissFailed(
    userId: string,
    jobId: string,
    transaction?: DatabaseTransaction
  ): Promise<boolean> {
    const db = this.getDb(transaction);
    const updated = await db
      .update(schema.userJobs)
      .set({ dismissedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(schema.userJobs.jobId, jobId),
          eq(schema.userJobs.userId, userId),
          eq(schema.userJobs.state, 'failed'),
          isNull(schema.userJobs.dismissedAt)
        )
      )
      .returning({ jobId: schema.userJobs.jobId });
    return updated.length > 0;
  }

  /**
   * The newest account deletion that did not finish (SC-1276). A completed one
   * leaves no row — it cascades with `users` — so a standing row is either
   * still running or failed, and the owner, signed out when it was queued,
   * would otherwise believe the account is gone. A dismissed failure is one
   * they have already been told about.
   */
  async findUnfinishedAccountDeletion(
    userId: string,
    transaction?: DatabaseTransaction
  ): Promise<UserJob | null> {
    const db = this.getDb(transaction);
    const [row] = await db
      .select()
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          eq(schema.userJobs.jobName, 'user-data-delete'),
          sql`${schema.userJobs.payloadSummary} ->> 'deleteAccount' = 'true'`,
          isNull(schema.userJobs.dismissedAt)
        )
      )
      .orderBy(desc(schema.userJobs.createdAt))
      .limit(1);
    return (row as UserJob | undefined) ?? null;
  }

  /**
   * What each account's `transaction-import` history from `source` says about
   * walking its whole ledger again (SC-1427). Accounts with no full import on
   * record are absent, and are never walked again on this evidence.
   *
   * - `claimed`: the most recent COMPLETED full import (no `since`) claimed the
   *   whole ledger. Only a full import may claim or deny, so windows are
   *   skipped rather than read as a `false`, and a failed run states nothing.
   * - `lastFullAttemptAt`: the newest full import in ANY state, queued and
   *   failed included. Whatever prompted a re-walk is spent by the attempt, so
   *   a holding one full walk could not claim never prompts another.
   * - `lastWindowFailureAt`: the newest FAILED windowed import. A failure
   *   retracts every claim on the account (SC-168), and only a full walk can
   *   earn it back.
   */
  async findFullImportHistory(
    accountIds: readonly string[],
    source: string,
    transaction?: DatabaseTransaction
  ): Promise<Map<string, FullImportHistory>> {
    if (accountIds.length === 0) return new Map();
    const accountId = sql<string>`${schema.userJobs.payloadSummary} ->> 'accountId'`;
    const isFull = sql`${schema.userJobs.payloadSummary} ->> 'since' IS NULL`;
    const rows = await this.getDb(transaction)
      .select({
        accountId,
        claimed: sql<string | null>`(array_agg(${schema.userJobs.result} ->> 'hasCompleteTxHistory'
          ORDER BY ${schema.userJobs.finishedAt} DESC)
          FILTER (WHERE ${isFull} AND ${schema.userJobs.state} = 'completed'))[1]`,
        lastFullAttemptAt: sql<
          string | null
        >`max(${schema.userJobs.createdAt}) FILTER (WHERE ${isFull})`,
        lastWindowFailureAt: sql<string | null>`max(${schema.userJobs.updatedAt})
          FILTER (WHERE NOT ${isFull} AND ${schema.userJobs.state} = 'failed')`,
      })
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.jobName, 'transaction-import'),
          sql`${schema.userJobs.payloadSummary} ->> 'source' = ${source}`,
          inArray(accountId, [...accountIds])
        )
      )
      .groupBy(accountId);
    const out = new Map<string, FullImportHistory>();
    for (const row of rows) {
      if (row.lastFullAttemptAt === null) continue;
      out.set(row.accountId, {
        claimed: row.claimed === 'true',
        lastFullAttemptAt: new Date(row.lastFullAttemptAt),
        lastWindowFailureAt: row.lastWindowFailureAt ? new Date(row.lastWindowFailureAt) : null,
      });
    }
    return out;
  }

  /** Count of in-flight jobs for the top-nav badge. */
  async countActive(userId: string, transaction?: DatabaseTransaction): Promise<number> {
    const db = this.getDb(transaction);
    // Use the partial index on (user_id) WHERE state IN (...)
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          sql`${schema.userJobs.state} IN ('queued','active','progress')`
        )
      );
    return row?.count ?? 0;
  }

  // Most recent in-flight job (queued / active / progress) of the given
  // name for a user. Lets the API endpoints dedup repeated user clicks
  // by returning the existing jobId instead of enqueuing a duplicate
  // when one is already running for the same purpose.
  // `exceptJobId` lets a job read past its own row: a rebuild finishing asks
  // whether any OTHER rebuild is pending (SC-1707).
  async findInFlightByName(
    userId: string,
    jobName: string,
    transaction?: DatabaseTransaction,
    exceptJobId?: string
  ): Promise<UserJob | null> {
    const db = this.getDb(transaction);
    const [row] = await db
      .select()
      .from(schema.userJobs)
      .where(
        and(
          eq(schema.userJobs.userId, userId),
          eq(schema.userJobs.jobName, jobName),
          sql`${schema.userJobs.state} IN ('queued','active','progress')`,
          exceptJobId === undefined ? undefined : ne(schema.userJobs.jobId, exceptJobId)
        )
      )
      .orderBy(desc(schema.userJobs.createdAt))
      .limit(1);
    return (row as UserJob | undefined) ?? null;
  }

  /**
   * The recorded state of each job id that has a row. An id with no row was
   * never enqueued through the mirror, which is what lets a one-shot sweep
   * tell "not done yet" from "done" without asking BullMQ — whose completed
   * jobs are evicted past `removeOnComplete`.
   */
  async findStatesByJobIds(
    jobIds: string[],
    transaction?: DatabaseTransaction
  ): Promise<Map<string, UserJobState>> {
    const out = new Map<string, UserJobState>();
    if (jobIds.length === 0) return out;
    const rows = await this.getDb(transaction)
      .select({ jobId: schema.userJobs.jobId, state: schema.userJobs.state })
      .from(schema.userJobs)
      .where(inArray(schema.userJobs.jobId, jobIds));
    for (const row of rows) out.set(row.jobId, row.state);
    return out;
  }

  /**
   * Find rows that have been `queued` longer than `olderThan`. Used by
   * the orphan reconciler: if the backend crashed between
   * `insertEnqueued` and `queue.add` we left a row sitting in `queued`
   * forever with no BullMQ entry backing it. The reconciler finds them
   * here and marks them `failed`.
   */
  async findOrphanedQueued(olderThan: Date, transaction?: DatabaseTransaction): Promise<UserJob[]> {
    const db = this.getDb(transaction);
    const cutoffIso = olderThan.toISOString();
    const rows = await db
      .select()
      .from(schema.userJobs)
      .where(
        and(
          sql`${schema.userJobs.state} = 'queued'::user_job_state`,
          sql`${schema.userJobs.createdAt} < ${cutoffIso}::timestamptz`
        )
      )
      .limit(500);
    return rows as UserJob[];
  }
}
