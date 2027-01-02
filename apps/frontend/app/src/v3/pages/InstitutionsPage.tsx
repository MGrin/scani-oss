import { useDocumentTitle } from '@scani/ui/hooks/useDocumentTitle';
import { PageHeader, PageLayout } from '@scani/ui/v3/components/PageLayout';
import { mergeQueries } from '@scani/ui/v3/lib/query-state';
import { useTranslation } from 'react-i18next';
import { useBaseCurrency } from '@/contexts/BaseCurrencyContext';
import { trpc } from '@/lib/trpc';
import { InstitutionsList } from '../components/entities/InstitutionsList';
import { UnusedInstitutions } from '../components/entities/UnusedInstitutions';
import type { InstitutionRow } from '../lib/accounts';

/**
 * Where the portfolio is held.
 *
 * An institution has nothing on it a user edits. The one write here removes
 * an institution the user typed in, once its last account is gone; those are
 * not in the list, which holds only institutions with accounts.
 */
export function InstitutionsPage() {
  const { t } = useTranslation();
  useDocumentTitle(t('v3.entities.institution.pageTitle'));
  const institutionsQuery = trpc.institutions.getByUserIdWithSummary.useQuery();
  // Not merged into the list's state: the list must not fail with this extra.
  const unusedQuery = trpc.institutions.listRemovable.useQuery();
  const typesQuery = trpc.institutionTypes.getAll.useQuery();
  const { symbol: currency } = useBaseCurrency();

  return (
    <PageLayout measure="wide">
      <PageHeader title={t('v3.entities.institution.pageTitle')} />
      <InstitutionsList
        institutions={(institutionsQuery.data ?? []) as InstitutionRow[]}
        currency={currency}
        types={typesQuery.data}
        query={mergeQueries(institutionsQuery)}
      />
      <UnusedInstitutions institutions={unusedQuery.data ?? []} />
    </PageLayout>
  );
}
