import { Check, Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useUiTranslation } from '../../../i18n';
import { cn } from '../../../lib/cn';
import {
  BottomDrawer,
  BottomDrawerBody,
  BottomDrawerContent,
  BottomDrawerHeader,
  DRAWER_SAFE_BOTTOM,
} from '../../../ui/bottom-drawer';
import { Button } from '../../../ui/button';
import { ScrollBody } from '../../../ui/scroll-body';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '../../../ui/sheet';
import { Switch } from '../../../ui/switch';
import { useIsDesktop } from '../../hooks/useMediaQuery';
import type { CsvSeparator } from '../../lib/export/csv';
import {
  availableExportFormats,
  type ExportFormat,
  exportFormatDetail,
  exportFormatLabel,
  readCsvSeparator,
  readExportFormat,
  readHideAmounts,
  writeCsvSeparator,
  writeExportFormat,
  writeHideAmounts,
} from '../../lib/export/format';

/**
 * The one sheet every export in v3 goes through — a list's, the net-worth
 * history's, the whole account's.
 *
 * It asks three questions and no more: **which set**, **which format**, and —
 * only for CSV, only because getting it wrong is invisible until Excel opens
 * the file as a single column — **which separator**. What it refuses to be is a
 * per-surface dialog: a second export sheet is a second place for "filtered by
 * default" to stop being true.
 *
 * **The default set is the narrowed one.** A reader who filtered a list to
 * twelve rows and then pressed Export did not ask for sixty-nine. The wider set
 * is the second option, named and one tap away, never the default.
 *
 * **The count is on the button.** `Export 12 holdings` is where the choice
 * becomes checkable — someone who meant the whole list sees `12` and changes
 * their mind before the file exists rather than after opening it.
 *
 * **A single option is stated, not offered.** An unfiltered list has one set,
 * and a radio group with one choice is a question with one answer.
 *
 * Two shells, one content, as in `RefineSheet` and `PeekSheet`: bottom drawer
 * below `lg`, right-side panel above it.
 */

const EXPORT_SNAP_POINTS = [0.7, 1] as const;

const SEPARATORS: { value: CsvSeparator; labelKey: string; detailKey: string }[] = [
  {
    value: ',',
    labelKey: 'ui.dataView.export.separatorComma',
    detailKey: 'ui.dataView.export.separatorCommaDetail',
  },
  {
    value: ';',
    labelKey: 'ui.dataView.export.separatorSemicolon',
    detailKey: 'ui.dataView.export.separatorSemicolonDetail',
  },
];

