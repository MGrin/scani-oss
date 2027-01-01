import {
  formatDate,
  type HoldingWithDetails,
  isDustQuantity,
  SMALLEST_SHOWN_QUANTITY,
} from '@scani/shared';
import { Badge } from '@scani/ui/ui/badge';
import { Button } from '@scani/ui/ui/button';
import { DeltaPill } from '@scani/ui/v3/components/charts/DeltaPill';
import { Numeric } from '@scani/ui/v3/components/Numeric';
import { resolveNumeric } from '@scani/ui/v3/lib/numeric';
import type { PeekFact, PeekSection, PeekSpec } from '@scani/ui/v3/lib/peek';
import type { TFunction } from 'i18next';
import { ArrowLeftRight, Banknote, PencilLine, RefreshCw, Wallet } from 'lucide-react';
import { Link } from 'react-router-dom';
import { tokenDisplayName } from '@/lib/utils';
import {
  amountDecimals,
  canMarkScam,
  describeSource,
  hasCustomPrice,
  holdingGainLoss,
  holdingOwes,
  holdingPrice,
  isBaseCurrencyHolding,
  payoutScheduleLabel,
  supportsApy,
} from '../../lib/holdings';
import { priceSourceLabel } from '../../lib/price-source';
import { formatRelative } from '../../lib/relative-time';
import { groupDetailPath } from '../../lib/routes';
import { tokenTypeLabel } from '../../lib/tokens';
import { isValuedAssetType } from '../../lib/valued-assets';
import { ValuedAssetDetails } from '../assets/ValuedAssetDetails';
import { InstitutionMark } from '../entities/InstitutionMark';
import { EditAction } from '../form/FormSheet';
import { HoldingActivity } from './HoldingActivity';
import { HoldingAmountFact } from './HoldingAmountFact';
import { HoldingDeleteAction } from './HoldingDeleteAction';
import { HoldingScamAction } from './HoldingScamAction';
import { HoldingStatusAction } from './HoldingStatusAction';
import { HoldingTrend } from './HoldingTrend';
import { RealizedLedger } from './RealizedLedger';
import { RemoveApyAction } from './RemoveApyAction';

/**
 * `HoldingDetailContent`, as a peek sheet.
 *
 * The port is a re-ranking rather than a re-skin. v2's page presents twenty-odd
 * fields as one flat run of `DetailRow`s with two charts in the middle and four
 * dialogs hanging off it; the sheet has a fixed header that survives every snap
 * point and a scrolling body, so the question is which four facts have to be
 * legible at the ~50% rest height. They are: how many units, at what price, in
 * which account, of what kind. Everything else — cost basis, P/L, status,
 * provenance, groups, interest — is a titled section reached by dragging up,
 * which is the same content one gesture further away rather than one screen.
 *
 * What is deliberately dropped: the two full recharts panels, replaced by the
 * sparkline in the header (see `HoldingTrend`). What is deliberately kept: every
 * action, including the ones v2 hid behind unlabelled 32px icon buttons in the
 * corner. They are labelled buttons here — an icon-only control with a `title`
 * is a desktop affordance, and this sheet's first surface is a phone.
 *
 * The dialogs are not opened from here. They are mounted by the page and reached
 * through these callbacks, because a Radix dialog opened from inside the drawer
 * would be unmounted the moment the drawer's own dismiss ran.
 */

