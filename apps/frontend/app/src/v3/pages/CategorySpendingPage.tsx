import {
  type CategorySpendingComparisonInput,
  type CategorySpendingInput,
  type CategorySpendingReport,
  type CategorySpendingRow,
  categorySpendingComparisonInputSchema,
  categorySpendingInputSchema,
} from '@scani/shared';
import { useDocumentTitle } from '@scani/ui/hooks/useDocumentTitle';
import { Button } from '@scani/ui/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@scani/ui/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@scani/ui/ui/table';
import { Block } from '@scani/ui/v3/components/Block';
import { DataRow, DataRowList } from '@scani/ui/v3/components/DataRow';
import { Numeric } from '@scani/ui/v3/components/Numeric';
import { PageHeader, PageLayout } from '@scani/ui/v3/components/PageLayout';
import { Columns2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useIsDemo } from '@/contexts/auth-context';
import { CategoryBudgetRows } from '../components/categories/CategoryBudgetRows';
import { CategoryBudgets } from '../components/categories/CategoryBudgets';
import { CategorySpendingComparison } from '../components/categories/CategorySpendingComparison';
import { CategorySpendingExport } from '../components/categories/CategorySpendingExport';
import { CategoryCell } from '../components/transactions/ledgerConfig';
import { useCategorySpendingReport } from '../hooks/useCategorySpendingReport';
import { V3_ROUTES } from '../lib/routes';

function SpendingAmount({ value, currency }: { value: string; currency: string }) {
  // Numeric formats through a native number; large recorded strings must retain their digits.
  if (value.replace(/\D/g, '').replace(/^0+/, '').length > 15) {
    return (
      <span
        dir="ltr"
        className="inline-block max-w-[18ch] whitespace-normal break-all font-mono tabular-nums"
      >
        {value} {currency}
      </span>
    );
  }
  return <Numeric value={value} currency={currency} />;
}

function reportPath(input: CategorySpendingInput) {
  const params = new URLSearchParams({ month: input.month });
  if (input.accountId) params.set('account', input.accountId);
  if (input.detail) {
    params.set('currency', input.detail.tokenId);
    params.set('category', input.detail.category);
    params.set('offset', String(input.detail.offset));
  }
  return `${V3_ROUTES.categorySpending}?${params}`;
}

