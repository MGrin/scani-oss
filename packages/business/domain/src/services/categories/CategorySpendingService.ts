import { type DatabaseTransaction, getDb } from '@scani/db';
import {
  type CategorySpendingComparison,
  type CategorySpendingComparisonInput,
  type CategorySpendingInput,
  type CategorySpendingReport,
  type CategorySpendingWindow,
  categorySpendingInputSchema,
  parseCategorySpendingComparisonInput,
} from '@scani/shared';
import { sql } from 'drizzle-orm';
import { Service } from 'typedi';
import { customTokenVisibleTo } from '../../lib/custom-token-visibility';
import { ledgerOrderBy } from '../../lib/ledger-order';

export class CategorySpendingNotFoundError extends Error {
  constructor() {
    super('Spending selection not found.');
  }
}
export class CategorySpendingDataError extends Error {
  constructor() {
    super('Spending data needs attention. Check your recorded transactions.');
  }
}

// Spending is independent of rule applicability; metadata-only settlement fees are not consumption.
const SPENDING_CANDIDATE = sql`((h.kind = 'withdraw' and h.ledger_kind = 'outflow')
  or (h.kind = 'fee' and h.ledger_kind = 'fee'))
  and h.transfer_group_id is null and h.swap_group_id is null
  and h.settles_transaction_id is null and h.fee_of is null
  and not (jsonb_typeof(h.source_metadata) = 'object' and h.source_metadata ? 'settles')
  and (h.transfer_review is null or h.transfer_review in ('left_control', 'fee'))`;
const NUMERIC_TEXT = '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$';

type WindowReport = Omit<CategorySpendingReport, 'currencies'> & {
  currencies: (Omit<CategorySpendingReport['currencies'][number], 'categories'> & {
    categories: (CategorySpendingReport['currencies'][number]['categories'][number] & {
      unreviewedCount: number;
    })[];
  })[];
};

