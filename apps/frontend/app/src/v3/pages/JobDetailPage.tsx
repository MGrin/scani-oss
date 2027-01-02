import { useDocumentTitle } from '@scani/ui/hooks/useDocumentTitle';
import { Skeleton } from '@scani/ui/ui/skeleton';
import { PageLayout } from '@scani/ui/v3/components/PageLayout';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { trpc } from '@/lib/trpc';
import { useJobStatus } from '@/v3/hooks/useJobStatus';
import { BackLink } from '../components/BackLink';
import { JobDetailHeader } from '../components/jobs/JobDetailHeader';
import { RefreshBurstAccounts } from '../components/jobs/RefreshBurstAccounts';
import { jobLabelFor } from '../lib/job-labels';
import { resolveV3ReviewRenderer } from '../lib/job-result';
import {
  burstRequestIdOf,
  deriveJobOutcomeState,
  displayedJobState,
  rowCatchUpInterval,
} from '../lib/jobs';
import { V3_ROUTES } from '../lib/routes';

const CONFIRMATION_POLL_MS = 3_000;

/**
 * One job, and whatever its result turns out to be.
 *
 * The body is the reason this is a page and not a peek: `resolveReviewRenderer`
 * picks a per-job-name component that can be a table of extracted holdings with
 * a confirm step on it. That does not fit in a sheet resting at half a phone,
 * and the confirm inside it is the thing the whole review feed exists to reach.
 *
 * The registry and `useJobStatus` are imported from v2 unchanged — the review
 * renderers are the *result* contract with the worker, not presentation v3 gets
 * to restyle unilaterally, and re-implementing them here would fork it. The one
 * exception goes through `resolveV3ReviewRenderer`, which overrides
 * `document-parse` alone; see that module for why that job kind's onward path
 * differs between the generations rather than merely its styling.
 *
 * The state merge is v2's and load-bearing: the DB row wins for terminal states.
 * Live WS events keep arriving after a run finishes (buffered pub/sub, BullMQ
 * retries on a follow-up enqueue), and a naive "live wins" merge flips a
 * finished job back to "active" on screen.
 */
export function JobDetailPage() {
  const { t } = useTranslation();
  const { jobId = '' } = useParams<{ jobId: string }>();
  const live = useJobStatus(jobId || null);
  const jobQuery = trpc.jobs.getMine.useQuery(
    { jobId },
    {
      enabled: Boolean(jobId),
      // Until the row catches up with a live terminal state, poll it: that row
      // is where the outcome's meaning lives (SC-1275). A wallet review whose
      // import runs is asked about until the api says it has ended: the import's
      // own events can report the end before the queue knows of it, or miss it.
      refetchInterval: (data, query) =>
        (data?.confirmation?.running && CONFIRMATION_POLL_MS) ||
        rowCatchUpInterval(data?.state ?? 'unknown', live.state, query.state.dataUpdateCount),
    }
  );
  useDocumentTitle(
    jobQuery.data ? jobLabelFor(t, jobQuery.data.jobName).label : t('v3.jobs.page.title')
  );

  if (jobQuery.isLoading) {
    return (
      <PageLayout measure="wide">
        <BackLink to={V3_ROUTES.jobs} label={t('v3.jobs.detail.backToJobs')} />
        <Skeleton className="h-32 w-full" aria-hidden="true" />
      </PageLayout>
    );
  }

  if (jobQuery.error || !jobQuery.data) {
    return (
      <PageLayout measure="wide">
        <BackLink to={V3_ROUTES.jobs} label={t('v3.jobs.detail.backToJobs')} />
        <p className="text-body text-muted-foreground">{t('v3.jobs.detail.notFound')}</p>
      </PageLayout>
    );
  }

  const job = jobQuery.data;
  const { state } = displayedJobState(job.state, live.state);
  const result = job.result ?? live.result;
  const burstRequestId = burstRequestIdOf(job);

  return (
    <PageLayout measure="wide">
      <BackLink to={V3_ROUTES.jobs} label={t('v3.jobs.detail.backToJobs')} />
      <JobDetailHeader
        job={{
          jobId: job.jobId,
          jobName: job.jobName,
          state: deriveJobOutcomeState(job.jobName, state, result),
          frameworkState: state,
          attemptsMade: job.attemptsMade,
          attemptsAllowed: job.attemptsAllowed,
          payloadSummary: job.payloadSummary,
          createdAt: job.createdAt,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          actionTakenAt: job.actionTakenAt,
          userFacingError: job.userFacingError,
          deadAt: job.deadAt,
          failureReason: job.failureReason,
          retry: job.retry,
          confirming: job.confirmation?.running ?? false,
          statusMessage: live.statusMessage,
        }}
      />
      {state === 'completed'
        ? resolveV3ReviewRenderer(job.jobName).render({
            result,
            jobId: job.jobId,
            actionTakenAt: job.actionTakenAt,
            reviewOutcome: job.reviewOutcome,
            confirmation: job.confirmation,
          })
        : null}
      {burstRequestId ? <RefreshBurstAccounts requestId={burstRequestId} /> : null}
    </PageLayout>
  );
}
