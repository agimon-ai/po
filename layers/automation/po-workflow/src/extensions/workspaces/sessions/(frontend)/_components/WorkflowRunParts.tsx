import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  cn,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  type DotTone,
  EmptyState,
  Input,
  OptionLabel,
  OptionRow,
  Popover,
  PopoverContent,
  PopoverFooter,
  PopoverHeader,
  PopoverTrigger,
  SearchIcon,
  SectionLabel,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import type {
  WorkflowJobView,
  WorkflowProgressState,
  WorkflowRunView,
  WorkflowStepView,
} from '../../../../../types/webWorkflows';
import { formatRunDuration } from '../_lib/runDuration';
import { deleteWorkflowRun, pauseWorkflowRun, resumeWorkflowRun, stopWorkflowRun } from '../_lib/terminalApi';
import { PENDING_LAUNCH_STALL_MS, pendingLaunchName, workflowRunIdentity } from '../_lib/workflowActivity';
import {
  isLive,
  RUN_FILTERS,
  type RunFilter,
  runDotTone,
  runFilterOf,
  runPriority,
  runSearchText,
  runState,
  STATE_GLYPH,
  workflowStateLabel,
} from '../_lib/workflowRunPresentation';
import type { PendingLaunch } from '../_lib/workflowsStore';
import { WorkflowDuration } from './WorkflowDuration';

export const STATE_ICON: Readonly<Record<WorkflowProgressState, { glyph: string; className: string }>> = {
  pending: { glyph: STATE_GLYPH.pending, className: 'text-po-faint' },
  running: { glyph: STATE_GLYPH.running, className: 'text-po-yellow' },
  resumed: { glyph: STATE_GLYPH.resumed, className: 'text-po-yellow' },
  completed: { glyph: STATE_GLYPH.completed, className: 'text-po-green' },
  failed: { glyph: STATE_GLYPH.failed, className: 'text-po-red' },
  skipped: { glyph: STATE_GLYPH.skipped, className: 'text-po-faint' },
  pause_requested: { glyph: STATE_GLYPH.pause_requested, className: 'text-po-blue' },
  paused: { glyph: STATE_GLYPH.paused, className: 'text-po-blue' },
};

export function spanDuration(
  startedAt: string | undefined,
  endedAt: string | undefined,
  now: number = Date.now(),
): string | undefined {
  if (startedAt === undefined) return undefined;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return undefined;
  const end = endedAt === undefined ? now : Date.parse(endedAt);
  if (!Number.isFinite(end)) return undefined;
  return formatRunDuration(Math.max(0, end - start));
}

export function runDot(run: WorkflowRunView): DotTone {
  return runDotTone(run);
}

