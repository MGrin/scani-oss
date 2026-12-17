import { Button } from '@scani/ui/ui/button';
import { Input } from '@scani/ui/ui/input';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAccountCashFunding } from '@/v3/hooks/useAccountCashFunding';
import { formatAccountCashFundingAmount } from '@/v3/lib/account-cash-funding';
import { FiatCurrencyField } from '../form/FiatCurrencyField';
import { FigureVisibilityToggle, useSharedFigureVisibility } from '../home/FigureVisibility';

export function AccountCashFunding({ accountId }: { accountId: string }) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const currentMonth = new Date().toISOString().slice(0, 7);
  const [month, setMonth] = useState(currentMonth);
  const [currencyId, setCurrencyId] = useState('');
  const valid =
    /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month >= '1900-01' && month <= currentMonth;
  const query = useAccountCashFunding(
    { accountId, currencyId, month },
    valid && Boolean(currencyId)
  );
  const visibility = useSharedFigureVisibility();
  const report = query.data;
  return (
    <section
      data-account-cash-funding=""
      aria-labelledby={`${id}-heading`}
      className="space-y-3 border-t border-border p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 id={`${id}-heading`} className="text-label">
          {t('v3.accountCashFunding.title')}
        </h3>
        <FigureVisibilityToggle hidden={visibility.hidden} onToggle={visibility.toggle} />
      </div>
      <p className="text-caption text-muted-foreground">{t('v3.accountCashFunding.scope')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={`${id}-month`}>{t('v3.accountCashFunding.month')}</label>
          <Input
            id={`${id}-month`}
            type="month"
            min="1900-01"
            max={currentMonth}
            value={month}
            onChange={(event) => setMonth(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${id}-currency`}>{t('v3.accountCashFunding.currency')}</label>
          <FiatCurrencyField id={`${id}-currency`} value={currencyId} onChange={setCurrencyId} />
        </div>
      </div>
      {!valid ? (
        <p role="alert">{t('v3.accountCashFunding.invalidMonth')}</p>
      ) : !currencyId ? (
        <p>{t('v3.accountCashFunding.chooseCurrency')}</p>
      ) : query.isError ? (
        <div role="alert">
          <p>{t('v3.accountCashFunding.unavailable')}</p>
          <Button variant="outline" onClick={() => void query.refetch()}>
            {t('v3.accountCashFunding.retry')}
          </Button>
        </div>
      ) : !report ? (
        <p role="status">{t('v3.accountCashFunding.loading')}</p>
      ) : (
        <>
          <p className="text-label">
            {report.status === 'complete'
              ? t('v3.accountCashFunding.complete')
              : t('v3.accountCashFunding.partial')}
          </p>
          {report.status === 'partial' ? (
            <p role="status">{t('v3.accountCashFunding.incomplete')}</p>
          ) : null}
          <p className="text-caption">
            {report.symbol} — {report.name}
          </p>
          <table className="w-full table-fixed text-body">
            <caption className="sr-only">{t('v3.accountCashFunding.title')}</caption>
            <thead>
              <tr>
                <th scope="col" className="text-start">
                  {t('v3.accountCashFunding.measure')}
                </th>
                <th scope="col" className="text-end">
                  {t('v3.accountCashFunding.amount')}
                </th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['incoming', t('v3.accountCashFunding.incoming')],
                  ['outgoing', t('v3.accountCashFunding.outgoing')],
                  ['net', t('v3.accountCashFunding.net')],
                  ['ownedTransferIncoming', t('v3.accountCashFunding.ownedTransferIncoming')],
                  ['ownedTransferOutgoing', t('v3.accountCashFunding.ownedTransferOutgoing')],
                  ['fees', t('v3.accountCashFunding.fees')],
                ] as const
              ).map(([key, label]) => (
                <tr key={key}>
                  <th scope="row" className="py-2 pe-2 text-start font-normal">
                    {label}
                  </th>
                  <td className="break-all py-2 text-end tabular-nums">
                    {visibility.hidden
                      ? t('v3.accountCashFunding.hidden')
                      : formatAccountCashFundingAmount(
                          report.known[key],
                          i18n.resolvedLanguage ?? i18n.language
                        )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-caption text-muted-foreground">{t('v3.accountCashFunding.feeNote')}</p>
          <p className="text-caption">
            {t('v3.accountCashFunding.coverage', {
              unresolved: report.coverage.unresolvedCandidates,
              costs: report.coverage.otherCurrencyCostCandidates,
            })}
          </p>
          <p className="text-caption text-muted-foreground">
            {t('v3.accountCashFunding.snapshot', { at: report.generatedAt })}
          </p>
        </>
      )}
    </section>
  );
}
