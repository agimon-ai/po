import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  type StatusTone,
  toolTone,
} from '@agimon-ai/po-web-components';

import { taskStatusLabel } from '../../channel/_lib/tasksModel';
import {
  taskActionLabel,
  type TaskResultTone,
  type TaskRow,
  type TaskStatus,
  taskCallView,
  taskResultView,
} from './taskToolFormat';

/** One colour per row, on the glyph only: jade while Po works on it, red only for a real failure. */
const GLYPH_TONE: Record<TaskStatus, string> = {
  pending: 'text-po-faint',
  in_progress: 'text-po-green',
  completed: 'text-po-faint',
  failed: 'text-po-red',
  deleted: 'text-po-faint',
};

const RESULT_TONE: Record<TaskResultTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  warning: 'running',
};

/** One task row: status glyph, id and subject, with who is on it and what it waits for on a quiet line below. */
function TaskRowLine({ row }: { row: TaskRow }) {
  const t = useT();
  const waits =
    row.blockedBy.length > 0
      ? t('task.ui.waitsForTasksLower', 'waits for {tasks}', { tasks: row.blockedBy.map((id) => `#${id}`).join(', ') })
      : '';
  const meta = [row.agent, row.activeForm, waits].filter(Boolean).join(' · ');
  return (
    <li data-testid="tool-result-task-row" data-task-id={row.id} className="flex items-baseline gap-2">
      <span aria-hidden className={`w-3 shrink-0 text-center ${GLYPH_TONE[row.status]}`}>
        {row.glyph}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 font-mono text-sm text-po-faint">#{row.id}</span>
          <span
            className={`min-w-0 truncate text-base font-medium ${row.closed ? 'text-po-dim' : 'text-po-hi'} ${row.status === 'deleted' ? 'line-through' : ''}`}
          >
            {row.subject}
          </span>
          <span className="sr-only">{taskStatusLabel(row.status, t)}</span>
        </span>
        {meta ? <span className="truncate text-sm text-po-dim">{meta}</span> : null}
      </span>
    </li>
  );
}

/**
 * The task tool's timeline item: `glyph action subject` with the assignee or
 * list filter in the header, as renderTaskCall shows it; the rows the action
 * touched, then the batch or list summary, in the body, as renderTaskResult
 * lays it out.
 */
export function TaskToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const call = taskCallView(args, t);
  const collapsed = taskResultView(
    { details: result?.details, output, expanded: false, isPartial: running, isError },
    t,
  );
  const full = taskResultView({ details: result?.details, output, expanded: true, isPartial: running, isError }, t);
  const hidden = full.rows.length - collapsed.rows.length + (full.errorLines.length - collapsed.errorLines.length);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={hidden > 0}>
      {({ expanded }) => {
        const view = expanded ? full : collapsed;
        const empty = view.rows.length === 0 && view.errorLines.length === 0 && view.status === null;
        return (
          <>
            <MessageItemHeader title="task">
              <span data-testid="tool-call-task" className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="shrink-0 text-base font-semibold text-po-text">
                  {call.glyph} {taskActionLabel(call.action, t)}
                </span>
                {call.subject ? (
                  <span
                    className={`min-w-0 truncate text-base font-semibold ${call.subjectTone === 'accent' ? 'text-po-green' : 'text-po-hi'}`}
                  >
                    {call.subject}
                  </span>
                ) : null}
                {call.detail ? <span className="shrink-0 text-po-dim">{call.detail}</span> : null}
              </span>
            </MessageItemHeader>
            {empty ? null : (
              <MessageItemBody data-testid="tool-result-task" className="flex flex-col gap-1">
                {view.rows.length > 0 ? (
                  <ul className="flex flex-col gap-0.5">
                    {view.rows.map((row) => (
                      <TaskRowLine key={row.id} row={row} />
                    ))}
                  </ul>
                ) : null}
                {view.errorLines.length > 0 ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-po-dim">
                    {view.errorLines.join('\n')}
                  </pre>
                ) : null}
                {!expanded && hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('task.ui.moreCount', '{count} more', { count: hidden })}
                  </MessageItemStatus>
                ) : null}
                {view.status ? (
                  <MessageItemStatus
                    data-testid="tool-result-task-status"
                    tone={RESULT_TONE[view.status.tone]}
                    glyph={view.status.glyph}
                  >
                    {view.status.text}
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            )}
          </>
        );
      }}
    </MessageItem>
  );
}
