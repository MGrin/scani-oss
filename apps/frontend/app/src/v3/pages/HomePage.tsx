import { useDocumentTitle } from '@scani/ui/hooks/useDocumentTitle';
import { Skeleton } from '@scani/ui/ui/skeleton';
import { LoadingRamp } from '@scani/ui/v3/components/feedback/LoadingRamp';
import { QueryError } from '@scani/ui/v3/components/feedback/QueryError';
import { DashboardGrid, DashboardItem, PageLayout } from '@scani/ui/v3/components/PageLayout';
import { useDelayedLoading } from '@scani/ui/v3/hooks/useDelayedLoading';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useLocation } from 'react-router-dom';
import { trpc } from '@/lib/trpc';
import { useHomeChart } from '@/v3/hooks/useHomeChart';
import { useOpenCapture } from '../components/capture/CaptureSheetContext';
import { RevealTogether } from '../components/feedback/RevealTogether';
import { StaleNotice } from '../components/feedback/StaleNotice';
import { AllocationBlock } from '../components/home/AllocationBlock';
import { DebtBlock } from '../components/home/DebtBlock';
import { FigureVisibilityProvider } from '../components/home/FigureVisibility';
import { FirstRun } from '../components/home/FirstRun';
import { GroupsBlock } from '../components/home/GroupsBlock';
import { HeroBlock } from '../components/home/HeroBlock';
import { HeroDetails } from '../components/home/HeroDetails';
import { HomePageStaleContext } from '../components/home/HomeCard';
import { HomePeek } from '../components/home/HomePeek';
import { HouseholdLink } from '../components/home/HouseholdLink';
import { IncomeBlock } from '../components/home/IncomeBlock';
import { NeedsYou } from '../components/home/NeedsYou';
import { ReturnsBlock } from '../components/home/ReturnsBlock';
import { TopHoldingsBlock } from '../components/home/TopHoldingsBlock';
import { UpcomingBlock } from '../components/home/UpcomingBlock';
import { VaultsBlock } from '../components/home/VaultsBlock';
import { WrapperGainsBlock } from '../components/home/WrapperGainsBlock';
import { AccountDeletionNotice } from '../components/settings/AccountDeletionNotice';
import { HOME_METRIC_TITLE_KEYS } from '../lib/home';
import { INCOME_HORIZON_DAYS } from '../lib/money';
import { V3_ROUTES } from '../lib/routes';

/**
 * The v3 home screen — what it contains. How wide it is belongs to
 * `PageLayout` (V3-37), and this file sets no width of its own.
 *
 * V3-09 built it from the research brief's five blocks, which deliberately
 * showed less than v2's dashboard. The user's verdict was that the reduction
 * went past what he asked for: the only thing he wanted gone was the row of
 * entity-count cards. So the screen now carries everything v2's dashboard
 * carries — net worth *and* PnL, allocation with its four cuts, top holdings,
 * groups, vaults, what is due — on v3's primitives rather than v2's.
 *
 * What stays deleted is the counts: institutions, accounts and holdings as
 * three equal-weight figures beside the total. A count of institutions is not a
 * reason to open a finance app, and three tied figures next to the one that
 * matters is what makes v2's dashboard answer no question at a glance. The
 * counts are still on `dashboard.getOverview`; nothing here reads them except
 * the empty state, which needs to know whether the account is new.
 *
 * **Source order is the phone order** — `DashboardGrid` stacks in source order
 * below `lg` — and the phone gets every block. Nothing is desktop-only, because
 * the phone is the primary surface and "missing information" is the complaint
 * this ticket answers. What keeps six blocks from being an endless scroll is
 * that each one bounds itself: one chart behind a metric toggle rather than
 * two, one allocation behind a dimension toggle rather than four, and every
 * list capped with its remainder one tap away *inside* the block rather than
 * on a screen that does not exist yet.
 *
 * Each block owns its own queries and renders its own empty and error copy, so
 * a failing vault list cannot take the net worth down with it — and so the grid
 * can re-span any of them without reading their internals.
 */

/** The hero block and the allocation block at their real heights. Drawn only
 *  from the `skeleton` band of the ramp; the measure and the page padding are
 *  the caller's, so the placeholder occupies exactly the box the content will. */
function HomeSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-lg border border-border bg-surface-1 p-4">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="mt-2 h-11 w-56" />
        <Skeleton className="mt-3 h-6 w-32" />
        <Skeleton className="mt-4 h-[200px] w-full" />
      </div>
      <div className="rounded-lg border border-border bg-surface-1 p-4">
        <Skeleton className="h-5 w-24" />
        <Skeleton className="mt-4 h-2 w-full rounded-full" />
        <Skeleton className="mt-4 h-4 w-full" />
        <Skeleton className="mt-2 h-4 w-full" />
      </div>
    </div>
  );
}

/**
 * Asks for the net-worth series as soon as the screen exists, rather than when
 * the block that draws it does (SC-164).
 *
 * Everything below returns early until `dashboard.getOverview` answers, and
 * `getOverview` is the slowest query on the screen — a whole-portfolio
 * valuation pass, which is why `trpc-provider` already gives `dashboard.*` its
 * own HTTP batch so it cannot hold the others up. The early return put that
 * dependency back by a different route: on a cold boot the series was not
 * requested until the overview had landed, one full round trip later, and at
 * 400 ms RTT that is most of half a second on the first screen a returning
 * reader sees.
 *
 * A prefetch rather than a restructure: the two queries share a key, so when
 * `HeroBlock` mounts it finds this request in flight and joins it. Nothing
 * about what the screen renders, or when, changes — only when the asking
 * starts. The window is `useHomeChart`'s own `range`, the identical object
 * `HeroBlock` queries with, which is what makes the two keys identical.
 */
function useNetWorthSeriesPrefetch(range: { from: Date; to: Date }): void {
  const utils = trpc.useUtils();
  useEffect(() => {
    void utils.portfolio.getNetWorthSeries.prefetch({ ...range, granularity: 'auto' });
  }, [utils, range]);
}

/**
 * Asks for what sits above the tiles as soon as the screen exists (SC-1742).
 *
 * The household row and the Needs-you strip used to ask when the dashboard
 * mounted, one round trip after the overview, and landed above the tiles
 * after the page had shown: everything below them moved. Asked now, they
 * arrive with the overview and are in the first frame the reader sees. The
 * inputs are the ones `HouseholdLink` and `NeedsYou` query with, so those
 * blocks join these requests rather than repeat them.
 */
function useAboveTilesPrefetch(): void {
  const utils = trpc.useUtils();
  useEffect(() => {
    void utils.household.mine.prefetch();
    void utils.review.listPending.prefetch();
    void utils.payments.upcoming.prefetch({ days: INCOME_HORIZON_DAYS });
  }, [utils]);
}

/** How long the dashboard waits, past the overview, for the rest of the page's
 *  first answers before it shows what it has: answers this close together
 *  read as one screen (SC-1742). */
const HOME_REVEAL_GRACE_MS = 300;

/** How long the tiles wait for each other behind one skeleton. Longer than the
 *  page's grace: the tiles ask when the dashboard mounts, a round trip after
 *  the page, and a phone round trip is ~600 ms. A tile still loading past it
 *  fills in place without moving its neighbours. */
const HOME_TILES_CAP_MS = 1000;

/** The tile grid while it waits: one block, not one placeholder per tile. */
function TilesSkeleton() {
  return <Skeleton aria-hidden="true" className="h-52 w-full rounded-lg" />;
}