@Service()
export class CategorySpendingService {
  async readComparison(
    userId: string,
    rawInput: CategorySpendingComparisonInput
  ): Promise<CategorySpendingComparison> {
    return getDb().transaction(
      async (transaction) => {
        const at = new Date();
        const input = parseCategorySpendingComparisonInput(rawInput, at);
        const current = input.month === at.toISOString().slice(0, 7);
        const primaryWindow = this.window(input.month, current ? at.getTime() : undefined);
        const compareStart = new Date(`${input.compareMonth}-01T00:00:00.000Z`).getTime();
        const comparisonWindow = this.window(
          input.compareMonth,
          current ? compareStart + primaryWindow.durationMs : undefined
        );
        const primary = await this.readWindow(
          userId,
          { month: input.month, accountId: input.accountId },
          transaction,
          at,
          primaryWindow
        );
        const comparison = await this.readWindow(
          userId,
          { month: input.compareMonth, accountId: input.accountId },
          transaction,
          at,
          comparisonWindow
        );
        const currencies = await this.projectComparison(transaction, primary, comparison);
        return {
          ...input,
          accountId: input.accountId ?? null,
          generatedAt: at.toISOString(),
          windowMode: current ? 'month-to-date' : 'full-months',
          comparisonCapped:
            current && comparisonWindow.effectiveTo === comparisonWindow.monthEndExclusive,
          unequalDurations: primaryWindow.durationMs !== comparisonWindow.durationMs,
          primaryWindow,
          comparisonWindow,
          accounts: primary.accounts,
          currencies,
          primaryExclusions: {
            splitCount: primary.excludedSplitCount,
            unclassifiedCount: primary.excludedUnclassifiedCount,
          },
          comparisonExclusions: {
            splitCount: comparison.excludedSplitCount,
            unclassifiedCount: comparison.excludedUnclassifiedCount,
          },
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  }

  private window(month: string, cutoff?: number): CategorySpendingWindow {
    const from = new Date(`${month}-01T00:00:00.000Z`);
    const end = new Date(from);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const effective = Math.min(cutoff ?? end.getTime(), end.getTime());
    return {
      fromInclusive: from.toISOString(),
      monthEndExclusive: end.toISOString(),
      effectiveTo: new Date(effective).toISOString(),
      effectiveToInclusive: effective < end.getTime(),
      durationMs: effective - from.getTime(),
    };
  }

  private pairFields(primary: string, comparison: string) {
    const p = sql.identifier(primary);
    const c = sql.identifier(comparison);
    return sql`'primaryTotal',coalesce(${p}.total,'0'),'comparisonTotal',coalesce(${c}.total,'0'),
      'delta',trim_scale(coalesce(${p}.total,'0')::numeric-coalesce(${c}.total,'0')::numeric)::text,
      'primaryCount',coalesce(${p}.count,0),'comparisonCount',coalesce(${c}.count,0),
      'primaryUnreviewedCount',coalesce(${p}."unreviewedCount",0),'comparisonUnreviewedCount',coalesce(${c}."unreviewedCount",0)`;
  }

  private async projectComparison(
    transaction: DatabaseTransaction,
    primary: WindowReport,
    comparison: WindowReport
  ): Promise<CategorySpendingComparison['currencies']> {
    const shape = sql`("tokenId" uuid,symbol text,name text,total text,count int,"unreviewedCount" int,categories jsonb)`;
    const categoryShape = sql`("categoryId" uuid,name text,color text,total text,count int,"unreviewedCount" int)`;
    const result = await transaction.execute(sql`
      with p as (select * from jsonb_to_recordset(${JSON.stringify(primary.currencies)}::jsonb) as r${shape}),
      c as (select * from jsonb_to_recordset(${JSON.stringify(comparison.currencies)}::jsonb) as r${shape}),
      pr as (select p."tokenId", r.* from p cross join lateral jsonb_to_recordset(p.categories) as r${categoryShape}),
      cr as (select c."tokenId", r.* from c cross join lateral jsonb_to_recordset(c.categories) as r${categoryShape}),
      root_keys as (select "tokenId","categoryId" from pr union select "tokenId","categoryId" from cr),
      roots as (
        select k."tokenId" token_id,k."categoryId" category_id,
          jsonb_build_object('categoryId',k."categoryId",
            'name',coalesce(pr.name,cr.name),'color',coalesce(pr.color,cr.color),${this.pairFields('pr', 'cr')}) value
        from root_keys k
        left join pr on pr."tokenId"=k."tokenId" and pr."categoryId" is not distinct from k."categoryId"
        left join cr on cr."tokenId"=k."tokenId" and cr."categoryId" is not distinct from k."categoryId"
      )
      select coalesce(jsonb_agg(jsonb_build_object(
        'tokenId',coalesce(p."tokenId",c."tokenId"),'symbol',coalesce(p.symbol,c.symbol),'name',coalesce(p.name,c.name),
        ${this.pairFields('p', 'c')},'categories',coalesce((select jsonb_agg(value order by category_id is null,category_id)
          from roots where token_id=coalesce(p."tokenId",c."tokenId")),'[]'::jsonb))
        order by coalesce(p.symbol,c.symbol) collate "C",coalesce(p."tokenId",c."tokenId")),'[]'::jsonb) currencies
      from p full join c on p."tokenId"=c."tokenId"
    `);
    return (result[0] as unknown as { currencies: CategorySpendingComparison['currencies'] })
      .currencies;
  }

  async read(
    userId: string,
    rawInput: CategorySpendingInput,
    transaction?: DatabaseTransaction
  ): Promise<CategorySpendingReport> {
    const result = await this.readWindow(
      userId,
      categorySpendingInputSchema.parse(rawInput),
      transaction ?? getDb(),
      new Date()
    );
    return {
      ...result,
      currencies: result.currencies.map((currency) => ({
        ...currency,
        categories: currency.categories.map(
          ({ unreviewedCount: _internal, ...category }) => category
        ),
      })),
    };
  }

  private async readWindow(
    userId: string,
    input: CategorySpendingInput,
    transaction: DatabaseTransaction,
    now: Date,
    window?: CategorySpendingWindow
  ): Promise<WindowReport> {
    const includeBudgets = window === undefined;
    const from = new Date(`${input.month}-01T00:00:00.000Z`);
    const to = new Date(from);
    to.setUTCMonth(to.getUTCMonth() + 1);
    const effectiveTo = new Date(window?.effectiveTo ?? Math.min(now.getTime(), to.getTime()));
    const detail = input.detail;
    const category = detail?.category;
    const isRoot = category !== undefined && category !== 'all' && category !== 'uncategorized';
    const categoryFilter =
      category === 'uncategorized'
        ? sql`e.root_id is null`
        : isRoot
          ? sql`e.root_id = ${category}::uuid`
          : sql`true`;
    const budgetCtes = includeBudgets
      ? sql`budget_limits as (
          select b.*, c.name category_name, c.color category_color, token.symbol,
            token.name token_name, token.is_active token_active,
            (c.id is not null and c.parent_id is null and tt.code = 'fiat'
              and b.limit ~ '^[0-9]{1,15}([.][0-9]{1,18})?$') valid,
            case when b.limit ~ '^[0-9]{1,15}([.][0-9]{1,18})?$' then b.limit::numeric end limit_amount
          from monthly_category_budgets b
          left join transaction_categories c on c.id=b.category_id and c.user_id=b.user_id
          left join tokens token on token.id=b.token_id
          left join token_types tt on tt.id=token.type_id
          where b.user_id=${userId} and b.month=${`${input.month}-01`}::date
            and ${!input.accountId && !detail}
        ), budget_comparisons as (
          select l.*, coalesce(b.total,0) actual, l.limit_amount-coalesce(b.total,0) remaining,
            coalesce(b.count,0) count
          from budget_limits l left join buckets b on b.root_id=l.category_id and b.token_id=l.token_id
        ), `
      : sql``;
    const budgetSelection = includeBudgets
      ? sql`          exists(select 1 from budget_limits where valid is not true) invalid_budget,
          coalesce((select jsonb_agg(jsonb_build_object(
            'categoryId',category_id,'categoryName',category_name,'categoryColor',category_color,
            'tokenId',token_id,'symbol',symbol,'tokenName',token_name,'tokenActive',token_active,
            'limit',trim_scale(limit_amount)::text,'actual',trim_scale(actual)::text,
            'remaining',trim_scale(remaining)::text,'count',count)
            order by symbol collate "C",token_id,category_name collate "C",category_id) from budget_comparisons),'[]'::jsonb) budgets,
`
      : sql`false invalid_budget, null::jsonb budgets,`;
    try {
      const result = await transaction.execute(sql`
        with owned_accounts as (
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
            and h.occurred_at ${window?.effectiveToInclusive === false ? sql`<` : sql`<=`} ${window?.effectiveTo ?? now.toISOString()}::timestamptz
            ${input.accountId ? sql`and a.id = ${input.accountId}::uuid` : sql``}
        ), amounts as (
          select *, case when candidate and quantity ~ ${NUMERIC_TEXT} then quantity::numeric else null end signed_amount
          from scoped
        ), eligible as (
          select *, -signed_amount amount from amounts where candidate and signed_amount < 0
        ), buckets as (
          select token_id, symbol, token_name, root_id, root_name, root_color,
            sum(amount) total, count(*)::int count,
            count(*) filter(where kind = 'withdraw' and transfer_review is null)::int unreviewed
          from eligible group by token_id, symbol, token_name, root_id, root_name, root_color
        ), ${budgetCtes} currencies as (
          select token_id, symbol, token_name, sum(total) total, sum(count)::int count, sum(unreviewed)::int unreviewed,
            jsonb_agg(jsonb_build_object('categoryId',root_id,'name',root_name,'color',root_color,'total',trim_scale(total)::text,'count',count,'unreviewedCount',unreviewed)
              order by root_id is null, total desc, root_name collate "C", root_id) categories
          from buckets group by token_id, symbol, token_name
        ), detail_rows as (
          select e.*, row_number() over(order by ${sql.join(ledgerOrderBy('desc'), sql`, `)}) row_order
          from eligible e join holding_transactions on holding_transactions.id = e.id
          where ${Boolean(detail)} and e.token_id = ${detail?.tokenId ?? null}::uuid and ${categoryFilter}
        ), page as (
          select * from detail_rows order by row_order limit 51 offset ${detail?.offset ?? 0}
        )
        select
          (${input.accountId === undefined} or exists(select 1 from owned_accounts where id = ${input.accountId ?? null}::uuid)) account_valid,
          (${!isRoot} or exists(select 1 from transaction_categories where id = ${isRoot ? category : null}::uuid and user_id = ${userId} and parent_id is null)) category_valid,
          (${!detail} or exists(select 1 from currencies where token_id = ${detail?.tokenId ?? null}::uuid)) token_valid,
          (select name from transaction_categories where id = ${isRoot ? category : null}::uuid and user_id = ${userId} and parent_id is null) detail_category_name,
          exists(select 1 from amounts where candidate and signed_amount is null) invalid_amount,
          exists(select 1 from eligible where category_invalid) invalid_category,
          ${budgetSelection}
          coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',institution_name || ' · ' || name,'isActive',is_active) order by name collate "C",id) from owned_accounts),'[]'::jsonb) accounts,
          coalesce((select jsonb_agg(jsonb_build_object('tokenId',token_id,'symbol',symbol,'name',token_name,'total',trim_scale(total)::text,'count',count,'unreviewedCount',unreviewed,'categories',categories) order by symbol collate "C",token_id) from currencies),'[]'::jsonb) currencies,
          (select count(*)::int from scoped where transfer_review = 'split' and kind in ('withdraw','transfer_out')) excluded_split_count,
          (select count(*)::int from scoped where ledger_kind is null and kind in ('withdraw','fee')) excluded_unclassified_count,
          coalesce((select trim_scale(sum(amount))::text from detail_rows),'0') detail_total,
          (select count(*)::int from detail_rows) detail_count,
          coalesce((select jsonb_agg(jsonb_build_object(
            'id',id,'occurredAt',to_char(occurred_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'quantity',quantity,'description',description,'counterparty',counterparty,
            'accountName',institution_name || ' · ' || account_name,'accountInactive',account_inactive,'holdingInactive',holding_inactive,
            'tokenId',token_id,'symbol',symbol,'categoryPath',category_path,'categoryColor',category_color,'categorySetBy',category_set_by
          ) order by row_order) from (select * from page order by row_order limit 50) rows),'[]'::jsonb) rows,
          (select count(*) > 50 from page) more
      `);
      const row = result[0] as unknown as {
        account_valid: boolean;
        category_valid: boolean;
        token_valid: boolean;
        invalid_amount: boolean;
        invalid_category: boolean;
        invalid_budget: boolean;
        budgets: NonNullable<CategorySpendingReport['budgets']>;
        accounts: CategorySpendingReport['accounts'];
        currencies: WindowReport['currencies'];
        excluded_split_count: number;
        excluded_unclassified_count: number;
        detail_category_name: string | null;
        detail_total: string;
        detail_count: number;
        rows: NonNullable<CategorySpendingReport['detail']>['rows'];
        more: boolean;
      };
      if (!row.account_valid || !row.category_valid) throw new CategorySpendingNotFoundError();
      if (row.invalid_amount || row.invalid_category || row.invalid_budget)
        throw new CategorySpendingDataError();
      if (!row.token_valid) throw new CategorySpendingNotFoundError();
      return {
        month: input.month,
        from: from.toISOString(),
        to: to.toISOString(),
        effectiveTo: effectiveTo.toISOString(),
        generatedAt: now.toISOString(),
        accounts: row.accounts,
        currencies: row.currencies,
        budgets: !input.accountId && !detail ? row.budgets : null,
        excludedSplitCount: row.excluded_split_count,
        excludedUnclassifiedCount: row.excluded_unclassified_count,
        detail: detail
          ? {
              categoryName: row.detail_category_name,
              total: row.detail_total,
              count: row.detail_count,
              rows: row.rows,
              nextOffset: row.more ? detail.offset + 50 : null,
            }
          : null,
      };
    } catch (error) {
      const code =
        (error as { cause?: { code?: string }; code?: string }).cause?.code ??
        (error as { code?: string }).code;
      if (code === '22003' || code === '22P02') throw new CategorySpendingDataError();
      throw error;
    }
  }
}
