import { useLocale, useT } from '@agimon-ai/po-core/native';
import type { SessionFrameSender } from '@agimon-ai/po-core/native';
import {
  ageLabel,
  AgentAvatar,
  Badge,
  Button,
  Dot,
  fontOf,
  Input,
  Label,
  LiveDuration,
  Markdown,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Textarea,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { WebTask, WebTaskStatus } from '../../../../../../types/webTasks';
import {
  canEditTask,
  canMessageTaskAgent,
  canRemoveTask,
  formatDurationMs,
  formatTaskTimestamp,
  isTaskFocusedToday,
  canRetryTask,
  runsThisWindow,
  taskAckState,
  taskAgentName,
  taskEditDraft,
  taskEditInstruction,
  taskStatusChoices,
  taskStatusLabel,
  type TaskEditDraft,
  timeboxLabel,
} from '../../channel/_lib/tasksModel';
import {
  requestTaskEdit,
  requestTaskRemoval,
  requestTaskRetry,
  resendTaskRequest,
  tasks as taskStore,
} from '../../channel/_lib/tasksStore.native';
import type { RunTarget, SubagentRunControl } from './subagentRunControl';
import { delegationAvatarState, TASK_STATUS_TONE } from './taskStatusTone';
import { useTaskRunControl } from './useTaskRunControl';

/** How the one task sheet is opened: reading it, changing it, or steering its run. */
export type TaskSheetMode = 'view' | 'edit' | 'message';

const DESCRIPTION_LINES = 5;
const MESSAGE_LINES = 4;
const CLOCK_TICK_MS = 60_000;
const MIN_TOUCH_TARGET = 44;

function Field({ label, labelId, children }: { label: string; labelId?: string; children: ReactNode }) {
  return (
    <View style={styles.field}>
      <Label {...(labelId ? { nativeID: labelId } : {})}>{label}</Label>
      {children}
    </View>
  );
}

/** One term and its value in the facts list. */
function Fact({ term, testID, children }: { term: string; testID: string; children: ReactNode }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.term}>{term}</Text>
      <View testID={testID} style={styles.factValue}>
        {children}
      </View>
    </View>
  );
}

function DependencyChip({
  id,
  linked,
  onSelect,
}: {
  id: number;
  linked?: WebTask;
  onSelect?: (taskId: number) => void;
}) {
  const t = useT();
  const resolved = linked?.status === 'completed';
  const tone = linked ? TASK_STATUS_TONE[linked.status] : 'muted';
  const content = (
    <>
      <Dot tone={tone} pulse={linked?.status === 'in_progress'} />
      <Text style={styles.chipId}>#{id}</Text>
      {linked ? (
        <Text numberOfLines={1} style={[styles.chipSubject, resolved && styles.chipResolved]}>
          {linked.subject}
        </Text>
      ) : null}
    </>
  );

  if (linked && onSelect) {
    return (
      <Pressable
        testID={`task-detail-dep-${id}`}
        accessibilityRole="button"
        accessibilityLabel={t('task.ui.openTask', 'Open task #{id}: {subject}', { id, subject: linked.subject })}
        onPress={() => onSelect(id)}
        style={({ pressed }) => [styles.chip, resolved && styles.chipDone, pressed && styles.chipPressed]}
      >
        {content}
      </Pressable>
    );
  }
  return (
    <View testID={`task-detail-dep-${id}`} style={[styles.chip, resolved && styles.chipDone]}>
      {content}
    </View>
  );
}

