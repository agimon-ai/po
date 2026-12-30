import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  CodeBlock,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';
import { useMemo, useState } from 'react';

import type { LogsinkCardSummary } from '../_lib/logsinkToolRender';

const MAX_COLLAPSED_EVIDENCE_LINES = 40;

function ExpandedEvidence({ formatEvidence }: { formatEvidence: () => string }) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const evidenceText = useMemo(() => formatEvidence(), [formatEvidence]);
  const totalLines = useMemo(() => (evidenceText.length === 0 ? 0 : evidenceText.split('\n').length), [evidenceText]);
  const isClamped = totalLines > MAX_COLLAPSED_EVIDENCE_LINES && !showAll;

  return (
    <div className="flex flex-col gap-2">
      <div className={isClamped ? 'max-h-96 overflow-hidden' : undefined}>
        <CodeBlock text={evidenceText} className="language-json" />
      </div>
      {totalLines > MAX_COLLAPSED_EVIDENCE_LINES ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-po-dim">
          <span>
            {isClamped
              ? t(
                  'log.ui.showingClampedEvidenceLines',
                  'Showing {shown} of {total} retained lines · Copy copies all {total} retained lines',
                  { shown: MAX_COLLAPSED_EVIDENCE_LINES, total: totalLines },
                )
              : t('log.ui.showingAllEvidenceLines', 'Showing all {total} retained lines', { total: totalLines })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-8"
            onClick={() => setShowAll((prev) => !prev)}
            data-testid="logsink-evidence-toggle"
          >
            {isClamped
              ? t('log.ui.showAllLines', 'Show all {total} lines', { total: totalLines })
              : t('log.ui.showFirstLines', 'Show first {shown} lines', { shown: MAX_COLLAPSED_EVIDENCE_LINES })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function LogsinkToolCardView({
  toolName,
  running,
  isError,
  openSettings,
  fixture,
  defaultExpanded = false,
}: Pick<ToolMessageRenderProps, 'toolName' | 'running' | 'isError' | 'openSettings'> & {
  fixture: LogsinkCardSummary;
  defaultExpanded?: boolean;
}) {
  const t = useT();
  const missing = fixture.state === 'missing';
  const unavailable = fixture.state === 'unavailable';
  return (
    <MessageItem
      tone={missing || unavailable ? 'neutral' : toolTone({ running, isError })}
      expandable={fixture.hasEvidence}
      defaultExpanded={defaultExpanded}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader
            title={toolName}
            badge={
              isError ? t('log.ui.queryFailed', 'Query failed') : missing ? t('log.ui.noData', 'No data') : undefined
            }
          >
            <span className="truncate text-po-dim max-sm:hidden">{fixture.scope}</span>
          </MessageItemHeader>
          <MessageItemBody className="flex flex-col gap-3">
            <p className="break-words text-sm text-po-dim sm:hidden">{fixture.scope}</p>
            <div className="flex flex-col gap-1">
              <p className="text-base font-semibold text-po-hi">{fixture.heading}</p>
              {fixture.summary ? <p className="text-base text-po-text">{fixture.summary}</p> : null}
              {fixture.coverage ? <p className="text-sm text-po-dim">{fixture.coverage}</p> : null}
            </div>
            {fixture.tools ? (
              <div className="flex flex-col gap-2 border-t border-po-border-soft pt-3">
                {fixture.tools.map((tool) => (
                  <p key={tool.name} className="flex flex-wrap items-center gap-4 text-base">
                    <span className="font-mono text-po-text">{tool.name}</span>
                    <span className="text-po-dim">
                      {t('log.ui.occurrences', '{count} occurrences', { count: tool.count })}
                    </span>
                  </p>
                ))}
              </div>
            ) : null}
            {fixture.note ? <p className="text-sm text-po-dim">{fixture.note}</p> : null}
            {running ? (
              <MessageItemStatus tone="running">{t('log.ui.readingTelemetry', 'Reading telemetry')}</MessageItemStatus>
            ) : null}
            {openSettings !== undefined ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-9"
                  onClick={() => openSettings('metrics')}
                  data-testid="logsink-open-host-metrics"
                >
                  {t('log.ui.openHostMetrics', 'Open host metrics')}
                </Button>
              </div>
            ) : null}
            {fixture.hasEvidence ? (
              <div className="flex flex-col gap-3 border-t border-po-border-soft pt-3">
                <MessageItemStatus expands glyph={expanded ? '⌄' : '›'} className="text-sm text-po-dim">
                  {expanded ? t('log.ui.hideEvidence', 'Hide evidence') : t('log.ui.showEvidence', 'Show evidence')}
                </MessageItemStatus>
                {expanded ? <ExpandedEvidence formatEvidence={fixture.formatEvidence} /> : null}
              </div>
            ) : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}
