import {
  describeJobFailure,
  isReviewableJobName,
  type JobFailureDescription,
  type JobOutcome,
  outcomeState,
  readJobOutcome,
  statementFormatLabel,
} from '@scani/shared';
import type { TFunction } from 'i18next';

/**
 * The jobs list's pure half — what a job's state is called, whether it is still
 * waiting on the user, and the one line of payload a row can carry.
 *
 * v2 splits the list into four `Card` sections (Needs your review / Active /
 * Completed / Failed) built by four `filter` calls. v3 keeps the same four
 * buckets but makes them a **filter dimension and a group-by** on one list,
 * because that is what they are: four static sections mean three of them are
 * empty most of the time, and the one that matters — "needs your review" —
 * only leads while it is non-empty. As a filter option it is reachable at any
 * time, and the default grouping still floats it to the top.
 */

/**
 * The status poll's query options. The app's client calls an answer fresh for
 * 30 s, so a poll through the cache asked the server once and then repeated
 * "active" to itself for half a minute after the job had finished (SC-1542).
 */
export const JOB_STATUS_POLL_OPTIONS = { staleTime: 0 } as const;

/**
 * Whether the status poll has its last answer. The queue's own word is final:
 * BullMQ calls a job `failed` only once its attempts are spent. A realtime
 * `failed` is one attempt's, and a retry may still complete, so of the
 * realtime states only `completed` ends the poll.
 *
 * Nothing ended it before. The 30 s cache hid that as one request per half
 * minute on a finished job's page; asking the server every time would have
 * made it one every 2 s (SC-1542).
 */
export function jobPollIsDone(source: 'poll' | 'event', state: string | undefined): boolean {
  if (state === 'completed') return true;
  return source === 'poll' && state === 'failed';
}

/** The fields the list's own logic reads off a `jobs.listMine` row. */
export interface JobRow {
  jobId: string;
  jobName: string;
  state: string;
  createdAt: string | Date;
  actionTakenAt?: string | Date | null;
  payloadSummary?: unknown;
  /** The failure half of the row (SC-153). `state === 'failed'` alone cannot
   *  separate a retry that is coming from one that never will, and the list is
   *  where that distinction is worth the most — it is the screen someone opens
   *  to find out whether their import is still going. */
  deadAt?: string | Date | null;
  failureReason?: string | null;
  attemptsMade?: number | null;
  attemptsAllowed?: number | null;
  /** What a completed run produced, as counts — the list row's stand-in for
   *  the `result` it does not carry (SC-1527). */
  outcome?: JobOutcome | null;
  /** Set on a row that stands for a whole app-open refresh (SC-1724). */
  burst?: RefreshBurst;
}

/** The per-account refreshes one app-open queued, as counts. */
interface RefreshBurst {
  total: number;
  done: number;
  failed: number;
  running: number;
}

/** BullMQ's own states, in the order a run moves through them. */
const STATE_KEYS: Record<string, string> = {
  queued: 'v3.jobs.state.queued',
  active: 'v3.jobs.state.active',
  progress: 'v3.jobs.state.progress',
  completed: 'v3.jobs.state.completed',
  failed: 'v3.jobs.state.failed',
};

/**
 * A state a *reader* can read. The framework's own vocabulary is not it: these
 * five arrive as `completed` / `failed` and were rendered by a hardcoded
 * English table, so the job detail header said "Completed" over an otherwise
 * Russian page (SC-421).
 *
 * The fallback is the raw state rather than a key, because BullMQ can emit one
 * we have no word for (`stalled`) and a bare `v3.jobs.state.stalled` on screen
 * is worse than the state's own name.
 */
export function jobStateLabel(t: TFunction, state: string): string {
  const key = STATE_KEYS[state];
  return key ? t(key) : state;
}

