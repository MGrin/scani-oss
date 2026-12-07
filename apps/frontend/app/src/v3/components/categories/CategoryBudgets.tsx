import {
  type CategoryBudgetComparison,
  type CategoryBudgetSet,
  categoryBudgetSetSchema,
} from '@scani/shared';
import { Button } from '@scani/ui/ui/button';
import { Input } from '@scani/ui/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@scani/ui/ui/select';
import { Block } from '@scani/ui/v3/components/Block';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { trpc } from '@/lib/trpc';
import { V3_ROUTES } from '../../lib/routes';
import { FiatCurrencyField } from '../form/FiatCurrencyField';
import { FormActions, FormSheet } from '../form/FormSheet';

export function CategoryBudgetRows({
  month,
  rows,
  onEdit,
  children,
}: {
  month: string;
  rows: CategoryBudgetComparison[];
  onEdit?: (row: CategoryBudgetComparison) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const groups = [...new Set(rows.map((r) => r.tokenId))];
  return (
    <Block className="min-w-0 space-y-3 p-4">
      <h2 className="text-heading">
        {t('v3.budgets.title')} · {month} · UTC
      </h2>
      <p className="text-caption">{t('v3.budgets.scope')}</p>
      {groups.map((tokenId) => {
        const entries = rows.filter((r) => r.tokenId === tokenId);
        const token = entries[0]!;
        return (
          <section key={tokenId} className="min-w-0 space-y-2">
            <h3 className="break-words text-label">
              {token.symbol} · {token.tokenName}
              {token.tokenActive ? '' : ` · ${t('v3.spending.inactive')}`}
            </h3>
            <p className="break-all text-caption">{tokenId}</p>
            {entries.map((row) => (
              <div key={row.categoryId} className="min-w-0 space-y-1 border-t pt-2">
                {row.count > 0 ? (
                  <Link
                    className="inline-block min-h-11 content-center underline"
                    to={`${V3_ROUTES.categorySpending}?${new URLSearchParams({ month, currency: row.tokenId, category: row.categoryId, offset: '0' })}`}
                  >
                    {row.categoryName}
                  </Link>
                ) : (
                  <p>{row.categoryName}</p>
                )}
                <p className="text-caption">{t('v3.spending.includesChildren')}</p>
                <p className="break-all">
                  <span>{t('v3.budgets.spent')}: </span>
                  <code dir="ltr">{row.actual}</code> / <span>{t('v3.budgets.limit')}: </span>
                  <code dir="ltr">{row.limit}</code> {row.symbol}
                </p>
                <p className="break-all">
                  {t(row.remaining.startsWith('-') ? 'v3.budgets.over' : 'v3.budgets.left')}:{' '}
                  <code dir="ltr">{row.remaining}</code> {row.symbol}
                </p>
                {onEdit ? (
                  <Button variant="outline" className="min-h-11" onClick={() => onEdit(row)}>
                    {t('v3.budgets.edit')}
                  </Button>
                ) : null}
              </div>
            ))}
          </section>
        );
      })}
      {children}
    </Block>
  );
}

export function CategoryBudgets({
  month,
  rows,
  ready,
}: {
  month: string;
  rows: CategoryBudgetComparison[];
  ready: boolean;
}) {
  const { t } = useTranslation();
  const utils = trpc.useUtils();
  const categories = trpc.categories.list.useQuery();
  const [draft, setDraft] = useState<CategoryBudgetSet | null>(null);
  const [existing, setExisting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async (destination: string) => {
    setRefreshing(true);
    setRefreshNeeded(true);
    try {
      await utils.transactions.spending.fetch({ month: destination }, { staleTime: 0 });
      setRefreshNeeded(false);
    } catch {
      setMessage(t('v3.budgets.refreshRequired'));
    } finally {
      setRefreshing(false);
    }
  };
  const save = trpc.categories.budgets.set.useMutation({
    onSuccess: async (_result, submitted) => {
      setDraft(null);
      await refresh(submitted.month);
    },
    onError: () => setMessage(t('v3.budgets.failed')),
  });
  const copy = trpc.categories.budgets.copyPrevious.useMutation({
    onSuccess: async (result) => {
      setCopyOpen(false);
      setMessage(
        t('v3.budgets.copied', {
          source: result.sourceMonth,
          destination: result.month,
          total: result.copied,
        })
      );
      await refresh(result.month);
    },
    onError: async (_error, submitted) => {
      setCopyOpen(false);
      setMessage(t('v3.budgets.copyFailed'));
      await refresh(submitted.month);
    },
  });
  const busy = save.isPending || copy.isPending || refreshing;
  const edit = (row: CategoryBudgetComparison) => {
    setExisting(true);
    setRemoving(false);
    setMessage('');
    setDraft({ month, categoryId: row.categoryId, tokenId: row.tokenId, limit: row.limit });
  };
  const previous = new Date(`${month}-01T00:00:00Z`);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  if (!ready) return null;
  return (
    <CategoryBudgetRows month={month} rows={rows} onEdit={edit}>
      {message ? <p role="status">{message}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={busy || refreshNeeded}
          onClick={() => {
            setExisting(false);
            setRemoving(false);
            setMessage('');
            setDraft({ month, categoryId: '', tokenId: '', limit: '' });
          }}
        >
          {t('v3.budgets.add')}
        </Button>
        <Button
          variant="outline"
          disabled={busy || refreshNeeded || rows.length > 0 || month === '1900-01'}
          onClick={() => setCopyOpen(true)}
        >
          {t('v3.budgets.copy')}
        </Button>
        {refreshNeeded ? (
          <Button variant="outline" disabled={busy} onClick={() => void refresh(month)}>
            {t('v3.spending.retry')}
          </Button>
        ) : null}
      </div>
      <FormSheet
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setDraft(null);
        }}
        title={t(removing ? 'v3.budgets.remove' : 'v3.budgets.edit')}
        description={`${month} · UTC · ${t('v3.budgets.scope')}`}
        footer={
          <FormActions
            submitLabel={t(removing ? 'v3.budgets.confirmRemove' : 'v3.budgets.save')}
            pendingLabel={t('v3.categories.page.saving')}
            pending={busy}
            blockers={
              !draft ||
              !categoryBudgetSetSchema.safeParse({ ...draft, limit: removing ? null : draft.limit })
                .success
                ? [t('v3.budgets.invalid')]
                : []
            }
            error={null}
            onCancel={() => setDraft(null)}
            onSubmit={() => {
              if (draft) save.mutate({ ...draft, limit: removing ? null : draft.limit });
            }}
          />
        }
      >
        {draft ? (
          <div className="space-y-4">
            <label className="block text-label" htmlFor="budget-category">
              {t('ui.dataView.transactions.filter.category')}
            </label>
            <Select
              value={draft.categoryId}
              disabled={existing || busy}
              onValueChange={(categoryId) => setDraft({ ...draft, categoryId })}
            >
              <SelectTrigger id="budget-category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(categories.data ?? []).map((root) => (
                  <SelectItem key={root.id} value={root.id}>
                    {root.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {existing ? (
              <p className="break-all">
                {
                  rows.find((r) => r.categoryId === draft.categoryId && r.tokenId === draft.tokenId)
                    ?.tokenName
                }{' '}
                · {draft.tokenId}
              </p>
            ) : (
              <FiatCurrencyField
                value={draft.tokenId}
                onChange={(tokenId) => setDraft({ ...draft, tokenId })}
                disabled={busy}
              />
            )}
            <label className="block text-label" htmlFor="budget-limit">
              {t('v3.budgets.limit')}
            </label>
            <Input
              id="budget-limit"
              inputMode="decimal"
              value={draft.limit ?? ''}
              disabled={busy || removing}
              onChange={(event) => setDraft({ ...draft, limit: event.target.value })}
            />
            {existing && !removing ? (
              <Button variant="outline" disabled={busy} onClick={() => setRemoving(true)}>
                {t('v3.budgets.remove')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </FormSheet>
      <FormSheet
        open={copyOpen}
        onOpenChange={(open) => {
          if (!busy) setCopyOpen(open);
        }}
        title={t('v3.budgets.copy')}
        description={t('v3.budgets.copyConfirm', {
          source: previous.toISOString().slice(0, 7),
          destination: month,
        })}
        footer={
          <FormActions
            submitLabel={t('v3.budgets.copy')}
            pendingLabel={t('v3.categories.page.saving')}
            pending={busy}
            blockers={refreshNeeded ? [t('v3.budgets.refreshRequired')] : []}
            error={null}
            onCancel={() => setCopyOpen(false)}
            onSubmit={() => copy.mutate({ month })}
          />
        }
      >
        <p>{t('v3.budgets.copyNote')}</p>
      </FormSheet>
    </CategoryBudgetRows>
  );
}
