import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  CodeBlock,
  Dot,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
  type DotTone,
  type StatusTone,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { taskStatusLabel } from '../../channel/_lib/tasksModel';
import {
  taskActionLabel,
  type TaskCallTone,
  type TaskResultTone,
  type TaskRow,
  type TaskStatus,
  taskCallView,
  taskResultView,
} from './taskToolFormat';

type InkToken = 'dim' | 'green' | 'hi';

/** One colour per row, on the dot only: jade while Po works on it, red only for a real failure. */
const STATUS_DOT: Readonly<Record<TaskStatus, DotTone>> = {
  pending: 'muted',
  in_progress: 'green',
  completed: 'neutral',
  failed: 'red',
  deleted: 'muted',
};

const CALL_INK: Readonly<Record<TaskCallTone, InkToken>> = {
  dim: 'hi',
  accent: 'green',
};

const RESULT_TONE: Record<TaskResultTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  warning: 'running',
};

/** One task row: status dot, id and subject, with who is on it and what it waits for on a quiet line below. */
function TaskRowLine({ row }: { row: TaskRow }) {
  const t = useT();
  const waits =
    row.blockedBy.length > 0
      ? t('task.ui.waitsForTasksLower', 'waits for {tasks}', { tasks: row.blockedBy.map((id) => `#${id}`).join(', ') })
      : '';
  const meta = [row.agent, row.activeForm, waits].filter(Boolean).join(' · ');
  const rowLabel = [
    t('task.ui.rowLabel', 'task #{id}, {subject}, {status}', {
      id: row.id,
      subject: row.subject,
      status: taskStatusLabel(row.status, t),
    }),
    meta,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <View testID="tool-result-task-row" accessible accessibilityLabel={rowLabel} style={styles.row}>
      <Dot tone={STATUS_DOT[row.status]} pulse={row.status === 'in_progress'} style={styles.dot} />
      <View style={styles.rowText}>
        <Text
          numberOfLines={1}
          style={[styles.rowSubject, styles.ink(row.closed ? 'dim' : 'hi'), row.status === 'deleted' && styles.deleted]}
        >
          <Text style={styles.rowId}>#{row.id} </Text>
          {row.subject}
        </Text>
        {meta ? (
          <Text numberOfLines={1} style={styles.meta}>
            {meta}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The task tool's timeline item on the phone, laid out as the web card is:
 * `glyph action subject` with the assignee or list filter in the header, then
 * the rows the action touched and the batch or list summary.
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
    <MessageItem testID="tool-task" tone={toolTone({ running, isError })} expandable={hidden > 0}>
      {({ expanded }) => {
        const view = expanded ? full : collapsed;
        const empty = view.rows.length === 0 && view.errorLines.length === 0 && view.status === null;
        return (
          <>
            <MessageItemHeader
              title="task"
              testID="tool-call-task"
              accessibilityLabel={[
                t('task.ui.actionLabel', 'task {action}', { action: taskActionLabel(call.action, t) }),
                call.subject,
                call.detail,
              ]
                .filter(Boolean)
                .join(', ')}
            >
              <Text style={styles.action}>
                {call.glyph} {taskActionLabel(call.action, t)}
              </Text>
              {call.subject ? (
                <Text numberOfLines={1} style={[styles.subject, styles.ink(CALL_INK[call.subjectTone])]}>
                  {call.subject}
                </Text>
              ) : null}
              {call.detail ? <Text style={styles.headerDetail}>{call.detail}</Text> : null}
            </MessageItemHeader>
            {empty ? null : (
              <MessageItemBody testID="tool-result-task">
                {view.rows.length > 0 ? (
                  <View style={styles.rows}>
                    {view.rows.map((row) => (
                      <TaskRowLine key={row.id} row={row} />
                    ))}
                  </View>
                ) : null}
                {view.errorLines.length > 0 ? <CodeBlock text={view.errorLines.join('\n')} /> : null}
                {!expanded && hidden > 0 ? (
                  <MessageItemStatus
                    expands
                    accessibilityLabel={t('task.ui.showMore', 'Show {count} more', { count: hidden })}
                  >
                    {t('task.ui.moreCount', '{count} more', { count: hidden })}
                  </MessageItemStatus>
                ) : null}
                {view.status ? (
                  <MessageItemStatus
                    testID="tool-result-task-status"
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

const styles = StyleSheet.create((theme) => ({
  action: {
    flexShrink: 0,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.text,
  },
  subject: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  headerDetail: {
    flexShrink: 0,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  rows: {
    gap: theme.spacing(0.5),
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
  },
  dot: {
    marginTop: theme.spacing(1.5),
  },
  rowText: {
    flex: 1,
  },
  rowId: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.faint,
  },
  rowSubject: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  deleted: {
    textDecorationLine: 'line-through',
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  ink: (token: InkToken) => ({
    color: theme.colors[token],
  }),
}));
