import '../../i18n-preload';

import { describe, expect, test } from 'bun:test';
import type { HoldingWithDetails } from '@scani/shared';
import { PeekBody } from '@scani/ui/v3/components/PeekSheet';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import i18n from 'i18next';
import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { trpc } from '../../../src/lib/trpc';
import { HoldingTrendView } from '../../../src/v3/components/holdings/HoldingTrend';
import {
  type HoldingPeekContext,
  holdingPeekSpec,
  holdingRowDelta,
} from '../../../src/v3/components/holdings/holdingPeek';

/**
 * What `HoldingDetailContent`'s twenty-odd fields become when they are ranked.
 *
 * The spec is asserted as data rather than as markup wherever it can be: the
 * ticket is about *which* facts are above the fold and which sections exist at
 * all, and both are answers this object already carries. Only `PeekBody` is
 * rendered — `PeekHeader` mounts the sparkline, which is a full chart query.
 *
 * The body needs a tRPC client as of SC-152: its `content` slot carries the
 * realized ledger, which asks for the lots behind the holding's gain. Nothing
 * is fetched — `renderToStaticMarkup` runs no effects, so the query stays
 * pending and the ledger renders itself away — but the context has to exist or
 * the hook throws. `RealizedLedger`'s own behaviour is tested through
 * `tests/v3/lib/realized-ledger.ts`, where it needs no DOM at all.
 */

/** The app's own `t`, from the instance the preload above initialises — not a
 *  stub. A stub would let these tests agree with themselves; the real one makes
 *  them agree with `en.json`, so the English they assert on is the English the
 *  product ships (SC-201). */
const t = i18n.t.bind(i18n);

const CONTEXT: HoldingPeekContext = {
  t,
  currency: 'USD',
  onEdit: () => undefined,
  onRecordMovement: () => undefined,
  onUpdateValue: () => undefined,
  onMoveMoney: () => undefined,
  onToggleActive: () => undefined,
  onMarkScam: () => undefined,
  onRefreshPrice: () => undefined,
  onRefreshBalance: () => undefined,
  refreshingPriceId: null,
  refreshingBalanceId: null,
  onEditPrice: () => undefined,
  onConfigureApy: () => undefined,
  onDelete: () => undefined,
};

/** The context the body's one query needs, and nothing more. `retry: false` and
 *  a URL nothing resolves, because a request would be a bug here: SSR runs no
 *  effects, so this exists to satisfy the hook, not to answer it. */
