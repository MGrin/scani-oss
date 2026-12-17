/**
 * Portfolio history tRPC router.
 *
 * Exposes the historical-balance + PnL surface area to the frontend:
 *  - getNetWorthSeries: the daily-granularity chart data
 *
 * Reads `portfolio_value_daily` by default. Falls back to live
 * computation via PortfolioValuationAtTimeService for days not yet
 * rolled up (catches the "freshly connected, rollup hasn't run"
 * case cleanly).
 */

import { randomUUID } from 'node:crypto';
import { db } from '@scani/db/connection';
import * as schema from '@scani/db/schema';
import { periodBreakdown } from '@scani/domain/lib/portfolio/period-breakdown';
import { getOrComputeFromCache } from '@scani/domain/lib/request-cache';
import { buildComparison } from '@scani/domain/lib/returns/comparison';
import { withoutPeriodSeries } from '@scani/domain/lib/returns/response';
import { sampleDays } from '@scani/domain/lib/returns/sample-days';
import { notScamFor } from '@scani/domain/lib/scam-verdict';
import { PortfolioValueDailyRepository, UserJobRepository } from '@scani/domain/repositories';
import {
  AccountCashFundingDataError,
  AccountCashFundingNotFoundError,
  AccountCashFundingService,
  BenchmarkReturnService,
  GainsByWrapperService,
  IncomeService,
  PortfolioValuationService,
  PriceHubResolver,
  PriceReader,
  ReturnsService,
  returnsLatestKeyFor,
  returnsRequestKey,
  UNMATCHED_TOKEN_MARKER,
} from '@scani/domain/services';
import { HIDE_CLOSED_HOLDINGS_STALE_DAYS } from '@scani/domain/use-cases';
import { PORTFOLIO_HISTORY_BACKFILL, PORTFOLIO_HISTORY_LOOKBACK_DAYS } from '@scani/jobs';
import { setSpanAttributes } from '@scani/logging/sentry';
import { BullMqEnqueueService } from '@scani/queue';
import { accountCashFundingInputSchema, accountCashFundingReportSchema } from '@scani/shared';
import { TRPCError } from '@trpc/server';
import Decimal from 'decimal.js';
import { and, eq, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { z } from 'zod';
import { isDemoMode } from '../../config/demo';
import { lacksCoverage } from '../../lib/data-quality-flags';
import { cachedUserNetWorthDaily } from '../../lib/net-worth-cache';
import {
  type AggregatedDailyPoint,
  aggregateDailyTotals,
  hasKnownCoverage,
  type NetWorthHistoryRow,
  toAggregatedDaily,
  toNetWorthHistoryRow,
  unmeasuredDates,
} from '../../lib/net-worth-series';
import { loadPeriodBreakdown } from '../../lib/period-breakdown';
import { latestOrSharedReturnsRun, sharedReturnsRun } from '../../lib/returns-cache';
import {
  findLastComplete,
  keepLastComplete,
  type LastComplete,
} from '../../lib/returns-last-complete';
import { returnsSpanAttributes } from '../../lib/returns-span';
import { ReturnsRunner } from '../../returns-pool';
import { strictInput } from '../lib/strict-input';
import { assertTokensVisible } from '../lib/token-visibility';
import { requireAuth } from '../middleware/auth';
import { protectedProcedure, router } from '../trpc';

// Hard cap on chart span. 6 years matches the deepest realistic
// backfill (5y default in BackfillHistoricalPricesUseCase + headroom).
// Without this, an authenticated client can request a 2000-year span
// and tie up a backend process for hours in the per-day live-valuation
// loop below — a trivial self-DoS. The refine also rejects reversed
// ranges early instead of silently returning empty.
const MAX_NET_WORTH_SPAN_DAYS = 365 * 6;

// Granularity is purely a hint to the frontend axis-tick formatter
// now — the backend serves daily-resolution rows downsampled by LTTB
// so intra-week / intra-month spikes survive the trip. Range size
// just determines whether the x-axis labels read "Mar 8" vs "Mar
// 2026".
type Granularity = 'daily' | 'weekly' | 'monthly';

function pickGranularity(from: Date, to: Date): Granularity {
  const days = (to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000);
  if (days <= 90) return 'daily';
  if (days <= 730) return 'weekly';
  return 'monthly';
}

// Target points after downsampling. ~200 keeps recharts smooth on
// every range while preserving every meaningful peak/dip in the data.
// (For shorter ranges we'll have fewer source rows than the threshold,
// in which case LTTB returns the input unchanged.)
const LTTB_TARGET_POINTS = 200;

interface LttbPoint<T> {
  // Numeric x-axis (timestamp ms). Used for triangle-area math.
  x: number;
  y: number;
  // The raw row this point corresponds to; preserved so the
  // downsampled output keeps every original field (coverageQuality,
  // holdingsWithKnownValue, …).
  raw: T;
}

/**
 * Largest-Triangle-Three-Buckets downsampling. From Sveinn Steinarsson's
 * 2013 thesis, used by Grafana, TradingView, Highcharts, etc. — picks
 * `target` points from `data` such that the resulting line preserves
 * the visual shape (peaks + dips survive). O(n).
 *
 * When `data.length <= target` returns `data` unchanged; when `target
 * < 3` returns first+last only.
 */
function lttbDownsample<T>(data: LttbPoint<T>[], target: number): LttbPoint<T>[] {
  if (target >= data.length || target === 0) return data;
  if (target < 3) {
    const first = data[0];
    const last = data[data.length - 1];
    return first && last && first !== last ? [first, last] : first ? [first] : [];
  }

  const sampled: LttbPoint<T>[] = [];
  const every = (data.length - 2) / (target - 2);
  let aIdx = 0;
  const head = data[0];
  if (!head) return [];
  sampled.push(head);

  for (let i = 0; i < target - 2; i++) {
    // Mean point of the look-ahead bucket.
    let avgX = 0;
    let avgY = 0;
    const avgStart = Math.floor((i + 1) * every) + 1;
    const avgEnd = Math.min(Math.floor((i + 2) * every) + 1, data.length);
    const avgLen = avgEnd - avgStart;
    for (let j = avgStart; j < avgEnd; j++) {
      const p = data[j];
      if (!p) continue;
      avgX += p.x;
      avgY += p.y;
    }
    if (avgLen > 0) {
      avgX /= avgLen;
      avgY /= avgLen;
    }

    // Within the current bucket, pick the point that maximizes the
    // triangle area with `a` (last picked) and the avg of the next
    // bucket. That's what preserves the silhouette.
    const rangeStart = Math.floor(i * every) + 1;
    const rangeEnd = Math.floor((i + 1) * every) + 1;
    const a = data[aIdx];
    if (!a) continue;
    let maxArea = -1;
    let maxIdx = rangeStart;
    for (let j = rangeStart; j < rangeEnd; j++) {
      const p = data[j];
      if (!p) continue;
      const area = Math.abs((a.x - avgX) * (p.y - a.y) - (a.x - p.x) * (avgY - a.y)) * 0.5;
      if (area > maxArea) {
        maxArea = area;
        maxIdx = j;
      }
    }
    const picked = data[maxIdx];
    if (picked) {
      sampled.push(picked);
      aIdx = maxIdx;
    }
  }

  const tail = data[data.length - 1];
  if (tail) sampled.push(tail);
  return sampled;
}

const NetWorthSeriesInput = z
  .object({
    from: z.coerce.date(),
    to: z.coerce.date(),
    baseCurrencyId: z.string().uuid().optional(),
    granularity: z.enum(['auto', 'daily', 'weekly', 'monthly']).default('auto'),
    // Optional per-entity scope. Omitted = user-wide (the existing
    // dashboard chart). The handler validates that the entity belongs
    // to the calling user before reading the per-scope rollup row.
    scope: z
      .object({
        kind: z.enum(['institution', 'account', 'holding']),
        id: z.string().uuid(),
      })
      .optional(),
    // `chart` downsamples to ~200 points so a six-year curve keeps its
    // silhouette without shipping 2,200 rows to a phone. `full` skips that
    // entirely, and exists for the export (SC-89): the file's whole claim is
    // "one row per day", and a spreadsheet built from LTTB-selected points
    // would have gaps a reader cannot see and would sum to the wrong thing.
    resolution: z.enum(['chart', 'full']).default('chart'),
  })
  .refine((v) => v.to.getTime() >= v.from.getTime(), {
    message: '`to` must be greater than or equal to `from`',
  })
  .refine(
    (v) => (v.to.getTime() - v.from.getTime()) / (24 * 60 * 60 * 1000) <= MAX_NET_WORTH_SPAN_DAYS,
    { message: `Date span must be ≤ ${MAX_NET_WORTH_SPAN_DAYS} days` }
  );

const PeriodBreakdownInput = z
  .object({ from: z.coerce.date(), to: z.coerce.date() })
  .refine((v) => v.to.getTime() >= v.from.getTime(), {
    message: '`to` must be greater than or equal to `from`',
  })
  .refine(
    (v) => (v.to.getTime() - v.from.getTime()) / (24 * 60 * 60 * 1000) <= MAX_NET_WORTH_SPAN_DAYS,
    { message: `Date span must be ≤ ${MAX_NET_WORTH_SPAN_DAYS} days` }
  );

// Per-entity scope ownership check. Throws TRPCError NOT_FOUND when
// the entity doesn't exist or doesn't belong to `userId`. Returns
// silently when the scope is valid.
async function assertScopeOwnership(
  userId: string,
  scope: { kind: 'institution' | 'account' | 'holding'; id: string }
): Promise<void> {
  if (scope.kind === 'holding') {
    const row = await db
      .select({ id: schema.holdings.id })
      .from(schema.holdings)
      .where(and(eq(schema.holdings.id, scope.id), eq(schema.holdings.userId, userId)))
      .limit(1);
    if (!row[0]) throw new TRPCError({ code: 'NOT_FOUND', message: 'Holding not found' });
    return;
  }
  if (scope.kind === 'account') {
    const row = await db
      .select({ id: schema.accounts.id })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.id, scope.id), eq(schema.accounts.userId, userId)))
      .limit(1);
    if (!row[0]) throw new TRPCError({ code: 'NOT_FOUND', message: 'Account not found' });
    return;
  }
  // institution: validated by membership — the user must own at least
  // one account in this institution. Stops a probe for institutions
  // the user has never added.
  const row = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.institutionId, scope.id), eq(schema.accounts.userId, userId)))
    .limit(1);
  if (!row[0]) throw new TRPCError({ code: 'NOT_FOUND', message: 'Institution not found' });
}

