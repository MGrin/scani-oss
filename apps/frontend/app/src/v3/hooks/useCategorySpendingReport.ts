import type {
  CategorySpendingComparison,
  CategorySpendingComparisonInput,
  CategorySpendingInput,
  CategorySpendingReport,
} from '@scani/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';

export interface OwnedSpendingReport {
  ownerId: string | null;
  authRevision: number;
  input: CategorySpendingInput;
  report: CategorySpendingReport;
}

interface ComparisonSelection {
  mode: 'comparison';
  input: CategorySpendingComparisonInput;
  valid: boolean;
  rawScope: string;
}

type OwnedResult = {
  ownerId: string | null;
  authRevision: number;
  pageId: string;
  epoch: number;
} & (
  | { mode: 'overview'; input: CategorySpendingInput; report: CategorySpendingReport }
  | {
      mode: 'comparison';
      input: CategorySpendingComparisonInput;
      report: CategorySpendingComparison;
    }
);

export function useCategorySpendingReport(
  input: CategorySpendingInput,
  valid: boolean,
  selection?: ComparisonSelection
) {
  const auth = useAuthIdentity();
  const client = trpc.useUtils().client;
  const cache = useQueryClient();
  const [pageId] = useState(() => crypto.randomUUID());
  const identity = auth?.getIdentity();
  const ownerId =
    identity?.eligible &&
    !auth?.isDemo &&
    auth?.status === 'authenticated' &&
    auth.user?.id === identity.ownerId &&
    auth.session?.user.id === identity.ownerId &&
    !auth.logoutPending
      ? identity.ownerId
      : null;
  const revision = identity?.revision ?? -1;
  const mode = selection?.mode ?? 'overview';
  const selectedInput = selection?.input ?? input;
  const selectedValid = selection?.valid ?? valid;
  const scope = JSON.stringify(selectedInput);
  const context = `${ownerId}:${revision}:${mode}:${scope}:${selection?.rawScope ?? ''}:${auth?.isDemo === true}:${selectedValid}`;
  const generation = useRef({ context, epoch: 0 });
  if (generation.current.context !== context)
    generation.current = { context, epoch: generation.current.epoch + 1 };
  const epoch = generation.current.epoch;
  const requestContext = `${context}:${epoch}`;
  const live = useRef(requestContext);
  live.current = requestContext;
  const isDemo = auth?.isDemo === true;
  const queryKey = useMemo(
    () =>
      [
        ['transactions', mode === 'overview' ? 'spending' : 'spendingComparison'],
        {
          type: 'query',
          pageId,
          authRevision: revision,
          ownerId,
          input: JSON.parse(scope) as CategorySpendingInput | CategorySpendingComparisonInput,
          mode,
          epoch,
          rawScope: selection?.rawScope,
          isDemo,
          valid: selectedValid,
        },
      ] as const,
    [pageId, revision, ownerId, scope, isDemo, selectedValid, mode, epoch, selection?.rawScope]
  );
  const options = {
    queryKey,
    queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<OwnedResult> => {
      const current = () => {
        const now = auth?.getIdentity();
        return (
          live.current === requestContext &&
          !signal?.aborted &&
          ((auth?.isDemo && mode === 'overview') ||
            (ownerId !== null &&
              now?.eligible &&
              !now.logoutPending &&
              now.ownerId === ownerId &&
              now.revision === revision))
        );
      };
      if (!current()) throw new Error('Report context changed');
      const result: OwnedResult = selection
        ? {
            mode: 'comparison',
            input: selection.input,
            report: await client.transactions.spendingComparison.query(selection.input, { signal }),
            ownerId,
            authRevision: revision,
            pageId,
            epoch,
          }
        : {
            mode: 'overview',
            input,
            report: await client.transactions.spending.query(input, { signal }),
            ownerId,
            authRevision: revision,
            pageId,
            epoch,
          };
      if (!current()) throw new Error('Report context changed');
      return result;
    },
  };
  const query = useQuery({
    ...options,
    keepPreviousData: false,
    enabled: selectedValid && (mode !== 'comparison' || !isDemo) && (ownerId !== null || isDemo),
  });
  useEffect(
    () => () => {
      void cache.cancelQueries({ queryKey, exact: true });
    },
    [cache, queryKey]
  );
  const envelope =
    query.data &&
    query.data.ownerId === ownerId &&
    query.data.authRevision === revision &&
    query.data.mode === mode &&
    query.data.pageId === pageId &&
    query.data.epoch === epoch &&
    JSON.stringify(query.data.input) === scope &&
    (ownerId !== null || auth?.isDemo)
      ? query.data
      : undefined;
  return {
    ...query,
    data: envelope?.mode === 'overview' ? envelope.report : undefined,
    comparisonData: envelope?.mode === 'comparison' ? envelope.report : undefined,
    envelope: ownerId !== null && envelope?.mode === 'overview' ? envelope : undefined,
    refresh: async (month: string) => {
      if (
        mode !== 'overview' ||
        live.current !== requestContext ||
        month !== input.month ||
        input.accountId ||
        input.detail
      ) {
        throw new Error('Report context changed');
      }
      await cache.fetchQuery({ ...options, staleTime: 0 });
    },
  };
}
