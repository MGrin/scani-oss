import {
  type CategoryBudgetComparison,
  type CategoryBudgetSet,
  categoryBudgetSetSchema,
} from '@scani/shared';
import { Button } from '@scani/ui/ui/button';
import { Input } from '@scani/ui/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@scani/ui/ui/select';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trpc } from '@/lib/trpc';
import { FiatCurrencyField } from '../form/FiatCurrencyField';
import { FormActions, FormSheet } from '../form/FormSheet';
import { CategoryBudgetRows } from './CategoryBudgetRows';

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
        description={t('v3.budgets.scope')}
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
            <p className="text-caption">{month} · UTC</p>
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