function OptionRow({
  label,
  detail,
  active,
  onSelect,
  disabled,
}: {
  label: string;
  detail?: string;
  active: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      aria-pressed={active}
      className={cn(
        'flex w-full items-center gap-3 rounded-md px-3 py-2 text-start',
        'transition-colors duration-fast ease-emphasized hover:bg-surface-hover',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        active ? 'text-foreground' : 'text-muted-foreground'
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body">{label}</span>
        {detail ? <span className="truncate text-caption">{detail}</span> : null}
      </span>
      {active ? <Check className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
    </button>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1 py-3">
      <h3 className="px-3 text-caption font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * A boolean row, for the one control here that changes what the file
 * *contains* rather than how it is written.
 *
 * The switch is the control and the text beside it is a description — not a
 * `<label>` wrapping both. That was the first attempt and it was quietly wrong:
 * `Switch` renders a `<button>`, and a `<label>` does not forward a click to a
 * button in any browser, so the "whole row is tappable" it appeared to buy did
 * not exist. Biome's `noLabelWithoutControl` caught the markup; the behaviour
 * was already broken.
 *
 * So the row states what it does and the switch carries the interaction, with
 * `aria-labelledby` tying the two together so the control announces the same
 * words that are printed next to it.
 */
function ToggleRow({
  id,
  label,
  detail,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  detail: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-start">
      <span className="flex min-w-0 flex-1 flex-col">
        <span id={`${id}-label`} className="text-body text-foreground">
          {label}
        </span>
        <span id={`${id}-detail`} className="text-caption text-muted-foreground">
          {detail}
        </span>
      </span>
      <Switch
        disabled={disabled}
        checked={checked}
        onCheckedChange={onChange}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-detail`}
        className="shrink-0"
      />
    </div>
  );
}

/** One thing the reader could export. `key` is what comes back on the
 *  request; the caller decides what it means. */
export interface ExportScopeOption {
  key: string;
  label: string;
  detail?: string;
}

export interface ExportRequest {
  scope: string;
  format: ExportFormat;
  separator: CsvSeparator;
  /** SC-93 item 3 — withhold every column that discloses value. */
  hideAmounts: boolean;
}

export interface ExportSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What is being exported, lowercase — "holdings", "history". Used in the
   *  sheet's one line of prose and nowhere else. */
  subject: string;
  /** Ordered, first is the default. A single entry renders as a statement
   *  rather than as a choice. */
  scopes: readonly ExportScopeOption[];
  /** The primary button's text, keyed by scope — `Export 12 holdings`. The
   *  caller owns it because only the caller can count what a scope contains. */
  actionLabel: (scope: string) => string;
  /**
   * Whether the chosen scope has nothing to write (SC-116).
   *
   * A function of the scope rather than a flag, because the answer differs
   * between the options: a search matching nothing leaves "These 0 holdings"
   * empty while "All 19 holdings" is fine, and a single disabled button for
   * both would block the way out the sheet is offering.
   */
  disabled?: (scope: string) => boolean;
  /**
   * Which option to start on when the reader has not chosen. Defaults to the
   * first.
   *
   * The net-worth export needs it (SC-97): its options are windows, and the one
   * to start on is **the window on screen**, which is not the first in the list
   * and is not knowable from here.
   */
  defaultScope?: string;
  /**
   * Which formats to offer. Defaults to both.
   *
   * A caller passing one is not narrowing a menu — it is saying the format is
   * not the reader's question here. The whole-account export is the case: its
   * *scopes* are the workbook and the JSON, so a second Format block below them
   * would ask the same question twice and get two answers.
   */
  formats?: readonly ExportFormat[];
  /** Opt in to cancellable preparation and frozen settings. */
  onCancelExport?: () => void;
  onExport: (request: ExportRequest) => Promise<void>;
}

/** The header. Exported for `RefineHeader`'s reason: the sheet itself is a
 *  Radix portal and renders nothing under `renderToStaticMarkup`. */
function ExportHeader({ subject }: { subject: string }) {
  const { t } = useUiTranslation();
  return (
    <div className="flex flex-col gap-0.5">
      <SheetTitle className="text-title">{t('ui.dataView.export.title')}</SheetTitle>
      <SheetDescription className="text-caption">
        {t('ui.dataView.export.subjectDescription', { subject })}
      </SheetDescription>
    </div>
  );
}

export function ExportSections({
  scopes,
  scope,
  onScopeChange,
  formats,
  format,
  onFormatChange,
  separator,
  onSeparatorChange,
  hideAmounts,
  onHideAmountsChange,
  frozen = false,
}: {
  scopes: readonly ExportScopeOption[];
  scope: string;
  onScopeChange: (scope: string) => void;
  formats: readonly ExportFormat[];
  format: ExportFormat;
  onFormatChange: (format: ExportFormat) => void;
  separator: CsvSeparator;
  onSeparatorChange: (separator: CsvSeparator) => void;
  hideAmounts: boolean;
  onHideAmountsChange: (hide: boolean) => void;
  frozen?: boolean;
}) {
  const { t } = useUiTranslation();
  const only = scopes.length === 1 ? scopes[0] : null;

  return (
    <>
      <Group title={t('ui.dataView.export.whatToExport')}>
        {only ? (
          <p className="px-3 text-body text-muted-foreground">
            {only.detail ? `${only.label} — ${only.detail}` : only.label}
          </p>
        ) : (
          scopes.map((option) => (
            <OptionRow
              key={option.key}
              label={option.label}
              detail={option.detail}
              active={scope === option.key}
              disabled={frozen}
              onSelect={() => {
                if (!frozen) onScopeChange(option.key);
              }}
            />
          ))
        )}
      </Group>

      {formats.length > 1 ? (
        <Group title={t('ui.dataView.export.format')}>
          {formats.map((option) => (
            <OptionRow
              key={option}
              label={exportFormatLabel(option)}
              detail={exportFormatDetail(option)}
              active={format === option}
              disabled={frozen}
              onSelect={() => {
                if (!frozen) onFormatChange(option);
              }}
            />
          ))}
        </Group>
      ) : null}

      {format === 'csv' && formats.includes('csv') ? (
        <Group title={t('ui.dataView.export.separator')}>
          {/* Offered rather than guessed at silently, because getting it wrong
              is invisible until Excel opens the file as a single column. The
              default comes from this browser's own number formatting — see
              `defaultCsvSeparator`. Amounts always use a full stop for the
              decimal, whichever separator is chosen. */}
          {SEPARATORS.map((option) => (
            <OptionRow
              key={option.value}
              label={t(option.labelKey)}
              detail={t(option.detailKey)}
              active={separator === option.value}
              disabled={frozen}
              onSelect={() => {
                if (!frozen) onSeparatorChange(option.value);
              }}
            />
          ))}
        </Group>
      ) : null}

      <Group title={t('ui.dataView.export.privacy')}>
        {/* Last, and off by default. It is the only control here that changes
            what the file *contains* rather than how it is written, so it sits
            apart from format and separator — and a reader who never looks at
            this block gets their figures, which is the safe direction to be
            wrong in. */}
        <ToggleRow
          id="export-hide-amounts"
          label={t('ui.dataView.export.hideAmounts')}
          detail={t('ui.dataView.export.hideAmountsDetail')}
          checked={hideAmounts}
          disabled={frozen}
          onChange={(next) => {
            if (!frozen) onHideAmountsChange(next);
          }}
        />
      </Group>
    </>
  );
}

/**
 * The option the sheet opens on when the reader has not chosen one.
 *
 * `defaultScope` wins when it names a real option and is otherwise ignored
 * rather than trusted: the net-worth sheet passes the chart's active range
 * (SC-97), and a range the sheet does not offer must fall back to a live option
 * instead of selecting nothing and disabling the button.
 */
export function initialScope(scopes: readonly ExportScopeOption[], defaultScope?: string): string {
  const preferred = scopes.find((option) => option.key === defaultScope);
  return preferred?.key ?? scopes[0]?.key ?? '';
}

export function ExportSheet({
  open,
  onOpenChange,
  subject,
  scopes,
  actionLabel,
  disabled,
  defaultScope,
  formats = availableExportFormats(),
  onExport,
  onCancelExport,
}: ExportSheetProps) {
  const { t } = useUiTranslation();
  const isDesktop = useIsDesktop();

  const first = initialScope(scopes, defaultScope);
  /**
   * `null` until the reader picks — *not* seeded with the first scope.
   *
   * Seeding it was wrong and shipped wrong: this sheet is mounted with the list
   * rather than on open, so the seed ran while the list was still unfiltered
   * and captured `all`. Applying a filter afterwards changed the options but
   * not the captured value, and `all` was still a valid key, so nothing
   * corrected it — a filtered list exported every row, silently, which is the
   * exact behaviour the ticket exists to prevent. Held as "unchosen", the
   * default is re-derived from the options every render and cannot go stale.
   */
  const [chosen, setChosen] = useState<string | null>(null);
  const [remembered, setFormat] = useState<ExportFormat>(readExportFormat);
  // A remembered CSV against a surface that only writes workbooks would send
  // `csv` to a caller with fifteen sheets to place in one table.
  const format = formats.includes(remembered) ? remembered : (formats[0] as ExportFormat);
  const [separator, setSeparator] = useState<CsvSeparator>(readCsvSeparator);
  const [hideAmounts, setHideAmounts] = useState<boolean>(readHideAmounts);
  const [running, setRunning] = useState(false);
  const epoch = useRef(0);
  const inFlight = useRef<number | null>(null);
  const wasOpen = useRef(open);
  if (wasOpen.current !== open) {
    wasOpen.current = open;
    epoch.current += 1;
    if (onCancelExport) inFlight.current = null;
  }
  const cancelLatest = useRef(onCancelExport);
  cancelLatest.current = onCancelExport;
  useEffect(
    () => () => {
      epoch.current += 1;
      inFlight.current = null;
      cancelLatest.current?.();
    },
    []
  );
  const frozen = Boolean(onCancelExport) && running;
  const changeOpen = (next: boolean) => {
    if (!next) {
      epoch.current += 1;
      if (onCancelExport) {
        inFlight.current = null;
        onCancelExport();
        setRunning(false);
      }
    }
    onOpenChange(next);
  };

  // A scope that no longer exists — the reader cleared the filter while the
  // sheet was open — falls back to the first rather than exporting nothing.
  const scope = chosen && scopes.some((option) => option.key === chosen) ? chosen : first;

  // Closing forgets the choice, so the next open defaults to the narrowed set
  // again. A remembered `all` would quietly outlive the filter it was chosen
  // against.
  useEffect(() => {
    if (!open) {
      setChosen(null);
      if (onCancelExport) {
        setRunning(false);
        onCancelExport();
      }
    }
  }, [open, onCancelExport]);

  const chooseFormat = (next: ExportFormat) => {
    if (onCancelExport && inFlight.current !== null) return;
    setFormat(next);
    writeExportFormat(next);
  };
  const chooseSeparator = (next: CsvSeparator) => {
    if (onCancelExport && inFlight.current !== null) return;
    setSeparator(next);
    writeCsvSeparator(next);
  };
  const chooseHideAmounts = (next: boolean) => {
    if (onCancelExport && inFlight.current !== null) return;
    setHideAmounts(next);
    writeHideAmounts(next);
  };

  const run = async () => {
    if (!open || inFlight.current !== null || disabled?.(scope)) return;
    const runEpoch = epoch.current;
    inFlight.current = runEpoch;
    setRunning(true);
    try {
      await onExport({ scope, format, separator, hideAmounts });
      if (epoch.current === runEpoch) changeOpen(false);
    } finally {
      if (inFlight.current === runEpoch) {
        inFlight.current = null;
        setRunning(false);
      }
    }
  };

  const header = <ExportHeader subject={subject} />;
  const sections = (
    <ExportSections
      scopes={scopes}
      scope={scope}
      onScopeChange={(next) => {
        if (!onCancelExport || inFlight.current === null) setChosen(next);
      }}
      frozen={frozen}
      formats={formats}
      format={format}
      onFormatChange={chooseFormat}
      separator={separator}
      onSeparatorChange={chooseSeparator}
      hideAmounts={hideAmounts}
      onHideAmountsChange={chooseHideAmounts}
    />
  );
  const footer = (
    <div
      className="flex shrink-0 gap-2 border-t border-border px-4 py-3"
      style={{ paddingBottom: `calc(0.75rem + ${DRAWER_SAFE_BOTTOM})` }}
    >
      <Button
        variant="ghost"
        onClick={() => changeOpen(false)}
        disabled={running && !onCancelExport}
      >
        {t('ui.dataView.export.cancel')}
      </Button>
      <Button className="flex-1" onClick={run} disabled={running || disabled?.(scope) === true}>
        {running ? (
          <>
            <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden="true" />
            {t('ui.dataView.export.preparing')}
          </>
        ) : (
          actionLabel(scope)
        )}
      </Button>
    </div>
  );

  if (isDesktop) {
    return (
      <Sheet open={open} onOpenChange={changeOpen}>
        <SheetContent
          side="end"
          className="w-full gap-0 p-0 sm:max-w-md"
          style={{ backgroundColor: 'hsl(var(--surface-2))' }}
        >
          <div className="shrink-0 border-b border-border px-4 pb-4 pe-12 pt-4">{header}</div>
          <ScrollBody className="px-1 py-2">{sections}</ScrollBody>
          {footer}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <BottomDrawer open={open} onOpenChange={changeOpen}>
      <BottomDrawerContent
        snapPoints={EXPORT_SNAP_POINTS}
        expandLabel={t('ui.dataView.export.expand')}
        collapseLabel={t('ui.dataView.export.collapse')}
        closeLabel={t('ui.dataView.export.close')}
        style={{ backgroundColor: 'hsl(var(--surface-2))' }}
      >
        <BottomDrawerHeader className="border-b border-border pb-3">{header}</BottomDrawerHeader>
        <BottomDrawerBody className="px-1 py-2">{sections}</BottomDrawerBody>
        {footer}
      </BottomDrawerContent>
    </BottomDrawer>
  );
}