export interface HoldingPeekContext {
  /** The user's base currency, as a symbol or ISO code. */
  currency: string;
  /** Carried on the context rather than passed to each builder below: the
   *  peek is assembled by six free functions, and threading `t` through all of
   *  them one parameter at a time is how one gets missed (SC-201). */
  t: TFunction;
  /** Open `EditHoldingSheet` — the amount and the pot's name (SC-1436). */
  onEdit: (holding: HoldingWithDetails) => void;
  /**
   * Record what actually happened, rather than the balance it leaves (SC-607).
   *
   * Beside `onEdit`, not instead of it. Setting the amount is right when
   * reconciling against a statement that only gives a closing figure; this is
   * right when the owner knows the movement — which is most of the time, and
   * is the case that used to be the long way round.
   */
  onRecordMovement: (holding: HoldingWithDetails) => void;
  /**
   * A hand-valued holding is edited in money, not units (SC-1596): a new value
   * is growth, money in or out is a flow. These replace the unit-denominated
   * Edit and movement on it.
   */
  onUpdateValue: (holding: HoldingWithDetails) => void;
  onMoveMoney: (holding: HoldingWithDetails) => void;
  onToggleActive: (holding: HoldingWithDetails) => void;
  /** True while an activate/deactivate write is in flight. */
  isTogglingActive?: boolean;
  /** Record the reader's own verdict that this token is a scam (SC-1160). */
  onMarkScam: (holding: HoldingWithDetails) => void;
  isMarkingScam?: boolean;
  onRefreshPrice: (holding: HoldingWithDetails) => void;
  onRefreshBalance: (holding: HoldingWithDetails) => void;
  /** The holding whose price / balance job is in flight, if any. */
  refreshingPriceId: string | null;
  refreshingBalanceId: string | null;
  onEditPrice: (holding: HoldingWithDetails) => void;
  /**
   * The holdings that share an (account, token) with at least one other row —
   * the only ones a name has any work to do on.
   *
   * Precomputed by the page from the whole list rather than derived here: the
   * peek is handed ONE holding and cannot see its siblings, and a fact that
   * silently never renders because the data to decide it was not passed is the
   * failure this feature is a fix for.
   */
  contestedHoldingIds?: ReadonlySet<string>;
  onConfigureApy: (holding: HoldingWithDetails) => void;
  /** The write itself. `HoldingDeleteAction` owns the confirmation, so by the
   *  time this runs the reader has read what goes and pressed a
   *  differently-labelled second button. */
  onDelete: (holding: HoldingWithDetails) => void;
  /** True while that delete is in flight. */
  isDeleting?: boolean;
}

function PriceFact({
  holding,
  currency,
  onEditPrice,
  t,
}: {
  holding: HoldingWithDetails;
  currency: string;
  onEditPrice: (holding: HoldingWithDetails) => void;
  t: TFunction;
}) {
  return (
    <span className="flex flex-col items-end gap-0.5">
      <span className="flex items-center gap-2">
        <Numeric value={holdingPrice(holding)} currency={currency} />
        {hasCustomPrice(holding) ? (
          // A text button, the same as the interest row's: a custom token's
          // price is its own record with its own sheet, and an icon-only
          // pencil in a fact is the shape rule 13 retired (SC-1436).
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onEditPrice(holding)}
            aria-label={t('v3.holdings.peek.editPriceOf', { symbol: holding.token.symbol })}
          >
            {t('v3.holdings.peek.apyEdit')}
          </Button>
        ) : null}
      </span>
      {holding.price?.timestamp ? (
        // Full-strength muted ink, not the `/70` v2 uses here: that composite
        // is one of the contrast failures §2.6 names, and a price's age is the
        // thing that decides whether to trust the figure above it.
        <span className="text-caption text-muted-foreground">
          {formatRelative(t, holding.price.timestamp)}
          {holding.price.source ? ` · ${priceSourceLabel(t, holding.price.source)}` : ''}
        </span>
      ) : null}
    </span>
  );
}

function apySection(holding: HoldingWithDetails, ctx: HoldingPeekContext): PeekSection {
  const config = holding.apyConfig;
  const { t } = ctx;

  if (!config) {
    return {
      title: t('v3.holdings.peek.interest'),
      facts: [
        {
          label: t('v3.holdings.peek.apy'),
          value: (
            <Button variant="outline" size="sm" onClick={() => ctx.onConfigureApy(holding)}>
              {t('v3.holdings.peek.configure')}
            </Button>
          ),
        },
      ],
    };
  }

  const facts: PeekFact[] = [
    {
      label: t('v3.holdings.peek.apy'),
      value: (
        <span className="flex items-center gap-2">
          <Numeric value={config.annualRatePct} format="percent" decimals={2} />
          <Button variant="ghost" size="sm" onClick={() => ctx.onConfigureApy(holding)}>
            {t('v3.holdings.peek.apyEdit')}
          </Button>
        </span>
      ),
    },
    {
      label: t('v3.holdings.peek.payout'),
      value: payoutScheduleLabel(
        t,
        config.payoutFrequency,
        config.payoutDayOfWeek,
        config.payoutDayOfMonth,
        config.payoutMonth
      ),
    },
  ];

  if (config.lastPayoutAt) {
    facts.push({
      label: t('v3.holdings.peek.lastPayout'),
      value: formatRelative(t, config.lastPayoutAt),
    });
  }

  return { title: t('v3.holdings.peek.interest'), facts };
}

