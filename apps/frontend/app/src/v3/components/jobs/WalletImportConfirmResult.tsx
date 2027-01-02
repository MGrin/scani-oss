import { Button } from '@scani/ui/ui/button';
import { Block } from '@scani/ui/v3/components/Block';
import { DataRow, DataRowList } from '@scani/ui/v3/components/DataRow';
import { Numeric } from '@scani/ui/v3/components/Numeric';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { V3_ROUTES } from '../../lib/routes';
import { readWalletConfirm } from '../../lib/wallet-import';
import { JobIssueList } from './JobIssueList';

/** What a confirmed wallet review wrote, and the way to it. */
export function WalletImportConfirmResult({ result }: { result: unknown }) {
  const { t } = useTranslation();
  const view = readWalletConfirm(result);
  const Icon = view.errors.length > 0 ? AlertTriangle : CheckCircle2;

  return (
    <div className="flex flex-col gap-4">
      <Block className="flex flex-col">
        <div className="flex items-center gap-2 px-4 pt-4">
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-title">{t('v3.jobs.wallet.confirmed.title')}</h2>
        </div>
        <DataRowList className="mt-3 border-t border-border">
          <DataRow
            label={t('v3.jobs.wallet.imported.holdings')}
            value={<Numeric value={view.holdingsCreated} format="plain" decimals={0} />}
          />
          <DataRow
            label={t('v3.jobs.wallet.imported.accounts')}
            value={<Numeric value={view.accountsCreated} format="plain" decimals={0} />}
          />
        </DataRowList>
        <div className="border-t border-border p-4">
          <Button asChild variant="outline">
            <Link to={V3_ROUTES.holdings}>{t('v3.jobs.review.viewHoldings')}</Link>
          </Button>
        </div>
      </Block>

      <JobIssueList
        title={t('v3.jobs.wallet.confirmJob.notImported', { count: view.errors.length })}
        lines={view.errors}
        cap={10}
      />
    </div>
  );
}