/**
 * The failure, named (SC-424).
 *
 * `describeJobFailure` answers with a code and its operands because it lives in
 * `@scani/shared`, which the API and the worker import and which therefore has
 * no `t()`. This is the naming half, and it is why the chip beside a Russian
 * "Завершена" no longer reads "Failed — won't retry".
 *
 * Both halves take the same `description` so a chip and the sentence under it
 * cannot describe different failures — the property SC-153 bought and the one
 * worth keeping through a refactor of the return type.
 *
 * `t` is narrowed to what these two actually call rather than to i18next's
 * `TFunction`, for the same reason `ReviewTexts.t` in `review-text.ts` is:
 * the review feed composes a dead job's line through the same naming, and
 * passes the `t` it was handed rather than an i18next instance.
 */
export type JobFailureTranslate = (key: string, vars?: Record<string, unknown>) => string;

export function jobFailureLabel(
  t: JobFailureTranslate,
  description: JobFailureDescription
): string {
  if (description.code === 'retrying') {
    return t('v3.jobs.failure.retrying.label', {
      made: description.attemptsMade,
      allowed: description.attemptsAllowed,
    });
  }
  return t(`v3.jobs.failure.${description.code}.label`);
}

/**
 * `detailShown` says whether the caller is about to render
 * `job.userFacingError` beneath this sentence. Only `unrecoverable` reads it,
 * and it defaults to `false` on purpose — a surface that does not render the
 * detail block must not be able to produce a sentence pointing at it, so
 * naming the detail is opt-in the same way the detail itself is (SC-551's
 * `userFacing`, one layer out).
 *
 * The default used to be the only wording, and it read "Check the details
 * below, correct them, and start it again" — while `JobDetailHeader` gates
 * that block on `job.userFacingError`, which is `null` for any throw nobody
 * marked. Two such throws exist in the worker today
 * (`exchange-import.ts:243`, `wallet-import.ts:40`), and both rendered an
 * instruction to read something that was not on the page (SC-554). The review
 * feed's dead-job line (`review-text.ts`) never had a detail block at all.
 *
 * This stays meaningful after those two throws are marked, or after the last
 * unmarked throw in the codebase disappears: `userFacingError` is nullable for
 * every job at the schema level, and the review feed renders this sentence
 * with no detail block regardless of what any processor does. The `false`
 * branch is reachable from a caller, not from a processor's choice.
 */
export function jobFailureSentence(
  t: JobFailureTranslate,
  description: JobFailureDescription,
  options: { detailShown?: boolean; jobName?: string } = {}
): string {
  switch (description.code) {
    case 'unrecoverable':
      if (!options.detailShown) return t('v3.jobs.failure.unrecoverable.sentence');
      return t(
        failureDetailIsOurs(options.jobName)
          ? 'v3.jobs.failure.unrecoverable.sentenceWithFileDetail'
          : 'v3.jobs.failure.unrecoverable.sentenceWithDetail'
      );
    case 'retrying':
      return t('v3.jobs.failure.retrying.sentence', {
        made: description.attemptsMade,
        allowed: description.attemptsAllowed,
      });
    case 'exhausted':
      // `count`, not a plain operand: "tried 2 times" and "tried 5 times" are
      // different words in Russian, and this is the one sentence here that
      // interpolates a number into a noun phrase.
      return t('v3.jobs.failure.exhausted.sentence', { count: description.attemptsAllowed });
    default:
      return t(`v3.jobs.failure.${description.code}.sentence`);
  }
}

/**
 * A file import's failure detail is a sentence Scani wrote for the owner ("Save
 * it as .xlsx or CSV"), not an upstream rejection code. So it reads as prose,
 * and the sentence above it does not ask them to correct anything (SC-1736).
 */
export function failureDetailIsOurs(jobName: string | undefined): boolean {
  return jobName === 'file-import';
}

const RUNNING_STATES = new Set(['queued', 'active', 'progress']);

export function isJobRunning(job: JobRow): boolean {
  return RUNNING_STATES.has(job.state);
}

/** The state a row shows: the same outcome-derived state the job page's chip
 *  shows, read off the row's counts instead of the full result (SC-1527). */
export function jobOutcomeState(job: JobRow): string {
  return outcomeState(job.state, job.outcome);
}

/**
 * A finished job whose result the user still has to confirm before its
 * holdings count toward the portfolio. `REVIEWABLE_JOB_NAMES` in
 * `@scani/shared` is the single list of which job names have that follow-up,
 * shared with the server's own review feed so the two cannot disagree.
 */