function TrpcContext({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = trpc.createClient({
    links: [httpBatchLink({ url: 'http://localhost/trpc' })],
  });
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}

/** A bare `ReactNode` — an actions bundle, a delta — as markup. `Fragment` via
 *  `createElement` rather than `<>…</>`, which lints as a useless fragment even
 *  though `renderToStaticMarkup` will not take a node without one. */
function renderNode(node: ReactNode): string {
  return renderToStaticMarkup(createElement(Fragment, null, node));
}

function holding(overrides: Partial<HoldingWithDetails> = {}): HoldingWithDetails {
  return {
    id: 'h1',
    token: {
      id: 't1',
      symbol: 'BTC',
      name: 'Bitcoin',
      type: 'Crypto',
      typeCode: 'crypto',
      isScamProbability: 0,
    },
    amount: '0.2841',
    value: 18_204.55,
    costBasis: 12_000,
    price: { value: '64072.18', timestamp: '2026-08-12T09:00:00.000Z', source: 'coingecko' },
    account: {
      id: 'a1',
      name: 'Spot',
      type: 'Exchange',
      typeCode: 'exchange',
      class: 'asset',
      institutionId: 'i1',
    },
    institution: { id: 'i1', name: 'Kraken', type: 'Exchange', typeCode: 'exchange' },
    groups: [],
    lastUpdated: '2026-08-12T09:00:00.000Z',
    createdAt: '2026-03-03T09:00:00.000Z',
    isActive: true,
    isHidden: false,
    source: 'import_wallet',
    refreshable: true,
    deleteHides: false,
    ...overrides,
  };
}

const sectionTitles = (item: HoldingWithDetails) =>
  (holdingPeekSpec(item, CONTEXT).sections ?? []).map((section) => section.title);

const factLabels = (item: HoldingWithDetails, title: string) =>
  (holdingPeekSpec(item, CONTEXT).sections ?? [])
    .find((section) => section.title === title)
    ?.facts.map((fact) => fact.label) ?? [];

// Facts carry a `ReactNode`, so a value is asserted on as rendered markup —
// most of these are plain strings, and the ones that are not would otherwise
// have to be asserted on by shape.
const factValues = (item: HoldingWithDetails, title: string) =>
  (holdingPeekSpec(item, CONTEXT).sections ?? [])
    .find((section) => section.title === title)
    ?.facts.map((fact) => renderNode(fact.value)) ?? [];

describe('the four facts above the fold', () => {
  test('are what the position is, not everything known about it', () => {
    const spec = holdingPeekSpec(holding(), CONTEXT);
    expect(spec.primary.map((fact) => fact.label)).toEqual(['Amount', 'Price', 'Account', 'Type']);
  });

  test("the price names its source, not the pricing service's key (SC-1527)", () => {
    const priceFact = (source: string) =>
      renderNode(
        holdingPeekSpec(
          holding({
            price: { value: '0.92', timestamp: '2026-08-12T09:00:00.000Z', source },
          }),
          CONTEXT
        ).primary.find((fact) => fact.label === 'Price')?.value
      );
    expect(priceFact('coingecko')).toContain('CoinGecko');
    expect(priceFact('frankfurter_historical')).toContain('Frankfurter (ECB rates)');
    expect(priceFact('frankfurter_historical')).not.toContain('frankfurter_historical');
  });

  test('a share whose ISIN has no clear listing says so, once', () => {
    const notes = (overrides: Partial<HoldingWithDetails>) =>
      (
        holdingPeekSpec(holding({ value: null, price: undefined, ...overrides }), CONTEXT)
          .sections ?? []
      )
        .flatMap((section) => section.facts)
        .map((fact) => renderNode(fact.value))
        .filter((text) => text.includes('left out of your net worth'));
    expect(notes({ unlistedIsin: true, unpriceable: true })).toEqual([
      expect.stringContaining('which exchange listing this ISIN belongs to'),
    ]);
    expect(notes({ unpriceable: true })).toEqual([
      expect.stringContaining('No source has ever quoted this token'),
    ]);
  });

  test('the identity names the token and where it is held', () => {
    const spec = holdingPeekSpec(holding(), CONTEXT);
    expect(spec.title).toBe('BTC');
    expect(spec.subtitle).toBe('Bitcoin · Kraken');
  });
});

describe('sections', () => {
  test('performance only exists when there is a cost basis to measure against', () => {
    expect(sectionTitles(holding())).toContain('Performance');
    expect(sectionTitles(holding({ costBasis: null }))).not.toContain('Performance');
    // Unpriceable: v2 would render this as a 100% loss.
    expect(sectionTitles(holding({ value: null }))).not.toContain('Performance');
  });

  test('interest follows the account type', () => {
    expect(sectionTitles(holding())).not.toContain('Interest');
    expect(
      sectionTitles(holding({ account: { ...holding().account, typeCode: 'savings' } }))
    ).toContain('Interest');
  });

  test('an existing rate offers its schedule; an absent one offers only the way in', () => {
    const savings = { ...holding().account, typeCode: 'savings' };
    expect(factLabels(holding({ account: savings }), 'Interest')).toEqual(['APY']);
    expect(
      factLabels(
        holding({
          account: savings,
          apyConfig: {
            id: 'c1',
            annualRatePct: '4.5',
            payoutFrequency: 'monthly',
            payoutDayOfWeek: null,
            payoutDayOfMonth: 1,
            payoutMonth: null,
            lastPayoutAt: '2026-08-01T00:00:00.000Z',
            isActive: true,
          },
        }),
        'Interest'
      )
    ).toEqual(['APY', 'Payout', 'Last payout']);
  });

  test('groups are always a section, so "none" is answered rather than missing', () => {
    // SC-70 made this unconditional. "Which groups is this in?" is asked of the
    // holding, and a section that disappears when the answer is nothing cannot
    // be told apart from one that failed to load.
    expect(sectionTitles(holding())).toContain('Groups');
    expect(
      sectionTitles(holding({ groups: [{ id: 'g1', name: 'Long term', color: '#22c55e' }] }))
    ).toContain('Groups');
  });

  test('an incomplete history is stated, not left in a hover tooltip', () => {
    expect(factLabels(holding(), 'Record')).not.toContain('History');
    expect(factLabels(holding({ dataIntegrity: { incompleteHistory: true } }), 'Record')).toContain(
      'History'
    );
  });

  /**
   * SC-900 — the same shortfall, two readings, and until now one sentence.
   *
   * "We cannot account for this" is a defect worth investigating. "This
   * predates the earliest statement obtainable" was settled the moment
   * somebody chose a date range in their broker's report editor. A reader who
   * cannot tell them apart re-opens the second one every time they meet it,
   * which is what happened — four times, over one account.
   */
  test('a shortfall with a known boundary reads as a settled opening position', () => {
    const bounded = holding({
      dataIntegrity: { incompleteHistory: true, historyStartsAt: '2024-03-01T00:00:00.000Z' },
    });
    expect(factLabels(bounded, 'Record')).toContain('Opening position');
    expect(factLabels(bounded, 'Record')).not.toContain('History');
    expect(factValues(bounded, 'Record').join(' ')).toContain(
      'Predates the earliest available statement'
    );
  });

  /**
   * THE CONTROL, and it has to be able to fail on its own. Without a stated
   * boundary nothing is known about reach, so the honest answer is the one
   * that was always there — a change that reached the new wording
   * unconditionally would relabel every incomplete history in the product and
   * pass the test above.
   */
  test('a shortfall with NO boundary keeps the words it always had', () => {
    const unbounded = holding({ dataIntegrity: { incompleteHistory: true } });
    expect(factLabels(unbounded, 'Record')).toContain('History');
    expect(factLabels(unbounded, 'Record')).not.toContain('Opening position');
    expect(factValues(unbounded, 'Record').join(' ')).toContain('Incomplete');
  });

  /**
   * The boundary is a DATE on the wire and a formatted, translated sentence on
   * the screen. The server's note is English prose that a reader may not be
   * able to read, and this is the one case where the label changes too — so
   * the client's own string wins here and only here.
   */
  test('the date is formatted and the reason is translated, not the server prose', () => {
    const bounded = holding({
      dataIntegrity: {
        incompleteHistory: true,
        historyStartsAt: '2024-03-01T00:00:00.000Z',
        note: 'Opening position: 100 of the current balance predates …',
      },
    });
    const value = factValues(bounded, 'Record').join(' ');
    expect(value).not.toContain('Opening position: 100');
    expect(value).not.toContain('2024-03-01T00:00:00.000Z');
    expect(value).toContain('2024');
  });
});

/**
 * SC-951 — the reconciler's OTHER residue, and the only surface it has.
 *
 * `dataIntegrity` is gated on a negative `opening_balance_quantity`, which one
 * of the reconciler's four actions ever writes. A residue on either positive
 * branch reached a reader nowhere at all — there was no wording to be
 * suspicious of, which is why it needed a row of its own rather than a wider
 * predicate on the one that exists.
 *
 * It is a FACT, not a flag (mgrin, 2026-09-03): no badge, no data-quality
 * count, no Refine filter. The tests below are mostly about keeping it apart
 * from `dataIntegrity`, because merging the two is exactly how a neutral fact
 * acquires a "worth looking into" caption by accident.
 */
describe('an unaccounted balance', () => {
  test('is stated as its own fact, with the amount and the symbol in it', () => {
    const withResidue = holding({ unexplainedResidual: '20.5' });
    expect(factLabels(withResidue, 'Record')).toContain('Unaccounted balance');
    const value = factValues(withResidue, 'Record').join(' ');
    expect(value).toContain('20.5');
    expect(value).toContain('BTC');
    expect(value).toContain('no transaction recording it');
  });

  /** The control: the row is absent when there is nothing to say, so the
   *  assertion above is about the field rather than about a row that is always
   *  there. */
  test('is absent entirely when there is no residue', () => {
    expect(factLabels(holding(), 'Record')).not.toContain('Unaccounted balance');
  });

  /**
   * The interpolation is real, and this is what proves it: i18next renders the
   * raw KEY when a key is missing, so a run over a locale file that never got
   * the string would still find a `Record` fact with a plausible-looking label.
   * Asserting the key name is absent is the only reading that separates a
   * translated sentence from a missing one.
   */
  test('renders the sentence, not the key it is looked up by', () => {
    const value = factValues(holding({ unexplainedResidual: '20.5' }), 'Record').join(' ');
    expect(value).not.toContain('unaccountedBalanceNote');
    expect(value).not.toContain('{{amount}}');
    expect(value).not.toContain('{{symbol}}');
  });

  /**
   * The two facts are two columns read by two predicates, and neither may
   * become the other. A residue raises no `History` / `Opening position` row —
   * those are `dataIntegrity`'s, whose copy says the ledger did not reach back
   * far enough, which is the opposite claim to a hole INSIDE the window.
   */
  test('raises none of the incomplete-history wording on its own', () => {
    const labels = factLabels(holding({ unexplainedResidual: '20.5' }), 'Record');
    expect(labels).not.toContain('History');
    expect(labels).not.toContain('Opening position');
  });

  /** And the mirror of it: the two coexist as two rows rather than one merged
   *  sentence, on the day a writer produces both. */
  test('stands beside an incomplete history rather than replacing it', () => {
    const both = holding({
      unexplainedResidual: '20.5',
      dataIntegrity: { incompleteHistory: true },
    });
    const labels = factLabels(both, 'Record');
    expect(labels).toContain('History');
    expect(labels).toContain('Unaccounted balance');
  });
});

describe('a stale price', () => {
  test('the peek turns the age above it into a judgement about it', () => {
    // `Price age` is not another date. The peek already prints how old the
    // quote is; what a reader cannot get from that is whether it is past the
    // window we treat as current, because nothing on screen names the window.
    expect(factLabels(holding({ priceStale: true }), 'Record')).toContain('Price age');
    expect(factValues(holding({ priceStale: true }), 'Record').join(' ')).toContain(
      'still counts toward your totals'
    );
  });

  test('and says nothing when the price is fresh or was never dated', () => {
    expect(factLabels(holding({ priceStale: false }), 'Record')).not.toContain('Price age');
    expect(factLabels(holding(), 'Record')).not.toContain('Price age');
  });
});

describe('actions', () => {
  test('feed removal says Hide with an ordinary outline trigger', () => {
    const html =
      renderNode(holdingPeekSpec(holding({ deleteHides: true }), CONTEXT).actions)
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
        ?.find((button) => /(?:Hide|Delete)<\/button>$/.test(button)) ?? '';
    expect(html).toContain('Hide');
    expect(html).toContain('lucide-eye-off');
    expect(html).not.toContain('lucide-trash-2');
    expect(html).not.toContain('text-destructive');
    expect(html).not.toContain('data-destructive');
    expect(html).not.toContain('>Delete<');
  });

  test('snapshot removal stays Delete with a destructive trigger', () => {
    const html =
      renderNode(holdingPeekSpec(holding({ deleteHides: false }), CONTEXT).actions)
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/g)
        ?.find((button) => /(?:Hide|Delete)<\/button>$/.test(button)) ?? '';
    expect(html).toContain('Delete');
    expect(html).toContain('lucide-trash-2');
    expect(html).toContain('text-destructive');
    expect(html).toContain('data-destructive');
    expect(html).not.toContain('lucide-eye-off');
  });

  test('removing interest is a peek action, confirmed inline, and only with a rate (SC-1413)', () => {
    const savings = { ...holding().account, typeCode: 'savings' };
    const withRate = holding({
      account: savings,
      apyConfig: {
        id: 'c1',
        annualRatePct: '4.5',
        payoutFrequency: 'monthly',
        payoutDayOfWeek: null,
        payoutDayOfMonth: 1,
        payoutMonth: null,
        lastPayoutAt: null,
        isActive: true,
      },
    });
    const actions = (item: HoldingWithDetails) =>
      renderNode(<TrpcContext>{holdingPeekSpec(item, CONTEXT).actions}</TrpcContext>);
    expect(actions(withRate)).toInclude('Remove interest configuration');
    expect(actions(holding({ account: savings }))).not.toInclude('Remove interest configuration');
    // Not a second, unconfirmed button beside the rate any more.
    expect(factValues(withRate, 'Interest')[0]).not.toInclude('Remove');
  });

  test('a balance sync is offered on what the server calls refreshable, not on the source (R95)', () => {
    const actions = (item: HoldingWithDetails) =>
      renderNode(holdingPeekSpec(item, CONTEXT).actions);

    expect(actions(holding({ refreshable: true }))).toInclude('Sync balance');
    // Whatever the source reads. The server never calls a manual row
    // refreshable (R97); the peek shows what it is told and derives nothing.
    expect(actions(holding({ refreshable: true, source: 'manual' }))).toInclude('Sync balance');

    // A disconnected exchange: its source still names the sync.
    const disconnected = actions(holding({ refreshable: false, source: 'sync_exchange_balances' }));
    expect(disconnected).not.toInclude('Sync balance');
    expect(disconnected).toInclude('Refresh price');
  });

  test('a holding in the base currency is not offered a price refresh (SC-1447)', () => {
    const cash = (symbol: string) =>
      holding({
        token: { ...holding().token, symbol, name: symbol, type: 'Fiat', typeCode: 'fiat' },
      });
    // CONTEXT's base currency is USD.
    expect(renderNode(holdingPeekSpec(cash('USD'), CONTEXT).actions)).not.toInclude(
      'Refresh price'
    );
    expect(renderNode(holdingPeekSpec(cash('EUR'), CONTEXT).actions)).toInclude('Refresh price');
  });

  test('a refresh in flight names itself and cannot be pressed twice', () => {
    const html = renderNode(
      holdingPeekSpec(holding(), { ...CONTEXT, refreshingPriceId: 'h1' }).actions
    );
    expect(html).toInclude('Refreshing…');
    expect(html).toInclude('disabled');
  });

  test('a job on another holding leaves this one pressable', () => {
    const html = renderNode(
      holdingPeekSpec(holding(), { ...CONTEXT, refreshingPriceId: 'other' }).actions
    );
    expect(html).toInclude('Refresh price');
  });

  /**
   * SC-63. Deactivating used to be a filled primary pill in the fact list
   * whose only claim to being a control was an `aria-label`, and it wrote on
   * the first tap. It is a labelled button in the action row now, next to the
   * two that already behaved, and it asks first.
   */
  test('changing the status is a labelled button in the row, alongside the rest', () => {
    const active = renderNode(holdingPeekSpec(holding(), CONTEXT).actions);
    expect(active).toInclude('Deactivate');

    const inactive = renderNode(holdingPeekSpec(holding({ isActive: false }), CONTEXT).actions);
    expect(inactive).toInclude('Activate');
    expect(inactive).not.toInclude('Deactivate');
  });

  test('the resting status button says nothing about what it would do', () => {
    const html = renderNode(holdingPeekSpec(holding(), CONTEXT).actions);
    expect(html).not.toInclude('stops counting');
    expect(html).not.toInclude('Cancel');
  });

  /** The tap-target floor: `size="sm"` pins `min-h-[36px]` as a utility, which
   *  beats the `pointer: coarse` rule v3-tokens re-applies in the base layer. */
  test('no action in the row opts out of the touch target floor', () => {
    const html = renderNode(holdingPeekSpec(holding(), CONTEXT).actions);
    expect(html).not.toInclude('min-h-[36px]');
  });
});

