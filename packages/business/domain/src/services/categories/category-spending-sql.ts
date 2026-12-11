import { type SQL, sql } from 'drizzle-orm';
import { customTokenVisibleTo } from '../../lib/custom-token-visibility';

// Spending is independent of rule applicability; metadata-only settlement fees are not consumption.
const SPENDING_CANDIDATE = sql`((h.kind = 'withdraw' and h.ledger_kind = 'outflow')
  or (h.kind = 'fee' and h.ledger_kind = 'fee'))
  and h.transfer_group_id is null and h.swap_group_id is null
  and h.settles_transaction_id is null and h.fee_of is null
  and not (jsonb_typeof(h.source_metadata) = 'object' and h.source_metadata ? 'settles')
  and (h.transfer_review is null or h.transfer_review in ('left_control', 'fee'))`;
const NUMERIC_TEXT = '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$';

export function spendingEligibleCtes({
  userId,
  from,
  to,
  effectiveTo,
  effectiveToInclusive,
  accountId,
}: {
  userId: string;
  from: Date;
  to: Date;
  effectiveTo: Date;
  effectiveToInclusive: boolean;
  accountId?: string;
}): SQL {
  return sql`owned_accounts as (
          select a.id, a.name, a.is_active, i.name institution_name
          from accounts a join account_types at on at.id = a.type_id
          join institutions i on i.id = a.institution_id
          where a.user_id = ${userId} and not a.is_hidden
            and at.class = 'asset' and at.code not in ('investment', 'crypto')
        ), scoped as (
          select h.*, a.name account_name, a.institution_name, not a.is_active account_inactive,
            not holding.is_active holding_inactive, token.symbol, token.name token_name,
            c.id assigned_id, c.parent_id, coalesce(p.id,c.id) root_id,
            case when c.parent_id is not null then p.name else c.name end root_name,
            case when c.parent_id is not null then p.color else c.color end root_color,
            case when c.parent_id is not null then p.name || ' › ' || c.name else c.name end category_path,
            coalesce(c.color,p.color) category_color,
            (h.category_id is not null and (c.id is null or (c.parent_id is not null and (p.id is null or p.parent_id is not null)))) category_invalid,
            (${SPENDING_CANDIDATE}) candidate
          from holding_transactions h
          join holdings holding on holding.id = h.holding_id and holding.user_id = ${userId} and holding.user_id = h.user_id and holding.token_id = h.token_id
          join owned_accounts a on a.id = holding.account_id
          join tokens token on token.id = h.token_id
          join token_types tt on tt.id = token.type_id and tt.code = 'fiat'
          left join transaction_categories c on c.id = h.category_id and c.user_id = ${userId}
          left join transaction_categories p on p.id = c.parent_id and p.user_id = ${userId}
          where h.user_id = ${userId} and ${customTokenVisibleTo(userId, 'token')}
            and (not holding.is_hidden or holding.hidden_by = 'auto')
            and h.occurred_at >= ${from.toISOString()}::timestamptz
            and h.occurred_at < ${to.toISOString()}::timestamptz
            and h.occurred_at ${effectiveToInclusive ? sql`<=` : sql`<`} ${effectiveTo.toISOString()}::timestamptz
            ${accountId ? sql`and a.id = ${accountId}::uuid` : sql``}
        ), amounts as (
          select *, case when candidate and quantity ~ ${NUMERIC_TEXT} then quantity::numeric else null end signed_amount
          from scoped
        ), eligible as (
          select *, -signed_amount amount from amounts where candidate and signed_amount < 0
        )`;
}
