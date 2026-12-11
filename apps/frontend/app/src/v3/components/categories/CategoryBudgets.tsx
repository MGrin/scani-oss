import {
  type CategoryBudgetBase,
  type CategoryBudgetComparison,
  type CategoryBudgetRolloverState,
  type CategoryBudgetSet,
  categoryBudgetSetSchema,
} from '@scani/shared';
import { Button } from '@scani/ui/ui/button';
import { Checkbox } from '@scani/ui/ui/checkbox';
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
  baseReady = ready,
  budgetState,
  onMutationIntent,
  onRefresh,
}: {
  month: string;
  rows: CategoryBudgetComparison[];
  ready: boolean;
  baseReady?: boolean;
  budgetState?: CategoryBudgetRolloverState;
  onMutationIntent?: () => void;
  onRefresh: (month: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const categories = trpc.categories.list.useQuery(undefined, { enabled: baseReady });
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
      await onRefresh(destination);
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
  const editingRows =
    budgetState?.status === 'work-limit'
      ? budgetState.bases
      : budgetState?.status === 'ok'
        ? budgetState.rows
        : rows;
  const busy = save.isPending || copy.isPending || refreshing;
  const edit = (row: CategoryBudgetBase | CategoryBudgetComparison) => {
    setExisting(true);
    setRemoving(false);
    setMessage('');
    setDraft({ month, categoryId: row.categoryId, tokenId: row.tokenId, limit: row.limit });
  };
  const previous = new Date(`${month}-01T00:00:00Z`);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  if (!baseReady) return null;
  return (
    <CategoryBudgetRows
      month={month}
      rows={editingRows}
      onEdit={busy || refreshNeeded ? undefined : edit}
    >
      {!ready ? <p role="status">{t('v3.budgets.blocked')}</p> : null}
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
          disabled={busy || refreshNeeded || editingRows.length > 0 || month === '1900-01'}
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
              if (draft) {
                onMutationIntent?.();
                setRefreshNeeded(true);
                save.mutate({ ...draft, limit: removing ? null : draft.limit });
              }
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
                  editingRows.find(
                    (r) => r.categoryId === draft.categoryId && r.tokenId === draft.tokenId
                  )?.tokenName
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
            <div className="space-y-2">
              <label htmlFor="budget-rollover" className="flex min-h-11 items-center gap-2">
                <Checkbox
                  id="budget-rollover"
                  checked={
                    Boolean(
                      editingRows.find(
                        (row) =>
                          row.categoryId === draft.categoryId &&
                          row.tokenId === draft.tokenId &&
                          'rolloverEnabled' in row &&
                          row.rolloverEnabled
                      )
                    ) && draft.rolloverEnabled !== false
                  }
                  disabled={
                    busy ||
                    removing ||
                    !editingRows.some(
                      (row) =>
                        row.categoryId === draft.categoryId &&
                        row.tokenId === draft.tokenId &&
                        'rolloverEnabled' in row &&
                        row.rolloverEnabled
                    )
                  }
                  onCheckedChange={(checked) => {
                    if (checked) {
                      const { rolloverEnabled: _mode, ...base } = draft;
                      setDraft(base);
                    } else setDraft({ ...draft, rolloverEnabled: false });
                  }}
                />
                {t('v3.budgets.rollover')}
              </label>
              <p className="text-caption">{t('v3.budgets.rolloverNote')}</p>
              <p className="text-caption">{t('v3.budgets.rolloverHeld')}</p>
              {draft.rolloverEnabled === false ? (
                <p role="note">{t('v3.budgets.resetWarning')}</p>
              ) : null}
            </div>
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
            onSubmit={() => {
              onMutationIntent?.();
              setRefreshNeeded(true);
              copy.mutate({ month });
            }}
          />
        }
      >
        <p>{t('v3.budgets.copyNote')}</p>
      </FormSheet>
    </CategoryBudgetRows>
  );
}