/**
 * The name of the page, in the heading tree (SC-1206).
 *
 * This screen had **no `h1` at all** once it had data, so a screen reader's
 * heading navigation — which starts at the top level — landed mid-content on
 * "Allocation" with nothing above it naming where the reader was. Measured on
 * `demo.scani.xyz` 2026-09-15: `/` read 0, `/holdings` read 1 on the same
 * build, so the zero was a reading rather than a selector that had stopped
 * matching.
 *
 * **It is a rendering branch, not an oversight.** The empty state names itself
 * through `FirstRunPanel`'s own `h1`, so a fresh account read 1 and every
 * account with data read 0 — which is every real user, and nobody looking at a
 * new one. That is why it survived: the first screen anybody builds against is
 * the one that was already correct.
 *
 * `nav.home` rather than a string of its own, and that is the point rather
 * than thrift: `useDocumentTitle(t('nav.home'))` is two lines below, so the
 * tab, the title and the heading cannot drift into three names for one screen.
 *
 * **`sr-only` rather than a visible title**, which is the one place this does
 * not match the list routes. `/holdings` and its siblings wear a visible `h1`
 * because they have a title area; the dashboard deliberately does not — the
 * net-worth hero is its identity, and a heading row above it would push every
 * block down, including the fold that `home-allocation-fold-desktop` exists to
 * pin. So the level is restored without redesigning the screen, and the five
 * committed home baselines are unaffected. Nothing here is a visual change.
 *
 * It sits OUTSIDE `PageLayout` and `DashboardGrid` rather than as their first
 * child, which is the part that makes that claim true. `sr-only` is
 * `position: absolute`, so the element has no size — but a flex or grid `gap`
 * is charged between CHILDREN, not between rendered boxes, so a zero-height
 * first child still pushes everything below it down by a gap. Layout-neutral
 * means neither container may count it.
 */
function HomeHeading() {
  const { t } = useTranslation();
  return <h1 className="sr-only">{t('nav.home')}</h1>;
}

