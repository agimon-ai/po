import { formatCollisionAwareShortIds } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  ArrowRightIcon,
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  StatusBadge,
  type StatusTone,
  toolTone,
} from '@agimon-ai/po-web-components';

import { agentThreadTab } from '../../_components/AgentThreadPanel';
import { subagentsTab } from '../../_components/SubagentsPanel';
import { subagents } from '../../_lib/subagentsStore';
import {
  COLLAPSED_RESULT_ROWS,
  shapeResult,
  stubRunFromRow,
  subagentStateLabel,
  teamActionLabel,
  subagentCallDetail,
  subagentResultView,
  type SubagentRow,
  type SubagentRowTone,
} from '../_lib/toolText';

const CLOSING = (t: (key: string, fallback: string) => string) =>
  ({
    running: { tone: 'running', text: t('team.ui.running', 'Running') },
    failed: { tone: 'error', text: t('team.ui.failed', 'Failed') },
    done: { tone: 'ok', text: t('team.ui.done', 'Done') },
  }) as const;

const ROW_BADGE: Record<SubagentRowTone, StatusTone> = {
  ok: 'ok',
  error: 'error',
  running: 'running',
  idle: 'neutral',
};

const STATUS_TONE: Record<SubagentRowTone, StatusTone> = {
  ok: 'ok',
  error: 'error',
  running: 'running',
  idle: 'ok',
};

/** One structured row: the run or agent, what it is doing, and its state flushed right. */
function SubagentRowLine({ row, onOpen, shortId }: { shortId?: string; row: SubagentRow; onOpen?: () => void }) {
  const t = useT();
  const content = (
    <>
      <AgentAvatar name={row.label} seed={row.seed} state={row.avatar} />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="truncate text-base font-semibold text-po-hi">{row.label}</span>
        {shortId ? <span className="shrink-0 text-sm text-po-dim">{shortId}</span> : null}
        {row.detail ? <span className="truncate text-sm text-po-dim">{row.detail}</span> : null}
      </span>
      {row.state ? (
        <StatusBadge
          tone={ROW_BADGE[row.tone]}
          size="md"
          // The neutral badge shares the card's surface, so it takes the rail's fill to stay visible.
          className={ROW_BADGE[row.tone] === 'neutral' ? 'bg-po-rail' : undefined}
        >
          {subagentStateLabel(row.state, t)}
        </StatusBadge>
      ) : null}
    </>
  );
  return (
    <li data-testid="tool-result-subagent-row">
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-po-rail focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green"
        >
          {content}
        </button>
      ) : (
        <div className="flex items-center gap-3 rounded-md px-2 py-1.5">{content}</div>
      )}
    </li>
  );
}

/**
 * The subagent tool's timeline item, the web half of renderSubagentCall and
 * renderSubagentResult: the action and its per-action detail in the header,
 * the rows the result reported in the body, and the subagents tab one click
 * away. A result the narrower does not recognise, a partial one included,
 * falls back to the text the model was given.
 */
export function SubagentToolMessage({
  sessionId,
  args,
  result,
  output,
  running,
  isError,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const action = typeof args.action === 'string' ? args.action : '';
  const detail = subagentCallDetail(args, t);
  const view = running || isError ? null : subagentResultView(result?.details, t);
  const hiddenRows = view ? Math.max(0, view.rows.length - COLLAPSED_RESULT_ROWS) : 0;
  const collapsedText = view ? null : shapeResult(output, { expanded: false, isPartial: running, isError });
  const openRow = (row: SubagentRow) => {
    if (sessionId === null || !row.runId) return;
    const live = subagents.select(subagents.store.state, sessionId).runs.find((run) => run.runId === row.runId);
    const target = live ?? stubRunFromRow(row);
    if (target) openTransientTab(agentThreadTab(target));
  };
  return (
    <MessageItem
      tone={toolTone({ running, isError })}
      expandable={view ? hiddenRows > 0 : (collapsedText?.hidden ?? 0) > 0}
    >
      {({ expanded }) => {
        const shaped =
          view || !collapsedText
            ? null
            : expanded
              ? shapeResult(output, { expanded: true, isPartial: running, isError })
              : collapsedText;
        const closing = !shaped || shaped.glyph === 'none' || shaped.glyph === 'more' ? null : CLOSING(t)[shaped.glyph];
        const ids = formatCollisionAwareShortIds(view?.rows.flatMap((r) => (r.runId ? [r.runId] : [])) ?? []);
        const rows = view ? (expanded ? view.rows : view.rows.slice(0, COLLAPSED_RESULT_ROWS)) : [];
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool identifier */}
            <MessageItemHeader title="subagent">
              <span data-testid="tool-call-subagent" className="flex min-w-0 flex-1 items-center gap-2">
                <span className="text-po-dim">{teamActionLabel(action, t)}</span>
                {detail ? <span className="min-w-0 truncate text-po-dim">{detail}</span> : null}
              </span>
            </MessageItemHeader>
            <MessageItemBody data-testid="tool-result-subagent" className="flex flex-col gap-1">
              {rows.length > 0 ? (
                <ul className="-mx-2 flex flex-col">
                  {rows.map((row) => (
                    <SubagentRowLine
                      shortId={row.runId ? ids.get(row.runId) : undefined}
                      key={row.key}
                      row={row}
                      onOpen={sessionId !== null && row.runId ? () => openRow(row) : undefined}
                    />
                  ))}
                </ul>
              ) : null}
              {shaped && shaped.lines.length > 0 ? (
                <pre className={`${expanded ? 'whitespace-pre-wrap break-words' : 'truncate'} text-po-dim`}>
                  {shaped.lines.join('\n')}
                </pre>
              ) : null}
              {!expanded && hiddenRows > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreCount', '{count} more', { count: hiddenRows })}
                </MessageItemStatus>
              ) : null}
              {closing ? <MessageItemStatus tone={closing.tone}>{closing.text}</MessageItemStatus> : null}
              {!expanded && (shaped?.hidden ?? 0) > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreLines', '{count} more line(s)', { count: shaped?.hidden ?? 0 })}
                </MessageItemStatus>
              ) : null}
              <div
                className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${
                  rows.length > 0 ? 'mt-1 border-t border-po-border-soft pt-2.5' : ''
                }`}
              >
                {view && view.summary ? (
                  <MessageItemStatus data-testid="tool-result-subagent-summary" tone={STATUS_TONE[view.tone]}>
                    {view.summary}
                  </MessageItemStatus>
                ) : null}
                {sessionId !== null ? (
                  <Button
                    variant="link"
                    size="sm"
                    data-testid="tool-result-subagent-open"
                    onClick={() => openTransientTab(subagentsTab())}
                    className="h-auto gap-1 px-0 text-sm text-po-green"
                  >
                    {t('team.ui.openSubagents', 'Open subagents')}
                    <ArrowRightIcon aria-hidden className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            </MessageItemBody>
          </>
        );
      }}
    </MessageItem>
  );
}