describe('the Status fact', () => {
  function statusFact(item: HoldingWithDetails) {
    return (holdingPeekSpec(item, CONTEXT).sections ?? [])
      .find((section) => section.title === 'Record')
      ?.facts.find((fact) => fact.label === 'Status');
  }

  test('is a readout and cannot be pressed', () => {
    const html = renderNode(statusFact(holding())?.value);
    expect(html).toInclude('Active');
    // The whole M-9 defect in one assertion: a status that is a `<button>` is
    // a destructive write dressed as a badge.
    expect(html).not.toInclude('<button');
    expect(html).not.toInclude('aria-label');
  });

  test('still says which state the holding is in', () => {
    expect(renderNode(statusFact(holding({ isActive: false }))?.value)).toInclude('Inactive');
  });
});

describe('what the body actually renders', () => {
  test('carries the facts, the figures and the group badges', () => {
    // `StaticRouter`, because the group badges are `<Link>`s as of SC-70 —
    // membership is edited on the group's own page and this is the way in.
    // Not `MemoryRouter`: it floods SSR with useLayoutEffect warnings.
    const html = renderToStaticMarkup(
      <StaticRouter location="/holdings/h1">
        <TrpcContext>
          <PeekBody
            spec={holdingPeekSpec(
              holding({ groups: [{ id: 'g1', name: 'Long term', color: '#22c55e' }] }),
              CONTEXT
            )}
          />
        </TrpcContext>
      </StaticRouter>
    );
    expect(html).toInclude('Amount');
    expect(html).toInclude('0.2841');
    expect(html).toInclude('64,072.18');
    expect(html).toInclude('Cost basis');
    expect(html).toInclude('12,000.00');
    expect(html).toInclude('Long term');
    // The price's age, at full-strength muted ink rather than v2's `/70`.
    expect(html).toInclude('CoinGecko');
  });
});

