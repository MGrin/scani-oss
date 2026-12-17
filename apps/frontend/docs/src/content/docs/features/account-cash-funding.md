---
title: Recorded cash funding
description: Read monthly recorded cash funding for one asset account and fiat currency.
---

Open an asset account’s details from **Accounts**. Choose a fiat currency and a UTC month to read its recorded cash funding. The table starts at the current UTC month, without a currency selected. It makes no funding request until you choose a currency.

## What the table counts

The table reads one owned, visible asset account and one fiat currency. Currency selection uses the currency’s identity, even when two currencies share a symbol. Amounts retain their recorded precision. The table does not convert currencies or infer cash from a balance change.

Only active ledger holdings included in your totals count. Automatically hidden holdings remain included. Holdings you hid yourself, inactive holdings and tokens excluded by your scam verdict do not contribute amounts. Your explicit not-scam verdict overrides the token’s default scam classification.

An explicitly linked record can explain a movement even when that record is hidden or outside the month. It does not contribute another amount to the table. The table does not expose the linked record’s identity or hidden details.

## Funding, transfers and costs

Incoming and outgoing recorded funding describe cash crossing the selected account’s scope. Net funding is incoming minus outgoing. Transfers between your accounts appear in their direction and in the corresponding owned-account transfer subset. Those subsets are already included; do not add them again.

A proven trade, settlement, currency exchange or transfer within the same account contributes no funding. Income, income withholding, returns, opening balances, corrections and synthetic transfer-review arrivals are excluded. Unexplained balance changes and balance copies do not establish recorded funding.

Recorded costs appear separately from funding outflow. A validated split of 990 in movement and 10 in cost contributes 990 outgoing and 10 costs. Explicitly linked duplicate cost representations count once. Costs recorded only on an excluded row do not enter the table. A cost in another currency is disclosed through coverage, without conversion.

## Complete and incomplete reports

**Recorded funding — complete** means every counted movement has a supported classification. A verified empty scope shows complete zero.

**Classified recorded funding — incomplete** means some movements remain unresolved. The displayed amounts contain only classified movements. They are neither complete totals nor a lower bound: resolving an unknown movement can change either direction and the net amount.

Missing, contradictory, imputed or unsupported movement facts can make a report incomplete. Unsafe links, invalid scope, excessive work or a failed read make the report unavailable instead of showing a clean zero. Retry requests a fresh read. The table never changes the ledger.

## Time and privacy

Months run from January 1900 through the current UTC month. Completed months use their exclusive next-month boundary. The current month includes records through one captured read time and excludes later records. The table shows its snapshot time. A later import, classification, holding move or visibility change can revise an earlier month.

Changing the account, currency, month or signed-in session retires the previous request. Portfolio updates conceal the old result until the table reads a fresh snapshot. Realtime changes follow the application’s existing event delivery delay.

Use the amount visibility control to remove amounts from the table’s visible and accessible content. The saved preference applies on this device. This table does not add export, forecasting, pricing or Sankey controls.