export function CategorySpendingPage() {
  const { t } = useTranslation();
  useDocumentTitle(t('v3.spending.title'));
  const isDemo = useIsDemo();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const month = params.get('month') ?? new Date().toISOString().slice(0, 7);
  const hasDetail = ['currency', 'category', 'offset'].some((key) => params.has(key));
  const parsed = categorySpendingInputSchema.safeParse({
    month,
    budgetContract: !hasDetail && !params.has('account') ? 'rollover-v1' : undefined,
    accountId: params.get('account') ?? undefined,
    detail: hasDetail
      ? {
          tokenId: params.get('currency'),
          category: params.get('category'),
          offset: /^\d+$/.test(params.get('offset') ?? '0')
            ? Number(params.get('offset') ?? '0')
            : -1,
        }
      : undefined,
  });
  const comparisonMode = params.has('compare');
  const selectedAccount = categorySpendingInputSchema.safeParse({
    month: new Date().toISOString().slice(0, 7),
    accountId: params.get('account') ?? undefined,
  });
  const selectedMonth = categorySpendingInputSchema.safeParse({ month });
  const input: CategorySpendingInput = parsed.success
    ? parsed.data
    : {
        month: selectedMonth.success
          ? selectedMonth.data.month
          : new Date().toISOString().slice(0, 7),
        accountId: params.get('account') ?? undefined,
      };
  const selectorsValid =
    selectedAccount.success &&
    ['month', 'compare', 'account'].every((key) => params.getAll(key).length <= 1);
  const rawScope = JSON.stringify(
    ['month', 'compare', 'account', 'currency', 'category', 'offset'].map((key) =>
      params.getAll(key)
    )
  );
  const pair = categorySpendingComparisonInputSchema.safeParse({
    month,
    compareMonth: params.get('compare'),
    accountId: params.get('account') ?? undefined,
  });
  const comparisonValid = pair.success && !hasDetail && !isDemo && selectorsValid;
  const comparisonInput: CategorySpendingComparisonInput = pair.success
    ? pair.data
    : {
        month,
        compareMonth: params.get('compare') ?? '',
        accountId: selectedAccount.success
          ? selectedAccount.data.accountId
          : (params.get('account') ?? undefined),
      };
  const overviewValid =
    parsed.success &&
    selectorsValid &&
    ['currency', 'category', 'offset'].every((key) => params.getAll(key).length <= 1);
  const query = useCategorySpendingReport(
    input,
    overviewValid && !comparisonMode,
    comparisonMode
      ? { mode: 'comparison', input: comparisonInput, valid: comparisonValid, rawScope }
      : undefined,
    rawScope
  );
  const navigateComparison = (next: CategorySpendingComparisonInput) => {
    const search = new URLSearchParams({ month: next.month, compare: next.compareMonth });
    if (next.accountId) search.set('account', next.accountId);
    setParams(search);
  };
  const previousMonth = (selected: string) => {
    const date = new Date(`${selected}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() - 1);
    return date.toISOString().slice(0, 7);
  };
  const cancelExport = useRef<(() => void) | null>(null);
  const exportControl = !isDemo ? (
    <CategorySpendingExport
      input={input}
      envelope={query.envelope}
      cancelRef={cancelExport}
      ready={
        !comparisonMode && overviewValid && !query.dirty && !query.isFetching && !query.isError
      }
      routeScope={`${location.pathname}:${comparisonMode}:${overviewValid}:${rawScope}`}
    />
  ) : undefined;
  useEffect(() => {
    const href = (location.state as { focusHref?: string } | null)?.focusHref;
    if (query.data && href) {
      Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
        .find((link) => link.getAttribute('href') === href)
        ?.focus();
    }
  }, [query.data, location.state]);
  if (comparisonMode)
    return (
      <>
        <div hidden>{exportControl}</div>
        <CategorySpendingComparison
          input={comparisonInput}
          data={query.comparisonData}
          loading={comparisonValid && query.isFetching}
          error={
            !comparisonValid
              ? t('v3.spending.invalid')
              : query.isError
                ? t('v3.spending.error')
                : undefined
          }
          onChange={(next) => {
            const search = new URLSearchParams(params);
            if (next.month !== comparisonInput.month) search.set('month', next.month);
            if (next.compareMonth !== comparisonInput.compareMonth)
              search.set('compare', next.compareMonth);
            if (next.accountId !== comparisonInput.accountId) {
              if (next.accountId) search.set('account', next.accountId);
              else search.delete('account');
            }
            setParams(search);
          }}
          overviewDisabled={!selectorsValid || !selectedMonth.success}
          retryDisabled={!selectorsValid}
          onOverview={() => {
            if (!selectorsValid || !selectedMonth.success) return;
            setParams(
              new URLSearchParams(
                reportPath({
                  month: selectedMonth.data.month,
                  accountId: selectedAccount.data.accountId,
                }).split('?')[1]
              )
            );
          }}
          onRetry={() => {
            if (!selectorsValid) return;
            if (comparisonValid) void query.refetch();
            else {
              const current = new Date().toISOString().slice(0, 7);
              navigateComparison({
                month: current,
                compareMonth: previousMonth(current),
                accountId: selectedAccount.data.accountId,
              });
            }
          }}
        />
      </>
    );
  return (
    <CategorySpendingView
      input={input}
      exportControl={exportControl}
      comparisonControl={
        !isDemo && !input.detail ? (
          <Button
            variant="outline"
            size="icon"
            className="h-11 w-11"
            aria-label={t('v3.spending.compare.trigger')}
            title={t('v3.spending.compare.trigger')}
            disabled={!overviewValid || !selectorsValid || input.month <= '1900-01'}
            onClick={() =>
              navigateComparison({
                month: input.month,
                compareMonth: previousMonth(input.month),
                accountId: input.accountId,
              })
            }
          >
            <Columns2 aria-hidden="true" className="h-4 w-4" />
          </Button>
        ) : undefined
      }
      budgetControls={
        !isDemo && overviewValid && !input.accountId && !input.detail ? (
          <CategoryBudgets
            key={`${query.envelope?.ownerId}:${query.envelope?.authRevision}:${input.month}`}
            month={input.month}
            onRefresh={query.refresh}
            rows={[]}
            budgetState={query.data?.budgetState}
            onMutationIntent={() => {
              cancelExport.current?.();
              query.invalidate();
            }}
            baseReady={
              !query.isFetching &&
              !query.isError &&
              query.data?.month === input.month &&
              query.data.budgetContract === 'rollover-v1' &&
              Boolean(query.envelope) &&
              Boolean(query.data.budgetState)
            }
            ready={
              !query.isFetching &&
              !query.isError &&
              query.data?.month === input.month &&
              query.data?.budgetContract === 'rollover-v1' &&
              query.data.budgetState?.status === 'ok'
            }
          />
        ) : undefined
      }
      retryDisabled={!overviewValid}
      data={query.data}
      loading={overviewValid && query.isFetching}
      error={
        !overviewValid
          ? t('v3.spending.invalid')
          : query.isError
            ? t('v3.spending.error')
            : undefined
      }
      onChange={(next, field = 'reset') => {
        const search = field === 'reset' ? new URLSearchParams() : new URLSearchParams(params);
        if (field === 'month' || field === 'reset' || !search.has('month'))
          search.set('month', next.month);
        if (field === 'account' || field === 'reset') {
          if (next.accountId) search.set('account', next.accountId);
          else search.delete('account');
        }
        for (const key of ['currency', 'category', 'offset']) search.delete(key);
        setParams(search);
      }}
      onRetry={() => {
        if (overviewValid) void query.refetch();
      }}
    />
  );
}

function ExactRecord({ row }: { row: CategorySpendingRow }) {
  const { t } = useTranslation();
  return (
    <details className="min-w-0 px-4 pb-2">
      <summary className="min-h-11 cursor-pointer content-center text-caption">
        {t('v3.spending.exact')}
      </summary>
      <dl className="space-y-1 break-words text-caption">
        <dt>{t('v3.spending.amount')}</dt>
        <dd>
          <code className="break-all">
            {row.quantity} {row.symbol}
          </code>
        </dd>
        <dt>{t('v3.spending.utcDate')}</dt>
        <dd>
          <code>{row.occurredAt}</code>
        </dd>
        <dt>{t('ui.dataView.transactions.filter.category')}</dt>
        <dd>{row.categoryPath ?? t('v3.categories.uncategorized')}</dd>
      </dl>
    </details>
  );
}

export function CategorySpendingView({
  input,
  data,
  loading,
  error,
  onChange,
  onRetry,
  retryDisabled = false,
  budgetControls,
  exportControl,
  comparisonControl,
}: {
  input: CategorySpendingInput;
  data?: CategorySpendingReport;
  budgetControls?: ReactNode;
  exportControl?: ReactNode;
  comparisonControl?: ReactNode;
  loading: boolean;
  error?: string;
  onChange: (input: CategorySpendingInput, field?: 'month' | 'account' | 'reset') => void;
  onRetry: () => void;
  retryDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const scope = { month: input.month, accountId: input.accountId };
  const incomplete = Boolean(data) && (data?.month !== input.month || data?.budgets === undefined);
  const readError = error || (incomplete ? t('v3.spending.error') : undefined);
  const current = !loading && !readError ? data : undefined;
  const detail = current?.detail;
  const currency = current?.currencies.find((entry) => entry.tokenId === input.detail?.tokenId);
  const categoryName =
    input.detail?.category === 'all'
      ? t('v3.spending.title')
      : input.detail?.category === 'uncategorized'
        ? t('v3.categories.uncategorized')
        : detail?.categoryName;
  return (
    <PageLayout measure="wide">
      <PageHeader
        title={t('v3.spending.title')}
        action={
          <div className="flex shrink-0 items-center gap-2">
            {exportControl}
            {comparisonControl}
            <Button asChild variant="outline">
              <Link to={V3_ROUTES.transactions}>{t('v3.transactions.title')}</Link>
            </Button>
          </div>
        }
      />
      {exportControl && (input.accountId || input.detail) ? (
        <p id="spending-export-overview-only" className="text-caption text-muted-foreground">
          {t('v3.spending.export.overviewOnly')}
        </p>
      ) : null}
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1 text-label">
          {t('v3.spending.month')}
          <input
            type="month"
            className="min-h-11 min-w-0 rounded-md border border-input bg-background px-3"
            min="1900-01"
            max={new Date().toISOString().slice(0, 7)}
            value={input.month}
            onChange={(event) => onChange({ ...scope, month: event.target.value }, 'month')}
          />
        </label>
        <div className="flex min-w-0 flex-col gap-1 text-label">
          <label htmlFor="spending-account">{t('v3.spending.account')}</label>
          <Select
            value={input.accountId ?? 'all'}
            onValueChange={(value) =>
              onChange(
                { month: input.month, accountId: value === 'all' ? undefined : value },
                'account'
              )
            }
          >
            <SelectTrigger id="spending-account" className="min-h-11">
              <SelectValue placeholder={t('v3.spending.allAccounts')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('v3.spending.allAccounts')}</SelectItem>
              {(current?.accounts ?? []).map((account) => (
                <SelectItem key={account.id} value={account.id}>
                  {account.name}
                  {account.isActive ? '' : ` · ${t('v3.spending.inactive')}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="sr-only">
            {(current?.accounts ?? [])
              .filter((account) => !account.isActive)
              .map((account) => `${account.name} · ${t('v3.spending.inactive')}`)
              .join(', ')}
          </span>
        </div>
      </div>
      <p className="text-caption text-muted-foreground">
        {input.month} · {t('v3.spending.subtitle')}
        <br />
        {t('v3.spending.grossNote')}
      </p>
      {loading ? (
        <div
          role="status"
          className="h-28 animate-pulse rounded-lg bg-muted"
          aria-label={t('v3.spending.loading')}
        />
      ) : null}
      {readError ? (
        <Block className="p-4">
          <p role="alert">{readError}</p>
          <Button onClick={onRetry} disabled={retryDisabled} className="mt-3 min-h-11">
            {t('v3.spending.retry')}
          </Button>
          <Button
            variant="outline"
            className="mt-3 min-h-11 ms-2"
            onClick={() => onChange({ month: new Date().toISOString().slice(0, 7) }, 'reset')}
          >
            {t('v3.spending.reset')}
          </Button>
        </Block>
      ) : null}
      {current && (input.accountId || input.detail) ? (
        <p className="text-caption">{t('v3.budgets.scope')}</p>
      ) : null}
      {!input.accountId && !input.detail
        ? (budgetControls ??
          (current && (Array.isArray(current.budgets) || current.budgetState?.status === 'ok') ? (
            <CategoryBudgetRows
              month={input.month}
              rows={
                current.budgetState?.status === 'ok'
                  ? current.budgetState.rows
                  : (current.budgets ?? [])
              }
            />
          ) : null))
        : null}
      {current && !input.detail && current.currencies.length === 0 ? (
        <Block className="p-4">
          <h2>{t('v3.spending.emptyTitle')}</h2>
          <p className="mt-2 text-caption">{t('v3.spending.emptyNote')}</p>
          <Button asChild variant="outline" className="mt-3 min-h-11">
            <Link to={V3_ROUTES.transactions}>{t('v3.transactions.title')}</Link>
          </Button>
        </Block>
      ) : null}
      {current && !input.detail
        ? current.currencies.map((entry) => (
            <Block key={entry.tokenId} className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-4">
                <div>
                  <h2 className="text-heading">{entry.symbol}</h2>
                  {current.currencies.filter((c) => c.symbol === entry.symbol).length > 1 ? (
                    <p className="max-w-full break-all text-caption">
                      {entry.name} · {entry.tokenId}
                    </p>
                  ) : null}
                </div>
                <Link
                  className="min-h-11 content-center text-heading underline-offset-4 hover:underline"
                  to={reportPath({
                    ...scope,
                    detail: { tokenId: entry.tokenId, category: 'all', offset: 0 },
                  })}
                >
                  <SpendingAmount value={entry.total} currency={entry.symbol} />{' '}
                  <span className="text-caption">({entry.count})</span>
                </Link>
              </div>
              <DataRowList>
                {entry.categories.map((category) => (
                  <DataRow
                    key={category.categoryId ?? 'uncategorized'}
                    href={reportPath({
                      ...scope,
                      detail: {
                        tokenId: entry.tokenId,
                        category: category.categoryId ?? 'uncategorized',
                        offset: 0,
                      },
                    })}
                    wrapIdentity
                    label={category.name ?? t('v3.categories.uncategorized')}
                    sublabel={category.categoryId ? t('v3.spending.includesChildren') : undefined}
                    value={
                      <span>
                        <SpendingAmount value={category.total} currency={entry.symbol} />{' '}
                        <span className="text-caption">({category.count})</span>
                      </span>
                    }
                  />
                ))}
              </DataRowList>
            </Block>
          ))
        : null}
      {current && input.detail && detail ? (
        <div className="space-y-3">
          <Button asChild variant="outline" className="min-h-11">
            <Link
              to={reportPath(scope)}
              state={{
                focusHref: reportPath({ ...input, detail: { ...input.detail, offset: 0 } }),
              }}
            >
              {t('v3.spending.back')}
            </Link>
          </Button>
          <h2 className="text-heading">
            {categoryName} · {currency?.symbol} ·{' '}
            <SpendingAmount value={detail.total} currency={currency?.symbol ?? ''} />
          </h2>
          <p className="text-caption" aria-live="polite">
            {t('v3.spending.pageLabel', {
              from: detail.rows.length ? input.detail.offset + 1 : 0,
              to: detail.rows.length ? input.detail.offset + detail.rows.length : 0,
              count: detail.count,
            })}
          </p>
          <div className="space-y-2 sm:hidden">
            {detail.rows.map((row) => (
              <Block key={row.id}>
                <DataRowList>
                  <DataRow
                    label={
                      row.description ||
                      row.counterparty ||
                      row.categoryPath ||
                      t('v3.categories.uncategorized')
                    }
                    wrapIdentity
                    sublabel={[
                      `${row.occurredAt.slice(0, 10)} UTC`,
                      row.accountName,
                      row.accountInactive ? t('v3.spending.inactiveAccount') : null,
                      row.holdingInactive ? t('v3.spending.inactiveHolding') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    value={<SpendingAmount value={row.quantity} currency={row.symbol} />}
                  />
                </DataRowList>
                <ExactRecord row={row} />
              </Block>
            ))}
          </div>
          <div className="hidden sm:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('v3.spending.utcDate')}</TableHead>
                  <TableHead>{t('v3.transactions.title')}</TableHead>
                  <TableHead>{t('v3.spending.account')}</TableHead>
                  <TableHead>{t('v3.spending.amount')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{row.occurredAt.slice(0, 10)}</TableCell>
                    <TableCell className="max-w-md">
                      <p className="break-words">
                        {row.description || row.counterparty || t('v3.categories.uncategorized')}
                      </p>
                      <CategoryCell path={row.categoryPath} color={row.categoryColor} />
                      <ExactRecord row={row} />
                    </TableCell>
                    <TableCell className="max-w-xs break-words">
                      {row.accountName}
                      {row.accountInactive ? <p>{t('v3.spending.inactiveAccount')}</p> : null}
                      {row.holdingInactive ? <p>{t('v3.spending.inactiveHolding')}</p> : null}
                    </TableCell>
                    <TableCell>
                      <SpendingAmount value={row.quantity} currency={row.symbol} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {detail.rows.length === 0 ? <p>{t('v3.spending.emptyDetail')}</p> : null}
          <div className="flex flex-wrap gap-2">
            {input.detail.offset > 0 ? (
              <>
                <Button asChild variant="outline" className="min-h-11">
                  <Link to={reportPath({ ...input, detail: { ...input.detail, offset: 0 } })}>
                    {t('v3.spending.first')}
                  </Link>
                </Button>
                <Button asChild variant="outline" className="min-h-11">
                  <Link
                    to={reportPath({
                      ...input,
                      detail: { ...input.detail, offset: Math.max(0, input.detail.offset - 50) },
                    })}
                  >
                    {t('v3.spending.previous')}
                  </Link>
                </Button>
              </>
            ) : null}
            {detail.nextOffset !== null ? (
              <Button asChild variant="outline" className="min-h-11">
                <Link
                  to={reportPath({
                    ...input,
                    detail: { ...input.detail, offset: detail.nextOffset },
                  })}
                >
                  {t('v3.spending.next')}
                </Link>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {current ? (
        <>
          <p className="text-caption text-muted-foreground">
            {t('v3.spending.currencyNote')} · {t('v3.spending.asOf')}{' '}
            <time>{current.generatedAt}</time>
          </p>
          <details className="min-w-0">
            <summary className="min-h-11 cursor-pointer content-center text-label">
              {t('v3.spending.calculation')}
            </summary>
            <div className="space-y-2 break-words text-caption">
              <p>{t('v3.spending.scopeNote')}</p>
              <p>
                {t('v3.spending.excluded', {
                  split: current.excludedSplitCount,
                  unclassified: current.excludedUnclassifiedCount,
                })}
              </p>
              <p>
                {t('v3.spending.uncertain', {
                  count: current.currencies.reduce((sum, c) => sum + c.unreviewedCount, 0),
                })}
              </p>
              <p>
                {current.from} ≤ occurredAt &lt; {current.to}; occurredAt ≤ {current.effectiveTo}
              </p>
              {current.currencies.map((entry) => (
                <p key={entry.tokenId} className="break-all">
                  {entry.symbol} ({entry.tokenId}): <code>{entry.total}</code>
                </p>
              ))}
              {detail ? (
                <p className="break-all">
                  <code>{detail.total}</code> {currency?.symbol}
                </p>
              ) : null}
            </div>
          </details>
        </>
      ) : null}
    </PageLayout>
  );
}
