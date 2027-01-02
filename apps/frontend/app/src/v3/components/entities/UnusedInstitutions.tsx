import { showError, showSuccess } from '@scani/ui/ui/use-toast';
import { Block, BlockHeader } from '@scani/ui/v3/components/Block';
import { ConfirmAction } from '@scani/ui/v3/components/ConfirmAction';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trpc } from '@/lib/trpc';
import { InstitutionMark } from './InstitutionMark';

interface UnusedInstitution {
  id: string;
  name: string;
  website: string | null;
}

/** Institutions the user typed in that no account is held at any more. */
export function UnusedInstitutions({ institutions }: { institutions: UnusedInstitution[] }) {
  const { t } = useTranslation();
  if (institutions.length === 0) return null;
  return (
    <Block>
      <BlockHeader title={t('v3.entities.institution.unused.title')} />
      <p className="px-4 pb-3 text-caption text-muted-foreground">
        {t('v3.entities.institution.unused.body')}
      </p>
      <ul className="flex flex-col divide-y divide-border border-t border-border">
        {institutions.map((institution) => (
          <UnusedInstitutionRow key={institution.id} institution={institution} />
        ))}
      </ul>
    </Block>
  );
}

function UnusedInstitutionRow({ institution }: { institution: UnusedInstitution }) {
  const { t } = useTranslation();
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const { name } = institution;

  const remove = trpc.institutions.remove.useMutation({
    onSuccess: () => showSuccess(t('v3.entities.institution.unused.removed', { name })),
    onError: (error) => {
      const context = t('v3.entities.institution.unused.removeFailed', { name });
      switch (error.data?.code) {
        case 'CONFLICT':
          return showError(t('v3.entities.institution.unused.hasAccounts'), context);
        case 'PRECONDITION_FAILED':
          return showError(t('v3.entities.institution.unused.inUse'), context);
        case 'FORBIDDEN':
          return showError(t('v3.entities.institution.unused.shared'), context);
        default:
          return showError(error, context);
      }
    },
    onSettled: () => {
      setOpen(false);
      void utils.institutions.invalidate();
    },
  });

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
      <InstitutionMark name={name} institution={institution} size="size-5" />
      <p className="min-w-0 flex-1 truncate text-label">{name}</p>
      <ConfirmAction
        label={
          <>
            <Trash2 className="me-2 size-4" aria-hidden="true" />
            {t('v3.entities.institution.unused.remove')}
          </>
        }
        triggerClassName="text-destructive hover:text-destructive"
        confirmLabel={t('v3.entities.institution.unused.removeNamed', { name })}
        consequence={t('v3.entities.institution.unused.consequence', { name })}
        destructive
        open={open}
        onOpenChange={setOpen}
        isPending={remove.isPending}
        onConfirm={() => remove.mutate({ id: institution.id })}
      />
    </li>
  );
}