/**
 * SC-1422: the header shows two figures over two different periods. The pill
 * is gain since bought; the line is the last 30 days and is coloured by its own
 * first-to-last. BTC read a green +164.4% over a red line, and neither said
 * which period it covered, so the reader could not tell which to believe.
 */
describe('the header names the period of each figure (SC-1422)', () => {
  test('the gain pill says it is measured since the holding was bought', () => {
    const html = renderNode(holdingPeekSpec(holding(), CONTEXT).delta);
    expect(html).toInclude('since bought');
  });

  test('the trend line says which window it draws', () => {
    const html = renderNode(createElement(HoldingTrendView, { points: [1, 2, 3], symbol: 'BTC' }));
    expect(html).toInclude('Last 30d');
  });

  test('a holding with no cost basis has no pill, so nothing claims "since bought"', () => {
    expect(holdingPeekSpec(holding({ costBasis: null }), CONTEXT).delta).toBeUndefined();
  });
});

describe('holdingRowDelta', () => {
  test('is the P/L percentage, signed', () => {
    const html = renderNode(holdingRowDelta(holding({ value: 150, costBasis: 100 }), 'USD'));
    expect(html).toInclude('+');
    expect(html).toInclude('50.0%');
  });

  test('is nothing at all when there is no basis for it', () => {
    expect(holdingRowDelta(holding({ costBasis: null }), 'USD')).toBeUndefined();
  });
});

