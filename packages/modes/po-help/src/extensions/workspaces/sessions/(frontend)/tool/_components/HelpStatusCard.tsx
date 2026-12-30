import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  CheckIcon,
  collapseLines,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  SectionLabel,
  toolTone,
} from '@agimon-ai/po-web-components';

import {
  HELP_LIST_LIMIT,
  HELP_PREVIEW_LINES,
  type HelpCapabilityRow,
  type HelpFigure,
  helpFigures,
  helpHasDetail,
  helpHeadline,
  helpOutputLines,
  helpStateNote,
  type HelpStatusView,
  helpToolView,
  type SetupReportView,
} from '../_lib/helpStatusView';

/** The summary kept while there is no report to summarise. */

const FIGURE_TONE: Record<HelpFigure['tone'], string> = {
  text: 'truncate text-lg font-semibold tabular-nums text-po-hi',
  warning: 'truncate text-lg font-semibold tabular-nums text-po-yellow',
  error: 'truncate text-lg font-semibold tabular-nums text-po-red',
};

/**
 * The help_status and diagnose_setup timeline item. The report is laid out
 * from the shared view model the native card uses: the outcome in the
 * header, key figures in the body, and the lists on expand. Output that does
 * not parse keeps its raw lines. A failed call shows only its reason in red;
 * the header carries the failure.
 */