// Sample the rendered chart only; benchmark funding uses every measured day.
const CHART_POINT_CAP = 120;

/**
 * The longest custom range this will answer, in days.
 *
 * `all` is longer than any of these and is deliberately still allowed: it is
 * bounded by the caller's own history, which is a fact about their data rather
 * than a number they typed. A custom range is the opposite — the client picks
 * both ends — so it is bounded here rather than trusted. Ten years is past
 * every range `HOME_PERIODS` offers and past any plausible widening of it;
 * something asking for more wants `all` and should say so.
 */
const MAX_CUSTOM_WINDOW_DAYS = 3660;

const DAY_MS = 24 * 60 * 60 * 1000;

const ReturnsInput = z
  .object({
    window: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('ytd') }),
      z.object({ kind: z.literal('1y') }),
      z.object({ kind: z.literal('all') }),
      // The home chart asks for exactly the days its axis draws (SC-1305).
      // Before it did, the three named windows were all a screen could ask
      // for, so 1M, 3M and 6M were mapped onto `1y` and produced one identical
      // request — the period control moved and nothing on the screen changed.
      // The engine has carried `custom` since SC-457; only this schema refused.
      z.object({ kind: z.literal('custom'), from: z.coerce.date(), to: z.coerce.date() }),
    ]),
    // Omitted = user-wide, for Home. An account or institution is its detail
    // panel asking about itself, and is checked as the chart's scope is.
    scope: z
      .object({
        kind: z.enum(['account', 'institution']),
        id: z.string().uuid(),
      })
      .optional(),
  })
  // Bounded here rather than trusted: `from` and `to` are the only two
  // parameters on this procedure a client chooses freely, and the engine reads
  // one rollup row per day between them.
  .superRefine((input, ctx) => {
    if (input.window.kind !== 'custom') return;
    const { from, to } = input.window;
    if (from.getTime() > to.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['window', 'from'],
        message: 'A custom window starts before it ends.',
      });
      return;
    }
    const days = (to.getTime() - from.getTime()) / DAY_MS;
    if (days > MAX_CUSTOM_WINDOW_DAYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['window', 'to'],
        message: `A custom window spans at most ${MAX_CUSTOM_WINDOW_DAYS} days; ask for 'all'.`,
      });
    }
  });

