import type { DatabaseTransaction } from '@scani/db';
import type {
  CategoryBudgetBase,
  CategoryBudgetComparison,
  CategoryBudgetRolloverComparison,
  CategoryBudgetRolloverState,
} from '@scani/shared';
import { sql } from 'drizzle-orm';
import { Service } from 'typedi';
import { customTokenVisibleTo } from '../../lib/custom-token-visibility';
import { CategoryBudgetError } from './CategoryBudgetService';
import { spendingEligibleCtes } from './category-spending-sql';

type BudgetActual = { categoryId: string; tokenId: string; actual: string; count: number };
type BudgetReadResult =
  | { budgets: CategoryBudgetComparison[]; budgetContract?: never; budgetState?: never }
  | { budgets: null; budgetContract: 'rollover-v1'; budgetState: CategoryBudgetRolloverState };
type Metadata = {
  target: number;
  month: string;
  limit: string | null;
  enabled: boolean | null;
  found: boolean;
  probe: boolean;
  overflow: boolean;
};
const WORK_LIMIT = 10000;

@Service()
export class CategoryBudgetRolloverService {
  async read(
    userId: string,
    month: string,
    actuals: readonly BudgetActual[],
    snapshot: DatabaseTransaction,
    at: Date,
    contract?: 'rollover-v1'
  ): Promise<BudgetReadResult> {
    try {
      const current = await snapshot.execute(sql`
        select b.category_id "categoryId",b.category_name "categoryName",b.category_color "categoryColor",
          b.token_id "tokenId",token.symbol,token.name "tokenName",token.is_active "tokenActive",
          b.limit,b.rollover_enabled "rolloverEnabled",
          (b.owned_category_id is not null and b.category_parent_id is null and tt.code='fiat'
            and ${customTokenVisibleTo(userId, 'token')}
            and b.limit ~ '^[0-9]{1,15}([.][0-9]{1,18})?$') valid
        from (
          select budget.id,budget.category_id,budget.token_id,budget.limit,budget.rollover_enabled,
            c.id owned_category_id,c.name category_name,c.color category_color,c.parent_id category_parent_id
          from (select b.* from monthly_category_budgets b
            where b.user_id=${userId} and b.month=${`${month}-01`}::date) budget
          -- A full join is never a nested loop, so each side is read once. As a left join, stale
          -- statistics made PostgreSQL read all of the user's categories again for every budget.
          full join (select id,name,color,parent_id from transaction_categories where user_id=${userId}) c
            on c.id=budget.category_id
          -- Keeps the filter below from turning the full join back into a left join.
          offset 0
        ) b
        left join tokens token on token.id=b.token_id left join token_types tt on tt.id=token.type_id
        where b.id is not null
        order by token.symbol collate "C",b.token_id,b.category_name collate "C",b.category_id
      `);
      const bases: CategoryBudgetBase[] = [];
      const seen = new Set<string>();
      for (const row of current as unknown as (CategoryBudgetBase & { valid: boolean })[]) {
        const key = `${row.categoryId}/${row.tokenId}`;
        if (!row.valid || typeof row.rolloverEnabled !== 'boolean') this.invalid();
        if (!seen.has(key)) {
          const { valid: _valid, ...base } = row;
          bases.push(base);
          seen.add(key);
        }
      }
      if (!contract && bases.some((base) => base.rolloverEnabled))
        throw new CategoryBudgetError(
          'PRECONDITION_FAILED',
          'Update and refresh before viewing rollover budgets.'
        );
      if (bases.length === 0)
        return contract
          ? { budgets: null, budgetContract: contract, budgetState: { status: 'ok', rows: [] } }
          : { budgets: [] };
      const targets = JSON.stringify(
        bases.map((base) => ({
          category: base.categoryId,
          token: base.tokenId,
          limit: base.limit,
          enabled: base.rolloverEnabled,
        }))
      );
      const metadataResult = await snapshot.execute(sql`
        with recursive rollover_cursor(target,month,limit_amount,enabled,found,probe,steps,overflow) as (
          select 0,${`${month}-01`}::date,(${targets}::jsonb->0->>'limit'),
            (${targets}::jsonb->0->>'enabled')::boolean,true,false,0,false
          union all
          select next.target,next.month,
            case when next.probe then b.limit else next.value->>'limit' end,
            case when next.probe then b.rollover_enabled else (next.value->>'enabled')::boolean end,
            case when next.probe then b.id is not null else true end,next.probe,
            c.steps+next.probe::int,next.probe and c.steps>=${WORK_LIMIT}
          from rollover_cursor c
          cross join lateral (select c.found and c.enabled and c.month>date '1900-01-01' continuing) direction
          cross join lateral (select
            case when direction.continuing then c.target else c.target+1 end target,
            case when direction.continuing then (c.month-interval '1 month')::date else ${`${month}-01`}::date end as month,
            direction.continuing probe,
            ${targets}::jsonb -> (case when direction.continuing then c.target else c.target+1 end) value) next
          left join lateral (
            select b.id,b.limit,b.rollover_enabled from monthly_category_budgets b
            where next.probe and c.steps<${WORK_LIMIT} and b.user_id=${userId}
              and b.month=next.month and b.category_id=(next.value->>'category')::uuid
              and b.token_id=(next.value->>'token')::uuid
            -- Preserve the admission guard when PostgreSQL plans the lateral lookup.
            offset 0
          ) b on true
          where not c.overflow and next.target<${bases.length}
        ) select coalesce(jsonb_agg(jsonb_build_object('target',target,'month',to_char(month,'YYYY-MM'),
          'limit',limit_amount,'enabled',enabled,'found',found,'probe',probe,'overflow',overflow)),'[]'::jsonb) metadata
        from rollover_cursor
      `);
      const metadata = (metadataResult[0] as unknown as { metadata: Metadata[] }).metadata;
      if (metadata.some((row) => row.overflow))
        return {
          budgets: null,
          budgetContract: 'rollover-v1',
          budgetState: { status: 'work-limit', bases, workLimit: WORK_LIMIT },
        };
      const found = metadata.filter((row) => row.found);
      if (
        found.some(
          (row) =>
            !row.limit ||
            !/^[0-9]{1,15}([.][0-9]{1,18})?$/.test(row.limit) ||
            typeof row.enabled !== 'boolean'
        )
      )
        this.invalid();
      const historical = found.filter((row) => row.month !== month);
      const pairs = historical.map((row) => ({
        categoryId: bases[row.target]!.categoryId,
        tokenId: bases[row.target]!.tokenId,
        month: row.month,
      }));
      const history = historical.length
        ? sql`${spendingEligibleCtes({
            userId,
            from: new Date(
              `${historical.reduce((min, row) => (row.month < min ? row.month : min), month)}-01T00:00:00Z`
            ),
            to: new Date(`${month}-01T00:00:00Z`),
            effectiveTo: at,
            effectiveToInclusive: true,
          })},
          historical_pairs as (select * from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) p("categoryId" uuid,"tokenId" uuid,month text)),
          historical_amounts as (select a.* from amounts a where exists(select 1 from historical_pairs p
            where p."tokenId"=a.token_id and p.month=to_char(a.occurred_at at time zone 'UTC','YYYY-MM')
              and (p."categoryId"=a.root_id or a.category_invalid))),
          historical_actuals as (select root_id,token_id,to_char(occurred_at at time zone 'UTC','YYYY-MM') as month,
            sum(-signed_amount) actual from historical_amounts where candidate and signed_amount<0
            group by root_id,token_id,to_char(occurred_at at time zone 'UTC','YYYY-MM')),
          historical_validity as (select exists(select 1 from historical_amounts where candidate and signed_amount is null
            or candidate and signed_amount<0 and category_invalid) invalid),`
        : sql`historical_actuals as (select null::uuid root_id,null::uuid token_id,null::text as month,null::numeric actual where false),
          historical_validity as (select false invalid),`;
      const projection = await snapshot.execute(sql`
        with recursive ${history}
        bases as (select (value->>'category')::uuid category,(value->>'token')::uuid token,ordinality
          from jsonb_array_elements(${targets}::jsonb) with ordinality),
        selected_actuals as (select * from jsonb_to_recordset(${JSON.stringify(actuals)}::jsonb) a("categoryId" uuid,"tokenId" uuid,actual text,count int)),
        metadata as (select * from jsonb_to_recordset(${JSON.stringify(found)}::jsonb) m(target int,month text,"limit" text,enabled boolean)),
        months as (select m.*,m.limit::numeric base,
          case when m.month=${month} then coalesce(a.actual::numeric,0) else coalesce(h.actual,0) end actual,
          coalesce(a.count,0) count,row_number() over(partition by m.target order by m.month) seq
          from metadata m join bases b on b.ordinality=m.target+1
          left join selected_actuals a on m.month=${month} and a."categoryId"=b.category and a."tokenId"=b.token
          left join historical_actuals h on h.month=m.month and h.root_id=b.category and h.token_id=b.token),
        fold as (select target,month,seq,base,actual,count,enabled,0::numeric carry,base available,base-actual remaining,
          month chain_start,1 chain_count from months where seq=1
          union all
          select n.target,n.month,n.seq,n.base,n.actual,n.count,n.enabled,carry.value,n.base+carry.value,
            n.base+carry.value-n.actual,case when n.enabled then f.chain_start else n.month end,
            case when n.enabled then f.chain_count+1 else 1 end
          from fold f join months n on n.target=f.target and n.seq=f.seq+1
          cross join lateral (select case when n.enabled then greatest(0::numeric,f.remaining) else 0::numeric end value) carry)
        select target,trim_scale(base)::text as "limit",trim_scale(actual)::text actual,trim_scale(remaining)::text remaining,count,
          trim_scale(carry)::text "carryIn",trim_scale(available)::text available,chain_start "chainStartMonth",chain_count "chainMonthCount",
          (select invalid from historical_validity) invalid from fold where month=${month} order by target
      `);
      const rows: CategoryBudgetRolloverComparison[] = [];
      for (const row of projection as unknown as (Omit<
        CategoryBudgetRolloverComparison,
        keyof CategoryBudgetBase
      > & { target: number; limit: string; invalid: boolean })[]) {
        if (row.invalid) this.invalid();
        const { target, invalid: _invalid, ...amounts } = row;
        rows.push({ ...bases[target]!, ...amounts });
      }
      if (rows.length !== bases.length) this.invalid();
      if (contract)
        return { budgets: null, budgetContract: contract, budgetState: { status: 'ok', rows } };
      return {
        budgets: rows.map(
          ({
            rolloverEnabled: _enabled,
            carryIn: _carry,
            available: _available,
            chainStartMonth: _start,
            chainMonthCount: _months,
            ...legacy
          }) => legacy
        ),
      };
    } catch (error) {
      const code =
        (error as { cause?: { code?: string }; code?: string }).cause?.code ??
        (error as { code?: string }).code;
      if (code === '22003' || code === '22P02') this.invalid();
      throw error;
    }
  }
  private invalid(): never {
    throw new CategoryBudgetError(
      'PRECONDITION_FAILED',
      'Budget data needs attention. Refresh before trying again.'
    );
  }
}
