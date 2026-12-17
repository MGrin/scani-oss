import {
  type AccountCashFundingInput,
  type AccountCashFundingReport,
  accountCashFundingInputSchema,
  accountCashFundingReportSchema,
} from '@scani/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAuthIdentity } from '@/contexts/auth-context';
import { trpc } from '@/lib/trpc';

type Owned = {
  ownerId: string;
  authRevision: number;
  pageId: string;
  epoch: number;
  input: AccountCashFundingInput;
  report: AccountCashFundingReport;
};
export function useAccountCashFunding(input: AccountCashFundingInput, enabled: boolean) {
  const auth = useAuthIdentity();
  const client = trpc.useUtils().client;
  const cache = useQueryClient();
  const identity = auth?.getIdentity();
  const ownerId =
    identity?.eligible &&
    !identity.logoutPending &&
    !auth?.isDemo &&
    auth?.status === 'authenticated' &&
    auth.user?.id === identity.ownerId &&
    auth.session?.user.id === identity.ownerId &&
    !auth.logoutPending
      ? identity.ownerId
      : null;
  const revision = identity?.revision ?? -1;
  const [pageId] = useState(() => crypto.randomUUID());
  const [, paint] = useState(0);
  const valid = enabled && accountCashFundingInputSchema.safeParse(input).success;
  const scope = JSON.stringify(input);
  const context = JSON.stringify([ownerId, revision, scope, valid]);
  const generation = useRef({ context, epoch: 0 });
  if (generation.current.context !== context)
    generation.current = { context, epoch: generation.current.epoch + 1 };
  const epoch = generation.current.epoch;
  const live = useRef({ context, epoch });
  live.current = { context, epoch };
  const queryKey = useMemo(
    () =>
      [
        ['portfolio', 'getCashFunding'],
        {
          type: 'query',
          input: JSON.parse(scope) as AccountCashFundingInput,
          ownerId,
          authRevision: revision,
          pageId,
          epoch,
        },
      ] as const,
    [scope, ownerId, revision, pageId, epoch]
  );
  const query = useQuery({
    queryKey,
    enabled: valid && ownerId !== null,
    keepPreviousData: false,
    retry: false,
    cacheTime: 0,
    queryFn: async ({ signal }): Promise<Owned> => {
      const current = () => {
        const now = auth?.getIdentity();
        return (
          ownerId !== null &&
          now?.eligible &&
          !now.logoutPending &&
          now.ownerId === ownerId &&
          now.revision === revision &&
          live.current.context === context &&
          live.current.epoch === epoch &&
          !signal?.aborted
        );
      };
      if (!current()) throw new Error('Funding context changed.');
      const report = accountCashFundingReportSchema.parse(
        await client.portfolio.getCashFunding.query(input, { signal })
      );
      if (
        !current() ||
        report.accountId !== input.accountId.toLowerCase() ||
        report.currencyId !== input.currencyId.toLowerCase() ||
        report.month !== input.month
      )
        throw new Error('Funding context changed.');
      return { ownerId: ownerId!, authRevision: revision, pageId, epoch, input, report };
    },
  });
  useLayoutEffect(() => {
    const hash = JSON.stringify(queryKey);
    const unsubscribe = cache.getQueryCache().subscribe((event) => {
      if (
        event.type !== 'updated' ||
        event.action.type !== 'invalidate' ||
        JSON.stringify(event.query.queryKey) !== hash ||
        live.current.context !== context ||
        live.current.epoch !== epoch
      )
        return;
      generation.current = { context, epoch: epoch + 1 };
      live.current = { context, epoch: epoch + 1 };
      paint((n) => n + 1);
      void cache.cancelQueries({ queryKey, exact: true });
    });
    return () => {
      unsubscribe();
      void cache.cancelQueries({ queryKey, exact: true });
    };
  }, [cache, queryKey, context, epoch]);
  const owned = query.data;
  const current = live.current;
  const envelope =
    ownerId !== null &&
    valid &&
    owned?.ownerId === ownerId &&
    owned.authRevision === revision &&
    owned.pageId === pageId &&
    owned.epoch === current.epoch &&
    current.context === context &&
    JSON.stringify(owned.input) === scope
      ? owned
      : undefined;
  return {
    ...query,
    data: envelope?.report,
    envelope,
    refetch: async () => {
      if (live.current.context !== context || live.current.epoch !== epoch)
        throw new Error('Funding context changed.');
      return query.refetch();
    },
  };
}