/** A store that holds nothing, for answers that stay in this process. */
const PROCESS_ONLY = { get: async () => undefined, set: async () => {} };

type ReturnsRequest = {
  userId: string;
  scope: { kind: 'user' } | { kind: 'account' | 'institution'; id: string };
  window: z.infer<typeof ReturnsInput>['window'];
};

// Off the API's event loop (SC-1671): `returns-pool.ts`.
const runReturns = (request: ReturnsRequest) => (dataKey: string) =>
  Container.get(ReturnsRunner).run(
    { userId: request.userId, scope: request.scope, window: request.window },
    dataKey
  );

const observeReturns =
  (request: ReturnsRequest) =>
  (o: { hit: boolean; shared?: boolean; stale?: boolean; versionMs: number }) =>
    setSpanAttributes(returnsSpanAttributes(o, request));

function computeReturns(requestCache: Map<string, unknown>, request: ReturnsRequest) {
  const key = returnsRequestKey(request);
  // Shared across requests too, while the user's data is unchanged: see
  // `lib/returns-cache.ts` for the measurement and for what the key carries.
  return getOrComputeFromCache(requestCache, key, () =>
    sharedReturnsRun(
      key,
      request.userId,
      runReturns(request),
      undefined,
      undefined,
      observeReturns(request),
      undefined,
      returnsLatestKeyFor(request)
    )
  );
}

/** What the card shows: the current answer, or the last one marked stale while it is computed. */
function latestReturns(requestCache: Map<string, unknown>, request: ReturnsRequest) {
  const key = returnsRequestKey(request);
  return getOrComputeFromCache(requestCache, `${key}:latest`, () =>
    latestOrSharedReturnsRun(key, request.userId, runReturns(request), {
      observe: observeReturns(request),
      latestKey: returnsLatestKeyFor(request),
    })
  );
}