export function HelpStatusCard({ toolName, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const tone = toolTone({ running, isError });
  const view = running || isError ? null : helpToolView(output);
  if (view !== null && view.kind !== 'text') return <ReportCard toolName={toolName} tone={tone} view={view} />;
  const lines = view?.lines ?? helpOutputLines(output);
  if (isError) {
    return (
      <MessageItem tone={tone}>
        <MessageItemHeader title={toolName}>
          <span className="min-w-0 truncate text-po-faint">{t('help.ui.helpDiagnostics', 'Help diagnostics')}</span>
        </MessageItemHeader>
        {lines.length > 0 ? (
          <MessageItemBody>
            <p className="whitespace-pre-wrap break-words text-po-red">{lines.join('\n')}</p>
          </MessageItemBody>
        ) : null}
      </MessageItem>
    );
  }
  const rows = lines.map((line) => ({ text: line, tone: 'text' as const }));
  return (
    <MessageItem tone={tone} expandable={rows.length > HELP_PREVIEW_LINES}>
      {({ expanded }) => {
        const shown = collapseLines(rows, HELP_PREVIEW_LINES, expanded);
        return (
          <>
            <MessageItemHeader title={toolName}>
              <span className="min-w-0 truncate text-po-faint">{t('help.ui.helpDiagnostics', 'Help diagnostics')}</span>
            </MessageItemHeader>
            {shown.shown.length > 0 || running ? (
              <MessageItemBody>
                <MessageLines lines={shown.shown} />
                {shown.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('help.ui.moreLines', '{count} more lines', { count: shown.hidden })}
                  </MessageItemStatus>
                ) : null}
                {running ? (
                  <MessageItemStatus tone="running">
                    {t('help.ui.inspectingThisSession', 'Inspecting this session')}
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}

function ReportCard({
  toolName,
  tone,
  view,
}: {
  toolName: string;
  tone: ReturnType<typeof toolTone>;
  view: HelpStatusView | SetupReportView;
}) {
  const t = useT();
  const figures = helpFigures(view, t);
  const note = view.kind === 'status' ? helpStateNote(view, t) : undefined;
  return (
    <MessageItem tone={tone} expandable={helpHasDetail(view)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <span data-testid={`tool-call-${toolName}`} className="min-w-0 flex-1 truncate text-po-text">
              {helpHeadline(view, t)}
            </span>
          </MessageItemHeader>
          <MessageItemBody data-testid={`tool-result-${toolName}`} className="flex flex-col gap-4">
            {note !== undefined ? <p className="text-sm text-po-dim">{note}</p> : null}
            {figures.length > 0 ? (
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {figures.map((figure) => (
                  <div key={figure.label} className="flex min-w-0 flex-col gap-0.5">
                    <dt className="truncate text-sm text-po-dim">{figure.label}</dt>
                    <dd className={FIGURE_TONE[figure.tone]}>{figure.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {expanded ? view.kind === 'status' ? <StatusDetail view={view} /> : <SetupDetail view={view} /> : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}

function StatusDetail({ view }: { view: HelpStatusView }) {
  const t = useT();
  return (
    <>
      {view.packages.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionLabel>{t('help.ui.failedPackages', 'Failed packages')}</SectionLabel>
          {view.packages.map((entry, index) => (
            <div key={`${entry.packageName}-${String(index)}`} className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 shrink truncate font-mono text-sm text-po-text">{entry.packageName}</span>
                {entry.stage !== undefined ? (
                  <span className="min-w-0 flex-1 truncate text-right text-sm text-po-faint">
                    {entry.stage}
                    {entry.scope !== undefined ? ` · ${entry.scope}` : ''}
                  </span>
                ) : null}
              </div>
              {entry.reason !== undefined ? <p className="break-words text-sm text-po-red">{entry.reason}</p> : null}
              {entry.previous !== undefined ? (
                <p className="text-sm text-po-faint">
                  {t('help.ui.previousBuild', 'Previous build {build}', { build: entry.previous })}
                </p>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      {view.diagnostics.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionLabel>{t('help.ui.diagnostics', 'Diagnostics')}</SectionLabel>
          {view.diagnostics.map((entry, index) => (
            <div key={`${entry.code}-${String(index)}`} className="flex min-w-0 items-center gap-2">
              <Badge tone="yellow" size="xs" className="shrink-0 font-mono">
                {entry.code}
              </Badge>
              {entry.source !== undefined ? (
                <span className="min-w-0 flex-1 truncate text-right font-mono text-sm text-po-dim">{entry.source}</span>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      <CapabilityList label={t('help.ui.skills', 'Skills')} rows={view.skills} />
      <CapabilityList label={t('help.ui.tools', 'Tools')} rows={view.tools} />
      {view.truncated ? (
        <p className="text-sm text-po-faint">
          {t('help.ui.theToolCappedItsListsMoreExist', 'The tool capped its lists; more exist.')}
        </p>
      ) : null}
    </>
  );
}

function CapabilityList({ label, rows }: { label: string; rows: HelpCapabilityRow[] }) {
  const t = useT();
  if (rows.length === 0) return null;
  const shown = rows.slice(0, HELP_LIST_LIMIT);
  return (
    <section className="flex flex-col gap-2">
      <SectionLabel>{label}</SectionLabel>
      <ul className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
        {shown.map((row, index) => (
          <li key={`${row.name}-${String(index)}`} className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={
                  row.active
                    ? 'min-w-0 shrink truncate font-mono text-sm text-po-text'
                    : 'min-w-0 shrink truncate font-mono text-sm text-po-dim'
                }
              >
                {row.name}
              </span>
              {!row.active ? (
                <Badge size="xs" className="shrink-0">
                  {row.reason ?? t('help.ui.inactive', 'inactive')}
                </Badge>
              ) : null}
              {row.source !== undefined ? (
                <span className="min-w-0 flex-1 truncate text-right text-sm text-po-faint">{row.source}</span>
              ) : null}
            </div>
            {row.description && <p className="text-sm text-po-dim">{row.description}</p>}
          </li>
        ))}
      </ul>
      {rows.length > shown.length ? (
        <p className="text-sm text-po-faint">
          {t('help.ui.moreItems', 'and {count} more', { count: rows.length - shown.length })}
        </p>
      ) : null}
    </section>
  );
}

function SetupDetail({ view }: { view: SetupReportView }) {
  const t = useT();
  const selection = [
    ...(view.preset !== undefined ? [t('help.ui.selectedMode', 'mode {name}', { name: view.preset })] : []),
    ...view.domains.map((domain) => t('help.ui.selectedDomain', 'domain {name}', { name: domain })),
    ...(view.profile !== undefined ? [t('help.ui.selectedProfile', 'profile {name}', { name: view.profile })] : []),
  ];
  return (
    <>
      {selection.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionLabel>{t('help.ui.selection', 'Selection')}</SectionLabel>
          <div className="flex flex-wrap items-center gap-2">
            {selection.map((item) => (
              <Badge key={item} size="xs">
                {item}
              </Badge>
            ))}
          </div>
        </section>
      ) : null}
      {view.checks.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionLabel>{t('help.ui.checks', 'Checks')}</SectionLabel>
          <ul className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            {view.checks.map((check) => (
              <li key={check.area} className="flex min-w-0 flex-col gap-0.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-sm text-po-text">{check.area}</span>
                  {check.passed ? (
                    <CheckIcon aria-label={t('help.ui.passed', 'passed')} className="size-3.5 shrink-0 text-po-green" />
                  ) : (
                    <span className="shrink-0 text-sm text-po-red">
                      {check.problemCount === undefined
                        ? t('help.ui.checkFailed', 'failed')
                        : check.problemCount === 1
                          ? t('help.ui.oneProblem', '{count} problem', { count: check.problemCount })
                          : t('help.ui.problems', '{count} problems', { count: check.problemCount })}
                    </span>
                  )}
                </div>
                {!check.passed && check.guidance !== undefined ? (
                  <span className="truncate text-sm text-po-faint">
                    {t('help.ui.guide', 'Guide:')}
                    {check.guidance}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {view.skipped.length > 0 ? (
        <section className="flex flex-col gap-2">
          <SectionLabel>{t('help.ui.skipped', 'Skipped')}</SectionLabel>
          {view.skipped.map((item) => (
            <p key={item} className="text-sm text-po-yellow">
              {item}
            </p>
          ))}
        </section>
      ) : null}
      {view.limitations !== undefined ? <p className="text-sm text-po-faint">{view.limitations}</p> : null}
    </>
  );
}