export function WorkflowPicker({
  runs,
  selected,
  onSelect,
  className,
}: {
  runs: WorkflowRunView[];
  selected: WorkflowRunView;
  onSelect: (run: WorkflowRunView) => void;
  className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<RunFilter>('all');
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);
  const ordered = useMemo(() => [...runs].sort((left, right) => runPriority(left) - runPriority(right)), [runs]);
  const needle = query.trim().toLowerCase();
  const shown = ordered.filter(
    (run) => (filter === 'all' || runFilterOf(run) === filter) && runSearchText(run).includes(needle),
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          data-testid="workflow-picker"
          className={cn('h-8 w-full max-w-[360px] justify-start border-po-border bg-po-deep px-2.5', className)}
        >
          <SearchIcon className="h-3 w-3 shrink-0 text-po-faint" />
          <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">
            {selected.displayName}
          </span>
          <span className="shrink-0 text-sm font-normal text-po-dim">
            {runs.length} {t('workflow.ui.workflows.lowercase', 'workflows')}
          </span>
          <ChevronDownIcon className="h-3 w-3 shrink-0 text-po-dim" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        data-testid="workflow-picker-popover"
        className="w-[440px] border-po-edge-blue"
      >
        <PopoverHeader>
          <SectionLabel className="text-po-blue">{t('workflow.ui.workflow', 'Workflow')}</SectionLabel>
          <span className="truncate text-sm text-po-dim">{selected.displayName}</span>
        </PopoverHeader>
        <div className="border-b border-po-border-soft p-1.5">
          <Input
            ref={searchRef}
            data-testid="workflow-picker-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('workflow.ui.filterWorkflows.lowercase', 'filter workflows…')}
            className="w-full px-2 py-1 text-sm"
          />
        </div>
        <div
          role="listbox"
          aria-label={t('workflow.ui.workflows.lowercase', 'workflows')}
          className="flex max-h-[300px] flex-col gap-0.5 overflow-y-auto p-1.5"
        >
          {shown.length === 0 ? (
            <EmptyState
              size="compact"
              surface="plain"
              icon={<SearchIcon />}
              title={t('workflow.ui.noWorkflowMatches', 'No workflow matches')}
              secondaryAction={{ label: t('workflow.extra.clearFilter', 'Clear filter'), onAction: () => setQuery('') }}
            />
          ) : null}
          {shown.map((run) => {
            const active = workflowRunIdentity(run) === workflowRunIdentity(selected);
            return (
              <OptionRow
                key={workflowRunIdentity(run)}
                density="compact"
                active={active}
                data-testid={`workflow-option-${run.runKey}`}
                data-run-stage={run.stage}
                data-active={active}
                onClick={() => {
                  onSelect(run);
                  setOpen(false);
                }}
                className={cn(
                  'w-full gap-2.5 py-1.5 transition-colors hover:bg-po-deep focus-visible:bg-po-deep',
                  active && 'bg-po-tint-blue hover:brightness-125',
                )}
              >
                <span className="w-14 shrink-0 truncate text-sm text-po-dim">
                  {workflowStateLabel(t, runState(run))}
                </span>
                <OptionLabel density="compact" className={active ? 'text-po-blue' : 'text-po-hi'}>
                  {run.displayName}
                </OptionLabel>
                <span className="max-w-[40%] truncate text-sm text-po-dim">
                  {[run.position?.job, run.position?.step].filter(Boolean).join(' · ')}
                </span>
                <Dot tone={runDot(run)} pulse={run.stage === 'running'} />
              </OptionRow>
            );
          })}
        </div>
        <PopoverFooter className="flex-wrap justify-start gap-1 py-1.5">
          <SectionLabel className="mr-1">{t('workflow.ui.status.lowercase', 'status')}</SectionLabel>
          {RUN_FILTERS.map((candidate) => {
            const current = filter === candidate;
            return (
              <Button
                key={candidate}
                variant="ghost"
                size="xs"
                data-testid={`workflow-filter-${candidate}`}
                data-current={current}
                onClick={() => setFilter(candidate)}
                className={cn(current && 'bg-po-blue/25 font-semibold text-po-blue hover:bg-po-blue/25')}
              >
                {workflowStateLabel(t, candidate)}
              </Button>
            );
          })}
        </PopoverFooter>
      </PopoverContent>
    </Popover>
  );
}

