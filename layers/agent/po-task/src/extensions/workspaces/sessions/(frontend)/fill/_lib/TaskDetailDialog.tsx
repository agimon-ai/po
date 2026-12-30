import { useLocale, useT } from '@agimon-ai/po-core/web';
import type { SessionFrameSender } from '@agimon-ai/po-core/web';
import {
  ageLabel,
  AgentAvatar,
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  formatRunDuration,
  Input,
  Label,
  LiveDuration,
  Markdown,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react';

import type { WebTask, WebTaskStatus } from '../../../../../../types/webTasks';
import {
  canEditTask,
  canMessageTaskAgent,
  canRemoveTask,
  formatTaskTimestamp,
  isTaskFocusedToday,
  runsThisWindow,
  canRetryTask,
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
} from '../../channel/_lib/tasksStore';
import type { RunTarget, SubagentRunControl } from './subagentRunControl';
import { delegationAvatarState, TASK_STATUS_TONE } from './taskStatusTone';
import { useTaskRunControl } from './useTaskRunControl';

/** How the one task dialog is opened: reading it, changing it, or steering its run. */
export type TaskDialogMode = 'view' | 'edit' | 'message';

const DESCRIPTION_ROWS = 5;
const MESSAGE_ROWS = 4;
const CLOCK_TICK_MS = 60_000;
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green/70';

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-base font-medium text-po-text">
        {label}
      </Label>
      {children}
    </div>
  );
}

/** One term and its value in the facts list. */
function Fact({ term, testId, children }: { term: string; testId: string; children: ReactNode }) {
  return (
    <>
      <dt className="pt-0.5 text-base text-po-dim">{term}</dt>
      <dd
        data-testid={testId}
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-words text-base text-po-text"
      >
        {children}
      </dd>
    </>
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
      <span className="font-mono text-xs text-po-faint">#{id}</span>
      {linked ? <span className="max-w-44 truncate">{linked.subject}</span> : null}
    </>
  );
  const chipClass = `inline-flex max-w-full items-center gap-1.5 rounded-md border border-po-border bg-po-deep px-2 py-0.5 text-sm ${
    resolved ? 'text-po-dim line-through opacity-75' : 'text-po-text'
  }`;

  if (linked && onSelect) {
    return (
      <button
        type="button"
        data-testid={`task-detail-dep-${id}`}
        aria-label={t('task.ui.openTask', 'Open task #{id}: {subject}', { id, subject: linked.subject })}
        onClick={() => onSelect(id)}
        className={`${chipClass} transition-colors hover:border-po-green/60 hover:bg-po-panel ${FOCUS_RING}`}
      >
        {content}
      </button>
    );
  }
  return (
    <span data-testid={`task-detail-dep-${id}`} className={chipClass}>
      {content}
    </span>
  );
}