/**
 * SC-564 — the pot name, and when it is worth asking for.
 *
 * The fact itself is SC-330's. What is new is that it appears on rows that
 * have no name YET, and that it is editable: until this, `label` could only be
 * set when the holding was created, so the rows the fact was designed for —
 * four RUB rows in one Tinkoff account — could never acquire one and it never
 * rendered in production at all.
 */
describe('the pot name', () => {
  const primaryLabels = (item: HoldingWithDetails, ctx: HoldingPeekContext = CONTEXT) =>
    holdingPeekSpec(item, ctx).primary.map((fact) => fact.label);

  test('is offered on a row that shares its account and token with a sibling', () => {
    // The reader is looking at one of several identical-looking rows. This is
    // the case the whole ticket is about, and before SC-564 it was the one
    // case that got no field.
    const contested = { ...CONTEXT, contestedHoldingIds: new Set(['h1']) };
    expect(primaryLabels(holding(), contested)).toEqual([
      'Amount',
      'Price',
      'Account',
      'Pot',
      'Type',
    ]);
  });

  test('is offered on a row that already carries one, contested or not', () => {
    expect(primaryLabels(holding({ label: 'Savings' }))).toContain('Pot');
  });

  test('is NOT offered on an unnamed row that is the only one for its token', () => {
    // The control, and the reason the fact is conditional at all: a "Pot" row
    // on every holding is a field that says nothing, and this assertion is
    // what stops the condition being quietly widened to `true`. If it ever
    // goes red, four of the five facts above the fold on every ordinary
    // holding are now paying for a question nobody has.
    expect(primaryLabels(holding())).not.toContain('Pot');
    expect(primaryLabels(holding())).toEqual(['Amount', 'Price', 'Account', 'Type']);
  });

  test('renders the name it carries, and an invitation when it has none', () => {
    const named = holdingPeekSpec(holding({ label: 'Savings' }), CONTEXT).primary.find(
      (fact) => fact.label === 'Pot'
    );
    expect(renderNode(named?.value)).toContain('Savings');

    const contested = { ...CONTEXT, contestedHoldingIds: new Set(['h1']) };
    const unnamed = holdingPeekSpec(holding(), contested).primary.find(
      (fact) => fact.label === 'Pot'
    );
    // Not an em-dash. A row that says "Pot: —" tells the reader nothing about
    // what the control beside it would do.
    expect(renderNode(unnamed?.value)).toContain('Not named');
  });
});