export function JobRow({
  job,
  now,
  selected,
  onSelect,
}: {
  job: WorkflowJobView;
  now?: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const icon = STATE_ICON[job.status];
  return (
    <OptionRow
      density="compact"
      active={selected}
      data-testid={`job-row-${job.name}`}
      data-job-status={job.status}
      onClick={onSelect}
      className={cn('gap-2 rounded px-2 py-1.5', !selected && 'hover:bg-po-deep')}
    >
      <span className={`w-3 shrink-0 text-xs ${icon.className}`}>{icon.glyph}</span>
      <OptionLabel density="compact" className={cn(selected ? 'text-po-hi' : 'text-po-text')}>
        {job.name}
      </OptionLabel>
      <span className="shrink-0 text-sm text-po-dim">
        <WorkflowDuration startedAt={job.startedAt} endedAt={job.endedAt} now={now} />
      </span>
    </OptionRow>
  );
}

export function StepRow({
  step,
  now,
  selected,
  onSelect,
  note,
  here = false,
}: {
  step: WorkflowStepView;
  now?: number;
  selected: boolean;
  onSelect: () => void;
  /** An extra line under the step, such as the dynamic workflows its agent started. */
  note?: ReactNode;
  /** The step session being viewed is this step. */
  here?: boolean;
}) {
  const t = useT();
  const icon = STATE_ICON[step.status];
  return (
    <button
      type="button"
      disabled={step.status === 'pending'}
      title={`${step.name}: ${workflowStateLabel(t, step.status)}`}
      data-testid={`step-row-${step.name}`}
      data-step-status={step.status}
      data-active={selected}
      data-here={here || undefined}
      aria-current={here ? 'step' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full cursor-pointer flex-col gap-0.5 rounded px-2 py-1.5 text-left enabled:hover:bg-po-deep disabled:cursor-default',
        selected && 'bg-po-tint-blue ring-1 ring-inset ring-po-blue/40',
        here && 'bg-po-tint-green ring-1 ring-inset ring-po-edge-green',
      )}
    >
      <span className="flex items-center gap-2">
        <span className={`w-3 shrink-0 text-xs ${icon.className}`}>{icon.glyph}</span>
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-base font-medium',
            step.status === 'failed' ? 'text-po-red' : 'text-po-text',
          )}
        >
          {step.name}
        </span>
        {step.group === undefined ? null : (
          // Steps of one group run side by side; the group names them together.
          <span data-testid={`step-group-${step.name}`} className="max-w-24 shrink-0 truncate text-sm text-po-dim">
            ∥ {step.group}
          </span>
        )}
        {here ? (
          <span className="shrink-0 rounded-full bg-po-panel px-2 text-sm font-medium text-po-green">
            {t('workflow.ui.youAreHere', 'You are here')}
          </span>
        ) : (
          <span className="shrink-0 text-sm text-po-dim">
            {step.status === 'pending' ? (
              workflowStateLabel(t, step.status)
            ) : (
              <WorkflowDuration startedAt={step.startedAt} endedAt={step.endedAt} now={now} />
            )}
          </span>
        )}
      </span>
      {step.reason === undefined ? null : (
        <span
          data-testid={`step-reason-${step.name}`}
          title={step.reason}
          className={cn('truncate pl-5 text-sm', step.status === 'failed' ? 'text-po-red' : 'text-po-dim')}
        >
          {step.reason}
        </span>
      )}
      {note}
    </button>
  );
}

/** Restores keyboard focus to the opener when a conditionally-mounted dialog unmounts. */
export function useRestoreFocus(): void {
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);
}