export function jobNeedsAction(job: JobRow): boolean {
  return (
    jobOutcomeState(job) === 'completed' && isReviewableJobName(job.jobName) && !job.actionTakenAt
  );
}

/**
 * The four buckets, as one value per job. This is both the group-by key and
 * the filter value, so a job cannot be in "Needs your review" for one and
 * "Completed" for the other — which is exactly what v2's two independent
 * `filter` calls allow (a pending job appears in both its sections).
 */
export type JobBucket = 'review' | 'running' | 'completed' | 'failed';

export function jobBucket(job: JobRow): JobBucket {
  if (jobNeedsAction(job)) return 'review';
  if (isJobRunning(job)) return 'running';
  // A job whose last attempt failed but whose next one is already queued is
  // running, whatever the row says. Filing it under Failed puts a job that
  // needs nothing from anyone in the section people open when something is
  // wrong, and — the half that matters — leaves the section unable to mean
  // "these are dead" (SC-153).
  if (describeJobFailure(job)?.willRetry) return 'running';
  return jobOutcomeState(job) === 'failed' ? 'failed' : 'completed';
}

interface BucketDef {
  key: JobBucket;
  labelKey: string;
}

/** Ordered by urgency, which is the order the group headings appear in. */
const JOB_BUCKETS: readonly BucketDef[] = [
  { key: 'review', labelKey: 'v3.jobs.bucket.review' },
  { key: 'running', labelKey: 'v3.jobs.bucket.running' },
  { key: 'failed', labelKey: 'v3.jobs.bucket.failed' },
  { key: 'completed', labelKey: 'v3.jobs.bucket.completed' },
];

export function jobBucketLabel(t: TFunction, bucket: JobBucket): string {
  const found = JOB_BUCKETS.find((entry) => entry.key === bucket);
  return found ? t(found.labelKey) : bucket;
}

/**
 * Bucket options for the filter sheet, restricted to the buckets actually
 * present. An option that can only ever produce the filtered-empty screen is a
 * control that lies about what the list contains.
 */
export function jobBucketOptions(
  t: TFunction,
  jobs: readonly JobRow[]
): { value: string; label: string }[] {
  const present = new Set(jobs.map(jobBucket));
  return JOB_BUCKETS.filter((entry) => present.has(entry.key)).map((entry) => ({
    value: entry.key,
    label: t(entry.labelKey),
  }));
}

function time(value: string | Date): number {
  return typeof value === 'string' ? new Date(value).getTime() : value.getTime();
}

export function compareJobs(a: JobRow, b: JobRow, field: string, direction: string): number {
  const mult = direction === 'asc' ? 1 : -1;
  switch (field) {
    case 'started':
      return (time(a.createdAt) - time(b.createdAt)) * mult;
    default:
      return 0;
  }
}

/**
 * The state to *show*, given what the run actually produced.
 *
 * BullMQ says "completed" when the worker returned without throwing, even if
 * every per-file outcome inside the result failed — a screenshot parse that
 * extracted zero holdings, a manual create where every price fetch errored. A
 * green "Completed" chip above a red failure body is the mismatch users
 * reported, so the chip reads the result. The framework state is left alone for
 * everything still running and for results we cannot introspect.
 *
 * The reading itself is `readJobOutcome` in `@scani/shared`, which the server
 * also runs for every list row — so `jobOutcomeState` badges the list the way
 * this badges the page (SC-1527).
 *
 * Only the chip uses this. The body still renders on the framework state,
 * because it has to show the result as soon as the worker finishes regardless
 * of what is in it.
 */