describe('Mark as scam (SC-1251)', () => {
  function body(item: HoldingWithDetails): string {
    return renderToStaticMarkup(
      <StaticRouter location="/holdings/h1">
        <TrpcContext>
          <PeekBody spec={holdingPeekSpec(item, CONTEXT)} />
        </TrpcContext>
      </StaticRouter>
    );
  }
  const label = t('v3.holdings.scam.markAction');

  test('is offered on a token', () => {
    expect(body(holding())).toInclude(label);
  });

  // SC-1419: it sat as a lone button between the facts and PERFORMANCE. It is
  // rare (scam airdrops), so it is the body's last row, under its own title.
  test('is the last thing in the body, after every section', () => {
    const html = body(holding());
    const at = html.indexOf(label);
    expect(at).toBeGreaterThan(-1);
    // "Added" is the Record section's last fact, and Record the last section.
    expect(html.lastIndexOf(t('v3.holdings.peek.added'))).toBeLessThan(at);
    expect(html.indexOf(t('v3.holdings.scam.rowTitle'))).toBeLessThan(at);
    const content = renderToStaticMarkup(
      <TrpcContext>{holdingPeekSpec(holding(), CONTEXT).content}</TrpcContext>
    );
    expect(content).not.toInclude(label);
  });

  test('is withheld on a national currency, which it would hide wholesale', () => {
    const euro = holding({
      token: { ...holding().token, symbol: 'EUR', name: 'Euro', type: 'Fiat', typeCode: 'fiat' },
    });
    const html = body(euro);
    expect(html).not.toInclude(label);
    // Control: the same body rendered, so the absence is a reading.
    expect(html).toInclude('Amount');
  });
});
