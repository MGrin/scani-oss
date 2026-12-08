import type { CategorySpendingInput, CategorySpendingReport } from '@scani/shared';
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

export function useCategorySpendingReport(input: CategorySpendingInput, valid: boolean) {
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
  const scope = JSON.stringify(input);
  const context = `${ownerId}:${revision}:${scope}:${auth?.isDemo === true}:${valid}`;
  const live = useRef(context);
  live.current = context;
  const isDemo = auth?.isDemo === true;
  const queryKey = useMemo(
    () =>
      [
        ['transactions', 'spending'],
        {
          type: 'query',
          pageId,
          authRevision: revision,
          ownerId,
          input: JSON.parse(scope) as CategorySpendingInput,
          isDemo,
          valid,
        },
      ] as const,
    [pageId, revision, ownerId, scope, isDemo, valid]
  );
  const options = {
    queryKey,
    queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<OwnedSpendingReport> => {
      const current = () => {
        const now = auth?.getIdentity();
        return (
          live.current === context &&
          !signal?.aborted &&
          (auth?.isDemo ||
            (ownerId !== null &&
              now?.eligible &&
              now.ownerId === ownerId &&
              now.revision === revision))
        );
      };
      if (!current()) throw new Error('Report context changed');
      const report = await client.transactions.spending.query(input, { signal });
      if (!current()) throw new Error('Report context changed');
      return { ownerId, authRevision: revision, input, report };
    },
  };
  const query = useQuery({
    ...options,
    keepPreviousData: false,
    enabled: valid && (ownerId !== null || auth?.isDemo === true),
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
    JSON.stringify(query.data.input) === scope &&
    (ownerId !== null || auth?.isDemo)
      ? query.data
      : undefined;
  return {
    ...query,
    data: envelope?.report,
    envelope: ownerId !== null ? envelope : undefined,
    refresh: async (month: string) => {
      if (live.current !== context || month !== input.month || input.accountId || input.detail) {
        throw new Error('Report context changed');
      }
      await cache.fetchQuery({ ...options, staleTime: 0 });
    },
  };
}
