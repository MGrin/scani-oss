import { StorageFacade } from '@scani/cloud-client/facades/storage-facade';
import { type DatabaseTransaction, STATEMENT_TIMEOUT_MS } from '@scani/db';
import * as schema from '@scani/db/schema';
import { withTransaction } from '@scani/db/transaction';
import { createComponentLogger } from '@scani/logging';
import { QueueClient } from '@scani/queue';
import { eq, getTableColumns } from 'drizzle-orm';
import { type AnyPgColumn, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { Container, Service } from 'typedi';
import { lockCategoryRuleOwner } from '../lib/category-rule-owner-lock';
import { UserJobRepository } from '../repositories/UserJobRepository';
import { HouseholdMembershipService } from '../services/household/HouseholdMembershipService';
import {
  USER_DATA_TABLE_DISPOSITIONS,
  USER_ROW_COLUMN_DISPOSITIONS,
} from './user-data-deletion-manifest';

/**
 * The TypeScript property name a drizzle column is reachable under, which is
 * what `.set()` keys on — `column.name` is the SQL name and silently updates
 * nothing when the two differ, which they do for every camel-cased column.
 */
function columnKey(table: PgTable, column: AnyPgColumn): string {
  const entry = Object.entries(getTableColumns(table)).find(([, col]) => col === column);
  if (!entry) throw new Error(`Column ${column.name} is not on ${getTableConfig(table).name}`);
  return entry[0];
}

@Service()
export class DeleteAllUserDataUseCase {
  private readonly logger = createComponentLogger('use-case:delete-all-user-data');
  private readonly households = Container.get(HouseholdMembershipService);
  private readonly jobs = Container.get(UserJobRepository);

  /**
   * `runningJobId` is the `user-data-delete` job this is running inside, when
   * there is one; the queue purge leaves that job alone (see below).
   */
  async execute(userId: string, runningJobId?: string): Promise<{ success: true }> {
    this.logger.warn({ userId }, 'User requested deletion of all data');

    // Captured inside the transaction, consumed after it commits. The DB rows
    // go via the tx; BullMQ payloads live in the `bullmq` schema and R2
    // objects live in object storage, and neither can join this transaction.
    // The queue is in the same database since SC-518, but BullMQ holds its own
    // connection, so its writes are outside the tx just as R2's are. Doing both
    // *after* the commit is deliberate — see the purges at the bottom.
    let echoed = new Map<PgTable, string[]>();
    await withTransaction(
      async (tx) => {
        echoed = await this.deleteRows(tx, userId);
      },
      // Erasing late is no harm and never erasing is, so the limit is a wide one.
      { name: 'deleteAllUserData', timeout: 2 * STATEMENT_TIMEOUT_MS }
    );
    await this.purgeAfterCommit(userId, echoed, runningJobId);

    return { success: true };
  }

  /**
   * What an erasure holds before it touches any other row, `users` included. A
   * wallet import locks its review and then, through the foreign keys of what it
   * adds, the person's `users` row. An erasure that took the two the other way
   * round would wait for the import while the import waits for it, and Postgres
   * would end one of them. Taking these locks twice in one transaction is harmless.
   */
  async lockForErasure(tx: DatabaseTransaction, userId: string): Promise<void> {
    // Before household or manifest locks: previews must finish before erasure can sweep their receipts.
    await lockCategoryRuleOwner(tx, userId);
    // A wallet import that is writing ends first, so what it adds is erased too;
    // one that has not begun finds its review gone.
    await this.jobs.lockWalletImports(userId, tx);
  }

  /**
   * The row half of the flow, inside a transaction the CALLER owns, so that
   * `DeleteAccountUseCase` can remove the account in the same commit (SC-1260).
   * Returns what `purgeAfterCommit` needs, which must run only once that
   * transaction has committed.
   */
  async deleteRows(tx: DatabaseTransaction, userId: string): Promise<Map<PgTable, string[]>> {
    await this.lockForErasure(tx, userId);
    const echoed = new Map<PgTable, string[]>();
    // Before the manifest deletes the membership: an admin's household passes
    // to the member who joined first, or goes with them when they are alone (SC-1647).
    await this.households.beforeUserRemoved(userId, tx);
    // Every table keyed on `users.id` is classified in the manifest, and
    // the loop is driven by it rather than by a hand-written list of
    // deletes. That is the whole point: this flow was correct when it was
    // written and silently wrong three months later, because a new table
    // is not a change to any file anyone re-reads (SC-1018). Junction
    // tables (holdingGroups, accountGroups, vaultHoldings,
    // holdingCoverage, documentExtractions, paymentOccurrences,
    // vendorAliases) carry no userId and cascade from their parents here.
    for (const entry of USER_DATA_TABLE_DISPOSITIONS) {
      if (entry.kind === 'keep') continue;

      if (entry.kind === 'anonymise') {
        await tx
          .update(entry.table)
          .set({ [columnKey(entry.table, entry.userColumn)]: null })
          .where(eq(entry.userColumn, userId));
        continue;
      }

      const removed = await tx
        .delete(entry.table)
        .where(eq(entry.userColumn, userId))
        .returning({ echo: entry.echo });
      echoed.set(
        entry.table,
        removed.map((row) => String(row.echo))
      );
    }

    // The user row survives on purpose — the account stays able to sign
    // in — so its own columns are the one thing the FK enumeration above
    // cannot reach. The manifest classifies them too; anything holding
    // content the user entered is cleared here.
    const cleared = USER_ROW_COLUMN_DISPOSITIONS.filter((c) => c.kind === 'clear');
    if (cleared.length > 0) {
      await tx
        .update(schema.users)
        .set(Object.fromEntries(cleared.map((c) => [columnKey(schema.users, c.column), null])))
        .where(eq(schema.users.id, userId));
    }

    this.logger.info(
      {
        userId,
        removed: Object.fromEntries(
          [...echoed].map(([table, rows]) => [getTableConfig(table).name, rows.length])
        ),
        clearedUserColumns: cleared.length,
      },
      'All user data deleted successfully'
    );
    return echoed;
  }

  /** The object-store and queue half; see the purges below for why it follows the commit. */
  async purgeAfterCommit(
    userId: string,
    echoed: Map<PgTable, string[]>,
    runningJobId?: string
  ): Promise<void> {
    await this.purgeStoredObjects(userId, [
      ...(echoed.get(schema.documents) ?? []),
      ...(echoed.get(schema.userBackups) ?? []),
    ]);
    await this.purgeQueuePayloads(userId, echoed.get(schema.userJobs) ?? [], runningJobId);
  }

  /**
   * Remove the R2 objects behind the documents and backups just deleted —
   * the bank statements, screenshots and invoices, and the backup files that
   * hold every ledger row (SC-1649). Documents outlived this flow entirely
   * until SC-1014.
   *
   * **Objects go after the commit, and the failure this ordering picks is the
   * recoverable one.** An object delete cannot join a Postgres transaction.
   * Deleting objects first means a rollback leaves rows pointing at bytes that
   * are gone — dead pointers on a user whose data was NOT deleted, and nothing
   * can repair them. Deleting them after means a failed object delete leaves
   * bytes with no row, which is enumerable by prefix
   * (`documents/{userId}/{documentId}.{ext}`, `DocumentRetentionService:36`)
   * and logged with its key.
   *
   * `DocumentDeletionService` reaches the same order for a different reason
   * and is deliberately not reused: it runs its own connection outside this
   * transaction, and it REFUSES a document a settled payment occurrence
   * depends on — a refusal that is right one document at a time and wrong
   * here, where the payments were removed moments ago.
   */
  private async purgeStoredObjects(userId: string, r2Keys: string[]): Promise<void> {
    if (r2Keys.length === 0) return;
    let storage: StorageFacade;
    try {
      storage = Container.get(StorageFacade);
    } catch (err) {
      this.logger.error(
        { userId, objects: r2Keys.length, error: err instanceof Error ? err.message : String(err) },
        'Storage unavailable; document rows are deleted but their stored objects remain'
      );
      return;
    }

    let removed = 0;
    for (const key of r2Keys) {
      try {
        await storage.delete(key);
        removed++;
      } catch (err) {
        // One unreachable object must not strip the rest. It is logged with
        // its key because that is the only thing left that can find it.
        this.logger.warn(
          { userId, r2Key: key, error: err instanceof Error ? err.message : String(err) },
          'Document row deleted but its stored object could not be removed'
        );
      }
    }
    this.logger.info(
      { userId, objects: r2Keys.length, removed },
      'Stored objects purged for deleted user'
    );
  }

  /**
   * Purge the user's BullMQ job payloads from the queue (the `bullmq` schema
   * of the application database, not Redis). The `user_jobs` rows are
   * gone; without this the payloads (wallet addresses, exchange names,
   * sometimes a file's r2Key) linger until BullMQ's own cleanup ages them out.
   * `queue.getJob(id)` returns null for ids never enqueued (inline-completed
   * jobs), so missing is a no-op. The currently-executing self-delete job is
   * NOT removed here: BullMQ refuses to remove a job a worker holds, and that
   * job removes itself on completion instead (`removeOnComplete: true` on its
   * descriptor, SC-1545). So it is skipped by id rather than tried: it matches
   * twice, by the id `user_jobs` recorded and by its payload, and each attempt
   * logged the warning below on every deletion (SC-1560).
   */
  private async purgeQueuePayloads(
    userId: string,
    jobIds: string[],
    runningJobId?: string
  ): Promise<void> {
    try {
      const client = Container.get(QueueClient);
      const queue = client.get();
      let removed = 0;
      for (const jobId of jobIds) {
        if (jobId === runningJobId) continue;
        try {
          const job = await queue.getJob(jobId);
          if (job) {
            await job.remove();
            removed++;
          }
        } catch (err) {
          this.logger.warn(
            { userId, jobId, error: err instanceof Error ? err.message : String(err) },
            'Failed to remove BullMQ payload during user-data-delete (non-fatal)'
          );
        }
      }
      removed += await this.purgeJobsNamingUser(client, userId, runningJobId);
      const deadLetters = await this.purgeDeadLetters(client, userId, new Set(jobIds));
      this.logger.info(
        { userId, totalJobIds: jobIds.length, removed, deadLetters },
        'BullMQ payloads purged for deleted user'
      );
    } catch (err) {
      // QueueClient not configured — likely a test context where the queue
      // isn't wired. The DB delete already happened; surface it, don't fail.
      this.logger.warn(
        { userId, error: err instanceof Error ? err.message : String(err) },
        'QueueClient unavailable; skipping BullMQ payload purge'
      );
    }
  }

  /**
   * The ids above are the ones `user_jobs` recorded, and a job with no such
   * row kept its payload: production held five `failed` rows for two accounts
   * that no longer existed (SC-1545). Matched on the payload, as the dead
   * letters below are.
   */
  private async purgeJobsNamingUser(
    client: QueueClient,
    userId: string,
    runningJobId?: string
  ): Promise<number> {
    let removed = 0;
    for (const job of await client.get().getJobs()) {
      if ((job.data as { userId?: unknown } | null)?.userId !== userId) continue;
      if (runningJobId !== undefined && job.id === runningJobId) continue;
      try {
        await job.remove();
        removed++;
      } catch (err) {
        this.logger.warn(
          { userId, jobId: job.id, error: err instanceof Error ? err.message : String(err) },
          'Failed to remove BullMQ payload during user-data-delete (non-fatal)'
        );
      }
    }
    return removed;
  }

  /**
   * A job that exhausts its retries is COPIED to the dead-letter queue under a
   * new id, and nothing consumes that queue, so the copy outlives both the
   * original and its `user_jobs` row. It is matched on the payload it wraps,
   * because the id above cannot find it. Production held one for an account
   * deleted a day earlier (SC-1509).
   */
  private async purgeDeadLetters(
    client: QueueClient,
    userId: string,
    jobIds: Set<string>
  ): Promise<number> {
    let removed = 0;
    for (const dead of await client.deadLetter().getJobs()) {
      const wrapped = dead.data as { originalJobId?: unknown; data?: { userId?: unknown } } | null;
      const theirs =
        wrapped?.data?.userId === userId ||
        (typeof wrapped?.originalJobId === 'string' && jobIds.has(wrapped.originalJobId));
      if (!theirs) continue;
      try {
        await dead.remove();
        removed++;
      } catch (err) {
        this.logger.warn(
          { userId, jobId: dead.id, error: err instanceof Error ? err.message : String(err) },
          'Failed to remove a dead-lettered payload during user-data-delete (non-fatal)'
        );
      }
    }
    return removed;
  }
}
