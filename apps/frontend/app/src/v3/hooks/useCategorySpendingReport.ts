import {
  type CategorySpendingComparison,
  type CategorySpendingComparisonInput,
  type CategorySpendingInput,
  type CategorySpendingReport,
  categoryBudgetSetSchema,
} from '@scani/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useAuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';
import { categorySpendingExportRows } from '../lib/category-spending-export';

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
  selection?: ComparisonSelection,
  overviewScope = ''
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
  const selectedRawScope = selection?.rawScope ?? overviewScope;
  const context = `${ownerId}:${revision}:${mode}:${scope}:${selectedRawScope}:${auth?.isDemo === true}:${selectedValid}`;
  const generation = useRef({ context, epoch: 0 });
  if (generation.current.context !== context)
    generation.current = { context, epoch: generation.current.epoch + 1 };
  const epoch = generation.current.epoch;
  const requestContext = `${context}:${epoch}`;
  const live = useRef(requestContext);
  live.current = requestContext;
  const [dirtyContext, setDirtyContext] = useState<string | null>(null);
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
          rawScope: selectedRawScope,
          isDemo,
          valid: selectedValid,
        },
      ] as const,
    [pageId, revision, ownerId, scope, isDemo, selectedValid, mode, epoch, selectedRawScope]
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
      if (result.mode === 'overview' && input.budgetContract === 'rollover-v1') {
        const report = result.report,
          state = report.budgetState;
        if (
          report.month !== input.month ||
          report.budgetContract !== 'rollover-v1' ||
          report.budgets !== null ||
          report.detail !== null ||
          !state
        )
          throw new Error('Supporting budget snapshot required');
        if (state.status === 'ok') categorySpendingExportRows(input, report);
        else if (state.status === 'work-limit') {
          const seen = new Set<string>();
          if (
            !Number.isSafeInteger(state.workLimit) ||
            state.workLimit < 1 ||
            !Array.isArray(state.bases)
          )
            throw new Error('Invalid budget snapshot');
          for (const base of state.bases) {
            const key = `${base.categoryId}/${base.tokenId}`;
            if (
              seen.has(key) ||
              typeof base.rolloverEnabled !== 'boolean' ||
              typeof base.categoryName !== 'string' ||
              typeof base.tokenName !== 'string' ||
              typeof base.symbol !== 'string' ||
              typeof base.tokenActive !== 'boolean' ||
              !categoryBudgetSetSchema.safeParse({
                month: input.month,
                categoryId: base.categoryId,
                tokenId: base.tokenId,
                limit: base.limit,
                rolloverEnabled: base.rolloverEnabled,
              }).success
            )
              throw new Error('Invalid budget snapshot');
            seen.add(key);
          }
        } else throw new Error('Invalid budget snapshot');
      }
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
    dirty: dirtyContext === requestContext,
    invalidate: () => {
      setDirtyContext(requestContext);
      void cache.invalidateQueries({
        predicate: (query) => {
          const path = query.queryKey[0];
          const scope = query.queryKey[1] as
            | { ownerId?: string; input?: CategorySpendingInput }
            | undefined;
          return (
            Array.isArray(path) &&
            path.join('.') === 'transactions.spending' &&
            scope?.ownerId === ownerId &&
            !scope.input?.accountId &&
            !scope.input?.detail
          );
        },
        refetchType: 'none',
      });
    },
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
      if (live.current !== requestContext) throw new Error('Report context changed');
      setDirtyContext((value) => (value === requestContext ? null : value));
    },
  };
}
