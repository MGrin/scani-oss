import type { CategorySpendingInput } from '@scani/shared';
import { uiI18n } from '@scani/ui/i18n';
import { Button } from '@scani/ui/ui/button';
import { showError, showSuccess } from '@scani/ui/ui/use-toast';
import { type ExportRequest, ExportSheet } from '@scani/ui/v3/components/data-view/ExportSheet';
import { useSheetRoute } from '@scani/ui/v3/hooks/useSheetRoute';
import { describeDownload, downloadFile, exportFileName } from '@scani/ui/v3/lib/export/download';
import { toExportBlob } from '@scani/ui/v3/lib/export/format';
import { Download } from 'lucide-react';
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthIdentity } from '@/contexts/auth-context';
import { resolveUiLocale } from '@/i18n/resolve-ui-locale';
import type { OwnedSpendingReport } from '../../hooks/useCategorySpendingReport';
import {
  CategorySpendingExportError,
  categorySpendingExportRows,
  categorySpendingExportWorkbook,
} from '../../lib/category-spending-export';

export function CategorySpendingExport({
  input,
  envelope,
  ready,
  routeScope,
  cancelRef,
}: {
  input: CategorySpendingInput;
  envelope?: OwnedSpendingReport;
  ready: boolean;
  routeScope: string;
  cancelRef?: MutableRefObject<(() => void) | null>;
}) {
  const { t, i18n } = useTranslation();
  const auth = useAuthIdentity();
  const sheet = useSheetRoute('export:category-spending');
  const open = sheet.isOpen;
  const closing = useRef(false);
  if (!open) closing.current = false;
  const closeSheet = useRef(() => {});
  const [, rerender] = useState(0);
  const generation = useRef(0);
  const changingLanguages = useRef(new Set<unknown>());
  const attempt = useRef<AbortController | null>(null);
  const context = `${routeScope}:${JSON.stringify(input)}:${auth?.identityRevision}:${auth?.status}:${auth?.isDemo}`;
  const liveContext = useRef(context);
  liveContext.current = `${context}:${open}`;
  const cancel = useCallback(() => {
    generation.current += 1;
    attempt.current?.abort();
    attempt.current = null;
  }, []);
  if (cancelRef) cancelRef.current = cancel;
  closeSheet.current = () => {
    cancel();
    if (!open || closing.current) return;
    closing.current = true;
    sheet.close();
  };
  const previousScope = useRef(context);
  useEffect(() => {
    if (previousScope.current !== context) {
      previousScope.current = context;
      closeSheet.current();
    }
  }, [context]);
  useEffect(() => {
    if (!open) cancel();
    return cancel;
  }, [open, cancel]);
  useEffect(() => {
    const change = () => {
      cancel();
      closeSheet.current();
      rerender((value) => value + 1);
    };
    const subscriptions = [i18n, uiI18n].map((instance) => {
      const begin = () => {
        changingLanguages.current.add(instance);
        change();
      };
      const end = () => {
        changingLanguages.current.delete(instance);
        change();
      };
      instance.on('languageChanging', begin);
      instance.on('languageChanged', end);
      return () => {
        instance.off('languageChanging', begin);
        instance.off('languageChanged', end);
      };
    });
    return () => {
      cancel();
      for (const unsubscribe of subscriptions) unsubscribe();
    };
  }, [i18n, cancel]);
  const locale = () => {
    const match = resolveUiLocale(
      i18n.language,
      i18n.languages,
      (code) => i18n.getResourceBundle(code, 'translation')?.ui
    );
    return i18n.isInitialized &&
      uiI18n.isInitialized &&
      changingLanguages.current.size === 0 &&
      match &&
      uiI18n.resolvedLanguage === match.code &&
      uiI18n.hasResourceBundle(match.code, 'translation')
      ? match.code
      : null;
  };
  const eligible = () => {
    const now = auth?.getIdentity();
    return (
      !auth?.isDemo &&
      auth?.status === 'authenticated' &&
      !auth.logoutPending &&
      now?.eligible &&
      envelope?.ownerId === now.ownerId &&
      envelope?.authRevision === now.revision &&
      auth.user?.id === now.ownerId &&
      auth.session?.user.id === now.ownerId &&
      JSON.stringify(envelope.input) === JSON.stringify(input) &&
      !input.accountId &&
      !input.detail
    );
  };
  let rowCount = 0;
  let invalid = false;
  if (envelope && ready) {
    try {
      rowCount = categorySpendingExportRows(input, envelope.report).length;
    } catch {
      invalid = true;
    }
  }
  const available = ready && eligible() && locale() !== null && !invalid && rowCount > 0;
  const run = async ({ format, separator, hideAmounts, scope }: ExportRequest) => {
    if (
      attempt.current ||
      !available ||
      !eligible() ||
      !envelope ||
      scope !== input.month ||
      (format !== 'csv' && format !== 'xlsx')
    )
      return;
    const language = locale();
    if (!language) return;
    const fixedT = i18n.getFixedT(language);
    const controller = new AbortController();
    attempt.current = controller;
    const token = ++generation.current;
    const current = () =>
      !controller.signal.aborted &&
      generation.current === token &&
      liveContext.current === `${context}:true` &&
      eligible() &&
      locale() === language;
    try {
      const workbook = categorySpendingExportWorkbook(input, envelope.report, fixedT, {
        format,
        hideAmounts,
      });
      const name = exportFileName(`spending-${input.month}-all-accounts`, format, {
        date: workbook.provenance.generatedAt,
      });
      const blob = await toExportBlob(workbook, format, separator);
      if (!current()) return;
      const result = await downloadFile(blob, name, controller.signal);
      if (!current()) return;
      if (result.completed) {
        const said = describeDownload(result, name, fixedT('v3.spending.export.subject'));
        showSuccess(said.message, said.title);
      }
    } catch (error) {
      if (!current()) return;
      const key =
        error instanceof CategorySpendingExportError && error.code === 'precision'
          ? 'precisionError'
          : 'failed';
      showError(fixedT(`v3.spending.export.${key}`));
    } finally {
      if (generation.current === token) attempt.current = null;
    }
  };
  if (auth?.isDemo) return null;
  return (
    <div className="min-w-0 space-y-2">
      <Button
        variant="outline"
        size="icon"
        aria-label={t('v3.spending.export.trigger')}
        aria-describedby={
          input.accountId || input.detail ? 'spending-export-overview-only' : undefined
        }
        disabled={!available}
        onClick={() => {
          if (available) sheet.open();
        }}
      >
        <Download className="h-4 w-4" aria-hidden="true" />
      </Button>
      {ready && envelope && !invalid && rowCount === 0 ? (
        <p className="text-caption text-muted-foreground">{t('v3.spending.export.empty')}</p>
      ) : null}
      <ExportSheet
        open={open && !input.accountId && !input.detail}
        onOpenChange={(next) => {
          if (!next) closeSheet.current();
          else sheet.open();
        }}
        subject={t('v3.spending.export.subject')}
        scopes={[
          { key: input.month, label: t('v3.spending.export.scope', { month: input.month }) },
        ]}
        actionLabel={() => t('v3.spending.export.action', { count: rowCount })}
        disabled={() => !available}
        formats={['csv', 'xlsx']}
        onExport={run}
        onCancelExport={cancel}
      />
    </div>
  );
}
