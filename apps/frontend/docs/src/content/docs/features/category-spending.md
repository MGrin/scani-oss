---
title: Spending by category
description: Inspect monthly recorded spending by category and native currency.
---

Open **Money → Spending by category**. Choose a month and an account, or keep all
included accounts. Months use UTC, from the first day inclusive to the next
month exclusive. The picker supports January 1900 through the current UTC month.
Future-dated transactions do not count yet.

## Read a total

Each currency has a separate total. Scani does not convert currencies or sum them
together. Tokens with the same symbol show their names and IDs separately.

A parent category includes its direct assignments and its subcategories once.
Uncategorized includes recorded spending without a category. Current category
assignments apply, including later renames or moves.

Select a currency total or category to inspect its transactions. The report shows
50 transactions per page. **Previous** and **Next** replace the page. They do not
combine snapshots from different requests. The report is live; an import,
deletion or category change can alter a later response.

Expand **Exact record** for the signed source amount, UTC timestamp and category
path. **Calculation details** exposes exact totals. Scani calculates totals from
unrounded amounts on the server; displayed currency rounding does not change them.

## Understand the limits

This is gross recorded spending. Refunds and other incoming money are not
subtracted. A missing record does not mean no spending occurred. An unpaired
withdrawal may still be an unmatched transfer. The report does not establish
complete spending or affordability.

Only classified negative fiat withdrawals and standalone bank charges count.
Investment, cryptocurrency and debt accounts are excluded, including their
interest and fees. Linked fees, settlement legs, split transfers, income,
trades and unclassified movements are excluded. Calculation details names the
excluded split and unclassified row counts.

Inactive accounts and holdings retain their recorded history and carry inactive
labels. Owner-hidden accounts and holdings remain excluded. Automatically hidden
holdings retain history. Physically deleted data stays absent. Hiding data can
change past totals; deactivation does not.

The report covers your own accounts only. Household membership does not grant
access to another owner’s spending or category names. It does not forecast spending or convert currencies.

## Compare two months

Select **Compare months** in a monthly overview. The primary month keeps the
current month and account selection. The comparison defaults to the preceding
month; January 1900 disables comparison. Choose an earlier comparison month.
Both periods use the same optional account and the same recorded-spending rules.
Comparison is unavailable in demo mode.

Completed months use their full UTC calendar windows. For the current month,
the primary period runs from its start through one captured server instant,
including that instant. The earlier month uses the same elapsed duration,
capped at its calendar end. Calendar ends are excluded. Both starts are included,
even when the captured instant equals the primary month's start.

For example, at March 31, 12:00 UTC, March includes March 30 spending whether
you compare February or January. February ends at March 1, 00:00 UTC, excluded;
January reaches January 31, 12:00 UTC, included. February's shorter window never
clips March's recorded spending. Leap-year February contains 29 days.

The comparison shows both actual UTC windows, their durations and any cap or
duration difference. Each native currency stays separate. A change is primary
minus comparison, calculated exactly on the server. Positive changes show `+`,
negative changes show `−`, and zero is unsigned. These signs do not label a
change as good or bad. Totals are not normalized, converted or rounded.

Both periods and current category identities come from one database snapshot.
A missing recorded bucket contributes zero; a failed read fails the whole pair.
Missing records still do not prove no actual spending occurred. Comparison has
no budget editor, transaction drilldown or export. **Monthly overview** preserves
the primary month and account and loads a fresh report before overview export
can become available. Leaving the overview cancels pending export preparation.

## Monthly limits

With **All accounts** selected, set an explicit root-category limit for the selected
UTC month and fiat currency. Limits span every eligible account you own, including
business-entity accounts. Each currency UUID stays independent. There is no FX total.

Enter a plain nonnegative decimal with up to 15 integer and 18 fractional digits.
Zero is a saved limit; removing a limit makes it absent. Exact values and signed
remainders remain visible. Refunds never replenish a limit. A configured category
without spending still appears, without a misleading drilldown link.

The saved base belongs to the selected month, including past months. Carry may also
change in later months. Actuals remain live:
late imports, hiding data or changing categories can change earlier comparisons.
Account filters and drilldowns hide comparisons because their scope is narrower.

**Copy previous month** explicitly copies only limits from the immediately previous
UTC month. The entire destination must be empty, including zero limits. The result
names both months and the copied count. After an error or lost response, refresh the
destination before trying again. Copies contain saved bases only, with incoming
carry off on every copied row. Scani never creates a monthly limit automatically.

### Incoming carry

Use **Include previous month's unused amount** to enable incoming carry on the
selected monthly limit. The setting belongs to that receiving month. Limits start
off unless you explicitly enable them; copied limits always start off. Base-only
edits preserve the existing setting. Removal deletes the base and its setting.

The overview shows **Base**, **Incoming carry**, **Available**, recorded spending
and signed remaining. Carry belongs to the receiving month and stays within one
owner, root category and native currency UUID. It is the previous month's unused
available amount, floored at zero. An absent previous limit breaks the chain;
a disabled previous row can still contribute its own unused base. Zero remains
an existing limit. January 1900 has no supported predecessor. Off means incoming
carry is zero and availability equals the saved base. An absent month has no
budget and creates no row.

Carry recalculates from live recorded gross spending. Refunds never replenish it.
Turning a setting off removes incoming carry for that month and can reduce
availability in later months. The saved base remains unchanged. The chain's start
month and month count explain which existing limits contributed.

The all-accounts overview reads bases, identities, visibility and spending from
one read-only snapshot. A report that exceeds the owner-wide predecessor-work
budget shows validated bases with a warning. You can edit those bases or
explicitly disable an existing setting. Derived budget amounts and export remain
unavailable. A timeout or invalid report requires a fresh read before editing;
it never becomes an editable partial result. No chain is silently truncated.

Deleting a category with limits requires an unchecked cleanup option and a current
deletion preview. The sheet lists every affected month. A changed limit refuses stale
confirmation. Saved rules, including disabled rules, still prevent deletion.
Replacement-category limits remain unchanged. Reparenting a root with limits refuses;
renaming and recoloring remain available.


## Export the monthly overview

Select **All accounts**, then **Export overview**. CSV and Excel contain one selected
UTC month. Account-filtered views and transaction drilldowns do not offer this export.
An empty month disables export; configured limits without spending still produce rows.

The file identifies each root category and currency by UUID. Uncategorized spending
has its own row. Duplicate names or currency symbols remain separate. Recorded gross
spending, saved bases, incoming carry, availability and signed remaining amounts
come from the same server snapshot. The file also records each setting and its
chain-start month and month count.
Zero limits remain zero; unset limits remain blank. There are no currency totals or
client-side calculations. The filename uses the snapshot generation date.

Choose comma or semicolon for CSV. Exact decimals use a full stop in either format.
Excel stores amounts as decimal text when a numeric cell would lose digits. **SUM**
may ignore those text cells. More than 30 fractional digits requires CSV. **Hide
amounts** removes every financial column, including carry, availability, zero and negative values, while
retaining category and currency identities and transaction counts.

The file includes UTC bounds, generation time and exclusion counts. It uses current
categories and eligible accounts; historical actuals can change. Changing owner,
route or language, closing the sheet, or saving a base or setting cancels pending
preparation. Saving requires a fresh complete report before another export. Cancel cannot
retract a file already handed to the browser or a native share target.
