import type { UserJobBase, UserJobDescriptor } from '@scani/queue';
import { z } from 'zod';
import { jobIdOf } from '../job-id';
import { JOB_NAMES } from '../job-names';

// Per-account balance refresh, queued by the user clicking "Refresh
// balance" on a holding. Mirrors HOLDING_PRICE_UPDATE shape but scopes
// to one account so dedup happens by (user, account) — clicking
// twice in quick succession collapses to one in-flight job rather
// than stacking.
export interface RefreshAccountBalanceJob extends UserJobBase {
  /**
   * The holding the button was clicked on (for routing back to the UI).
   * Absent when the refresh was triggered at the account level ("Sync
   * now" on the account page) rather than from a specific holding row.
   */
  holdingId?: string;
  /** The account whose balance should be re-fetched. */
  accountId: string;
  /**
   * Set when an app open queued this rather than a person. Such a refresh is
   * redone by the hourly wallet and exchange syncs, so an upstream timeout on
   * its last attempt is not dead-lettered (SC-1779).
   */
  trigger?: 'app-open';
}

const refreshAccountBalanceSchema: z.ZodType<RefreshAccountBalanceJob> = z.object({
  userId: z.string().min(1),
  requestId: z.string().min(1),
  holdingId: z.string().min(1).optional(),
  accountId: z.string().min(1),
  trigger: z.literal('app-open').optional(),
});

export const REFRESH_ACCOUNT_BALANCE: UserJobDescriptor<RefreshAccountBalanceJob> = {
  name: JOB_NAMES.refreshAccountBalance,
  schema: refreshAccountBalanceSchema,
  defaultOpts: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: 50,
    removeOnFail: 200,
  },
  // Per-(user, accountId) dedup key. requestId is intentionally NOT
  // part of the id so a second click on the same account collapses
  // onto the in-flight job. The api-side `recomputeHistory` flow uses
  // the same pattern (UserJobRepository.findInFlightByName).
  //
  // The retention settings below keep a FINISHED job under this id long
  // after its work is done, and `ON CONFLICT (queue, id) DO NOTHING` has
  // no notion of state — so "collapse onto the in-flight job" silently
  // became "collapse onto any job, including last week's" (SC-846).
  // `BullMqEnqueueService` evicts a finished namesake before adding;
  // read `evictFinishedNamesake` there before changing this id or
  // `removeOnComplete` / `removeOnFail`.
  computeJobId: (d) => jobIdOf(JOB_NAMES.refreshAccountBalance, d.userId, d.accountId),
  // `requestId` is the app-open that queued this, when one did: the Jobs page
  // folds every refresh sharing it into one row (SC-1724).
  summarizePayload: (d) => ({
    holdingId: d.holdingId,
    accountId: d.accountId,
    requestId: d.requestId,
  }),
};