export function holdingPeekSpec(holding: HoldingWithDetails, ctx: HoldingPeekContext): PeekSpec {
  const { t } = ctx;
  const gainLoss = holdingGainLoss(holding, ctx.currency);
  // Its units are bookkeeping that keeps money moved apart from growth; the
  // owner reads a figure in money off a statement and never a unit count.
  const handValued = hasCustomPrice(holding);
  // A property or vehicle is valued in its own currency through its own
  // history (SC-1643), so the money actions of a hand-valued fund do not apply.
  const valuedAsset = isValuedAssetType(holding.token.typeCode);
  const priceBusy = ctx.refreshingPriceId === holding.id;
  const balanceBusy = ctx.refreshingBalanceId === holding.id;

  const record: PeekFact[] = [
    {
      label: t('v3.holdings.peek.status'),
      // A readout, not a control — see `HoldingStatusAction`, which is the
      // control and lives in the action row above. `outline` rather than the
      // filled `default`: a solid primary-purple pill in a column of plain
      // facts is the button this used to pretend to be.
      value: (
        <Badge variant={holding.isActive ? 'outline' : 'secondary'}>
          {holding.isActive ? t('v3.holdings.peek.active') : t('v3.holdings.peek.inactive')}
        </Badge>
      ),
    },
    { label: t('v3.holdings.peek.lastUpdated'), value: formatRelative(t, holding.lastUpdated) },
    {
      label: t('v3.holdings.peek.source'),
      value: holding.source ? describeSource(holding.source) : '—',
    },
    { label: t('v3.holdings.peek.added'), value: formatDate(holding.createdAt) },
  ];

  if (holding.unlistedIsin) {
    record.push({
      label: t('v3.holdings.peek.price'),
      value: t('v3.holdings.peek.unlistedIsinNote'),
    });
  } else if (holding.unpriceable) {
    // The peek is where someone lands after seeing a dash in the list and
    // wanting to know why. The list badge is the flag; this is the sentence
    // (SC-154). Placed above `History` because it explains the value the
    // reader came here about, not a caveat on a chart.
    record.push({
      label: t('v3.holdings.peek.price'),
      value: t('v3.holdings.peek.unpriceableNote'),
    });
  }

  if (holding.priceStale === true) {
    // The peek already prints how old the price is, one fact up. That is a
    // DATE and this is a JUDGEMENT about it — a reader cannot tell "eleven
    // days ago" from "eleven days ago and that is beyond what we treat as
    // current for this kind of price" without knowing the window, and nothing
    // on the screen tells them. Same reasoning as the unpriceable note above:
    // the list carries the flag, the peek carries the sentence (SC-154).
    //
    // It says the value still counts, because it does and because that is the
    // question a reader arrives with. Flagging a stale price rather than
    // dropping the holding is deliberate — dropping it opens a hole in the
    // chart on a pure data-gap day — so the sentence states the trade instead
    // of leaving "is this in my total?" to be guessed (SC-956).
    record.push({
      label: t('v3.holdings.peek.priceAge'),
      value: t('v3.holdings.peek.staleNote'),
    });
  }

  if (holding.dataIntegrity?.incompleteHistory) {
    // v2 hangs this on a `title` attribute on the table row, which a phone has
    // no way to show at all. It qualifies every historical figure for this
    // holding, so it belongs where those figures are read.
    //
    // TWO READINGS OF THE SAME SHORTFALL, and until SC-900 they wore one label
    // and one sentence. "We cannot account for this" is worth investigating;
    // "this predates the earliest statement obtainable" was settled the moment
    // somebody chose a date range in their broker's report editor, and a
    // reader who cannot tell them apart re-opens the second one every time
    // they meet it — which is what happened, four times, to one account.
    //
    // `historyStartsAt` is the discriminator, and this is the one place the
    // server's note LOSES: it is English prose, and the label has to change
    // too, so a translated sentence with the date interpolated is strictly
    // better than a note the reader may not be able to read. Where no window
    // has been stated the precedence is unchanged — the server knows which
    // holding this is and the fallback is ours.
    const historyStartsAt = holding.dataIntegrity.historyStartsAt;
    record.push(
      historyStartsAt
        ? {
            label: t('v3.holdings.peek.openingPosition'),
            value: t('v3.holdings.peek.predatesEarliestStatement', {
              date: formatDate(historyStartsAt),
            }),
          }
        : {
            label: t('v3.holdings.peek.history'),
            value: holding.dataIntegrity.note ?? t('v3.holdings.peek.incompleteHistory'),
          }
    );
  }

  if (holding.unexplainedResidual) {
    // The other reconciliation residue, and the only surface it has (SC-951).
    //
    // Stated, not flagged. It carries no badge in the list, no data-quality
    // count and no Refine filter, because the product cannot tell a benign
    // interest accrual on a cash account from a missed deposit and a
    // "worth looking into" caption would therefore be permanently wrong for
    // the case that actually fires (mgrin, 2026-09-03). What that accepts is
    // that a missed deposit reads as unremarkable here.
    //
    // The AMOUNT is the fact — the server's note is English prose and, on the
    // branch this comes from, is a sentence about not backdating that answers
    // a question nobody asked. So the figure is interpolated into a translated
    // sentence rather than the note being printed, the same choice the
    // `predatesEarliestStatement` fact above makes and for the same reason.
    record.push({
      label: t('v3.holdings.peek.unaccountedBalance'),
      value: t('v3.holdings.peek.unaccountedBalanceNote', {
        amount: resolveNumeric(holding.unexplainedResidual, {
          format: 'plain',
          decimals: amountDecimals(holding.unexplainedResidual),
        }).text,
        symbol: holding.token.symbol,
      }),
    });
  }

  const sections: PeekSection[] = [];

  if (gainLoss) {
    sections.push({
      title: t('v3.holdings.peek.performance'),
      facts: [
        {
          label: handValued ? t('v3.holdings.peek.moneyPutIn') : t('v3.holdings.peek.costBasis'),
          value: <Numeric value={holding.costBasis} currency={ctx.currency} />,
        },
        {
          label: t('v3.holdings.peek.gainLoss'),
          value: (
            <Numeric
              value={gainLoss.percent}
              format="percent"
              decimals={1}
              delta
              indicator="sign"
            />
          ),
        },
      ],
    });
  }

  sections.push({ title: t('v3.holdings.peek.record'), facts: record });

  // Always shown, including when the answer is "none" (SC-70). "Which groups
  // is this in?" is a question a reader asks *of the holding*, and a section
  // that vanishes when the answer is nothing cannot be told apart from a
  // section that failed to load. Each badge routes to that group's page, which
  // is where membership is edited — the other direction of the same question,
  // and the reason the badges stopped being inert text.
  sections.push({
    title: t('v3.holdings.peek.groups'),
    facts: [
      {
        label: t('v3.holdings.peek.in'),
        value:
          holding.groups.length > 0 ? (
            <span className="flex flex-wrap justify-end gap-1.5">
              {holding.groups.map((group) => (
                <Link key={group.id} to={groupDetailPath(group.id)}>
                  <Badge
                    variant="outline"
                    className="transition-colors duration-fast hover:bg-surface-hover"
                    style={
                      group.color ? { borderColor: group.color, color: group.color } : undefined
                    }
                  >
                    {group.name}
                  </Badge>
                </Link>
              ))}
            </span>
          ) : (
            <span className="text-muted-foreground">{t('v3.holdings.peek.noGroups')}</span>
          ),
      },
    ],
  });

  if (supportsApy(holding)) sections.push(apySection(holding, ctx));

  return {
    title: holding.token.symbol,
    subtitle: `${tokenDisplayName(t, holding.token)} · ${holding.institution.name}`,
    // `InstitutionMark` rather than a bare favicon: with no favicon the bare
    // image rendered nothing inside a slot the header still reserved, which
    // indented the title past every other peek's (SC-1433).
    leading: (
      <InstitutionMark
        name={holding.institution.name}
        institution={holding.institution}
        size="size-6"
      />
    ),
    value: <Numeric value={holding.value} currency={ctx.currency} />,
    delta: gainLoss ? (
      <span className="flex flex-wrap items-center gap-2">
        <DeltaPill value={gainLoss.absolute} currency={ctx.currency} />
        {/* Muted rather than toned: the pill beside it already carries the
            direction in colour, and two coloured figures make the reader
            check whether they agree. It keeps its sign because muted ink
            cannot say which way it went. */}
        <Numeric
          value={gainLoss.percent}
          format="percent"
          decimals={1}
          delta
          indicator="sign"
          className="text-caption text-muted-foreground"
        />
        <span className="text-caption text-muted-foreground">
          {t('v3.holdings.peek.sinceBought')}
        </span>
      </span>
    ) : undefined,
    trend: (
      <HoldingTrend holdingId={holding.id} value={holding.value} symbol={holding.token.symbol} />
    ),
    // No `size="sm"` on any of these — for density, not for safety. SC-63
    // dropped it here on the grounds that `sm`'s `min-h-[36px]` beat the
    // `pointer: coarse` floor; SC-73 measured that and it is false. The floor
    // out-specifies the utility (0,3,1 against 0,1,0) and every `sm` control
    // inside `[data-ui='v3']` computes 44px on touch — the 36px SC-63 saw was
    // a desktop-pointer reading at a phone *width*, which is the size `sm` is
    // supposed to be. The reason to stay at the default size is that this row
    // wraps to two lines beside `ConfirmAction`'s open block, which has no
    // `sm`, and one row of two heights reads as a mistake. See
    // `tests/v3/token-hygiene.test.ts` for the guard that pins the floor.
    actions: (
      <>
        {valuedAsset ? null : handValued ? (
          <>
            <Button onClick={() => ctx.onUpdateValue(holding)}>
              <PencilLine className="me-2 size-4" aria-hidden="true" />
              {t('v3.holdings.handValued.updateValue.action')}
            </Button>
            <Button variant="outline" onClick={() => ctx.onMoveMoney(holding)}>
              <Banknote className="me-2 size-4" aria-hidden="true" />
              {t('v3.holdings.handValued.money.action')}
            </Button>
          </>
        ) : (
          <>
            <EditAction onClick={() => ctx.onEdit(holding)} />
            <Button onClick={() => ctx.onRecordMovement(holding)}>
              <ArrowLeftRight className="me-2 size-4" aria-hidden="true" />
              {t('v3.holdings.movement.peekAction')}
            </Button>
          </>
        )}
        {/* The base currency is 1 against itself, so there is nothing to refresh (SC-1447). */}
        {isBaseCurrencyHolding(holding, ctx.currency) ? null : (
          <Button
            variant="outline"
            onClick={() => ctx.onRefreshPrice(holding)}
            disabled={priceBusy}
          >
            {/* Disabled plus a changed label rather than a spinning icon: the
                motion policy (V3-16) has not landed, and an unguarded
                `animate-spin` is exactly the thing §2.4 says every animation
                must be kept out of until it is. */}
            <RefreshCw className="me-2 size-4" aria-hidden="true" />
            {priceBusy ? t('v3.holdings.peek.refreshing') : t('v3.holdings.peek.refreshPrice')}
          </Button>
        )}
        {holding.refreshable ? (
          <Button
            variant="outline"
            onClick={() => ctx.onRefreshBalance(holding)}
            disabled={balanceBusy}
          >
            <Wallet className="me-2 size-4" aria-hidden="true" />
            {balanceBusy ? t('v3.holdings.peek.syncing') : t('v3.holdings.peek.syncBalance')}
          </Button>
        ) : null}
        <HoldingStatusAction
          holding={holding}
          currency={ctx.currency}
          onToggle={ctx.onToggleActive}
          isPending={ctx.isTogglingActive}
        />
        {holding.apyConfig ? <RemoveApyAction holdingId={holding.id} /> : null}
        <HoldingDeleteAction
          holding={holding}
          currency={ctx.currency}
          onDelete={ctx.onDelete}
          isPending={ctx.isDeleting}
        />
      </>
    ),
    primary: [
      ...(handValued
        ? []
        : [
            {
              label: t('v3.holdings.peek.amount'),
              value: (
                <HoldingAmountFact
                  amount={holding.amount}
                  symbol={holding.token.symbol}
                  lookalikeOf={holding.token.lookalikeOf}
                  owes={holdingOwes(holding)}
                />
              ),
            },
            {
              label: t('v3.holdings.peek.price'),
              value: (
                <PriceFact
                  holding={holding}
                  currency={ctx.currency}
                  onEditPrice={ctx.onEditPrice}
                  t={t}
                />
              ),
            },
          ]),
      { label: t('v3.holdings.peek.account'), value: holding.account.name },
      // Only where there is something to tell apart: a row that carries a name
      // already, or one sharing its (account, token) with a sibling. On every
      // other holding a "Pot" row would be a field that says nothing, which is
      // the same test `ManualEntryPage` and `ReviewHoldingsCard` apply through
      // `contestedTokens` (SC-330).
      //
      // Set through the peek's Edit (`EditHoldingSheet`), because until SC-564
      // nothing could set one after creation — which is precisely why the rows
      // this was built for never had a name to render.
      ...(holding.label || ctx.contestedHoldingIds?.has(holding.id)
        ? [
            {
              label: t('v3.holdings.peek.pot'),
              value: holding.label ? (
                <span className="truncate">{holding.label}</span>
              ) : (
                // The prompt is the value: "Pot: —" says nothing, and this
                // says what the peek's Edit would set.
                <span className="truncate text-muted-foreground">
                  {t('v3.holdings.labelFact.unnamed')}
                </span>
              ),
            },
          ]
        : []),
      {
        label: t('v3.holdings.peek.type'),
        value: tokenTypeLabel(t, holding.token.typeCode, holding.token.type),
      },
    ],
    // The `content` slot rather than a section, because a ledger of disposals
    // each with its own lots under it is not a run of label/value pairs — the
    // same reason the transfer-review chooser is here (SC-150). Both render
    // themselves away when there is nothing to list.
    content: valuedAsset ? (
      <ValuedAssetDetails holdingId={holding.id} />
    ) : handValued ? undefined : (
      <>
        <HoldingActivity
          holdingId={holding.id}
          symbol={holding.token.symbol}
          tokenTypeCode={holding.token.typeCode}
        />
        <RealizedLedger
          holdingId={holding.id}
          currency={ctx.currency}
          symbol={holding.token.symbol}
          tokenTypeCode={holding.token.typeCode}
        />
      </>
    ),
    sections,
    // Rare (scam airdrops), so the body's last row rather than a header action:
    // the phone header is the drawer's fixed top and already fills the rest
    // height (SC-1160, SC-1419).
    endAction: canMarkScam(holding)
      ? {
          title: t('v3.holdings.scam.rowTitle'),
          hint: t('v3.holdings.scam.rowHint'),
          action: (
            <HoldingScamAction
              holding={holding}
              currency={ctx.currency}
              onMarkScam={ctx.onMarkScam}
              isPending={ctx.isMarkingScam}
            />
          ),
        }
      : undefined,
  };
}

