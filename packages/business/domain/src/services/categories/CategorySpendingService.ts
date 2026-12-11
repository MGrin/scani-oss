import { type DatabaseTransaction, getDb } from '@scani/db';
import {
  type CategorySpendingComparison,
  type CategorySpendingComparisonInput,
  type CategorySpendingInput,
  type CategorySpendingReport,
  type CategorySpendingWindow,
  categorySpendingWireInputSchema,
  parseCategorySpendingComparisonInput,
  parseCategorySpendingInput,
} from '@scani/shared';
import { sql } from 'drizzle-orm';
import { Container, Service } from 'typedi';
import { ledgerOrderBy } from '../../lib/ledger-order';
import { CategoryBudgetRolloverService } from './CategoryBudgetRolloverService';
import { CategoryBudgetError } from './CategoryBudgetService';
import { spendingEligibleCtes } from './category-spending-sql';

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

type WindowReport = Omit<CategorySpendingReport, 'currencies'> & {
  currencies: (Omit<CategorySpendingReport['currencies'][number], 'categories'> & {
    categories: (CategorySpendingReport['currencies'][number]['categories'][number] & {
      unreviewedCount: number;
    })[];
  })[];
};

@Service()
export class CategorySpendingService {
  private readonly rollover = Container.get(CategoryBudgetRolloverService);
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
    const wire = categorySpendingWireInputSchema.parse(rawInput);
    const read = async (snapshot: DatabaseTransaction): Promise<CategorySpendingReport> => {
      const [settings] =
        await snapshot.execute(sql`select current_setting('transaction_isolation') isolation,
        current_setting('transaction_read_only') read_only`);
      if (settings?.isolation !== 'repeatable read' || settings?.read_only !== 'on')
        throw new CategoryBudgetError(
          'PRECONDITION_FAILED',
          'Spending requires a fresh read-only snapshot.'
        );
      const at = new Date();
      const input = parseCategorySpendingInput(wire, at);
      await snapshot.execute(sql`select set_config('statement_timeout','5000',true)`);
      const result = await this.readWindow(userId, input, snapshot, at);
      const budget =
        !input.accountId && !input.detail
          ? await this.rollover.read(
              userId,
              input.month,
              result.currencies.flatMap((currency) =>
                currency.categories.flatMap((category) =>
                  category.categoryId
                    ? [
                        {
                          categoryId: category.categoryId,
                          tokenId: currency.tokenId,
                          actual: category.total,
                          count: category.count,
                        },
                      ]
                    : []
                )
              ),
              snapshot,
              at,
              input.budgetContract
            )
          : { budgets: null };
      return {
        ...result,
        ...budget,
        currencies: result.currencies.map((currency) => ({
          ...currency,
          categories: currency.categories.map(
            ({ unreviewedCount: _internal, ...category }) => category
          ),
        })),
      };
    };
    return transaction
      ? read(transaction)
      : getDb().transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  private async readWindow(
    userId: string,
    input: CategorySpendingInput,
    transaction: DatabaseTransaction,
    now: Date,
    window?: CategorySpendingWindow
  ): Promise<WindowReport> {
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
    try {
      const result = await transaction.execute(sql`
        with ${spendingEligibleCtes({
          userId,
          from,
          to,
          effectiveTo,
          effectiveToInclusive: window?.effectiveToInclusive ?? true,
          accountId: input.accountId,
        })}, buckets as (
          select token_id, symbol, token_name, root_id, root_name, root_color,
            sum(amount) total, count(*)::int count,
            count(*) filter(where kind = 'withdraw' and transfer_review is null)::int unreviewed
          from eligible group by token_id, symbol, token_name, root_id, root_name, root_color
        ), currencies as (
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
      if (row.invalid_amount || row.invalid_category) throw new CategorySpendingDataError();
      if (!row.token_valid) throw new CategorySpendingNotFoundError();
      return {
        month: input.month,
        from: from.toISOString(),
        to: to.toISOString(),
        effectiveTo: effectiveTo.toISOString(),
        generatedAt: now.toISOString(),
        accounts: row.accounts,
        currencies: row.currencies,
        budgets: null,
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
