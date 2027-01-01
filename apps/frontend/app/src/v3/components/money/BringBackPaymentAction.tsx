import { showError, showSuccess } from '@scani/ui/ui/use-toast';
import { ConfirmAction } from '@scani/ui/v3/components/ConfirmAction';
import { Undo2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trpc } from '@/lib/trpc';
import { bringBackConsequence } from '../../lib/money';

interface BringBackPaymentActionProps {
  paymentId: string;
  status: string;
  endDate: string | null;
}

/**
 * Undo an end, from the payment's peek sheet. Shown only on an ended payment,
 * where `PaymentStatusToggle` and `EndPaymentAction` both render nothing.
 */
export function BringBackPaymentAction({
  paymentId,
  status,
  endDate,
}: BringBackPaymentActionProps) {
  const { t } = useTranslation();
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);

  const mutation = trpc.payments.bringBack.useMutation({
    onSuccess: () => {
      setOpen(false);
      showSuccess(t('v3.money.bringBack.done'));
      void utils.payments.invalidate();
    },
    onError: (error) => showError(error, t('v3.money.bringBack.pending')),
  });

  if (status !== 'ended') return null;

  return (
    <ConfirmAction
      label={
        <>
          <Undo2 className="me-2 size-4" aria-hidden="true" />
          {t('v3.money.bringBack.trigger')}
        </>
      }
      confirmLabel={t('v3.money.bringBack.confirm')}
      open={open}
      onOpenChange={setOpen}
      isPending={mutation.isPending}
      consequence={bringBackConsequence(endDate, t)}
      onConfirm={() => mutation.mutate({ paymentId })}
    />
  );
}
