import type {
  CategorySpendingComparisonInput,
  CategorySpendingWindow,
  CategorySpendingComparison as Comparison,
} from '@scani/shared';
import { Button } from '@scani/ui/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@scani/ui/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@scani/ui/ui/table';
import { Block } from '@scani/ui/v3/components/Block';
import { PageHeader, PageLayout } from '@scani/ui/v3/components/PageLayout';
import { useTranslation } from 'react-i18next';

const amount = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
function canonical(value: string, signed = false) {
  return (
    typeof value === 'string' &&
    (amount.test(value) ||
      (signed && value.startsWith('-') && value !== '-0' && amount.test(value.slice(1))))
  );
}
function ExactAmount({ value, signed = false }: { value: string; signed?: boolean }) {
  const display =
    signed && value !== '0' ? (value.startsWith('-') ? `−${value.slice(1)}` : `+${value}`) : value;
  return (
    <span
      dir="ltr"
      className="inline-block max-w-full whitespace-normal break-all font-mono tabular-nums"
    >
      {display}
    </span>
  );
}

export function CategorySpendingComparison({
  input,
  data,
  loading,
  error,
  onChange,
  onOverview,
  onRetry,
  overviewDisabled,
  retryDisabled,
}: {
  input: CategorySpendingComparisonInput;
  data?: Comparison;
  loading: boolean;
  error?: string;
  onChange: (input: CategorySpendingComparisonInput) => void;
  onOverview: () => void;
  onRetry: () => void;
  overviewDisabled?: boolean;
  retryDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const validPair = (
    row: Comparison['currencies'][number] | Comparison['currencies'][number]['categories'][number]
  ) => canonical(row.primaryTotal) && canonical(row.comparisonTotal) && canonical(row.delta, true);
  const invalid =
    data &&
    (data.month !== input.month ||
      data.compareMonth !== input.compareMonth ||
      data.accountId !== (input.accountId ?? null) ||
      !data.currencies.every(
        (currency) => validPair(currency) && currency.categories.every(validPair)
      ));
  const readError = error || (invalid ? t('v3.spending.error') : undefined);
  const current = !loading && !readError ? data : undefined;
  const previous = new Date(`${input.month}-01T00:00:00.000Z`);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const comparisonMax = Number.isFinite(previous.getTime())
    ? previous.toISOString().slice(0, 7)
    : undefined;
  const labels = ['primary', 'comparison', 'change'] as const;
  const values = (
    row: Comparison['currencies'][number] | Comparison['currencies'][number]['categories'][number]
  ) => [row.primaryTotal, row.comparisonTotal, row.delta];
  const window = (label: 'primary' | 'comparison', value: CategorySpendingWindow) => (
    <div className="min-w-0 space-y-1 break-words">
      <h2 className="text-label">{t(`v3.spending.compare.${label}`)}</h2>
      <p dir="ltr" className="break-all font-mono text-caption">
        {value.fromInclusive} — {value.effectiveTo}
      </p>
      <p className="text-caption">
        {t('v3.spending.compare.bounds', {
          end: t(`v3.spending.compare.${value.effectiveToInclusive ? 'inclusive' : 'exclusive'}`),
        })}
      </p>
      <p className="text-caption">
        {t('v3.spending.compare.duration', {
          days: Math.floor(value.durationMs / 86400000),
          hours: Math.floor((value.durationMs % 86400000) / 3600000),
          ms: value.durationMs,
        })}
      </p>
      <p className="text-caption">
        {t('v3.spending.compare.monthEnd')}{' '}
        <span dir="ltr" className="break-all font-mono">
          {value.monthEndExclusive}
        </span>
      </p>
    </div>
  );
  const cells = (
    row: Comparison['currencies'][number] | Comparison['currencies'][number]['categories'][number]
  ) =>
    values(row).map((value, index) => (
      <div key={labels[index]} className="min-w-0 space-y-1 p-3">
        <span className="block text-caption text-muted-foreground sm:hidden">
          {t(`v3.spending.compare.${labels[index]}`)}
        </span>
        <ExactAmount value={value!} signed={index === 2} />
        {index < 2 ? (
          <p className="text-caption text-muted-foreground">
            {t('v3.spending.compare.counts', {
              count: index === 0 ? row.primaryCount : row.comparisonCount,
              unreviewed: index === 0 ? row.primaryUnreviewedCount : row.comparisonUnreviewedCount,
            })}
          </p>
        ) : null}
      </div>
    ));
  return (
    <PageLayout measure="wide">
      <PageHeader
        title={t('v3.spending.compare.title')}
        action={
          <Button
            className="h-11"
            variant="outline"
            onClick={onOverview}
            disabled={overviewDisabled}
          >
            {t('v3.spending.compare.overview')}
          </Button>
        }
      />
      <p className="text-caption text-muted-foreground">{t('v3.spending.export.overviewOnly')}</p>
      <div className="grid min-w-0 gap-3 sm:grid-cols-3">
        {(['month', 'compareMonth'] as const).map((key) => (
          <label key={key} className="flex min-w-0 flex-col gap-1 text-label">
            {t(`v3.spending.compare.${key === 'month' ? 'primary' : 'comparison'}`)}
            <input
              type="month"
              min="1900-01"
              max={key === 'month' ? new Date().toISOString().slice(0, 7) : comparisonMax}
              value={input[key]}
              className="min-h-11 min-w-0 rounded-md border border-input bg-background px-3"
              onChange={(event) => onChange({ ...input, [key]: event.target.value })}
            />
          </label>
        ))}
        <div className="flex min-w-0 flex-col gap-1 text-label">
          <label htmlFor="comparison-account">{t('v3.spending.account')}</label>
          <Select
            value={input.accountId ?? 'all'}
            onValueChange={(value) =>
              onChange({ ...input, accountId: value === 'all' ? undefined : value })
            }
          >
            <SelectTrigger id="comparison-account" className="h-11">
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
        </div>
      </div>
      <p className="text-caption text-muted-foreground">
        {t('v3.spending.subtitle')} {t('v3.spending.grossNote')}
      </p>
      {loading ? (
        <div
          role="status"
          aria-label={t('v3.spending.loading')}
          className="h-28 animate-pulse rounded-lg bg-muted"
        />
      ) : null}
      {readError ? (
        <Block className="p-4">
          <p role="alert">{readError}</p>
          <Button className="mt-3 h-11" onClick={onRetry} disabled={retryDisabled}>
            {t('v3.spending.retry')}
          </Button>
        </Block>
      ) : null}
      {current ? (
        <>
          <Block className="space-y-3 p-4">
            <p>
              {t(
                `v3.spending.compare.${current.windowMode === 'month-to-date' ? 'monthToDate' : 'fullMonths'}`
              )}
            </p>
            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              {window('primary', current.primaryWindow)}
              {window('comparison', current.comparisonWindow)}
            </div>
            {current.comparisonCapped ? <p>{t('v3.spending.compare.capped')}</p> : null}
            {current.unequalDurations ? <p>{t('v3.spending.compare.unequal')}</p> : null}
          </Block>
          {current.currencies.length === 0 ? (
            <Block className="p-4">{t('v3.spending.emptyTitle')}</Block>
          ) : null}
          {current.currencies.map((currency) => (
            <Block key={currency.tokenId} className="min-w-0 overflow-hidden">
              <h2 className="break-words px-4 pt-4 text-label">
                {currency.symbol} · {currency.name}
              </h2>
              <p
                dir="ltr"
                className="break-all px-4 pb-4 font-mono text-caption text-muted-foreground"
              >
                {currency.tokenId}
              </p>
              <Table
                aria-label={`${currency.symbol} · ${currency.name}`}
                className="block w-full table-fixed sm:table"
              >
                <TableHeader className="hidden sm:table-header-group">
                  <TableRow>
                    {['category', ...labels].map((key) => (
                      <TableHead scope="col" key={key} className="p-3 text-start text-label">
                        {key === 'category'
                          ? t('ui.dataView.transactions.filter.category')
                          : t(`v3.spending.compare.${key}`)}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody className="block sm:table-row-group">
                  {[
                    { ...currency, categoryId: 'total', name: t('v3.spending.compare.total') },
                    ...currency.categories,
                  ].map((row) => (
                    <TableRow
                      key={row.categoryId ?? 'uncategorized'}
                      className="grid min-w-0 grid-cols-1 border-b sm:table-row"
                    >
                      <TableHead
                        scope="row"
                        className="h-auto min-w-0 break-words p-3 text-start text-label text-foreground"
                      >
                        {row.name ?? t('v3.categories.uncategorized')}
                        {row.categoryId && row.categoryId !== 'total' ? (
                          <code
                            dir="ltr"
                            className="block break-all text-caption text-muted-foreground"
                          >
                            {row.categoryId}
                          </code>
                        ) : null}
                      </TableHead>
                      {cells(row).map((cell, index) => (
                        <TableCell className="min-w-0 p-0" key={labels[index]}>
                          {cell}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Block>
          ))}
          <p className="break-words text-caption text-muted-foreground">
            {t('v3.spending.compare.exclusions', {
              primarySplit: current.primaryExclusions.splitCount,
              primaryUnclassified: current.primaryExclusions.unclassifiedCount,
              comparisonSplit: current.comparisonExclusions.splitCount,
              comparisonUnclassified: current.comparisonExclusions.unclassifiedCount,
            })}
            <br />
            {t('v3.spending.asOf')} <span dir="ltr">{current.generatedAt}</span>
          </p>
        </>
      ) : null}
    </PageLayout>
  );
}