export const portfolioRouter = router({
  getCashFunding: protectedProcedure
    .input(strictInput(accountCashFundingInputSchema))
    .query(async ({ ctx, input }) => {
      if (isDemoMode())
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Recorded cash funding is unavailable in demo mode.',
        });
      const { dbUser } = await requireAuth(ctx);
      try {
        return accountCashFundingReportSchema.parse(
          await Container.get(AccountCashFundingService).read(dbUser.id, input)
        );
      } catch (error) {
        if (error instanceof AccountCashFundingNotFoundError)
          throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
        if (error instanceof AccountCashFundingDataError)
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Recorded funding could not be loaded. Please try again.',
        });
      }
    }),

  /**
   * Time- and money-weighted return over a window, from the SC-457 engine.
   * Deleted by SC-756 as a route with no screen; it returns with one, the
   * returns card on Home and on account and institution detail, and only with
   * what that card reads.
   */
  hasReturns: protectedProcedure.input(strictInput(ReturnsInput)).query(async ({ ctx, input }) => {
    const { dbUser } = await requireAuth(ctx);
    if (input.scope) await assertScopeOwnership(dbUser.id, input.scope);
    return {
      hasReturns: await Container.get(ReturnsService).hasHistory({
        userId: dbUser.id,
        scope: input.scope ?? { kind: 'user' },
        window: input.window,
      }),
    };
  }),

  getReturns: protectedProcedure.input(strictInput(ReturnsInput)).query(async ({ ctx, input }) => {
    const { dbUser } = await requireAuth(ctx);
    if (input.scope) await assertScopeOwnership(dbUser.id, input.scope);
    const request = {
      userId: dbUser.id,
      scope: input.scope ?? { kind: 'user' as const },
      window: input.window,
    };
    const { value: outcome, stale } = await latestReturns(ctx.requestCache, request);
    // An account with no base currency has no rollup rows to measure, so
    // there is nothing to show and nothing has gone wrong.
    if (outcome.status !== 'ok') {
      return { returns: null, benchmarks: [], lastComplete: null as LastComplete | null, stale };
    }
    const { eligibility, effectiveWindow, baseCurrencyId } = outcome.returns;
    // Over exactly the days the portfolio was measured on, so the comparison
    // starts and ends where the return does (SC-464).
    const benchmarks =
      effectiveWindow && eligibility.eligible
        ? await Container.get(BenchmarkReturnService).over(effectiveWindow, baseCurrencyId)
        : [];
    const returns = withoutPeriodSeries(outcome.returns);
    if (eligibility.eligible && !stale) keepLastComplete(request, { returns, benchmarks });
    // While a rebuild runs, the card shows the last answer "as of" its time
    // rather than nothing for hours (SC-1694).
    const lastComplete = eligibility.reasons.includes('rebuilding-history')
      ? await findLastComplete(request, baseCurrencyId)
      : null;
    return { returns, benchmarks, lastComplete, stale };
  }),

  /**
   * Income received over the same window and scope as the returns card
   * (SC-1644): dividends, interest, staking and rewards per month, with the
   * tax withheld beside the gross. One range read of ledger rows rather than
   * the rollup, so it shares neither the returns cache nor its probe.
   */
  getIncome: protectedProcedure.input(strictInput(ReturnsInput)).query(async ({ ctx, input }) => {
    const { dbUser } = await requireAuth(ctx);
    if (input.scope) await assertScopeOwnership(dbUser.id, input.scope);
    const outcome = await Container.get(IncomeService).compute({
      userId: dbUser.id,
      scope: input.scope ?? { kind: 'user' },
      window: input.window,
    });
    return { income: outcome.status === 'ok' ? outcome.income : null };
  }),

  // SC-1645: gains grouped by the bucket of each account's wrapper, user-wide.
  getGainsByWrapper: protectedProcedure
    .input(
      strictInput(
        ReturnsInput.refine((input) => input.scope === undefined, {
          message: 'Gains by account wrapper are user-wide; it takes no scope',
          path: ['scope'],
        })
      )
    )
    .query(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      return Container.get(GainsByWrapperService).compute(dbUser.id, input.window, new Date());
    }),

  /**
   * The same window, as money rather than as rates (SC-1297): what the change
   * was, where it came from, and what the reader's own deposits would be
   * worth in each benchmark instead.
   *
   * A SEPARATE procedure from `getReturns` on purpose. This one pays for a
   * price per benchmark per measured day; the card's sentence and its
   * attribution bar must not wait for that, and a chart that fails must not
   * take the numbers down with it.
   */
  getReturnsComparison: protectedProcedure
    .input(strictInput(ReturnsInput))
    .query(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      if (input.scope) await assertScopeOwnership(dbUser.id, input.scope);

      const request = {
        userId: dbUser.id,
        scope: input.scope ?? { kind: 'user' as const },
        window: input.window,
      };
      // Prices share the run's data version; the TTL bounds a new price landing today.
      return sharedReturnsRun(
        `comparison:${returnsRequestKey(request)}`,
        dbUser.id,
        async () => {
          const outcome = await computeReturns(ctx.requestCache, request);
          if (
            outcome.status !== 'ok' ||
            !outcome.returns.eligibility.eligible ||
            outcome.returns.series.length === 0
          ) {
            return { comparison: null, baseCurrencyId: null, truncated: false };
          }

          const { series, baseCurrencyId, netExternalFlow, attribution } = outcome.returns;
          const days = sampleDays(
            series.map((point) => point.date),
            CHART_POINT_CAP
          );
          const kept = new Set(days);

          const benchmarkPrices = await Container.get(BenchmarkReturnService).pricesOn(
            series.map((point) => point.date),
            baseCurrencyId
          );
          const comparison = buildComparison({
            series,
            netExternalFlow,
            attribution,
            benchmarkPrices,
          });

          return {
            comparison: {
              ...comparison,
              chart: comparison.chart.filter((point) => kept.has(point.date)),
            },
            baseCurrencyId,
            truncated: days.length < series.length,
          };
        },
        undefined,
        undefined,
        undefined,
        // Kept to this process: only getReturns' answers were measured and shared.
        PROCESS_ONLY
      );
    }),

  getNetWorthSeries: protectedProcedure
    .input(strictInput(NetWorthSeriesInput))
    .query(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      await assertTokensVisible(dbUser.id, [input.baseCurrencyId]);
      const baseId = input.baseCurrencyId ?? dbUser.baseCurrencyId ?? null;
      if (!baseId) {
        // No configured base → can't render a chart meaningfully.
        // Return empty series so the UI shows a clear "set a base currency" CTA.
        return {
          series: [],
          baseCurrencyId: null,
          granularity: 'daily' as Granularity,
          unmeasuredDates: [] as string[],
          historyPending: false,
        };
      }
      const dailyRepo = Container.get(PortfolioValueDailyRepository);

      // Granularity is now an axis-label hint only (Mar 8 vs Mar 2026);
      // data resolution is always daily and downsampled by LTTB so
      // intra-period spikes survive. Old behaviour bucketed bucket-end
      // dates (one Sunday per week, last day per month) which silently
      // hid mid-week deposits/withdrawals.
      const granularity: Granularity =
        input.granularity === 'auto' ? pickGranularity(input.from, input.to) : input.granularity;

      // Per-entity scope ownership guard. The detail-page charts
      // pass scope: { kind: 'institution' | 'account' | 'holding', id }
      // and the handler validates that entity belongs to the calling
      // user before reading the scoped rollup. Absent scope = user-wide.
      if (input.scope) {
        await assertScopeOwnership(dbUser.id, input.scope);
      }

      // Pure cache read — no live-fallback (see prior commit history;
      // live valuation OOM-killed the backend under chart click-spam).
      //
      // User-wide series sums the inclusion-filtered per-holding rollup
      // rows (hidden / inactive / scam holdings dropped) so the chart's
      // latest point reconciles with the dashboard headline. Scoped
      // detail-page series read the pre-aggregated per-entity row.
      const daily: AggregatedDailyPoint[] = input.scope
        ? (
            await dailyRepo.findRange(
              dbUser.id,
              baseId,
              input.from,
              input.to,
              undefined,
              input.scope
            )
          ).map(toAggregatedDaily)
        : // One definition of user-wide net worth, shared with the account export
          // — see `lib/net-worth-series.ts` for why (SC-98).
          await cachedUserNetWorthDaily(dbUser.id, baseId, input.from, input.to);

      // LTTB on the daily points. For ranges <= 200 days the threshold
      // is a no-op and we ship every daily row; for longer ranges the
      // algorithm picks the points that preserve the silhouette of the
      // curve (peaks + dips) so a spike on a single day doesn't get
      // averaged out by a weekly bucket.
      const points: LttbPoint<AggregatedDailyPoint>[] = daily.map((row) => ({
        x: new Date(row.snapshotDate).getTime(),
        y: Number(row.totalValue),
        raw: row,
      }));
      const sampled =
        input.resolution === 'full' ? points : lttbDownsample(points, LTTB_TARGET_POINTS);

      // Same row shape as the account workbook writes — see `NetWorthHistoryRow`.
      const series: NetWorthHistoryRow[] = sampled.map((p) => toNetWorthHistoryRow(p.raw));

      // What the series does NOT contain, said out loud (SC-115). A chart on a
      // category axis cannot tell a dropped day from a day that never was, and
      // the difference is whether the line it draws to the right edge is a
      // measurement or an interpolation. Never past today: a window that runs to
      // the end of the week is not missing Thursday.
      const today = new Date().toISOString().slice(0, 10);
      const requestedThrough = input.to.toISOString().slice(0, 10);
      const gaps = unmeasuredDates(
        daily.filter(hasKnownCoverage).map((row) => row.snapshotDate),
        requestedThrough < today ? requestedThrough : today
      );

      // Whether a window with nothing measured in it is still waiting on the
      // rollup's first pass for this user, or simply has no history: the hero
      // keeps a line for its coverage note only for the first (SC-1775). Asked
      // only on that path, so a measured window pays nothing for it.
      const historyPending =
        !daily.some(hasKnownCoverage) &&
        (await dailyRepo.findLatestSnapshotDate(dbUser.id)) === null;

      return { series, baseCurrencyId: baseId, granularity, unmeasuredDates: gaps, historyPending };
    }),

  // The Home chart peek's details (SC-1692): the period's change by account
  // type, its top movers and top PnL, from the same rows the user-wide series
  // sums, so the parts add up to the chart.
  getPeriodBreakdown: protectedProcedure
    .input(strictInput(PeriodBreakdownInput))
    .query(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      const baseId = dbUser.baseCurrencyId ?? null;
      if (!baseId) return periodBreakdown([], new Map());
      return loadPeriodBreakdown(dbUser.id, baseId, input.from, input.to);
    }),

  // PnL series: same shape as getNetWorthSeries plus cost_basis +
  // realized + unrealized columns. Reads the PnL columns added in
  // migration 0002 and populated by RollupPortfolioValueDailyUseCase
  // (which now calls PnLAtTimeService for each (scope, day) tuple).
  getPnLSeries: protectedProcedure
    .input(strictInput(NetWorthSeriesInput))
    .query(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      await assertTokensVisible(dbUser.id, [input.baseCurrencyId]);
      const baseId = input.baseCurrencyId ?? dbUser.baseCurrencyId ?? null;
      if (!baseId) {
        return { series: [], baseCurrencyId: null, granularity: 'daily' as Granularity };
      }
      const dailyRepo = Container.get(PortfolioValueDailyRepository);
      if (input.scope) {
        await assertScopeOwnership(dbUser.id, input.scope);
      }
      const granularity: Granularity =
        input.granularity === 'auto' ? pickGranularity(input.from, input.to) : input.granularity;

      // Same source split as getNetWorthSeries: user-wide sums the
      // inclusion-filtered per-holding rows; scoped reads the
      // pre-aggregated per-entity row.
      const daily: AggregatedDailyPoint[] = input.scope
        ? (
            await dailyRepo.findRange(
              dbUser.id,
              baseId,
              input.from,
              input.to,
              undefined,
              input.scope
            )
          ).map(toAggregatedDaily)
        : aggregateDailyTotals(
            await dailyRepo.findIncludedHoldingDailyTotals(dbUser.id, baseId, input.from, input.to)
          );
      type PnLPoint = {
        date: string;
        totalValue: string;
        costBasis: string | null;
        realizedPnl: string | null;
        unrealizedPnl: string | null;
        totalPnl: string | null;
        coverageQuality: string;
        holdingsWithKnownValue: number;
        holdingsTotal: number;
        holdingsUnpriceable: number;
        /** See `AggregatedDailyPoint` — SC-151 and SC-149. A PnL figure whose
         *  cost side is partly unknown, or whose value side leans on prices
         *  older than the freshness window, is wrong in one direction only:
         *  upward. The counts are what let the chart say so. */
        holdingsStalePriced: number;
        holdingsBasisUnknown: number;
        /** The one that runs the other way (SC-160): outflows whose lots left
         *  with no gain booked because nobody has answered them, so this
         *  figure is short by whatever the real disposals among them were
         *  worth. Actionable, unlike the three above it — the review queue
         *  holds exactly these rows. */
        transfersUnreviewed: number;
      };
      const points: LttbPoint<AggregatedDailyPoint>[] = daily.map((row) => ({
        x: new Date(row.snapshotDate).getTime(),
        // Downsample on totalPnl when present, falling back to total
        // value (unpopulated rows from before the rollup re-runs).
        // Keeps the LTTB silhouette meaningful for either chart.
        y:
          row.realizedPnl != null && row.unrealizedPnl != null
            ? Number(row.realizedPnl) + Number(row.unrealizedPnl)
            : Number(row.totalValue),
        raw: row,
      }));
      const sampled = lttbDownsample(points, LTTB_TARGET_POINTS);
      const series: PnLPoint[] = sampled.map((p) => {
        const realized = p.raw.realizedPnl;
        const unrealized = p.raw.unrealizedPnl;
        const totalPnl =
          realized != null && unrealized != null
            ? new Decimal(realized).add(new Decimal(unrealized)).toString()
            : null;
        return {
          date: String(p.raw.snapshotDate).slice(0, 10),
          totalValue: p.raw.totalValue,
          costBasis: p.raw.costBasis ?? null,
          realizedPnl: realized ?? null,
          unrealizedPnl: unrealized ?? null,
          totalPnl,
          coverageQuality: p.raw.coverageQuality,
          holdingsWithKnownValue: p.raw.holdingsWithKnownValue,
          holdingsTotal: p.raw.holdingsTotal,
          holdingsUnpriceable: p.raw.holdingsUnpriceable,
          holdingsStalePriced: p.raw.holdingsStalePriced,
          holdingsBasisUnknown: p.raw.holdingsBasisUnknown,
          transfersUnreviewed: p.raw.transfersUnreviewed,
        };
      });
      return { series, baseCurrencyId: baseId, granularity };
    }),

  // Manual trigger for the portfolio-history-backfill job — same job
  // the nightly cron runs, but on demand. Wired up to a "Recompute
  // portfolio history" button in Settings so users can rebuild the
  // chart cache after import / data fixes without waiting for 04:00
  // UTC. Passes PORTFOLIO_HISTORY_LOOKBACK_DAYS so a single click
  // rebuilds the whole window the charts can show — it must exceed the
  // 1Y chart range or the chart's oldest point reads a stale row. If a
  // backfill is already in flight for this user we return that jobId
  // instead of stacking duplicates — each run is heavy (16K+ provider
  // lookups) and the worker advisory lock would skip the duplicate.
  recomputeHistory: protectedProcedure.mutation(async ({ ctx }) => {
    const { dbUser } = await requireAuth(ctx);
    const userJobs = Container.get(UserJobRepository);
    const inFlight = await userJobs.findInFlightByName(dbUser.id, PORTFOLIO_HISTORY_BACKFILL.name);
    if (inFlight) {
      return { jobId: inFlight.jobId, deduplicated: true } as const;
    }
    const jobId = await Container.get(BullMqEnqueueService).add(PORTFOLIO_HISTORY_BACKFILL, {
      userId: dbUser.id,
      requestId: randomUUID(),
      tokenIds: [],
      lookbackDays: PORTFOLIO_HISTORY_LOOKBACK_DAYS,
    });
    return { jobId, deduplicated: false } as const;
  }),

  /**
   * Every data-quality counter the user-facing system degrades on, and — for
   * the ones a reader can act on — **the holdings each counter counted**.
   *
   * The ids are the whole point (SC-293). SC-268 found that every flagged row
   * on the Settings panel said "Look into this" while none of them was a
   * control, and could not become one because the payload identified nothing
   * to link to. A row can only send a reader somewhere if the server can name
   * the set behind its number, so each actionable counter now returns that set
   * and the count is `ids.length` rather than a second, separately-computed
   * figure that can drift from it.
   *
   * **`shown` is the scope, and it is the scope the Holdings list uses.** Not
   * hidden, and under the scam threshold — exactly `findByUserWithFullDetails`
   * with its defaults, which is what `holdings.getWithDetails` feeds the list
   * from. The counters used to filter on `is_hidden` alone (and the two
   * coverage ones on nothing at all), so a scam-flagged or hidden holding
   * could be counted here and be unreachable on every screen: the row would
   * say 16 and the list it links to would show 15. Scoping the count to the
   * set the destination can show is what makes the number and the list agree
   * by construction rather than by review.
   *
   * The `symbol` counters are counted in POSITIONS for the same reason. Three
   * rows used to count distinct symbols while their labels said "positions",
   * so "2" sat above a link that would have opened five rows.
   */
  getDataQualityReport: protectedProcedure.query(async ({ ctx }) => {
    const { dbUser } = await requireAuth(ctx);
    const userId = dbUser.id;

    const staleInterval = sql.raw(`'${HIDE_CLOSED_HOLDINGS_STALE_DAYS} days'`);

    /**
     * One row per holding the reader can actually see, carrying every fact the
     * counters below are derived from.
     *
     * Per-holding rather than pre-aggregated because the ids are now part of
     * the answer: an aggregate cannot say *which* holdings it counted, and
     * computing the counts in one query and the ids in another is the drift
     * this endpoint exists to remove. The row count is the size of the
     * reader's holdings list — the same set `holdings.getWithDetails` already
     * returns in full, with far more columns, on every visit to that screen.
     *
     * The pre-aggregation the previous version needed is still here where it
     * mattered: `h_last_tx` groups the transaction join once rather than
     * running a correlated `MAX(occurred_at)` per qualifying row.
     */
    const shownRows = (await db.execute<{
      id: string;
      token_id: string;
      symbol: string;
      lookalike_of: string | null;
      segment: string | null;
      is_zero: boolean;
      is_positive: boolean;
      is_stale_zero: boolean;
      is_unpriceable: boolean;
      has_price_source: boolean;
      is_fiat: boolean;
      dup_symbol: boolean;
      opening_negative: boolean;
      has_coverage: boolean;
      has_transactions: boolean;
      restored_unmatched: boolean;
    }>(sql`
      WITH shown AS (
        SELECT h.id, h.token_id, h.balance::numeric AS balance_n,
               t.symbol, t.lookalike_of, t.market_segment, t.provider_metadata,
               t.unpriceable_until, t.created_by_user_id, tt.code AS type_code
        FROM holdings h
        JOIN tokens t ON t.id = h.token_id
        JOIN token_types tt ON tt.id = t.type_id
        WHERE h.user_id = ${userId}
          AND h.is_hidden = false
          AND ${notScamFor('h', 't')}
      ),
      dup AS (
        SELECT symbol FROM shown GROUP BY symbol HAVING COUNT(DISTINCT token_id) > 1
      ),
      last_tx AS (
        SELECT s.id AS holding_id, MAX(t.occurred_at) AS last_tx_at
        FROM shown s LEFT JOIN holding_transactions t ON t.holding_id = s.id
        GROUP BY s.id
      )
      SELECT
        s.id,
        s.token_id,
        s.symbol,
        s.lookalike_of,
        s.market_segment AS segment,
        (s.balance_n = 0) AS is_zero,
        (s.balance_n > 0) AS is_positive,
        (s.balance_n = 0
          AND COALESCE(lt.last_tx_at, '1970-01-01'::timestamptz)
              < NOW() - INTERVAL ${staleInterval}) AS is_stale_zero,
        -- Never quoted once, and still inside an unpriceable cooldown — the
        -- same behavioural predicate the chart's coverage denominator uses
        -- (SC-146). Split out because an airdrop token with no market is not
        -- a defect in our pricing.
        (s.unpriceable_until IS NOT NULL
          AND s.unpriceable_until > NOW()
          AND NOT EXISTS (SELECT 1 FROM token_prices p2 WHERE p2.token_id = s.token_id)
        ) AS is_unpriceable,
        -- A provider id PricingProviderRouter.groupTokensByProvider can
        -- route on (SC-217). Rows whose provider_metadata is a JSON-encoded
        -- STRING rather than an object are treated as having one: the jsonb
        -- ? operator cannot see into them, and reporting legacy
        -- serialisation as a pricing fault is a false positive.
        (jsonb_typeof(s.provider_metadata) <> 'object'
          OR (s.provider_metadata -> 'coingecko' ? 'id')
          OR (s.provider_metadata ? 'coinGeckoId')
          OR (s.provider_metadata -> 'finnhub' ? 'symbol')
          OR (s.provider_metadata -> 'etherscan' ? 'contractAddress')
          OR (s.provider_metadata -> 'solana' ? 'mint')
        ) AS has_price_source,
        (s.type_code = 'fiat') AS is_fiat,
        (s.symbol IN (SELECT symbol FROM dup)) AS dup_symbol,
        (c.opening_balance_quantity::numeric < 0) AS opening_negative,
        (c.holding_id IS NOT NULL) AS has_coverage,
        (lt.last_tx_at IS NOT NULL) AS has_transactions,
        -- A token a restore made in place of a shared one this instance lacks
        -- (SC-1649 Q3). Only the reader's own restore marks one, so a shared
        -- token carrying the key is not counted.
        (s.created_by_user_id = ${userId}
          AND COALESCE((s.provider_metadata ->> ${UNMATCHED_TOKEN_MARKER})::boolean, false)
        ) AS restored_unmatched
      FROM shown s
      LEFT JOIN last_tx lt ON lt.holding_id = s.id
      LEFT JOIN holding_coverage c ON c.holding_id = s.id
    `)) as unknown as Array<{
      id: string;
      token_id: string;
      symbol: string;
      lookalike_of: string | null;
      segment: string | null;
      is_zero: boolean;
      is_positive: boolean;
      is_stale_zero: boolean;
      is_unpriceable: boolean;
      has_price_source: boolean;
      is_fiat: boolean;
      dup_symbol: boolean;
      opening_negative: boolean;
      has_coverage: boolean;
      has_transactions: boolean;
      restored_unmatched: boolean;
    }>;

    // `total` describes the reader's whole holdings table rather than the
    // shown set — it is the second half of "76 shown, 81 in total", and
    // answering it from `shown` would make it say "76 of 76" forever.
    //
    // The first half is NOT asked here. It used to be, as
    // `is_hidden = false AND is_active = true`, and that is a different set
    // from the one the holdings list renders: the list keeps inactive rows and
    // badges them, so on any account with a closed position the row understated
    // the list it names (SC-388). `shown` is the list's own set — not hidden,
    // under the scam threshold — and every other counter on this panel already
    // reads it.
    const totalsRows = (await db.execute<{ total: number }>(sql`
      SELECT COUNT(*)::int AS total FROM holdings WHERE user_id = ${userId}
    `)) as unknown as Array<{ total: number }>;
    const totals = totalsRows[0] ?? { total: 0 };

    // Priced and stale are the engine's one definition (D-13): what
    // `PriceReader` answers in the reader's base now, stale by each leg's
    // horizon. The dashboard reads the same answer.
    const answers = await Container.get(PriceReader).at(
      [...new Set(shownRows.map((row) => row.token_id))],
      dbUser.baseCurrencyId ?? (await Container.get(PriceHubResolver).usdTokenId()),
      new Date()
    );
    const isPriced = (row: (typeof shownRows)[number]) =>
      (answers.get(row.token_id) ?? null) !== null;
    const isCurrent = (row: (typeof shownRows)[number]) =>
      answers.get(row.token_id)?.stale === false;

    const idsWhere = (predicate: (row: (typeof shownRows)[number]) => boolean): string[] =>
      shownRows.filter(predicate).map((row) => row.id);

    // A position whose price is silent, split by whose fault the silence is
    // (SC-217). `noPriceSource` is NOT a subset of `noRecentPrice`: a token
    // carrying no provider id is never quoted, so it earns an unpriceable
    // cooldown and leaves the row above — which is exactly the case that hid
    // both TRUMP rows for three months.
    const unpriced = (row: (typeof shownRows)[number]) =>
      row.is_positive && !isCurrent(row) && !row.is_unpriceable;
    const noSource = (row: (typeof shownRows)[number]) =>
      row.is_positive && !row.is_fiat && !row.has_price_source && !isPriced(row);

    const flagged = {
      duplicateSymbol: idsWhere((row) => row.dup_symbol),
      lookalike: idsWhere((row) => row.lookalike_of !== null),
      zeroBalance: idsWhere((row) => row.is_zero),
      noRecentPrice: idsWhere(unpriced),
      noPriceSource: idsWhere(noSource),
      negativeOpening: idsWhere((row) => row.opening_negative),
      noCoverage: idsWhere(lacksCoverage),
      restoredUnmatched: idsWhere((row) => row.restored_unmatched),
    } as const;

    /**
     * The distinct symbols behind a flagged set, each carrying how many of the
     * reader's positions it accounts for.
     *
     * `count` is POSITIONS, so a row's chips sum to the row's own number —
     * `USDC×7, DOG×2, WETH×3` under a figure of 12. The catalogue version
     * counted token rows under a figure that counted symbols, and the two had
     * no arithmetic relationship at all.
     */
    const symbolsOf = (predicate: (row: (typeof shownRows)[number]) => boolean) => {
      const seen = new Map<
        string,
        { symbol: string; count: number; lookalikeOf: string | null; segment: string | null }
      >();
      for (const row of shownRows) {
        if (!predicate(row)) continue;
        const entry = seen.get(row.symbol);
        if (entry) entry.count += 1;
        else
          seen.set(row.symbol, {
            symbol: row.symbol,
            count: 1,
            lookalikeOf: row.lookalike_of,
            segment: row.segment,
          });
      }
      // Lookalikes first, so the entry that needs a second look is read first.
      return [...seen.values()].sort(
        (a, b) =>
          Number(b.lookalikeOf !== null) - Number(a.lookalikeOf !== null) ||
          b.count - a.count ||
          a.symbol.localeCompare(b.symbol)
      );
    };

    // A5 #9: a hide is its owner's and sticks, so money a feed later reports
    // on a hidden row would sit outside every total unseen. Hidden by its
    // owner, priced, and holding more than it was hidden at; a row hidden
    // before that figure was kept is measured from zero. A sweep-hidden row
    // still counts in totals, so it is not one.
    const hiddenCandidates = (
      await db.execute<{ id: string }>(sql`
        SELECT h.id FROM holdings h JOIN tokens t ON t.id = h.token_id
        WHERE h.user_id = ${userId}
          AND h.is_hidden
          AND h.hidden_by IS DISTINCT FROM 'auto'
          AND ${notScamFor('h', 't')}
          AND h.balance::numeric > coalesce(h.hidden_balance, '0')::numeric
        ORDER BY h.id`)
    ).map((row) => row.id);

    const hiddenValues =
      hiddenCandidates.length === 0
        ? new Map<string, string | null>()
        : new Map(
            (
              await Container.get(PortfolioValuationService).getUserPortfolioValue(
                userId,
                undefined,
                undefined,
                ctx.requestCache,
                true
              )
            ).holdings.map((h) => [h.holdingId, h.value])
          );
    const hiddenWithNewBalance = hiddenCandidates.filter((id) => {
      const value = hiddenValues.get(id);
      return value !== null && value !== undefined && new Decimal(value).gt(0);
    });

    return {
      /**
       * The identity of each flagged set — holding ids, in the reader's own
       * holdings. A row links to `/holdings?quality=<key>` and the list
       * narrows to exactly these.
       */
      flagged,
      /** Hidden holdings with a new balance, which the holdings list leaves out (A5 #9). */
      hiddenWithNewBalance,
      duplicateTokens: symbolsOf((row) => row.dup_symbol).map((entry) => ({
        symbol: entry.symbol,
        count: entry.count,
        lookalikeOf: entry.lookalikeOf,
      })),
      lookalikeTokens: symbolsOf((row) => row.lookalike_of !== null).map((entry) => ({
        symbol: entry.symbol,
        lookalikeOf: entry.lookalikeOf ?? '',
      })),
      unroutableTokens: symbolsOf(noSource).map((entry) => ({
        symbol: entry.symbol,
        segment: entry.segment,
      })),
      holdings: {
        total: totals.total,
        visible: shownRows.length,
        // Derived from the id arrays rather than counted a second time: the
        // number a row shows and the list it opens cannot disagree if there
        // is only one of them.
        zeroVisible: flagged.zeroBalance.length,
        zeroVisibleStale: shownRows.filter((row) => row.is_stale_zero).length,
        unpricedVisible: flagged.noRecentPrice.length,
        unpriceableVisible: shownRows.filter((row) => row.is_positive && row.is_unpriceable).length,
        negativeOpening: flagged.negativeOpening.length,
        missingCoverage: flagged.noCoverage.length,
        restoredUnmatched: flagged.restoredUnmatched.length,
      },
      thresholds: {
        staleClosedDays: HIDE_CLOSED_HOLDINGS_STALE_DAYS,
      },
    };
  }),
});