function TaskFacts({
  task,
  tasks,
  now,
  onSelectTask,
  openRun,
}: {
  task: WebTask;
  tasks: readonly WebTask[];
  now: number;
  onSelectTask?: (taskId: number) => void;
  openRun?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const agent = taskAgentName(task.delegation);
  const avatarState = delegationAvatarState(task.delegation?.state);
  const agentRole = task.delegation?.agent && task.delegation.agent !== agent ? task.delegation.agent : undefined;
  const startedMs = task.delegation?.startedAt ? Date.parse(task.delegation.startedAt) : Number.NaN;
  const liveRunSince = task.delegation?.state === 'running' && Number.isFinite(startedMs) ? startedMs : undefined;
  const result = task.delegation?.result;
  const durationLabel =
    liveRunSince === undefined && result?.durationMs !== undefined ? formatRunDuration(result.durationMs) : undefined;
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
    <dl data-testid="task-detail-facts" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2.5">
      {agent ? (
        <Fact term={t('task.ui.agent', 'Agent')} testId="task-detail-agent">
          <span aria-hidden="true" className="inline-flex">
            <AgentAvatar
              name={agent}
              seed={task.delegation?.identity ?? agent}
              {...(avatarState ? { state: avatarState } : {})}
              size="sm"
            />
          </span>
          {openRun ? (
            <button
              type="button"
              data-testid="task-detail-open-run"
              aria-label={t('task.ui.openConversation', "open {name}'s conversation", { name: agent })}
              onClick={openRun}
              className={`rounded-sm text-sm text-po-blue hover:underline ${FOCUS_RING}`}
            >
              {agent}
            </button>
          ) : (
            <span>{agent}</span>
          )}
          {agentRole ? <span className="text-sm text-po-dim">({agentRole})</span> : null}
          {liveRunSince !== undefined ? (
            <LiveDuration label={taskStatusLabel('running', t)} since={liveRunSince} className="text-sm text-po-dim" />
          ) : task.delegation?.state ? (
            <span className="text-sm text-po-dim">{taskStatusLabel(task.delegation.state, t)}</span>
          ) : null}
        </Fact>
      ) : null}
      {task.delegation?.model ? (
        <Fact term={t('task.ui.model', 'Model')} testId="task-detail-model">
          <span className="font-mono text-sm">{task.delegation.model}</span>
        </Fact>
      ) : null}
      {hasDuration ? (
        <Fact term={t('task.ui.duration', 'Duration')} testId="task-detail-duration">
          {durationLabel ? <span>{durationLabel}</span> : null}
          {durationLabel && toolCountLabel ? <span className="text-po-faint">·</span> : null}
          {toolCountLabel ? <span className="text-po-dim">{toolCountLabel}</span> : null}
        </Fact>
      ) : null}
      {doing ? (
        <Fact term={t('task.ui.doingNow', 'Doing now')} testId="task-detail-active-form">
          {doing}
        </Fact>
      ) : null}
      {task.blockedBy.length > 0 ? (
        <Fact term={t('task.ui.waitsFor', 'Waits for')} testId="task-detail-blocked-by">
          {task.blockedBy.map((id) => (
            <DependencyChip key={id} id={id} linked={taskById.get(id)} onSelect={onSelectTask} />
          ))}
        </Fact>
      ) : null}
      {blocks.length > 0 ? (
        <Fact term={t('task.ui.blocks', 'Blocks')} testId="task-detail-blocks">
          {blocks.map((entry) => (
            <DependencyChip key={entry.id} id={entry.id} linked={entry} onSelect={onSelectTask} />
          ))}
        </Fact>
      ) : null}
      {task.owner ? (
        <Fact term={t('task.ui.owner', 'Owner')} testId="task-detail-owner">
          {task.owner}
        </Fact>
      ) : null}
      {hasSchedule ? (
        <Fact
          term={target !== undefined ? t('task.ui.runs', 'Runs') : t('task.ui.timebox', 'Timebox')}
          testId="task-detail-timebox"
        >
          {target !== undefined ? (
            task.runs ? (
              <>
                <span>
                  {t('task.ui.windowRuns', '{count}/{target} this window', {
                    count: runsThisWindow(task, now),
                    target,
                  })}
                </span>
                <span className="text-po-faint">·</span>
                <span className="text-po-dim">
                  {t('task.ui.totalRuns', '{count} total', { count: task.runs.total })}
                </span>
              </>
            ) : (
              <span className="text-po-dim">{t('task.ui.notRunYet', 'Not run yet')}</span>
            )
          ) : null}
          {target !== undefined && isTaskFocusedToday(task, now) ? (
            <Badge tone="green" data-testid="task-detail-focused-today">
              {t('task.ui.focusedToday', 'Focused today')}
            </Badge>
          ) : null}
          {target !== undefined && due ? <span className="text-po-faint">·</span> : null}
          {due ? <span className={due.past ? 'text-po-magenta' : 'text-po-dim'}>{due.text}</span> : null}
          {lastRunFailed ? (
            <>
              <span className="text-po-faint">·</span>
              <span className="text-po-red">{t('task.ui.lastRunFailed', 'Last run failed')}</span>
            </>
          ) : null}
        </Fact>
      ) : null}
      {lastRunAt ? (
        <Fact term={t('task.ui.lastRun', 'Last run')} testId="task-detail-last-run">
          <Badge data-testid="task-detail-run-recorded">{t('task.ui.recorded', 'Recorded')}</Badge>
          <span title={lastRunAt.tooltip}>{lastRunAt.short}</span>
          {task.runs?.lastNote ? (
            <span data-testid="task-detail-run-note-text" className="w-full text-sm text-po-dim">
              {task.runs.lastNote}
            </span>
          ) : null}
          {task.runs?.lastReportedRef ? (
            <span data-testid="task-detail-run-reported-ref" className="w-full font-mono text-xs text-po-dim">
              {t('task.ui.reportedRef', 'Reported ref: {ref}', { ref: task.runs.lastReportedRef })}
            </span>
          ) : null}
        </Fact>
      ) : null}
      {created ? (
        <Fact term={t('task.ui.created', 'Created')} testId="task-detail-created">
          <span title={created.tooltip}>{created.short}</span>
        </Fact>
      ) : null}
      {updated ? (
        <Fact term={t('task.ui.updated', 'Updated')} testId="task-detail-updated">
          <span title={updated.tooltip}>{updated.short}</span>
        </Fact>
      ) : null}
    </dl>
  );
}

