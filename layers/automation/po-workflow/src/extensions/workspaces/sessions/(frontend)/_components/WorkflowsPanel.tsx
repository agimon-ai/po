import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  cn,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  KebabIcon,
  Panel,
  STATUS_EDGE,
  StatusBadge,
  SearchIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useMemo, useState } from 'react';

import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import { openCatalog } from '../_lib/catalogStore';
import { dispatchRecovery } from '../_lib/childWorkflow';
import { openRunDirectory, pauseWorkflowRun, resumeWorkflowRun } from '../_lib/terminalApi';
import { canControlRun, canDeleteRun, canRecoverRun, ownsRun, workflowRunIdentity } from '../_lib/workflowActivity';
import {
  attentionFor,
  canRecover,
  isLive,
  RUN_FILTERS,
  type RunFilter,
  runFilterOf,
  runHeaderSubtitle,
  runPriority,
  runSearchText,
  runState,
  runStatusTone,
  workflowStateLabel,
} from '../_lib/workflowRunPresentation';
import { dismissPendingLaunch, focusRun, removeRun, requestLaunch, workflows } from '../_lib/workflowsStore';
import { openStep } from './StepTerminalPanel';
import { WorkflowDuration } from './WorkflowDuration';
import { DeleteWorkflowDialog, PendingLaunchBanner, runDot, StopWorkflowDialog } from './WorkflowRunParts';

/** One workflows tab per session. */
export const WORKFLOWS_TAB_ID = 'workflows-runs';

/** Where a card goes: the run's own workflow session, else the step it is on. */
function primaryOpen(
  run: WorkflowRunView,
  sessionId: string,
  props: Pick<WebPluginSlotProps, 'openSession' | 'openTransientTab'>,
): void {
  if (!ownsRun(run, sessionId) && run.ownerSessionId !== undefined && run.ownerLive !== false && props.openSession) {
    props.openSession(run.ownerSessionId);
    return;
  }
  focusRun(sessionId, workflowRunIdentity(run));
  if (run.position !== undefined) openStep(run, run.position.job, run.position.step, props);
}

