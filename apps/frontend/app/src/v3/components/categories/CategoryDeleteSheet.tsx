import type { CategoryBudgetPreview } from '@scani/shared';
import { ChoiceRow } from '@scani/ui/v3/components/ChoiceRow';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { V3_ROUTES } from '../../lib/routes';
import { FormActions, FormSheet } from '../form/FormSheet';
import type { CategoryNodeView } from './CategoryPicker';

export interface CountedCategory extends CategoryNodeView {
  transactionCount: number;
  savedRuleCount?: number;
  children: CountedCategory[];
}

function find(nodes: readonly CountedCategory[], id: string): CountedCategory | null {
  for (const parent of nodes) {
    if (parent.id === id) return parent;
    const child = parent.children.find((node) => node.id === id);
    if (child) return child;
  }
  return null;
}

/**
 * Where a deleted category's rows can go: any other category. Its own children
 * are offered under their bare names, because deleting the parent lifts them
 * to the top level (SC-1652).
 */
export function replacementOptions(
  nodes: readonly CountedCategory[],
  deletingId: string
): { id: string; label: string }[] {
  return nodes.flatMap((parent) => {
    const children = parent.children
      .filter((child) => child.id !== deletingId)
      .map((child) => ({
        id: child.id,
        label: parent.id === deletingId ? child.name : `${parent.name} › ${child.name}`,
      }));
    return parent.id === deletingId
      ? children
      : [{ id: parent.id, label: parent.name }, ...children];
  });
}

export function CategoryDeleteBody({
  nodes,
  categoryId,
  replacementId,
  onReplacement,
  onRules,
}: {
  nodes: readonly CountedCategory[];
  categoryId: string;
  replacementId: string | null;
  onReplacement: (id: string | null) => void;
  onRules?: () => void;
}) {
  const { t } = useTranslation();
  const category = find(nodes, categoryId);
  if (!category) return null;
  return (
    <div className="flex flex-col gap-3">
      {category.savedRuleCount ? (
        <p role="alert" className="text-body">
          <button
            type="button"
            onClick={() => {
              onRules?.();
              document.getElementById('saved-rules')?.scrollIntoView();
            }}
            className="text-start underline"
          >
            {t('v3.categories.rules.inUse', { count: category.savedRuleCount })}
          </button>
        </p>
      ) : null}
      <p className="text-body">
        {t('v3.categories.delete.where', {
          count: category.transactionCount,
          name: category.name,
        })}
      </p>
      {category.children.length > 0 ? (
        <p className="text-body text-muted-foreground">{t('v3.categories.delete.lifted')}</p>
      ) : null}
      <fieldset className="flex flex-col gap-2">
        <legend className="sr-only">{t('v3.categories.delete.legend')}</legend>
        <ChoiceRow
          name="category-delete-destination"
          checked={replacementId === null}
          onSelect={() => onReplacement(null)}
        >
          <span className="text-body">{t('v3.categories.uncategorized')}</span>
        </ChoiceRow>
        {replacementOptions(nodes, categoryId).map((option) => (
          <ChoiceRow
            key={option.id}
            name="category-delete-destination"
            checked={replacementId === option.id}
            onSelect={() => onReplacement(option.id)}
          >
            <span className="text-body">{option.label}</span>
          </ChoiceRow>
        ))}
      </fieldset>
    </div>
  );
}

export function CategoryDeleteSheet({
  nodes,
  categoryId,
  onClose,
  onConfirm,
  pending,
  preview,
  previewError,
  onRetryPreview,
}: {
  nodes: readonly CountedCategory[];
  categoryId: string | null;
  onClose: () => void;
  onConfirm: (
    replacementId: string | undefined,
    cleanup?: { removeBudgets: true; budgetFingerprint: string }
  ) => void;
  preview?: CategoryBudgetPreview;
  previewError?: boolean;
  onRetryPreview?: () => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const [replacementId, setReplacementId] = useState<string | null>(null);
  const category = categoryId ? find(nodes, categoryId) : null;
  const [cleanup, setCleanup] = useState(false);
  return (
    <FormSheet
      open={category !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('v3.categories.delete.title', { name: category?.name ?? '' })}
      description={t('v3.categories.delete.description')}
      footer={
        <FormActions
          submitLabel={t('v3.categories.delete.submit')}
          pendingLabel={t('v3.categories.delete.pending')}
          onSubmit={() =>
            onConfirm(
              replacementId ?? undefined,
              cleanup && preview
                ? { removeBudgets: true, budgetFingerprint: preview.fingerprint }
                : undefined
            )
          }
          onCancel={onClose}
          blockers={
            category?.savedRuleCount
              ? [t('v3.categories.rules.inUse', { count: category.savedRuleCount })]
              : !preview
                ? [t('v3.budgets.previewRequired')]
                : preview.count && !cleanup
                  ? [t('v3.budgets.cleanupRequired')]
                  : []
          }
          pending={pending}
          error={null}
        />
      }
    >
      {!preview ? (
        <p role="status">
          {t(previewError ? 'v3.budgets.previewFailed' : 'v3.budgets.previewRequired')}
          {previewError ? (
            <button type="button" className="min-h-11 underline" onClick={onRetryPreview}>
              {t('v3.spending.retry')}
            </button>
          ) : null}
        </p>
      ) : preview.count > 0 ? (
        <div className="space-y-2">
          <label className="flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={cleanup}
              disabled={pending}
              onChange={(event) => setCleanup(event.target.checked)}
            />
            {t('v3.budgets.cleanup', { total: preview.count })}
          </label>
          <div className="flex flex-wrap gap-2">
            {preview.months.map((month) => (
              <Link
                key={month}
                className="min-h-11 content-center underline"
                to={`${V3_ROUTES.categorySpending}?month=${month}`}
              >
                {month}
              </Link>
            ))}
          </div>
        </div>
      ) : null}
      {categoryId ? (
        <CategoryDeleteBody
          nodes={nodes}
          categoryId={categoryId}
          replacementId={replacementId}
          onReplacement={(id) => {
            setReplacementId(id);
            setCleanup(false);
          }}
          onRules={onClose}
        />
      ) : null}
    </FormSheet>
  );
}