export function deriveJobOutcomeState(jobName: string, state: string, result: unknown): string {
  return outcomeState(state, readJobOutcome(jobName, result));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * The one identifying line a row can carry about *what* the job was pointed at
 * — a chain and address, a file count, an exchange name.
 *
 * A string rather than v2's `<JobSummary>` element: on a `<DataRow>` this is
 * the sublabel, which truncates, and the row's own `aria-label` has to be able
 * to say it. Field names track the backend's sanitised `payload_summary`.
 */
export function summariseJobPayload(
  t: TFunction,
  jobName: string,
  payloadSummary: unknown
): string | null {
  const summary = asRecord(payloadSummary);
  switch (jobName) {
    case 'wallet-import': {
      const parts = [summary.chain, summary.address, summary.label]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' · ');
      return parts || null;
    }
    case 'wallet-import-confirm':
      return typeof summary.label === 'string' && summary.label ? summary.label : null;
    case 'screenshot-parse': {
      const count = Number(summary.fileCount ?? 0);
      return Number.isFinite(count) && count > 0 ? t('v3.jobs.fileCount', { count }) : null;
    }
    case 'exchange-import':
      return typeof summary.provider === 'string' ? summary.provider : null;
    // `enrich` is a pipeline stage every upload passes through, so it is not
    // named (SC-1527): "csv · enriched" told a reader nothing they could use.
    case 'file-import':
      return typeof summary.fileType === 'string' && summary.fileType.length > 0
        ? t('v3.jobs.kind.fileOfType', { type: statementFormatLabel(summary.fileType) })
        : t('v3.jobs.kind.fileFallback');
    case 'holding-price-update':
      return t('v3.jobs.kind.holdingPriceRefresh');
    case 'user-data-delete':
      return t('v3.jobs.kind.deleteAllData');
    default:
      return null;
  }
}

const isTerminalState = (state: string) => state === 'completed' || state === 'failed';

/**
 * Which state a job page shows, from the fetched row and the live stream.
 *
 * A terminal row wins, and a live non-terminal state is shown while the row
 * lags. A live TERMINAL state is not shown on its own: the row carrying it
 * also carries what the terminal state means — `actionTakenAt`, the result,
 * the failure — and a page that adopts "completed" from the stream while
 * keeping the row's old `actionTakenAt` reads a finished CSV import as "waiting
 * on you" (SC-1275). So it asks for the row instead, and `refetch` says so.
 */
export function displayedJobState(
  rowState: string,
  liveState: string
): { state: string; refetch: boolean } {
  if (isTerminalState(rowState)) return { state: rowState, refetch: false };
  if (isTerminalState(liveState)) return { state: rowState, refetch: true };
  return { state: liveState !== 'unknown' ? liveState : rowState, refetch: false };
}

/**
 * How long a job page waits between fetches of a row that lags a live terminal
 * state, or `false` to stop. Bounded: a row that never catches up would
 * otherwise cost a request a second for as long as the page stays open, and
 * nothing would say so. A reload still reads the row.
 */
export const ROW_CATCH_UP_POLLS = 30;

export function rowCatchUpInterval(
  rowState: string,
  liveState: string,
  fetchesSoFar: number
): number | false {
  return displayedJobState(rowState, liveState).refetch && fetchesSoFar < ROW_CATCH_UP_POLLS
    ? 1000
    : false;
}

/** What `useJobStatus` knows about one job, from realtime events and the status poll. */
export interface JobStatusSnapshot {
  state: 'queued' | 'active' | 'progress' | 'completed' | 'failed' | 'unknown';
  progress: number | null;
  statusMessage: string | null;
  result: unknown;
  /**
   * The failure in words somebody wrote for this user, or null (SC-551).
   *
   * Named for what it IS, not for the field it came from. It used to be
   * `error` and carry whatever the processor threw — a `DrizzleQueryError`
   * put a full `select … from "holdings"` in it. A name that says `error`
   * invites a renderer to show it, which is exactly what happened.
   */
  userFacingError: string | null;
  attemptsMade: number | null;
  attemptsAllowed: number | null;
  /**
   * The job will not run again. A realtime `failed` is one attempt's, and a
   * retry may still complete, so it is final only once the attempts are spent;
   * the queue's own `failed` is always final (SC-1599). Act on a failure here,
   * never on `state === 'failed'` alone.
   */
  finalFailure: boolean;
}

export const EMPTY_JOB_STATUS: JobStatusSnapshot = {
  state: 'unknown',
  progress: null,
  statusMessage: null,
  result: null,
  userFacingError: null,
  attemptsMade: null,
  attemptsAllowed: null,
  finalFailure: false,
};