function TaskFacts({
  task,
  tasks,
  now,
  onSelectTask,
}: {
  task: WebTask;
  tasks: readonly WebTask[];
  now: number;
  onSelectTask?: (taskId: number) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const agent = taskAgentName(task.delegation);
  const avatarState = delegationAvatarState(task.delegation?.state);
  const agentRole = task.delegation?.agent && task.delegation.agent !== agent ? task.delegation.agent : undefined;
  const startedMs = task.delegation?.startedAt ? Date.parse(task.delegation.startedAt) : Number.NaN;
  const liveRunSince = task.delegation?.state === 'running' && Number.isFinite(startedMs) ? startedMs : undefined;
  const result = task.delegation?.result;
  const durationLabel = liveRunSince === undefined ? formatDurationMs(result?.durationMs) : null;
  const toolCountLabel =
    result?.toolCount !== undefined && result.toolCount > 0
      ? result.toolCount === 1
        ? t('task.ui.oneToolCall', '1 tool call')
        : t('task.ui.toolCalls', '{count} tool calls', { count: result.toolCount })
      : undefined;

  const due = timeboxLabel(task, now, t, locale);
  const target = task.timebox?.target;
  const lastRunAt = formatTaskTimestamp(task.runs?.lastDoneAt, now, locale, ageLabel);
  const created = formatTaskTimestamp(task.createdAt, now, locale, ageLabel);
  const updated = formatTaskTimestamp(task.updatedAt, now, locale, ageLabel);
  const doing = task.status === 'in_progress' ? task.activeForm : undefined;
  const lastRunFailed = target !== undefined && task.status === 'failed';

  const taskById = new Map(tasks.map((entry) => [entry.id, entry]));
  const blocks = tasks.filter((entry) => entry.id !== task.id && entry.blockedBy.includes(task.id));

  const hasDuration = Boolean(durationLabel || toolCountLabel);
  const hasSchedule = target !== undefined || due !== undefined;
  const hasAnyFact = Boolean(
    agent ||
    task.delegation?.model ||
    hasDuration ||
    doing ||
    task.blockedBy.length > 0 ||
    blocks.length > 0 ||
    task.owner ||
    hasSchedule ||
    lastRunAt ||
    created ||
    updated,
  );
  if (!hasAnyFact) return null;

  return (
    <View testID="task-detail-facts" style={styles.facts}>
      {agent ? (
        <Fact term={t('task.ui.agent', 'Agent')} testID="task-detail-agent">
          <View accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
            <AgentAvatar
              name={agent}
              seed={task.delegation?.identity ?? agent}
              {...(avatarState ? { state: avatarState } : {})}
              size="sm"
            />
          </View>
          <Text style={styles.value}>{agent}</Text>
          {agentRole ? <Text style={styles.hint}>({agentRole})</Text> : null}
          {liveRunSince !== undefined ? (
            <View accessible accessibilityLabel={t('task.ui.runDurationLabel', 'Run duration')}>
              <LiveDuration label={taskStatusLabel('running', t)} since={liveRunSince} style={styles.liveDuration} />
            </View>
          ) : task.delegation?.state ? (
            <Text style={styles.hint}>{taskStatusLabel(task.delegation.state, t)}</Text>
          ) : null}
        </Fact>
      ) : null}
      {task.delegation?.model ? (
        <Fact term={t('task.ui.model', 'Model')} testID="task-detail-model">
          <Text style={styles.monoValue}>{task.delegation.model}</Text>
        </Fact>
      ) : null}
      {hasDuration ? (
        <Fact term={t('task.ui.duration', 'Duration')} testID="task-detail-duration">
          {durationLabel ? <Text style={styles.value}>{durationLabel}</Text> : null}
          {durationLabel && toolCountLabel ? <Text style={styles.hint}>·</Text> : null}
          {toolCountLabel ? <Text style={styles.hint}>{toolCountLabel}</Text> : null}
        </Fact>
      ) : null}
      {doing ? (
        <Fact term={t('task.ui.doingNow', 'Doing now')} testID="task-detail-active-form">
          <Text style={styles.value}>{doing}</Text>
        </Fact>
      ) : null}
      {task.blockedBy.length > 0 ? (
        <Fact term={t('task.ui.waitsFor', 'Waits for')} testID="task-detail-blocked-by">
          {task.blockedBy.map((id) => (
            <DependencyChip key={id} id={id} linked={taskById.get(id)} onSelect={onSelectTask} />
          ))}
        </Fact>
      ) : null}
      {blocks.length > 0 ? (
        <Fact term={t('task.ui.blocks', 'Blocks')} testID="task-detail-blocks">
          {blocks.map((entry) => (
            <DependencyChip key={entry.id} id={entry.id} linked={entry} onSelect={onSelectTask} />
          ))}
        </Fact>
      ) : null}
      {task.owner ? (
        <Fact term={t('task.ui.owner', 'Owner')} testID="task-detail-owner">
          <Text style={styles.value}>{task.owner}</Text>
        </Fact>
      ) : null}
      {hasSchedule ? (
        <Fact
          term={target !== undefined ? t('task.ui.runs', 'Runs') : t('task.ui.timebox', 'Timebox')}
          testID="task-detail-timebox"
        >
          {target !== undefined ? (
            task.runs ? (
              <Text style={styles.value}>
                {t('task.ui.windowRuns', '{count}/{target} this window', { count: runsThisWindow(task, now), target })}{' '}
                <Text style={styles.hint}>· {t('task.ui.totalRuns', '{count} total', { count: task.runs.total })}</Text>
              </Text>
            ) : (
              <Text style={styles.hint}>{t('task.ui.notRunYet', 'Not run yet')}</Text>
            )
          ) : null}
          {target !== undefined && isTaskFocusedToday(task, now) ? (
            <Badge tone="green" testID="task-detail-focused-today">
              {t('task.ui.focusedToday', 'Focused today')}
            </Badge>
          ) : null}
          {due ? <Text style={[styles.value, due.past && styles.pastDue]}>{due.text}</Text> : null}
          {lastRunFailed ? <Text style={styles.errorText}>{t('task.ui.lastRunFailed', 'Last run failed')}</Text> : null}
        </Fact>
      ) : null}
      {lastRunAt ? (
        <Fact term={t('task.ui.lastRun', 'Last run')} testID="task-detail-last-run">
          <Badge testID="task-detail-run-recorded">{t('task.ui.recorded', 'Recorded')}</Badge>
          <Text style={styles.value}>{lastRunAt.inline}</Text>
          {task.runs?.lastNote ? (
            <Text testID="task-detail-run-note-text" style={styles.hint}>
              {task.runs.lastNote}
            </Text>
          ) : null}
          {task.runs?.lastReportedRef ? (
            <Text testID="task-detail-run-reported-ref" style={styles.monoValue}>
              {t('task.ui.reportedRef', 'Reported ref: {ref}', { ref: task.runs.lastReportedRef })}
            </Text>
          ) : null}
        </Fact>
      ) : null}
      {created ? (
        <Fact term={t('task.ui.created', 'Created')} testID="task-detail-created">
          <Text style={styles.value}>{created.inline}</Text>
        </Fact>
      ) : null}
      {updated ? (
        <Fact term={t('task.ui.updated', 'Updated')} testID="task-detail-updated">
          <Text style={styles.value}>{updated.inline}</Text>
        </Fact>
      ) : null}
    </View>
  );
}

/**
 * One task in a bottom sheet, read first and changed second, as the web
 * dialog does. Every change leaves as a prompt the session can see, so the
 * agent remains the only writer of task state.
 */
export function TaskDetailSheet({
  task,
  tasks = [],
  sessionId,
  mode: initialMode,
  send,
  onClose,
  onSelectTask,
  controlAllowed = false,
  runControl,
  initialConfirmation,
  initialRunNote,
  renderBody,
  summary,
  writable = true,
}: {
  task: WebTask;
  tasks?: readonly WebTask[];
  sessionId: string;
  mode: TaskSheetMode;
  writable?: boolean;
  summary?: ReactNode;
  renderBody?: (children: ReactNode, footer: ReactNode, dirty: boolean) => ReactNode;
  send: SessionFrameSender;
  onClose: () => void;
  onSelectTask?: (taskId: number) => void;
  controlAllowed?: boolean;
  initialConfirmation?: RunTarget;
  initialRunNote?: string;
  runControl?: SubagentRunControl;
}) {
  const t = useT();
  const baseId = useId();
  const [mode, setMode] = useState<TaskSheetMode>(initialMode);
  const [draft, setDraft] = useState<TaskEditDraft>(() => taskEditDraft(task));
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const agent = task.delegation?.agent;
  const agentName = taskAgentName(task.delegation);
  const [actions, setActions] = useState(!!initialConfirmation);
  const canEdit = writable && canEditTask(task);
  const canMessage = writable && canMessageTaskAgent(task);
  const canRemove = writable && canRemoveTask(task);
  const canRetry = writable && canRetryTask(task);
  const subscribe = useCallback((listener: () => void) => {
    const subscription = taskStore.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const ack = useSyncExternalStore(
    subscribe,
    () => taskStore.select(taskStore.store.state, sessionId).pending?.[task.id],
  );

  const activeMode: TaskSheetMode =
    (mode === 'message' && !canMessage) || (mode === 'edit' && !canEdit) ? 'view' : mode;
  const canSave = draft.subject.trim().length > 0 && taskEditInstruction(task, draft) !== null;
  const {
    message,
    setMessage,
    runNote,
    setRunNote,
    runBusy,
    canSend,
    confirmation,
    confirm,
    canStop,
    recipient,
    setRecipient,
    target,
    held,
    hold,
    legacy,
    setLegacy,
    changed,
    submitMessage,
    submitStop,
    ask,
  } = useTaskRunControl({
    t,
    sessionId,
    task,
    initialMode,
    canMessage,
    controlAllowed: controlAllowed && writable,
    runControl,
    initialConfirmation,
    initialRunNote,
    send,
    onClose,
  });
  const isDirty =
    (activeMode === 'edit' && taskEditInstruction(task, draft) !== null) ||
    (activeMode === 'message' && message.trim().length > 0);

  const subjectLabelId = `${baseId}-subject-label`;
  const descriptionLabelId = `${baseId}-description-label`;
  const messageLabelId = `${baseId}-message-label`;

  const cancelForm = (): void => {
    if (initialMode === 'view') {
      setDraft(taskEditDraft(task));
      setMessage('');
      setMode('view');
      return;
    }
    onClose();
  };

  const submitEdit = (): void => {
    if (!canSave) return;
    if (requestTaskEdit(send, sessionId, task, draft)) onClose();
  };

  const submitRemove = (): void => {
    if (!canRemove) return;
    requestTaskRemoval(send, sessionId, task.id);
    onClose();
  };

  const descriptionText = task.description?.trim();
  const runError = task.delegation?.result?.error?.trim();
  const runOutput = task.delegation?.result?.output?.trim();

  const footer =
    activeMode === 'view' ? (
      <SheetFooter style={styles.footer}>
        {canRemove ? (
          confirmingRemove ? (
            <>
              <Button testID="task-detail-confirm-remove" variant="danger" onPress={submitRemove}>
                {t('task.ui.confirmRemove', 'Confirm remove')}
              </Button>
              <Button testID="task-detail-cancel-remove" variant="outline" onPress={() => setConfirmingRemove(false)}>
                {t('task.ui.cancel', 'Cancel')}
              </Button>
            </>
          ) : (
            <Button testID="task-detail-remove" variant="danger-outline" onPress={() => setConfirmingRemove(true)}>
              {t('task.ui.remove', 'Remove')}
            </Button>
          )
        ) : null}
        <View style={styles.footerSpacer} />
        {confirmation && canStop ? (
          <Button variant="outline" onPress={() => confirm(undefined)}>
            {t('task.ui.cancel', 'Cancel')}
          </Button>
        ) : null}
        {canStop ? (
          <Button testID="task-detail-stop" variant="danger-outline" disabled={runBusy} onPress={submitStop}>
            {confirmation
              ? t('task.ui.control.confirm', 'Stop {name}?', { name: confirmation.label })
              : t('task.ui.stopRun', 'Stop run')}
          </Button>
        ) : null}
        {canMessage ? (
          <Button
            testID="task-detail-open-message"
            variant="outline"
            onPress={() => {
              setConfirmingRemove(false);
              setRecipient(target);
              setLegacy(runControl?.version === 1);
              confirm(undefined);
              setMode('message');
            }}
          >
            {t('task.ui.messageAgent', 'Message agent')}
          </Button>
        ) : null}
        {canEdit ? (
          <Button
            testID="task-detail-open-edit"
            variant="outline"
            onPress={() => {
              setConfirmingRemove(false);
              setDraft(taskEditDraft(task));
              setMode('edit');
            }}
          >
            {t('task.ui.edit', 'Edit')}
          </Button>
        ) : null}
        {canRetry ? (
          <Button
            testID="task-detail-retry"
            variant="outline"
            onPress={() => {
              requestTaskRetry(send, sessionId, task);
              onClose();
            }}
          >
            {t('task.ui.journey.retryTask', 'Retry task')}
          </Button>
        ) : null}
      </SheetFooter>
    ) : activeMode === 'edit' ? (
      <SheetFooter style={styles.footer}>
        <Button testID="task-detail-cancel" variant="outline" onPress={cancelForm}>
          {t('task.ui.cancel', 'Cancel')}
        </Button>
        <Button testID="task-detail-save" variant="primary" disabled={!canSave} onPress={submitEdit}>
          {t('task.ui.save', 'Save')}
        </Button>
      </SheetFooter>
    ) : activeMode === 'message' && agent ? (
      <SheetFooter style={styles.footer}>
        <Button testID="task-detail-cancel" variant="outline" onPress={cancelForm}>
          {t('task.ui.cancel', 'Cancel')}
        </Button>
        <Button
          testID="task-detail-send"
          variant="primary"
          disabled={
            !canSend ||
            runBusy ||
            !controlAllowed ||
            !!held ||
            (legacy ? runControl?.version !== 1 : !recipient?.canSteer)
          }
          onPress={submitMessage}
        >
          {legacy ? ask : t('task.ui.send', 'Send')}
        </Button>
      </SheetFooter>
    ) : undefined;

  const body = (
    <>
      {held ? (
        <>
          <Text numberOfLines={4} style={styles.body}>
            {held}
          </Text>
          <Button
            variant="outline"
            onPress={() => {
              setMessage(held);
              hold(undefined);
              setRunNote(undefined);
            }}
          >
            {t('task.ui.control.copy', 'Copy to draft')}
          </Button>
          <Button
            variant="outline"
            onPress={() => {
              hold(undefined);
              setRunNote(undefined);
            }}
          >
            {t('task.ui.control.dismiss', 'Dismiss')}
          </Button>
        </>
      ) : null}
      {runNote ? (
        <Text testID="task-detail-run-note" accessibilityRole="alert" style={styles.errorText}>
          {runNote}
        </Text>
      ) : null}
      {!summary || activeMode !== 'view' ? (
        <View style={styles.headingBlock}>
          <View style={styles.status}>
            <Text style={styles.id}>#{task.id}</Text>
            <Badge testID="task-detail-status">
              <Dot tone={TASK_STATUS_TONE[task.status]} pulse={task.status === 'in_progress'} />
              {taskStatusLabel(task.status, t)}
            </Badge>
          </View>
          {activeMode === 'view' ? (
            <Text testID="task-detail-subject-full" style={styles.subjectHeading}>
              {task.subject}
            </Text>
          ) : null}
        </View>
      ) : null}

      {activeMode === 'view' ? (
        <>
          {summary}
          {ack ? (
            <View testID="task-detail-ack" accessibilityRole="text" style={styles.outputBox}>
              <Text style={styles.hint}>
                {taskAckState(ack, now) === 'sending'
                  ? t('task.ui.sentWaitingForPoToApplyIt', 'Sent. Waiting for Po to apply it.')
                  : t('task.ui.notAppliedYet', 'Not applied yet')}
              </Text>
              {writable && taskAckState(ack, now) === 'notApplied' ? (
                <Button
                  testID="task-detail-resend"
                  variant="outline"
                  onPress={() => resendTaskRequest(send, sessionId, task.id, ack)}
                >
                  {t('task.ui.resend', 'Resend')}
                </Button>
              ) : null}
            </View>
          ) : null}
          {summary && (canEdit || canMessage || canRemove || canRetry || canStop) ? (
            <Button
              variant="ghost"
              size="lg"
              accessibilityState={{ expanded: actions }}
              testID="task-detail-actions"
              onPress={() => setActions(!actions)}
            >
              {t('task.ui.journey.actions', 'Task actions')}
            </Button>
          ) : null}
          {!summary ? (
            <>
              {descriptionText ? (
                <View testID="task-detail-description">
                  <Markdown text={descriptionText} />
                </View>
              ) : task.status !== 'completed' ? (
                <Text testID="task-detail-description" style={styles.hint}>
                  {t('task.ui.noDescription', 'No description')}
                </Text>
              ) : null}

              {runError ? (
                <View testID="task-detail-run-error" accessibilityRole="alert" style={styles.errorBox}>
                  <Text style={styles.errorHeading}>{t('task.ui.runError', 'Run error')}</Text>
                  <Text style={styles.errorText}>
                    {t('task.ui.delegationProblem', 'Po couldn’t finish this task with the assigned agent.')}
                  </Text>
                </View>
              ) : null}

              {runOutput ? (
                <View testID="task-detail-run-output" style={styles.outputBox}>
                  <Text style={styles.outputHeading}>{t('task.ui.runOutcome', 'Run outcome')}</Text>
                  <Text style={styles.body}>{runOutput}</Text>
                </View>
              ) : null}
            </>
          ) : null}
          {!summary || actions ? (
            <TaskFacts task={task} tasks={tasks} now={now} {...(onSelectTask ? { onSelectTask } : {})} />
          ) : null}
        </>
      ) : null}

      {activeMode === 'edit' ? (
        <>
          <Field label={t('task.ui.subject', 'Subject')} labelId={subjectLabelId}>
            <Input
              testID="task-detail-subject-input"
              accessibilityLabel={t('task.ui.subject', 'Subject')}
              accessibilityLabelledBy={subjectLabelId}
              value={draft.subject}
              onChangeText={(subject) => setDraft({ ...draft, subject })}
            />
          </Field>
          <Field label={t('task.ui.description', 'Description')} labelId={descriptionLabelId}>
            <Textarea
              testID="task-detail-description-input"
              accessibilityLabel={t('task.ui.description', 'Description')}
              accessibilityLabelledBy={descriptionLabelId}
              rows={DESCRIPTION_LINES}
              value={draft.description}
              placeholder={t('task.ui.whatThisTaskCovers', 'What this task covers')}
              onChangeText={(description) => setDraft({ ...draft, description })}
            />
          </Field>
          <Field label={t('task.ui.status', 'Status')}>
            <Select
              title={t('task.ui.status', 'Status')}
              options={taskStatusChoices(task).map((status) => ({
                value: status,
                label: taskStatusLabel(status, t),
              }))}
              value={draft.status}
              onValueChange={(status) => {
                if (taskStatusChoices(task).includes(status as WebTaskStatus))
                  setDraft({ ...draft, status: status as WebTaskStatus });
              }}
              style={styles.selectTrigger}
            />
          </Field>
          {task.timebox?.target !== undefined ? (
            <View style={styles.outputBox}>
              <View style={styles.footer}>
                <Button
                  testID="task-detail-focus-toggle"
                  variant={draft.focusedToday ? 'primary' : 'outline'}
                  onPress={() => setDraft({ ...draft, focusedToday: !draft.focusedToday })}
                >
                  {draft.focusedToday
                    ? t('task.ui.focusedToday', 'Focused today')
                    : t('task.ui.focusToday', 'Focus today')}
                </Button>
                <View style={styles.footerSpacer} />
                <Text style={styles.hint}>{t('task.ui.dailyTarget', 'Daily target')}</Text>
                <Button
                  testID="task-detail-target-dec"
                  variant="outline"
                  disabled={(draft.target ?? task.timebox.target) <= 1}
                  onPress={() =>
                    setDraft({ ...draft, target: Math.max(1, (draft.target ?? task.timebox!.target!) - 1) })
                  }
                >
                  -
                </Button>
                <Text testID="task-detail-target-value" style={styles.monoValue}>
                  {draft.target ?? task.timebox.target}
                </Text>
                <Button
                  testID="task-detail-target-inc"
                  variant="outline"
                  disabled={(draft.target ?? task.timebox.target) >= 24}
                  onPress={() =>
                    setDraft({ ...draft, target: Math.min(24, (draft.target ?? task.timebox!.target!) + 1) })
                  }
                >
                  +
                </Button>
              </View>
            </View>
          ) : null}
          <Text style={styles.hint}>
            {t(
              'task.ui.savedAsOnePromptNamingOnlyTheFieldsYouChanged',
              'Saved as one prompt naming only the fields you changed',
            )}
          </Text>
        </>
      ) : null}

      {activeMode === 'message' && agent ? (
        <>
          <Field
            label={t('task.ui.messageTo', 'Message to {name}', { name: agentName ?? '' })}
            labelId={messageLabelId}
          >
            <Textarea
              testID="task-detail-message-input"
              accessibilityLabel={t('task.ui.messageToAgent', 'Message to agent')}
              accessibilityLabelledBy={messageLabelId}
              rows={MESSAGE_LINES}
              value={message}
              readOnly={!!held || runBusy}
              placeholder={t('task.ui.guidanceForTheRunWorkingOnThisTask', 'Guidance for the run working on this task')}
              onChangeText={setMessage}
            />
          </Field>
          <Text style={styles.hint}>{legacy ? ask : (recipient?.label ?? changed)}</Text>
        </>
      ) : null}
    </>
  );
  if (renderBody) return renderBody(body, summary && activeMode === 'view' && !actions ? undefined : footer, isDirty);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent keep={isDirty} footer={footer}>
        <SheetHeader closeLabel={t('task.ui.closeTask', 'Close task')}>
          <SheetTitle
            testID="task-detail-title"
            accessibilityLabel={t('task.ui.taskTitle', 'task #{id}: {subject}', { id: task.id, subject: task.subject })}
          >
            {task.subject}
          </SheetTitle>
        </SheetHeader>
        <SheetBody testID="task-detail-dialog">{body}</SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  headingBlock: {
    gap: theme.spacing(1.5),
  },
  field: {
    gap: theme.spacing(1.5),
  },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  id: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.faint,
  },
  subjectHeading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  facts: {
    gap: theme.spacing(2.5),
  },
  fact: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(4),
  },
  term: {
    minWidth: theme.spacing(20),
    flexShrink: 0,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.dim,
  },
  factValue: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: theme.spacing(1.5),
  },
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  monoValue: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  liveDuration: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  pastDue: {
    color: theme.colors.magenta,
  },
  hint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  errorBox: {
    gap: theme.spacing(1),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['edge-red'],
    backgroundColor: theme.colors['tint-red'],
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  errorHeading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.red,
  },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.red,
  },
  outputBox: {
    gap: theme.spacing(1),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  outputHeading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.dim,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    maxWidth: '100%',
    minHeight: theme.spacing(8),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1),
  },
  chipDone: {
    opacity: 0.75,
  },
  chipPressed: {
    backgroundColor: theme.colors.panel,
  },
  chipId: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    color: theme.colors.faint,
  },
  chipSubject: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  chipResolved: {
    color: theme.colors.dim,
    textDecorationLine: 'line-through',
  },
  selectTrigger: {
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'space-between',
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.DEFAULT,
    paddingHorizontal: theme.spacing(3),
  },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: theme.spacing(3),
  },
  footerSpacer: {
    flex: 1,
  },
}));