/** The row's third zone: P/L when there is a cost basis to measure against,
 *  and nothing when there is not. Exported because the list and the desktop
 *  table's last column are the same claim and must not drift. */
export function holdingRowDelta(holding: HoldingWithDetails, currency: string) {
  const gainLoss = holdingGainLoss(holding, currency);
  if (!gainLoss) return undefined;
  return <Numeric value={gainLoss.percent} format="percent" decimals={1} delta indicator="sign" />;
}

/**
 * The unit count for a SCANNING surface — the phone row and the desktop
 * table's amount column.
 *
 * A balance too small for the column says `< 0.00000001` rather than spelling
 * itself out (SC-567). Three things were on the table and only this one holds:
 *
 *   `0`                  the bug. Not a rounding of a small position but a
 *                        different claim — that it is empty.
 *   `0.000000000000000001`  true, and eighteen decimals in the value zone
 *                        squeezes the identity zone until the account name
 *                        clips: 182px against 103px at 393px wide.
 *   `< 0.00000001`       bounded, and cannot be read as empty.
 *
 * Not a truncation and not an ellipsis: a truncated number is ambiguous about
 * which digits went, and an ellipsis on digits reads as broken rather than as
 * brief. The threshold says exactly what it knows.
 *
 * The peek and the export do NOT use this. They are inspection surfaces and
 * carry the exact figure — which is the whole reason `quantityDecimals`
 * extends past the cap.
 */
export function holdingAmount(holding: HoldingWithDetails, t: TFunction, className?: string) {
  if (isDustQuantity(holding.amount)) {
    return (
      <span className={className}>
        {t('v3.holdings.amountBelow', {
          amount: resolveNumeric(SMALLEST_SHOWN_QUANTITY, { format: 'plain', decimals: 8 }).text,
        })}
      </span>
    );
  }
  return (
    <Numeric
      value={holding.amount}
      format="plain"
      decimals={amountDecimals(holding.amount)}
      className={className}
    />
  );
}