function RunMenu({
  run,
  sessionId,
  delegated,
  canInteract,
  onOpen,
  onDelete,
  onOpenOwner,
  onRecover,
}: {
  run: WorkflowRunView;
  sessionId: string;
  delegated: boolean;
  canInteract: boolean;
  onOpen: () => void;
  onDelete: () => void;
  /** Opens the run's own workflow session, where it is paused and resumed; absent when that session is this one. */
  onOpenOwner?: () => void;
  onRecover: () => void;
}) {
  const t = useT();
  const paused = run.executionState === 'paused';
  const pausePending = run.executionState === 'pause_requested';
  const resumePending = run.executionState === 'resume_requested';
  const stopping = run.stopping === true;
  const canControl = canControlRun(run, sessionId, canInteract);
  const canDelete = canDeleteRun(run, sessionId, canInteract);
  const canRecoverAction = canRecoverRun(run, sessionId, canInteract) && canRecover(run);
  const ownerUnavailable = delegated && run.ownerLive === false;
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [error, setError] = useState<string>();
  const runKey = run.routeKey ?? run.runKey;
  const report = (result: { error?: string }): void => {
    if (result.error !== undefined) setError(result.error);
  };
  return (
    <>
      {error ? (
        <span
          role="alert"
          data-testid={`workflow-menu-error-${run.runKey}`}
          title={error}
          className="min-w-0 truncate text-sm text-po-red"
        >
          {error}
        </span>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            data-testid={`workflow-menu-${run.runKey}`}
            title={t('workflow.ui.whatThisRunCanDo.lowercase', 'what this run can do')}
            aria-label={t('workflow.ui.workflowActions.lowercase', 'workflow actions')}
            onClick={(event) => event.stopPropagation()}
          >
            <KebabIcon className="h-3 w-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid={`workflow-menu-content-${run.runKey}`}>
          <DropdownMenuItem data-testid={`workflow-open-${run.runKey}`} disabled={ownerUnavailable} onSelect={onOpen}>
            {ownerUnavailable
              ? t('workflow.ui.ownerSessionUnavailable', 'Owner session unavailable')
              : delegated
                ? t('workflow.ui.openOwningRun', 'Open owning run')
                : run.position
                  ? t('workflow.extra.lower.openCurrentStep', 'open current step')
                  : t('workflow.extra.lower.showInWorkflowDock', 'show in workflow dock')}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid={`workflow-folder-${run.runKey}`}
            onSelect={() => {
              setError(undefined);
              void openRunDirectory(run.workspace, runKey, sessionId).then(report);
            }}
          >
            {' '}
            {t('workflow.ui.openRunFolder.lowercase', 'open run folder')}{' '}
          </DropdownMenuItem>
          {run.stage === 'running' && canControl ? (
            <DropdownMenuItem
              data-testid={`workflow-pause-resume-${run.runKey}`}
              disabled={togglingPause || pausePending || resumePending || stopping}
              onSelect={() => {
                setTogglingPause(true);
                setError(undefined);
                const action = paused
                  ? resumeWorkflowRun(run.workspace, runKey, sessionId, { expectedRunId: run.runId })
                  : pauseWorkflowRun(run.workspace, runKey, sessionId, { expectedRunId: run.runId });
                void action.then((result) => {
                  setTogglingPause(false);
                  if ('error' in result) setError(result.error);
                });
              }}
            >
              {pausePending
                ? t('workflow.ui.pausing', 'Pausing…')
                : resumePending
                  ? t('workflow.ui.resuming', 'Resuming…')
                  : paused
                    ? t('workflow.ui.resume', 'Resume')
                    : t('workflow.ui.pause', 'Pause')}
            </DropdownMenuItem>
          ) : null}
          {onOpenOwner && delegated && !ownerUnavailable ? (
            <DropdownMenuItem data-testid={`workflow-open-owner-${run.runKey}`} onSelect={onOpenOwner}>
              {t('workflow.ui.openOwningRun', 'Open owning run')}
            </DropdownMenuItem>
          ) : null}
          {canRecoverAction ? (
            <DropdownMenuItem data-testid={`workflow-recover-${run.runKey}`} onSelect={onRecover}>
              {' '}
              {t('workflow.ui.recoverWithTheAgent.lowercase', 'recover with the agent')} · {run.ownerSessionId}{' '}
            </DropdownMenuItem>
          ) : null}
          {(isLive(run) && canControl) || canDelete ? <DropdownMenuSeparator /> : null}
          {isLive(run) && canControl ? (
            <DropdownMenuItem
              variant="destructive"
              data-testid={`workflow-stop-${run.runKey}`}
              disabled={stopping}
              onSelect={() => setConfirmingStop(true)}
            >
              {stopping
                ? t('workflow.extra.stopping.progress', 'Stopping…')
                : t('workflow.extra.stopWorkflow', 'Stop workflow')}
            </DropdownMenuItem>
          ) : null}
          {canDelete ? (
            <DropdownMenuItem variant="destructive" data-testid={`workflow-delete-${run.runKey}`} onSelect={onDelete}>
              {' '}
              {t('workflow.ui.delete.lowercase', 'delete')}{' '}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {confirmingStop ? (
        <StopWorkflowDialog
          run={run}
          sessionId={sessionId}
          canInteract={canInteract}
          onClose={() => setConfirmingStop(false)}
        />
      ) : null}
    </>
  );
}

function RunCard({
  run,
  sessionId,
  canInteract,
  now,
  onOpen,
  onDelete,
  onOpenOwner,
  onRecover,
}: {
  run: WorkflowRunView;
  sessionId: string;
  canInteract: boolean;
  now?: number;
  onOpen: () => void;
  onDelete: () => void;
  onOpenOwner?: () => void;
  onRecover: () => void;
}) {
  const t = useT();
  const filter = runFilterOf(run);
  const tone = runStatusTone(run);
  const state = runState(run);
  const attention = attentionFor(run, t);
  const delegated = !ownsRun(run, sessionId);
  const subtitle = runHeaderSubtitle(run, t);
  return (
    <Panel
      asChild
      className={cn(
        'flex min-w-0 flex-col text-left transition-colors outline-none hover:border-po-blue/50 focus-within:border-po-blue',
        STATUS_EDGE[tone],
      )}
    >
      <div data-testid={`workflow-card-${run.runKey}`} data-run-filter={filter}>
        <button
          type="button"
          data-testid={`workflow-open-card-${run.runKey}`}
          className="flex w-full min-w-0 cursor-pointer flex-col gap-1 px-3 pt-2.5 pb-2 text-left outline-none"
          onClick={onOpen}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Dot tone={runDot(run)} pulse={filter === 'running' && !run.waiting} />
            <span title={run.displayName} className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
              {run.displayName}
            </span>
            <StatusBadge size="xs" tone={tone} data-testid="workflow-card-state">
              {workflowStateLabel(t, state)}
            </StatusBadge>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-sm text-po-dim">
            <span title={run.workflowPath} className="min-w-0 flex-1 truncate">
              {subtitle}
            </span>
            <span className="shrink-0">
              <WorkflowDuration startedAt={run.startedAt} endedAt={run.finishedAt} now={now} />
            </span>
          </div>
          {run.prompt ? <span className="truncate text-sm text-po-text">{run.prompt}</span> : null}
          {attention ? (
            <span
              data-testid="workflow-card-attention"
              title={attention.text}
              className={cn(
                'truncate text-sm',
                attention.kind === 'error'
                  ? 'text-po-red'
                  : attention.kind === 'waiting'
                    ? 'text-po-magenta'
                    : 'text-po-yellow',
              )}
            >
              {attention.text}
            </span>
          ) : null}
        </button>
        <div className="flex shrink-0 items-center gap-3 border-t border-po-border-soft px-3 py-1.5">
          <span className="truncate text-sm text-po-dim">
            {run.jobs.length === 0
              ? t('workflow.extra.lower.noProgressYet', 'no progress yet')
              : t('workflow.ui.jobCount', '{done}/{total} jobs', {
                  done: run.jobs.filter((job) => job.status === 'completed' || job.status === 'skipped').length,
                  total: run.jobs.length,
                })}
            {delegated ? t('workflow.extra.lower.ownSession', ' · own session') : ''}
            {run.worktreeBranch ? ` · ${run.worktreeBranch}` : ''}
          </span>
          <span className="min-w-0 flex-1" />
          <RunMenu
            run={run}
            sessionId={sessionId}
            delegated={delegated}
            onOpen={onOpen}
            canInteract={canInteract}
            onDelete={onDelete}
            onOpenOwner={onOpenOwner}
            onRecover={onRecover}
          />
        </div>
      </div>
    </Panel>
  );
}

/**
 * The workflows tab: every YAML run this session knows, filterable by status
 * and searchable. Each card's menu opens, stops and deletes through the
 * workflow API; pausing and resuming happen in the run's own session, and
 * recovery is handed to that session's agent.
 */
export function WorkflowsPanel({
  sessionId,
  ownerLiveStatus,
  resolveSessionLiveStatus,
  sessionContext,
  canInteract,
  openSession,
  openTransientTab,
  sendSessionFrame,
  now,
}: WebPluginSlotProps & { now?: number }) {
  const t = useT();
  const [recovery, setRecovery] = useState<string>();
  const runs = useStore(workflows.store, (state) => workflows.select(state, sessionId).runs);
  const pendingLaunch = useStore(workflows.store, (state) => workflows.select(state, sessionId).pendingLaunch);
  const [filter, setFilter] = useState<RunFilter>('all');
  const [query, setQuery] = useState('');
  const [deleting, setDeleting] = useState<WorkflowRunView>();

  const ordered = useMemo(() => [...runs].sort((left, right) => runPriority(left) - runPriority(right)), [runs]);
  const counts = useMemo(() => {
    const tally: Record<RunFilter, number> = {
      all: runs.length,
      waiting: 0,
      running: 0,
      paused: 0,
      failed: 0,
      done: 0,
    };
    for (const run of runs) tally[runFilterOf(run)] += 1;
    return tally;
  }, [runs]);
  const needle = query.trim().toLowerCase();
  const shown = ordered.filter(
    (run) => (filter === 'all' || runFilterOf(run) === filter) && runSearchText(run).includes(needle),
  );
  const launchDisabledReason =
    sessionId === null
      ? t('workflow.ui.openSessionToLaunchWorkflow', 'Open a session to launch a workflow.')
      : sessionContext?.sessionId !== sessionId
        ? t('workflow.ui.sessionUnavailableForWorkflowLaunch', 'Workflow launch is unavailable in this session.')
        : undefined;
  const launch = (): void => {
    if (sessionId !== null && launchDisabledReason === undefined) openCatalog(sessionId);
  };

  return (
    <div data-testid="workflows-panel" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="@container flex min-w-0 flex-1 flex-col overflow-y-auto px-3 py-3 sm:px-[26px] sm:py-[18px]">
        {recovery && <output className="text-sm text-po-dim">{recovery}</output>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-3">
          <span className="text-lg font-semibold text-po-hi">
            {t('workflow.ui.workflowsThisSession', 'Workflows · this session')}
          </span>
          <span className="min-w-0 flex-1" />
          {/* With no runs the empty card offers the launch, so the header keeps one primary. */}
          {runs.length === 0 ? null : (
            <Button
              variant="primary"
              data-testid="workflows-launch"
              title={
                launchDisabledReason ??
                t(
                  'workflow.ui.pickAWorkflowFromTheCatalogAndLaunchIt.lowercase',
                  'pick a workflow from the catalog and launch it',
                )
              }
              disabled={launchDisabledReason !== undefined}
              onClick={launch}
            >
              {' '}
              {t('workflow.ui.launchWorkflow', 'Launch workflow')}{' '}
            </Button>
          )}
        </div>
        {pendingLaunch === undefined ? null : (
          <PendingLaunchBanner
            pending={pendingLaunch}
            onRetry={
              sessionId !== null && pendingLaunch.line !== undefined
                ? () => requestLaunch(sendSessionFrame, sessionId, pendingLaunch.line!, pendingLaunch.workflowPath)
                : undefined
            }
            onDismiss={sessionId !== null ? () => dismissPendingLaunch(sessionId) : undefined}
          />
        )}
        {runs.length === 0 ? null : (
          <div className="flex flex-wrap items-center gap-2 pb-3">
            <fieldset
              aria-label={t('workflow.ui.filterByStatus.lowercase', 'filter by status')}
              className="m-0 flex flex-wrap gap-1 border-0 p-0"
            >
              {RUN_FILTERS.map((candidate) => {
                const current = filter === candidate;
                return (
                  <Button
                    key={candidate}
                    variant="ghost"
                    size="xs"
                    aria-pressed={current}
                    data-testid={`workflows-filter-${candidate}`}
                    onClick={() => setFilter(candidate)}
                    className={cn(current && 'bg-po-blue/25 font-semibold text-po-blue hover:bg-po-blue/25')}
                  >
                    {workflowStateLabel(t, candidate)} {counts[candidate]}
                  </Button>
                );
              })}
            </fieldset>
            <Input
              aria-label={t('workflow.ui.searchWorkflows.lowercase', 'search workflows')}
              data-testid="workflows-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('workflow.ui.searchWorkflows.placeholder', 'search workflows…')}
              className="ml-auto w-full px-2 py-1 text-sm sm:w-56"
            />
          </div>
        )}
        {runs.length === 0 ? (
          <EmptyState
            data-testid="workflows-empty"
            icon={<WorkflowIcon />}
            title={t('workflow.ui.noWorkflowRunsYet', 'No workflow runs yet')}
            description={
              launchDisabledReason ??
              t('workflow.ui.runsThisSessionLaunchesAppearHere', 'Runs this session launches appear here.')
            }
            action={{
              label: t('workflow.ui.launchWorkflow', 'Launch workflow'),
              onAction: launch,
              disabled: launchDisabledReason !== undefined,
              testId: 'workflows-launch',
            }}
          />
        ) : shown.length === 0 ? (
          <EmptyState
            data-testid="workflows-no-match"
            icon={<SearchIcon />}
            title={t('workflow.ui.noWorkflowMatches', 'No workflow matches')}
            description={t('workflow.ui.tryAnotherNameOrStatus', 'Try another name or status.')}
            secondaryAction={{
              label: t('workflow.ui.clearFilters', 'Clear filters'),
              testId: 'workflows-clear-filters',
              onAction: () => {
                setFilter('all');
                setQuery('');
              },
            }}
          />
        ) : (
          <div data-testid="workflows-grid" className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
            {sessionId === null
              ? null
              : shown.map((run) => (
                  <RunCard
                    key={workflowRunIdentity(run)}
                    run={run}
                    sessionId={sessionId}
                    canInteract={canInteract === true}
                    now={now}
                    onOpen={() => primaryOpen(run, sessionId, { openSession, openTransientTab })}
                    onDelete={() => setDeleting(run)}
                    onOpenOwner={
                      openSession &&
                      run.ownerSessionId !== undefined &&
                      run.ownerLive !== false &&
                      !ownsRun(run, sessionId)
                        ? () => openSession(run.ownerSessionId!)
                        : undefined
                    }
                    onRecover={() => {
                      setRecovery(
                        dispatchRecovery(
                          run,
                          { sessionId, ownerLiveStatus, resolveSessionLiveStatus, canInteract, sendSessionFrame },
                          t,
                        ),
                      );
                    }}
                  />
                ))}
          </div>
        )}
      </div>
      {sessionId !== null && deleting ? (
        <DeleteWorkflowDialog
          run={deleting}
          sessionId={sessionId}
          canInteract={canInteract === true}
          onClose={() => setDeleting(undefined)}
          onDeleted={() => {
            removeRun(sessionId, workflowRunIdentity(deleting));
            setDeleting(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

/** The temporary tab the Workflows activity card opens; opening it again only focuses it. */
export function workflowsTab(): TransientTab {
  return { id: WORKFLOWS_TAB_ID, label: t('workflow.ui.workflows', 'Workflows'), panel: WorkflowsPanel };
}