export function PendingLaunchBanner({
  pending,
  onRetry,
  onDismiss,
  compact = false,
}: {
  pending: PendingLaunch;
  onRetry?: () => void;
  onDismiss?: () => void;
  compact?: boolean;
}) {
  const t = useT();
  const [stalledFor, setStalledFor] = useState<number>();
  const [mountNow] = useState(() => Date.now());
  const stalled = stalledFor === pending.requestedAt || mountNow - pending.requestedAt >= PENDING_LAUNCH_STALL_MS;
  useEffect(() => {
    if (stalled) return;
    const remaining = Math.max(0, pending.requestedAt + PENDING_LAUNCH_STALL_MS - Date.now());
    const timer = setTimeout(() => setStalledFor(pending.requestedAt), remaining);
    return () => clearTimeout(timer);
  }, [pending.requestedAt, pending.workflowPath, stalled]);

  const name = pendingLaunchName(pending.workflowPath);
  return (
    <output
      aria-live="polite"
      data-testid="workflow-pending-launch"
      data-stalled={stalled || undefined}
      className={cn(
        'flex flex-col gap-1 rounded-md border border-po-border-soft bg-po-panel',
        compact ? 'px-2 py-1.5' : 'mb-3 px-3 py-2',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Dot tone="yellow" pulse />
        <span className="sr-only">{t('workflow.ui.state.starting', 'Starting')}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">
          {t('workflow.ui.startingWorkflow', 'Starting {name}…', { name })}
        </span>
      </div>
      {stalled ? (
        <div className="flex flex-wrap items-center gap-2 pl-3.5 text-sm text-po-dim">
          <span className="min-w-0 flex-1">
            {t('workflow.ui.pendingLaunchStalled', 'Taking longer than usual to start.')}
          </span>
          {onRetry && pending.line !== undefined ? (
            <Button variant="outline" size="xs" data-testid="workflow-pending-retry" onClick={onRetry}>
              {t('workflow.ui.retry', 'Retry')}
            </Button>
          ) : null}
          {onDismiss ? (
            <Button variant="ghost" size="xs" data-testid="workflow-pending-dismiss" onClick={onDismiss}>
              {t('workflow.ui.dismiss', 'Dismiss')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </output>
  );
}

export function DeleteWorkflowDialog({
  run,
  sessionId,
  canInteract = true,
  onClose,
  onDeleted,
}: {
  run: WorkflowRunView;
  sessionId: string;
  canInteract?: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  useRestoreFocus();
  const t = useT();
  // Snapshot identity on open so live updates never silently retarget deletion to a newer generation.
  const [snapshot] = useState(() => ({
    workspace: run.workspace,
    runKey: run.routeKey ?? run.runKey,
    expectedRunId: run.runId,
    displayName: run.displayName,
  }));
  const [deleting, setDeleting] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState<string>();

  const confirm = (): void => {
    if (!canInteract || conflicted || deleting) return;
    setDeleting(true);
    setError(undefined);
    void deleteWorkflowRun(snapshot.workspace, snapshot.runKey, sessionId, {
      expectedRunId: snapshot.expectedRunId,
    }).then(
      (result) => {
        if ('error' in result) {
          setDeleting(false);
          setError(result.error);
          if (result.status === 409) setConflicted(true);
          return;
        }
        onDeleted();
      },
      () => {
        setDeleting(false);
        setError(
          t('workflow.ui.deleteUnconfirmed', 'Could not confirm deletion. Refresh the list before trying again.'),
        );
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <DialogContent width="md" data-testid="delete-workflow-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>
            {t('workflow.ui.delete', 'Delete')} {snapshot.displayName}?
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="text-sm leading-relaxed text-po-dim">
            {' '}
            {t(
              'workflow.ui.thisPermanentlyRemovesTheWorkflowRunIncludingItsLogsAndArtifactsThisActionCannotBeUndone',
              'This permanently removes this workflow run, all prior generations under this run key, and its logs and artifacts. This action cannot be undone.',
            )}{' '}
            {isLive(run)
              ? t('workflow.ui.deleteStopsFirst', 'The workflow is still going, so Po stops it first.')
              : null}
          </p>
          {error === undefined ? null : (
            <p data-testid="delete-workflow-error" className="text-base text-po-red">
              {error}
            </p>
          )}
          <DialogFooter>
            <span className="min-w-0 flex-1" />
            <Button
              variant="outline"
              size="xs"
              data-testid="delete-workflow-cancel"
              disabled={deleting}
              onClick={onClose}
            >
              {' '}
              {conflicted
                ? t('workflow.ui.closeAndRefresh', 'Close & refresh')
                : t('workflow.ui.cancel.lowercase', 'cancel')}{' '}
            </Button>
            <Button
              variant="danger"
              size="xs"
              data-testid="delete-workflow-confirm"
              disabled={!canInteract || conflicted}
              loading={deleting}
              loadingLabel="deleting workflow"
              onClick={confirm}
            >
              {' '}
              {t('workflow.ui.deletePermanently.lowercase', 'delete permanently')}{' '}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** Confirmation dialog for stopping a running or waiting workflow run. */
export function StopWorkflowDialog({
  run,
  sessionId,
  canInteract = true,
  onClose,
  onStopped,
}: {
  run: WorkflowRunView;
  sessionId: string | null;
  canInteract?: boolean;
  onClose: () => void;
  onStopped?: () => void;
}) {
  const t = useT();
  // Snapshot identity on open so live updates never silently retarget Stop to a newer generation.
  const [snapshot] = useState(() => ({
    workspace: run.workspace,
    runKey: run.routeKey ?? run.runKey,
    expectedRunId: run.runId,
    displayName: run.displayName,
    waiting: run.waiting === true,
  }));
  const [stopping, setStopping] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [error, setError] = useState<string>();

  const confirm = (): void => {
    if (!canInteract || conflicted) return;
    setStopping(true);
    setError(undefined);
    void stopWorkflowRun(snapshot.workspace, snapshot.runKey, sessionId, {
      expectedRunId: snapshot.expectedRunId,
    }).then((result) => {
      if ('error' in result) {
        setStopping(false);
        setError(result.error);
        if (result.status === 409) setConflicted(true);
        return;
      }
      setStopping(false);
      onStopped?.();
      onClose();
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !stopping) onClose();
      }}
    >
      <DialogContent width="md" data-testid="stop-workflow-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>
            {snapshot.waiting
              ? t('workflow.ui.stopWaitingWorkflow', 'Stop waiting workflow?')
              : t('workflow.ui.stopRunTitle', 'Stop {name}?', { name: snapshot.displayName })}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <p className="text-sm leading-relaxed text-po-dim">
            {snapshot.waiting
              ? t(
                  'workflow.ui.stopWaitingBody',
                  'This run is waiting for your approval. Stopping cancels the run and withdraws pending approval requests so nothing stays stuck in your inbox.',
                )
              : t(
                  'workflow.ui.stopRunningBody',
                  'Stopping cancels the active step and ends this run early. You can still inspect its logs and artifacts afterward.',
                )}
          </p>
          {error === undefined ? null : (
            <p data-testid="stop-workflow-dialog-error" role="alert" className="text-base text-po-red">
              {error}
            </p>
          )}
          <DialogFooter>
            <span className="min-w-0 flex-1" />
            <Button
              variant="outline"
              size="xs"
              data-testid="stop-workflow-cancel"
              disabled={stopping}
              onClick={onClose}
            >
              {conflicted ? t('workflow.ui.closeAndRefresh', 'Close & refresh') : t('workflow.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant="danger"
              size="xs"
              data-testid="stop-workflow-confirm"
              disabled={!canInteract || conflicted}
              loading={stopping}
              loadingLabel={t('workflow.extra.stopping.progress', 'Stopping…')}
              onClick={confirm}
            >
              {snapshot.waiting
                ? t('workflow.ui.stopAndWithdrawApproval', 'Stop and withdraw approval')
                : t('workflow.extra.stopWorkflow', 'Stop workflow')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** Controls for a live workflow: 1-click Pause/Resume (while running) and Stop with confirmation. */
export function StopWorkflowButton({
  run,
  sessionId,
  canInteract = true,
}: {
  run: WorkflowRunView;
  sessionId: string | null;
  canInteract?: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState<'pausing' | 'resuming'>();
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [error, setError] = useState<string>();

  const runKey = run.routeKey ?? run.runKey;
  const paused = run.executionState === 'paused';
  const pausing = busy === 'pausing' || run.executionState === 'pause_requested';
  const resuming = busy === 'resuming' || run.executionState === 'resume_requested';
  const stopping = run.stopping === true;

  const pause = (): void => {
    if (!canInteract || stopping) return;
    setBusy('pausing');
    setError(undefined);
    void pauseWorkflowRun(run.workspace, runKey, sessionId, { expectedRunId: run.runId }).then((result) => {
      setBusy(undefined);
      if ('error' in result) setError(result.error);
    });
  };

  const resume = (): void => {
    if (!canInteract || stopping) return;
    setBusy('resuming');
    setError(undefined);
    void resumeWorkflowRun(run.workspace, runKey, sessionId, { expectedRunId: run.runId }).then((result) => {
      setBusy(undefined);
      if ('error' in result) setError(result.error);
    });
  };

  return (
    <div className="flex shrink-0 flex-col gap-1 border-t border-po-border-soft p-1.5">
      {error === undefined ? null : (
        <span data-testid="stop-workflow-error" role="alert" className="px-1 text-base text-po-red">
          {error}
        </span>
      )}
      <div className="flex items-center gap-1.5">
        {run.stage === 'running' ? (
          paused || resuming ? (
            <Button
              variant="outline"
              size="xs"
              data-testid="resume-workflow"
              disabled={!canInteract || resuming || stopping}
              loading={resuming}
              loadingLabel={t('workflow.ui.resuming', 'Resuming…')}
              onClick={resume}
              className="flex-1"
            >
              {t('workflow.ui.resume', 'Resume')}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="xs"
              data-testid="pause-workflow"
              disabled={!canInteract || pausing || stopping}
              loading={pausing}
              loadingLabel={t('workflow.ui.pausing', 'Pausing…')}
              onClick={pause}
              className="flex-1"
            >
              {t('workflow.ui.pause', 'Pause')}
            </Button>
          )
        ) : null}
        <Button
          variant="danger-outline"
          size="xs"
          data-testid="stop-workflow"
          disabled={!canInteract || pausing || resuming || stopping}
          loading={stopping}
          loadingLabel={t('workflow.extra.stopping.progress', 'Stopping…')}
          onClick={() => setConfirmingStop(true)}
          className="flex-1"
        >
          {t('workflow.extra.stopWorkflow', 'Stop workflow')}
        </Button>
      </div>
      {confirmingStop ? (
        <StopWorkflowDialog
          run={run}
          sessionId={sessionId}
          canInteract={canInteract}
          onClose={() => setConfirmingStop(false)}
        />
      ) : null}
    </div>
  );
}