/** Nothing later can change it: completed, or failed for good. */
function isSettled(status: JobStatusSnapshot): boolean {
  return status.state === 'completed' || status.finalFailure;
}

/** The realtime event's fields this reducer reads. */
interface JobStatusEvent {
  state?: string;
  progress?: number;
  statusMessage?: string;
  result?: unknown;
  error?: string;
  attemptsMade?: number;
  attemptsAllowed?: number;
}

/** One realtime job event applied to what is known. */
export function applyJobEvent(prev: JobStatusSnapshot, event: JobStatusEvent): JobStatusSnapshot {
  // Once the job has settled, ignore any later event. Redis pub/sub preserves
  // order within a publisher but BullMQ's retry semantics + the
  // lifecycle-publisher setup can re-emit an `active` or `queued` event after
  // the run already closed — without this guard the UI flips "Completed" back
  // to "Running" until the next refresh. A failed attempt with attempts left
  // has not settled: the retry's events are the job's (SC-1599).
  if (isSettled(prev) && event.state && event.state !== 'completed' && event.state !== 'failed') {
    return prev;
  }
  const state = (event.state as JobStatusSnapshot['state'] | undefined) ?? prev.state;
  const attemptsMade = event.attemptsMade ?? prev.attemptsMade;
  const attemptsAllowed = event.attemptsAllowed ?? prev.attemptsAllowed;
  return {
    state,
    progress: event.progress ?? prev.progress,
    // Latch the latest worker-emitted phase message. JobHeader only renders
    // it for in-flight states.
    statusMessage: event.statusMessage ?? prev.statusMessage,
    result: event.result ?? prev.result,
    userFacingError: event.error ?? null,
    attemptsMade,
    attemptsAllowed,
    // Unknown attempts read as not final: the status poll then settles it from
    // the queue's own word.
    finalFailure:
      state === 'failed' &&
      attemptsMade !== null &&
      attemptsAllowed !== null &&
      attemptsMade >= attemptsAllowed,
  };
}

/** The `jobs.status` answer's fields this reducer reads. */
interface JobStatusPollAnswer {
  state: string;
  progress?: unknown;
  returnvalue?: unknown;
  failedReason?: string | null;
  attemptsMade?: number | null;
  attemptsAllowed?: number | null;
}

/** One `jobs.status` poll answer applied to what is known. */
export function applyJobPoll(
  prev: JobStatusSnapshot,
  status: JobStatusPollAnswer
): JobStatusSnapshot {
  const nextState = mapBullState(status.state);
  // Same settled guard as the realtime path — BullMQ's `jobs.status` can
  // briefly return `waiting` for the follow-up price-warm job on the same
  // queue, which could flip us off a settled state.
  if (isSettled(prev) && nextState !== 'completed' && nextState !== 'failed') return prev;
  return {
    state: nextState,
    progress: typeof status.progress === 'number' ? status.progress : null,
    // The poll can't see the realtime-only `statusMessage`; keep the latched
    // one so it persists across brief socket drops while the job runs.
    statusMessage: prev.statusMessage,
    result: status.returnvalue ?? null,
    userFacingError: status.failedReason ?? null,
    attemptsMade: status.attemptsMade ?? null,
    attemptsAllowed: status.attemptsAllowed ?? null,
    // BullMQ calls a job `failed` only once its attempts are spent.
    finalFailure: nextState === 'failed',
  };
}