export function HomePage() {
  const { t } = useTranslation();
  useDocumentTitle(t('nav.home'));
  const { pathname } = useLocation();
  const overview = trpc.dashboard.getOverview.useQuery();
  const openCapture = useOpenCapture();
  const [dashboardShown, setDashboardShown] = useState(false);
  const markDashboardShown = useCallback(() => setDashboardShown(true), []);
  const loadingPhase = useDelayedLoading(!dashboardShown);
  useAboveTilesPrefetch();
  // Held here rather than in `HeroBlock` because two blocks read it now: the
  // hero draws the selected tab, and the returns block below gives up its own
  // window picker and its copy of the money sentence while Returns is that tab
  // (SC-1301).
  const chart = useHomeChart();
  useNetWorthSeriesPrefetch(chart.range);

  const currency = overview.data?.portfolioValue.baseCurrency ?? 'USD';
  const total = overview.data?.portfolioValue.totalValue;

  // The hero is the screen: without `dashboard.getOverview` there is no net
  // worth to lead with, so its state governs the page. Every other query now
  // lives inside a block that degrades to its own copy, and none of them can
  // take the whole screen down.
  // Closing a peek that was opened by URL replaces to the peek base, `/home`.
  if (pathname.replace(/\/$/, '') === V3_ROUTES.homePeek)
    return <Navigate to={V3_ROUTES.home} replace />;

  if (overview.isError && overview.data === undefined) {
    return (
      <>
        <HomeHeading />
        <PageLayout>
          <QueryError
            error={overview.error}
            subject={t('v3.home.loadingLabel')}
            onRetry={() => void overview.refetch()}
          />
        </PageLayout>
        {/* A deep-linked peek still opens: its own queries may well answer. */}
        <HomePeek
          currency={currency}
          hero={null}
          heroTitle={t(HOME_METRIC_TITLE_KEYS[chart.metric])}
          holdings={null}
        />
      </>
    );
  }

  // One placeholder from the first frame to the reveal, so its ramp never
  // restarts when the overview lands (SC-1742).
  const loading = (
    <PageLayout>
      {/* Nothing for 300ms. The home screen is the app's cold start *and*
          its most-revisited surface — on the second visit the overview is
          in cache and this renders nothing at all, which is the point. */}
      <LoadingRamp
        phase={loadingPhase}
        skeleton={<HomeSkeleton />}
        label={t('v3.home.loadingLabel')}
        onRetry={() => void overview.refetch()}
      />
    </PageLayout>
  );

  const data = overview.data;
  if (data !== undefined && data.counts.holdings === 0) {
    return (
      <PageLayout className="items-start">
        <AccountDeletionNotice />
        <FirstRun onOpenCapture={openCapture} />
        {/* The empty screen is exactly where a dead job hides best, and this
            branch used to return before the Needs-you strip (SC-153). Someone
            whose first import failed has no holdings *because* it failed —
            and was told "nothing tracked yet", which reads as "you have not
            tried". The row below it is the only thing on the screen that
            knows otherwise. */}
        <NeedsYou />
        <HomePeek
          currency={currency}
          hero={null}
          heroTitle={t(HOME_METRIC_TITLE_KEYS[chart.metric])}
          holdings={null}
        />
      </PageLayout>
    );
  }

  return (
    <>
      <HomeHeading />
      {/* Once the overview has answered, the page waits a moment for the rest
          of its first answers, so the reader sees one screen rather than its
          parts arriving. */}
      <RevealTogether
        hold={data === undefined}
        capMs={HOME_REVEAL_GRACE_MS}
        skeleton={loading}
        skeletonRamps
        onShown={markDashboardShown}
      >
        {data === undefined ? null : (
          <FigureVisibilityProvider>
            <HomePageStaleContext.Provider value={overview.isError}>
              <DashboardGrid>
                {/* Before everything else: an account its owner asked to delete, and
          believes is gone, is still here (SC-1276). Renders nothing otherwise. */}
                <AccountDeletionNotice className="col-span-full" />

                {/* Above everything, because it qualifies everything: with the api
          unreachable this screen renders a full portfolio to the cent off the
          cache and used to say nothing at all about how old it was (SC-71 9.1).
          `overview` is the query the net worth, the totals and the top
          holdings all come from, so its state is the honest one to report. */}
                {overview.isError ? (
                  <DashboardItem span="full">
                    <StaleNotice onRetry={() => void overview.refetch()} />
                  </DashboardItem>
                ) : null}

                {/* The hero takes the full row rather than sharing it. It is the one
          block the screen exists for, and its chart is the only element here
          that turns width directly into resolution — a wider trace is a longer
          readable history, not just a bigger picture. */}
                <DashboardItem span="full">
                  <HeroBlock total={total} currency={currency} chart={chart} variant="compact" />
                </DashboardItem>

                <HouseholdLink member={data.presence.household} />

                {/* Full width because it is an alert: a row that has to be noticed
          cannot be the narrow one in a row of three. */}
                <DashboardItem span="full">
                  <NeedsYou />
                </DashboardItem>

                {/* One figure per tile, two to a row on a phone (SC-1669). The page
          was 4.3 phone screens of full cards; every card is still here, one
          tap away in its peek, and a tile with nothing to say renders no cell. */}
                <DashboardItem span="full">
                  <RevealTogether capMs={HOME_TILES_CAP_MS} skeleton={<TilesSkeleton />}>
                    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                      <AllocationBlock variant="tile" />
                      <UpcomingBlock currency={currency} variant="tile" />
                      {/* A tile the overview says is empty is never drawn. Left
                      to its own query, one still loading at the cap drew its
                      skeleton, answered empty and left, and every tile after
                      it moved up (SC-1773). */}
                      {data.presence.returns ? <ReturnsBlock variant="tile" /> : null}
                      <TopHoldingsBlock
                        holdings={data.topHoldings}
                        total={total}
                        currency={currency}
                        query={overview}
                        variant="tile"
                      />
                      {data.presence.income ? <IncomeBlock variant="tile" /> : null}
                      {Number(data.assetAllocation.totalDebt) < 0 ? (
                        <DebtBlock variant="tile" />
                      ) : null}
                      {data.presence.groups ? <GroupsBlock variant="tile" /> : null}
                      {data.presence.vaults ? <VaultsBlock variant="tile" /> : null}
                      {/* Last: its slow query can still find nothing to show
                      for a wrapped account, and then no tile after it
                      reflows (SC-1742). */}
                      {data.presence.wrapped ? <WrapperGainsBlock variant="tile" /> : null}
                    </div>
                  </RevealTogether>
                </DashboardItem>
              </DashboardGrid>
              <HomePeek
                currency={currency}
                hero={<HeroDetails chart={chart} currency={currency} />}
                heroTitle={t(HOME_METRIC_TITLE_KEYS[chart.metric])}
                holdings={
                  <TopHoldingsBlock
                    holdings={data.topHoldings}
                    total={total}
                    currency={currency}
                    query={overview}
                    variant="peek"
                  />
                }
              />
            </HomePageStaleContext.Provider>
          </FigureVisibilityProvider>
        )}
      </RevealTogether>
    </>
  );
}
