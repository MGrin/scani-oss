import type { CategoryBudgetBase, CategoryBudgetComparison } from '@scani/shared';
import { Button } from '@scani/ui/ui/button';
import { Block } from '@scani/ui/v3/components/Block';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { V3_ROUTES } from '../../lib/routes';

export function CategoryBudgetRows({
  month,
  rows,
  onEdit,
  children,
}: {
  month: string;
  rows: (CategoryBudgetBase | CategoryBudgetComparison)[];
  onEdit?: (row: CategoryBudgetBase | CategoryBudgetComparison) => void;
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
                {'count' in row && row.count > 0 ? (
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
                  <span>
                    {'rolloverEnabled' in row ? t('v3.budgets.base') : t('v3.budgets.limit')}:{' '}
                  </span>
                  <code dir="ltr">{row.limit}</code> {row.symbol}
                </p>
                {'rolloverEnabled' in row ? (
                  <p className="text-caption">
                    {t('v3.budgets.rollover')}:{' '}
                    {t(row.rolloverEnabled ? 'v3.budgets.enabled' : 'v3.budgets.disabled')}
                  </p>
                ) : null}
                {'carryIn' in row &&
                typeof row.carryIn === 'string' &&
                'available' in row &&
                typeof row.available === 'string' ? (
                  <>
                    <p className="break-all">
                      {t('v3.budgets.carry')}: <code dir="ltr">{row.carryIn}</code> {row.symbol}
                    </p>
                    <p className="break-all">
                      {t('v3.budgets.available')}: <code dir="ltr">{row.available}</code>{' '}
                      {row.symbol}
                    </p>
                    {'chainStartMonth' in row && 'chainMonthCount' in row ? (
                      <p className="text-caption">
                        {t('v3.budgets.chain', {
                          month: row.chainStartMonth,
                          count: row.chainMonthCount,
                        })}
                      </p>
                    ) : null}
                    <p className="text-caption">{t('v3.budgets.live')}</p>
                    {'rolloverEnabled' in row &&
                    row.rolloverEnabled &&
                    'chainMonthCount' in row &&
                    row.chainMonthCount === 1 ? (
                      <p className="text-caption">{t('v3.budgets.missing')}</p>
                    ) : null}
                  </>
                ) : null}
                {'actual' in row ? (
                  <>
                    <p className="break-all">
                      {t('v3.budgets.spent')}: <code dir="ltr">{row.actual}</code> {row.symbol}
                    </p>
                    <p className="break-all">
                      {t(row.remaining.startsWith('-') ? 'v3.budgets.over' : 'v3.budgets.left')}:{' '}
                      <code dir="ltr">{row.remaining}</code> {row.symbol}
                    </p>
                  </>
                ) : null}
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