/** BullMQ's state, in the words `useJobStatus` reports. */
export function mapBullState(state: string): JobStatusSnapshot['state'] {
  switch (state) {
    case 'waiting':
    case 'waiting-children':
    case 'delayed':
      return 'queued';
    case 'active':
      return 'active';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

const OPEN_REFRESH = 'app-open-refresh';
const ACCOUNT_REFRESH = 'refresh-account-balance';

function burstRequestId(job: JobRow): string | null {
  if (job.jobName !== OPEN_REFRESH && job.jobName !== ACCOUNT_REFRESH) return null;
  const requestId = asRecord(job.payloadSummary).requestId;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : null;
}

/** The app-open a job's page should list the refreshes of, if it is one. */
export function burstRequestIdOf(job: Pick<JobRow, 'jobName' | 'payloadSummary'>): string | null {
  if (job.jobName !== OPEN_REFRESH) return null;
  const requestId = asRecord(job.payloadSummary).requestId;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : null;
}

/**
 * One app-open queues one `refresh-account-balance` per synced account, each
 * carrying the `requestId` of the `app-open-refresh` that queued it (SC-1724).
 * Listed one per row they read as a backlog, so a burst of two or more is one
 * row: the open's own row when it is still listed, so the row opens the page
 * that lists the accounts, otherwise the burst's first refresh.
 *
 * A refresh someone started by hand has a `requestId` of its own and stays a
 * row of its own; so does any row written before refreshes recorded one.
 */
export function foldRefreshBursts(jobs: JobRow[]): JobRow[] {
  const members = new Map<string, { open?: JobRow; refreshes: JobRow[] }>();
  for (const job of jobs) {
    const requestId = burstRequestId(job);
    if (!requestId) continue;
    const entry = members.get(requestId) ?? { refreshes: [] };
    if (job.jobName === OPEN_REFRESH) entry.open = job;
    else entry.refreshes.push(job);
    members.set(requestId, entry);
  }

  const folded: JobRow[] = [];
  const emitted = new Set<string>();
  for (const job of jobs) {
    const requestId = burstRequestId(job);
    const entry = requestId ? members.get(requestId) : undefined;
    if (!requestId || !entry || entry.refreshes.length < 2) {
      folded.push(job);
      continue;
    }
    if (emitted.has(requestId)) continue;
    emitted.add(requestId);
    const { refreshes } = entry;
    const running = refreshes.filter(isJobRunning).length;
    const failed = refreshes.filter((r) => r.state === 'failed').length;
    const done = refreshes.length - running - failed;
    const head = entry.open ?? refreshes[0] ?? job;
    folded.push({
      ...head,
      state: running > 0 ? 'active' : done > 0 ? 'completed' : 'failed',
      deadAt: null,
      failureReason: null,
      outcome: null,
      burst: { total: refreshes.length, done: done + failed, failed, running },
    });
  }
  return folded;
}

/** A row's title: the burst's, when the row stands for one (SC-1724). */
export function jobRowLabel(t: TFunction, job: JobRow, fallback: string): string {
  const { burst } = job;
  if (!burst) return fallback;
  return burst.running > 0
    ? t('v3.jobs.burst.refreshing', { count: burst.total })
    : t('v3.jobs.burst.refreshed', { count: burst.total });
}

/**
 * A row's second line: a burst's progress while it runs, its failures after;
 * a single refresh's account name (SC-1724).
 */
export function jobRowSummary(
  t: TFunction,
  job: JobRow,
  accountNames?: ReadonlyMap<string, string>
): string | null {
  const { burst } = job;
  if (!burst && job.jobName === ACCOUNT_REFRESH) {
    const accountId = asRecord(job.payloadSummary).accountId;
    return (typeof accountId === 'string' && accountNames?.get(accountId)) || null;
  }
  if (!burst) return summariseJobPayload(t, job.jobName, job.payloadSummary);
  if (burst.running > 0)
    return t('v3.jobs.burst.progress', { done: burst.done, total: burst.total });
  return burst.failed > 0 ? t('v3.jobs.burst.failed', { count: burst.failed }) : null;
}

export interface BurstAccountRow {
  job: JobRow;
  /** The account's name; the job's own label when it is no longer listed. */
  label: string;
}

/**
 * The per-account refreshes one app-open queued, each under its account's
 * name (SC-1724). `names` maps account id to name.
 */
export function burstAccountRows(
  t: TFunction,
  jobs: JobRow[],
  requestId: string,
  names: ReadonlyMap<string, string>
): BurstAccountRow[] {
  return jobs
    .filter((job) => job.jobName === ACCOUNT_REFRESH && burstRequestId(job) === requestId)
    .map((job) => {
      const accountId = asRecord(job.payloadSummary).accountId;
      const name = typeof accountId === 'string' ? names.get(accountId) : undefined;
      return { job, label: name ?? t('v3.jobs.label.accountRefresh') };
    });
}