/**
 * One task, read first and changed second. Every change leaves as a prompt the
 * session can see, so the agent remains the only writer of task state.
 */
export function TaskDetailDialog({
  task,
  tasks = [],
  sessionId,
  mode: initialMode,
  send,
  onClose,
  onSelectTask,
  openRun,
  controlAllowed = false,
  runControl,
  initialConfirmation,
  initialRunNote,
  embedded,
}: {
  embedded?: ReactNode;
  task: WebTask;
  tasks?: readonly WebTask[];
  sessionId: string;
  mode: TaskDialogMode;
  send: SessionFrameSender;
  onClose: () => void;
  onSelectTask?: (taskId: number) => void;
  openRun?: () => void;
  controlAllowed?: boolean;
  initialConfirmation?: RunTarget;
  initialRunNote?: string;
  runControl?: SubagentRunControl;
}) {
  const t = useT();
  const baseId = useId();
  const [mode, setMode] = useState<TaskDialogMode>(initialMode);
  const [draft, setDraft] = useState<TaskEditDraft>(() => taskEditDraft(task));
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const agent = task.delegation?.agent;
  const agentName = taskAgentName(task.delegation);
  const canEdit = canEditTask(task);
  const canMessage = canMessageTaskAgent(task);
  const canRemove = canRemoveTask(task);
  const canRetry = canRetryTask(task);
  // React's own subscription: the dialog also renders outside the cockpit's store provider.
  const subscribe = useCallback((listener: () => void) => {
    const subscription = taskStore.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const ack = useSyncExternalStore(
    subscribe,
    () => taskStore.select(taskStore.store.state, sessionId).pending?.[task.id],
  );

  const activeMode: TaskDialogMode =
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
    controlAllowed,
    runControl,
    initialConfirmation,
    initialRunNote,
    send,
    onClose,
  });

  const editFormId = `${baseId}-edit-form`;
  const messageFormId = `${baseId}-message-form`;
  const subjectId = `${baseId}-subject`;
  const descriptionId = `${baseId}-description`;
  const statusId = `${baseId}-status`;
  const messageId = `${baseId}-message`;

  useEffect(() => {
    if (!embedded || activeMode === 'view') return;
    document.getElementById(activeMode === 'edit' ? subjectId : messageId)?.focus();
  }, [embedded, activeMode, subjectId, messageId]);

  const cancelForm = (): void => {
    if (initialMode === 'view') {
      setDraft(taskEditDraft(task));
      setMessage('');
      setMode('view');
      return;
    }
    onClose();
  };

  const submitEdit = (event?: FormEvent): void => {
    event?.preventDefault();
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

  const Footer = embedded ? InlineFooter : DialogFooter;
  const body = (
    <>
      {held ? (
        <>
          <p className="max-h-24 overflow-y-auto break-words text-sm text-po-dim">{held}</p>
          <Button
            variant="outline"
            type="button"
            onClick={() => {
              setMessage(held);
              hold(undefined);
              setRunNote(undefined);
            }}
          >
            {t('task.ui.control.copy', 'Copy to draft')}
          </Button>
          <Button
            variant="outline"
            type="button"
            onClick={() => {
              hold(undefined);
              setRunNote(undefined);
            }}
          >
            {t('task.ui.control.dismiss', 'Dismiss')}
          </Button>
        </>
      ) : null}
      {runNote ? (
        <p role="alert" data-testid="task-detail-run-note" className="text-sm text-po-red">
          {runNote}
        </p>
      ) : null}
      {activeMode === 'view' ? (
        <>
          {ack ? (
            <output
              data-testid="task-detail-ack"
              className="flex items-center gap-2 rounded-md border border-po-border px-3 py-2 text-sm text-po-dim"
            >
              <span className="min-w-0 flex-1">
                {taskAckState(ack, now) === 'sending'
                  ? t('task.ui.sentWaitingForPoToApplyIt', 'Sent. Waiting for Po to apply it.')
                  : t('task.ui.notAppliedYet', 'Not applied yet')}
              </span>
              {taskAckState(ack, now) === 'notApplied' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="task-detail-resend"
                  onClick={() => resendTaskRequest(send, sessionId, task.id, ack)}
                >
                  {t('task.ui.resend', 'Resend')}
                </Button>
              ) : null}
            </output>
          ) : null}
          {embedded ?? (
            <>
              {descriptionText ? (
                <div data-testid="task-detail-description" className="text-base text-po-text">
                  <Markdown text={descriptionText} />
                </div>
              ) : task.status !== 'completed' ? (
                <p data-testid="task-detail-description" className="text-sm text-po-dim">
                  {t('task.ui.noDescription', 'No description')}
                </p>
              ) : null}

              {runError ? (
                <div
                  role="alert"
                  data-testid="task-detail-run-error"
                  className="flex flex-col gap-1 rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 text-sm text-po-red"
                >
                  <span className="font-medium">{t('task.ui.runError', 'Run error')}</span>
                  <span className="whitespace-pre-wrap break-words">
                    {t('task.ui.delegationProblem', 'Po couldn’t finish this task with the assigned agent.')}
                  </span>
                </div>
              ) : null}

              {runOutput ? (
                <div
                  data-testid="task-detail-run-output"
                  className="flex flex-col gap-1 rounded-md border border-po-border bg-po-deep px-3 py-2 text-sm text-po-text"
                >
                  <span className="font-medium text-po-dim">{t('task.ui.runOutcome', 'Run outcome')}</span>
                  <span className="block whitespace-pre-wrap break-words">{runOutput}</span>
                </div>
              ) : null}

              <TaskFacts
                task={task}
                tasks={tasks}
                now={now}
                {...(onSelectTask ? { onSelectTask } : {})}
                {...(openRun ? { openRun } : {})}
              />
            </>
          )}
        </>
      ) : null}

      {activeMode === 'edit' ? (
        <form id={editFormId} onSubmit={submitEdit} className="flex flex-col gap-4">
          <Field id={subjectId} label={t('task.ui.subject', 'Subject')}>
            <Input
              id={subjectId}
              data-testid="task-detail-subject-input"
              value={draft.subject}
              onChange={(event) => setDraft({ ...draft, subject: event.target.value })}
            />
          </Field>
          <Field id={descriptionId} label={t('task.ui.description', 'Description')}>
            <Textarea
              id={descriptionId}
              data-testid="task-detail-description-input"
              rows={DESCRIPTION_ROWS}
              value={draft.description}
              placeholder={t('task.ui.whatThisTaskCovers', 'What this task covers')}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
            />
          </Field>
          <Field id={statusId} label={t('task.ui.status', 'Status')}>
            <Select
              value={draft.status}
              onValueChange={(value) => setDraft({ ...draft, status: value as WebTaskStatus })}
            >
              <SelectTrigger
                id={statusId}
                data-testid="task-detail-status-input"
                className="h-auto min-h-8 w-full min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {taskStatusChoices(task).map((status) => (
                  <SelectItem key={status} value={status}>
                    {taskStatusLabel(status, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {task.timebox?.target !== undefined ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-po-border bg-po-deep px-3 py-2.5">
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={draft.focusedToday ? 'primary' : 'outline'}
                  aria-pressed={draft.focusedToday === true}
                  data-testid="task-detail-focus-toggle"
                  onClick={() => setDraft({ ...draft, focusedToday: !draft.focusedToday })}
                >
                  {draft.focusedToday
                    ? t('task.ui.focusedToday', 'Focused today')
                    : t('task.ui.focusToday', 'Focus today')}
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm text-po-dim">{t('task.ui.dailyTarget', 'Daily target')}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="task-detail-target-dec"
                  disabled={(draft.target ?? task.timebox.target) <= 1}
                  onClick={() =>
                    setDraft({ ...draft, target: Math.max(1, (draft.target ?? task.timebox!.target!) - 1) })
                  }
                >
                  -
                </Button>
                <span data-testid="task-detail-target-value" className="min-w-6 text-center font-mono text-sm">
                  {draft.target ?? task.timebox.target}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="task-detail-target-inc"
                  disabled={(draft.target ?? task.timebox.target) >= 24}
                  onClick={() =>
                    setDraft({ ...draft, target: Math.min(24, (draft.target ?? task.timebox!.target!) + 1) })
                  }
                >
                  +
                </Button>
              </div>
            </div>
          ) : null}
        </form>
      ) : null}

      {activeMode === 'message' && agent ? (
        <form id={messageFormId} onSubmit={submitMessage} className="flex flex-col gap-4">
          <Field id={messageId} label={t('task.ui.messageTo', 'Message to {name}', { name: agentName ?? '' })}>
            <Textarea
              id={messageId}
              data-testid="task-detail-message-input"
              rows={MESSAGE_ROWS}
              value={message}
              readOnly={!!held || runBusy}
              placeholder={t('task.ui.guidanceForTheRunWorkingOnThisTask', 'Guidance for the run working on this task')}
              onChange={(event) => setMessage(event.target.value)}
            />
          </Field>
        </form>
      ) : null}
    </>
  );
  const messageButton = canMessage ? (
    <Button
      type="button"
      variant={embedded ? 'ghost' : 'outline'}
      className={embedded ? 'min-h-11 w-full' : undefined}
      data-testid="task-detail-open-message"
      onClick={() => {
        setConfirmingRemove(false);
        setRecipient(target);
        setLegacy(runControl?.version === 1);
        confirm(undefined);
        setMode('message');
      }}
    >
      {t('task.ui.messageAgent', 'Message agent')}
    </Button>
  ) : null;
  const controls = (
    <Footer variant="bar" className="flex flex-wrap gap-2 py-2.5 sm:py-3">
      {activeMode === 'view' ? (
        <>
          {canRemove ? (
            confirmingRemove ? (
              <>
                <Button type="button" variant="danger" data-testid="task-detail-confirm-remove" onClick={submitRemove}>
                  {t('task.ui.confirmRemove', 'Confirm remove')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  data-testid="task-detail-cancel-remove"
                  onClick={() => setConfirmingRemove(false)}
                >
                  {t('task.ui.cancel', 'Cancel')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="danger-outline"
                data-testid="task-detail-remove"
                onClick={() => setConfirmingRemove(true)}
              >
                {t('task.ui.remove', 'Remove')}
              </Button>
            )
          ) : null}
          <span className="min-w-0 flex-1" />
          {!embedded && (
            <Button type="button" variant="outline" data-testid="task-detail-close" onClick={onClose}>
              {t('task.ui.close', 'Close')}
            </Button>
          )}
          {confirmation && canStop ? (
            <Button variant="outline" type="button" onClick={() => confirm(undefined)}>
              {t('task.ui.cancel', 'Cancel')}
            </Button>
          ) : null}
          {canStop ? (
            <Button
              type="button"
              variant="danger-outline"
              data-testid="task-detail-stop"
              disabled={runBusy}
              onClick={submitStop}
            >
              {confirmation
                ? t('task.ui.control.confirm', 'Stop {name}?', { name: confirmation.label })
                : t('task.ui.stopRun', 'Stop run')}
            </Button>
          ) : null}
          {!embedded && messageButton}
          {canEdit ? (
            <Button
              type="button"
              variant={embedded || canRetry ? 'outline' : 'primary'}
              data-testid="task-detail-open-edit"
              onClick={() => {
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
              type="button"
              variant="outline"
              data-testid="task-detail-retry"
              onClick={() => {
                requestTaskRetry(send, sessionId, task);
                onClose();
              }}
            >
              {t('task.ui.journey.retryTask', 'Retry task')}
            </Button>
          ) : null}
        </>
      ) : null}

      {activeMode === 'edit' ? (
        <>
          <span className="w-full text-sm text-po-dim sm:w-auto">
            {t(
              'task.ui.savedAsOnePromptNamingOnlyTheFieldsYouChanged',
              'Saved as one prompt naming only the fields you changed',
            )}
          </span>
          <span className="min-w-0 flex-1" />
          <Button type="button" variant="outline" data-testid="task-detail-cancel" onClick={cancelForm}>
            {t('task.ui.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form={editFormId} variant="primary" disabled={!canSave} data-testid="task-detail-save">
            {t('task.ui.save', 'Save')}
          </Button>
        </>
      ) : null}

      {activeMode === 'message' && agent ? (
        <>
          <span className="w-full text-sm text-po-dim sm:w-auto">{legacy ? ask : (recipient?.label ?? changed)}</span>
          <span className="min-w-0 flex-1" />
          <Button type="button" variant="outline" data-testid="task-detail-cancel" onClick={cancelForm}>
            {t('task.ui.cancel', 'Cancel')}
          </Button>
          <Button
            type="submit"
            form={messageFormId}
            variant="primary"
            disabled={
              !canSend ||
              runBusy ||
              !controlAllowed ||
              !!held ||
              (legacy ? runControl?.version !== 1 : !recipient?.canSteer)
            }
            data-testid="task-detail-send"
          >
            {legacy ? ask : t('task.ui.send', 'Send')}
          </Button>
        </>
      ) : null}
    </Footer>
  );
  if (
    embedded &&
    task.status === 'completed' &&
    !ack &&
    !task.timebox &&
    !task.delegation?.model &&
    !task.delegation?.result?.toolCount &&
    !task.delegation?.result?.durationMs &&
    !task.owner &&
    !canMessage &&
    !canStop
  )
    return body;
  if (embedded)
    return (
      <>
        {body}
        {activeMode === 'view' && messageButton}
        {activeMode === 'view' ? (
          <details>
            <summary className="cursor-pointer py-3 text-po-dim">
              {t('task.ui.journey.more', 'Task details and actions')}
            </summary>
            <TaskFacts task={{ ...task, blockedBy: [] }} tasks={[]} now={now} />
            {controls}
          </details>
        ) : (
          controls
        )}
      </>
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        width="lg"
        data-testid="task-detail-dialog"
        data-mode={activeMode}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (activeMode === 'view') return;
          const field = document.getElementById(activeMode === 'edit' ? subjectId : messageId);
          if (!field) return;
          event.preventDefault();
          field.focus();
        }}
      >
        <DialogHeader dismissible closeLabel={t('task.ui.closeTask', 'Close task')}>
          <div className="flex min-w-0 flex-col items-start gap-1 sm:flex-row sm:items-center sm:gap-2.5">
            <span className="font-mono text-sm text-po-faint">#{task.id}</span>
            <DialogTitle data-testid="task-detail-title" className="max-w-full break-words">
              {task.subject}
            </DialogTitle>
            <Badge data-testid="task-detail-status" className="shrink-0 items-center gap-1.5">
              <Dot tone={TASK_STATUS_TONE[task.status]} pulse={task.status === 'in_progress'} />
              {taskStatusLabel(task.status, t)}
            </Badge>
          </div>
        </DialogHeader>

        <DialogBody>{body}</DialogBody>
        {controls}
      </DialogContent>
    </Dialog>
  );
}

function InlineFooter({ children, className }: { children?: ReactNode; className?: string; variant?: string }) {
  return <div className={className}>{children}</div>;
}
