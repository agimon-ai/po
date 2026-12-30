import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  cn,
  Dot,
  EmptyState,
  StatusBadge,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useMemo, useState } from 'react';

import type { WorkflowJobView, WorkflowRunView } from '../../../../../../types/webWorkflows';
import { StepDynamicRunsNote, useHeldDynamicRuns } from '../../_components/StepDynamicRuns';
import { openStep } from '../../_components/StepTerminalPanel';
import { WorkflowDuration } from '../../_components/WorkflowDuration';
import {
  DeleteWorkflowDialog,
  PendingLaunchBanner,
  runDot,
  STATE_ICON,
  StepRow,
  StopWorkflowButton,
  WorkflowPicker,
} from '../../_components/WorkflowRunParts';
import { openCatalog } from '../../_lib/catalogStore';
import { dispatchRecovery, readable } from '../../_lib/childWorkflow';
import { buildJobTree } from '../../_lib/jobTree';
import { stepPlace } from '../../_lib/stepPlace';
import {
  canControlRun,
  canDeleteRun,
  canRecoverRun,
  ownsRun,
  splitHostQualifiedId,
  workflowRunIdentity,
} from '../../_lib/workflowActivity';
import {
  activeSteps,
  attentionFor,
  canRecover,
  dotToneForState,
  failedStepLocation,
  isLive,
  type RunAttention,
  runHeaderSubtitle,
  selectionNotices,
  runState,
  statusToneForState,
  waitingStepSessionId,
  workflowStateLabel,
} from '../../_lib/workflowRunPresentation';
import {
  dismissPendingLaunch,
  focusRun,
  type PendingLaunch,
  removeRun,
  requestLaunch,
  workflows,
} from '../../_lib/workflowsStore';

/** How each attention reads: a parked run is the person's gentle ask, rose; only a real failure is red. */
const ATTENTION = {
  error: {
    frame: 'border-po-edge-red bg-po-tint-red/40',
    tone: 'error',
  },
  stale: {
    frame: 'border-po-edge-red bg-po-tint-red/40',
    tone: 'error',
  },
  paused: {
    frame: 'border-po-edge-blue bg-po-tint-blue/40',
    tone: 'info',
  },
  waiting: {
    frame: 'border-po-edge-magenta bg-po-tint-magenta/40',
    tone: 'accent',
  },
} as const satisfies Record<RunAttention['kind'], { frame: string; tone: string }>;

/** The workflow step sessions of a run: customRun steps, whose agents can start dynamic workflows. */
function stepSessionIds(run: WorkflowRunView): string[] {
  return run.jobs.flatMap((job) => job.steps.flatMap((step) => (step.ref?.kind === 'session' ? [step.ref.id] : [])));
}

function RunHeader({
  run,
  runs,
  now,
  onSelectRun,
}: {
  run: WorkflowRunView;
  runs: WorkflowRunView[];
  now?: number;
  onSelectRun: (run: WorkflowRunView) => void;
}) {
  const t = useT();
  const state = runState(run);
  const subtitle = runHeaderSubtitle(run, t);
  return (
    <div data-testid="workflow-dock-run" className="flex shrink-0 flex-col gap-1.5 border-b border-po-border px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <Dot tone={runDot(run)} pulse={run.stage === 'running' && state === 'running'} />
        <span title={run.displayName} className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
          {run.workflowName ?? run.displayName}
        </span>
        <StatusBadge
          size="xs"
          tone={statusToneForState(state)}
          data-testid="workflow-dock-state"
          data-run-state={state}
        >
          {workflowStateLabel(t, state)}
        </StatusBadge>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-sm text-po-dim">
        <span title={run.workflowPath} className="min-w-0 flex-1 truncate">
          {subtitle}
        </span>
        <span className="shrink-0">
          <WorkflowDuration startedAt={run.startedAt} endedAt={run.finishedAt} now={now} />
        </span>
      </div>
      {run.workflowDescription ? (
        <p data-testid="workflow-dock-description" className="line-clamp-2 text-sm text-po-text">
          {run.workflowDescription}
        </p>
      ) : null}
      {runs.length > 1 ? (
        <WorkflowPicker runs={runs} selected={run} onSelect={onSelectRun} className="max-w-none" />
      ) : null}
    </div>
  );
}

function AttentionBanner({
  run,
  onReviewApproval,
  onOpenHomeApprovals,
  onRecover,
  onInspectFailedStep,
}: {
  run: WorkflowRunView;
  onReviewApproval?: () => void;
  onOpenHomeApprovals?: () => void;
  onRecover?: () => void;
  onInspectFailedStep?: () => void;
}) {
  const t = useT();
  const attention = attentionFor(run, t);
  if (attention === undefined) return null;
  const look = ATTENTION[attention.kind];
  const recoverable = canRecover(run);
  return (
    <output
      aria-live="polite"
      data-testid="workflow-dock-attention"
      data-attention={attention.kind}
      className={cn('mx-3 mt-3 flex flex-col gap-1.5 rounded-md border px-3 py-2', look.frame)}
    >
      <div className="flex items-center gap-2">
        <StatusBadge size="xs" tone={look.tone}>
          {workflowStateLabel(t, attention.kind)}
        </StatusBadge>
        <span className="min-w-0 flex-1 text-sm text-po-dim">
          {attention.kind === 'waiting'
            ? t('workflow.ui.attention.approvalLead', 'for your approval')
            : attention.kind === 'paused'
              ? t('workflow.ui.attention.resumeLead', 'waiting to be resumed')
              : t('workflow.ui.attention.inspectLead', 'needs a look')}
        </span>
      </div>
      <span className="break-words text-base text-po-text">{attention.text}</span>
      <span className="text-sm text-po-dim">
        {attention.kind === 'waiting'
          ? t('workflow.ui.attention.approvalNext', 'it carries on once you answer')
          : attention.kind === 'paused'
            ? t(
                'workflow.ui.attention.resumeNext',
                'Use Resume to continue. Unfinished steps replay cleanly; already completed steps stay protected.',
              )
            : t(
                'workflow.ui.attention.inspectNext',
                'Ask the agent to inspect why it stopped and recover it if the cause is safe to replay.',
              )}
      </span>
      {attention.kind === 'waiting' ? (
        onReviewApproval !== undefined ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button variant="primary" size="xs" data-testid="workflow-dock-review-approval" onClick={onReviewApproval}>
              {t('workflow.ui.reviewApproval', 'Review approval')}
            </Button>
          </div>
        ) : onOpenHomeApprovals !== undefined ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="xs"
              data-testid="workflow-dock-open-home-approvals"
              onClick={onOpenHomeApprovals}
            >
              {t('workflow.ui.openHomeApprovals', 'Open Home approvals')}
            </Button>
          </div>
        ) : (
          <span className="text-xs text-po-dim">
            {t('workflow.ui.reviewInHomeApprovals', 'Open Home approvals to approve or reject the pending request.')}
          </span>
        )
      ) : null}
      {recoverable && (onRecover !== undefined || onInspectFailedStep !== undefined) ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {onRecover !== undefined ? (
            <Button variant="primary" size="xs" data-testid="workflow-dock-recover" onClick={onRecover}>
              {t('workflow.ui.askAgentToRecover', 'Ask agent to recover')} · {run.ownerSessionId}
            </Button>
          ) : null}
          {onInspectFailedStep !== undefined ? (
            <Button
              variant="outline"
              size="xs"
              data-testid="workflow-dock-inspect-failed"
              onClick={onInspectFailedStep}
            >
              {t('workflow.ui.inspectStep', 'Inspect step')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </output>
  );
}

function ActiveNow({
  run,
  now,
  onOpenStep,
}: {
  run: WorkflowRunView;
  now?: number;
  onOpenStep: (job: string, step: string) => void;
}) {
  const t = useT();
  const active = activeSteps(run);
  if (active.length === 0) return null;
  return (
    <section
      data-testid="workflow-dock-active"
      aria-label={t('workflow.ui.activeSteps.lowercase', 'active steps')}
      className="mx-3 mt-2.5 flex flex-col gap-0.5 rounded-md border border-po-border-soft bg-po-panel/50 px-2 py-1.5"
    >
      <div className="flex items-center px-1 text-xs font-medium text-po-dim">
        <span>{t('workflow.ui.activeNow', 'Active now')}</span>
        <span className="min-w-0 flex-1" />
        <span>{active.length}</span>
      </div>
      {active.map(({ job, step }) => {
        const displayState = run.waiting ? 'waiting' : step.status;
        const tone = dotToneForState(displayState);
        const moving = !run.waiting && (step.status === 'running' || step.status === 'resumed');
        return (
          <button
            key={`${job}/${step.name}`}
            type="button"
            data-testid={`workflow-dock-active-${step.name}`}
            title={t('workflow.ui.openStepLower', 'open {name}', { name: step.name })}
            onClick={() => onOpenStep(job, step.name)}
            className="flex w-full cursor-pointer items-center gap-2 rounded px-1 py-1 text-left hover:bg-po-panel"
          >
            <Dot tone={tone} pulse={moving} />
            <span className="sr-only">{workflowStateLabel(t, displayState)}</span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">
              {step.name}
              <span className="font-normal text-po-dim">
                {' · '}
                {job}
                {step.group === undefined ? '' : ` · ∥ ${step.group}`}
              </span>
            </span>
            <span className="shrink-0 text-xs text-po-dim">
              <WorkflowDuration startedAt={step.startedAt} endedAt={step.endedAt} now={now} />
            </span>
          </button>
        );
      })}
    </section>
  );
}

export function WorkflowJobTree({
  run,
  now,
  onOpenStep,
  initiallyCollapsed,
  current,
}: {
  run: WorkflowRunView;
  now?: number;
  onOpenStep: (job: string, step: string) => void;
  initiallyCollapsed?: readonly string[];
  /** The step a step session is viewing the run from: marked "You are here" and never folded away. */
  current?: { job: string; step: string };
}) {
  const t = useT();
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});
  const tree = useMemo(() => buildJobTree(run), [run]);
  const autoCollapsed = useMemo(() => tree.defaultCollapsed(current), [tree, current]);
  const runId = workflowRunIdentity(run);
  const { invocations, roots, unattached, duplicateNames } = tree;
  const renderJob = (job: WorkflowJobView, path: readonly string[] = [], label = job.name): ReactNode => {
    if (path.includes(job.name))
      return (
        <p key={job.name} className="px-2 text-sm text-po-red">
          {t('workflow.ui.cyclicChildOwnership', 'Cyclic child ownership: {name}', { name: job.name })}
        </p>
      );
    const children = tree.childrenOf(job.name);
    const toggleKey = `${runId}::${job.name}`;
    const defaultOpen =
      current?.job === job.name ||
      (initiallyCollapsed !== undefined ? !initiallyCollapsed.includes(job.name) : !autoCollapsed.has(job.name));
    const open = toggled[toggleKey] ?? defaultOpen;
    const icon = STATE_ICON[job.status];
    return (
      <div key={job.name} className="flex flex-col">
        <button
          type="button"
          data-testid={`job-row-${job.name}`}
          data-job-status={job.status}
          aria-expanded={open}
          title={`${job.name}: ${workflowStateLabel(t, job.status)}`}
          onClick={() => setToggled((prev) => ({ ...prev, [toggleKey]: !open }))}
          className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-2 text-left hover:bg-po-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
        >
          {open ? (
            <ChevronDownIcon className="h-3 w-3 shrink-0 text-po-dim" />
          ) : (
            <ChevronRightIcon className="h-3 w-3 shrink-0 text-po-dim" />
          )}
          <span aria-hidden="true" className={`w-3 shrink-0 ${icon.className}`}>
            {icon.glyph}
          </span>
          <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">{label}</span>
          <span className={job.status === 'failed' ? 'shrink-0 text-sm text-po-red' : 'shrink-0 text-sm text-po-dim'}>
            {workflowStateLabel(t, job.status)}
          </span>
        </button>
        {open ? (
          <div className="ml-4 border-l border-po-border-soft pl-1">
            {job.reason === undefined ? null : (
              <p className={cn('px-2 text-sm', job.status === 'failed' ? 'text-po-red' : 'text-po-dim')}>
                {job.reason}
              </p>
            )}
            {job.steps.map((step) => (
              <StepRow
                key={step.name}
                step={step}
                now={now}
                selected={false}
                here={current?.job === job.name && current.step === step.name}
                onSelect={() => onOpenStep(job.name, step.name)}
                note={step.ref?.kind === 'session' ? <StepDynamicRunsNote stepSessionId={step.ref.id} /> : undefined}
              />
            ))}
            {children.length === 0 ? null : (
              <section aria-label={t('workflow.ui.child.jobsOf', 'Child jobs of {name}', { name: job.name })}>
                <h3 className="flex items-center justify-between px-2 pb-1 pt-3 text-sm font-medium text-po-dim">
                  <span>{t('workflow.ui.childJobs', 'Child jobs')}</span>
                  <span>{children.length}</span>
                </h3>
                {children.map(({ child, name }, index) => (
                  <div key={`${name}/${index}`} data-child-invocation={child.invocationId} title={name}>
                    {duplicateNames.has(name) ? (
                      <p className="px-2 text-sm text-po-red">
                        {t(
                          'workflow.ui.child.duplicate',
                          'Duplicate child identity: {name}. Recorded parent: {parent}.',
                          { name, parent: job.name },
                        )}
                      </p>
                    ) : null}
                    {run.jobs
                      .filter((candidate) => candidate.name === name)
                      .map((recorded) => renderJob(recorded, [...path, job.name], child.job))}
                    {!run.jobs.some((candidate) => candidate.name === name) ? (
                      <p className="px-2 text-sm text-po-dim">
                        {t('workflow.ui.child.noProgress', '{name}: {state}. No progress recorded.', {
                          name,
                          state: workflowStateLabel(t, child.state),
                        })}
                      </p>
                    ) : null}
                    {(child.state === 'failed' || child.state === 'interrupted') &&
                    run.jobs.some((recorded) => recorded.name === name && recorded.status !== child.state) ? (
                      <p className="px-2 text-sm text-po-red">
                        {' '}
                        {t('workflow.ui.child.invocation', 'Invocation {name}: {state}.', {
                          name,
                          state: workflowStateLabel(t, child.state),
                        })}
                      </p>
                    ) : null}
                    {child.error === undefined ? null : <p className="px-2 text-sm text-po-red">{child.error}</p>}
                  </div>
                ))}
              </section>
            )}
          </div>
        ) : null}
      </div>
    );
  };
  return (
    <section data-testid="workflow-dock-jobs" aria-label={t('workflow.ui.jobs.lowercase', 'jobs')} className="py-3">
      <div className="mb-2 flex items-center justify-between px-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('workflow.ui.jobs', 'Jobs')}</h2>
        <span data-testid="workflow-dock-job-progress" className="text-sm text-po-dim">
          {tree.progress.settled}/{tree.progress.total}
        </span>
      </div>
      {run.jobs.length === 0 && invocations.length === 0 ? (
        <EmptyState
          size="compact"
          surface="plain"
          title={t('workflow.ui.noProgressRecordedYet', 'No progress recorded yet')}
        />
      ) : null}
      <div className="px-2">
        {roots.map((job) => renderJob(job))}

        {unattached.map(({ child, lead, name }, index) => (
          <div key={`${name}/${index}`}>
            <p className="px-2 text-sm text-po-red">
              {t(
                'workflow.ui.child.unattached',
                'Unattached child {name}: parent {parent} is missing or cyclic. State: {state}.',
                { name, parent: lead, state: workflowStateLabel(t, child.state) },
              )}
            </p>
            {run.jobs.filter((job) => job.name === name).map((job) => renderJob(job))}
            {child.error === undefined ? null : <p className="px-2 text-sm text-po-red">{child.error}</p>}
          </div>
        ))}
        {run.childStatusErrors?.length ? (
          <p className="px-2 text-sm text-po-dim">
            {' '}
            {t(
              'workflow.ui.incompleteChildHierarchyJournalEvidenceIsUnavailableUnmatchedProgressIsRetainedInJobs',
              'Incomplete child hierarchy: journal evidence is unavailable. Unmatched progress is retained in Jobs.',
            )}{' '}
          </p>
        ) : null}
        {run.childStatusErrors?.map((error, index) => (
          <p key={index} className="px-2 text-sm text-po-red">
            {' '}
            {t('workflow.ui.childJournal', 'Child journal')}
            {error.lead === undefined ? '' : ` (${error.lead})`}: {error.message}
          </p>
        ))}
      </div>
    </section>
  );
}

export interface WorkflowDockViewProps {
  /** The runs this session owns; the picker shows when there is more than one. */
  runs: WorkflowRunView[];
  run: WorkflowRunView;
  now?: number;
  sessionId: string | null;
  onSelectRun: (run: WorkflowRunView) => void;
  onOpenStep: (job: string, step: string) => void;
  onDeleted: () => void;
  /** The run directory listing; the panel passes the live pane, a story a fixed list. */
  /** Optional launch-in-flight banner when another workflow was just requested. */
  pendingLaunch?: PendingLaunch;
  onRetryPendingLaunch?: () => void;
  onDismissPendingLaunch?: () => void;
  /** Opens the parked step session holding the pending approval, when available. */
  onReviewApproval?: () => void;
  /** Opens Home approvals on the owning host when no step session is directly jumpable. */
  onOpenHomeApprovals?: () => void;
  recovery?: string;
  /** Sends a 1-click recovery prompt to the owning agent for failed/stale runs. */
  onRecover?: () => void;
  /** True when the viewer has interactive control over this run (fail-closed). */
  canControl?: boolean;
  /** True when the owner or launcher may delete this settled run. */
  canDelete?: boolean;
  /** True when the session is interactive (propagated to open confirmation dialogs). */
  canInteract?: boolean;
  /** True when the owning session is no longer live on the host. */
  ownerUnavailable?: boolean;
  /** Shown when a deep-link requested an older generation `runId` that has since ended. */
  generationReplaced?: boolean;
  /** Opens the owning session's workflow dock from a read-only step view. */
  onOpenOwnerRun?: () => void;
  /** Label for the step-view jump button ('Open run' or 'Open owner session'). */
  openOwnerLabel?: string;
  /**
   * Set when a step session views the run it is a step of: the step is marked "You are here" and
   * the run's stop and delete stay with the session that owns it.
   */
  current?: { job: string; step: string };
}

/** One workflow run as the dock shows it: where it is, what is moving, what it produced. */
export function WorkflowDockView({
  recovery,
  runs,
  run,
  now,
  sessionId,
  onSelectRun,
  onOpenStep,
  onDeleted,
  pendingLaunch,
  onRetryPendingLaunch,
  onDismissPendingLaunch,
  onReviewApproval,
  onOpenHomeApprovals,
  onRecover,
  canControl = false,
  canDelete,
  canInteract = true,
  ownerUnavailable = false,
  generationReplaced = false,
  onOpenOwnerRun,
  openOwnerLabel,
  current,
}: WorkflowDockViewProps) {
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const failedStep = failedStepLocation(run);
  const notices = selectionNotices(run, t);
  return (
    <div data-testid="workflow-dock" className="flex h-full min-h-0 flex-1 flex-col">
      {recovery && <output className="px-3 text-sm text-po-dim">{recovery}</output>}
      <RunHeader run={run} runs={runs} now={now} onSelectRun={onSelectRun} />
      <div data-testid="workflow-dock-scroll" className="min-h-0 flex-1 overflow-y-auto pb-3">
        {notices.length > 0 ? (
          <output
            data-testid="workflow-dock-selection"
            className="mx-3 mt-3 flex flex-col gap-1 rounded-md border border-po-border-soft bg-po-panel/40 px-3 py-2 text-sm text-po-text"
          >
            {notices.map((notice) => (
              <span key={notice}>{notice}</span>
            ))}
          </output>
        ) : null}
        {generationReplaced ? (
          <output
            data-testid="workflow-dock-generation-replaced"
            className="mx-3 mt-3 block rounded-md border border-po-border-soft bg-po-panel/40 px-3 py-2 text-xs text-po-dim"
          >
            {t('workflow.ui.generationReplaced', 'That workflow generation has ended; showing the latest run.')}
          </output>
        ) : null}
        {pendingLaunch === undefined ? null : (
          <div className="px-3 pt-3">
            <PendingLaunchBanner
              compact
              pending={pendingLaunch}
              onRetry={onRetryPendingLaunch}
              onDismiss={onDismissPendingLaunch}
            />
          </div>
        )}
        <AttentionBanner
          run={run}
          onReviewApproval={onReviewApproval}
          onOpenHomeApprovals={onOpenHomeApprovals}
          onRecover={current === undefined ? onRecover : undefined}
          onInspectFailedStep={failedStep === undefined ? undefined : () => onOpenStep(failedStep.job, failedStep.step)}
        />
        {run.prompt ? (
          <section
            data-testid="workflow-dock-prompt"
            aria-label={t('workflow.ui.prompt', 'Prompt')}
            className="mx-3 mt-3 rounded-md border border-po-border-soft bg-po-panel/40 px-3 py-2"
          >
            <button
              type="button"
              aria-expanded={promptOpen}
              onClick={() => setPromptOpen((open) => !open)}
              className="flex w-full items-center gap-1.5 text-left text-xs font-medium text-po-dim hover:text-po-hi focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
            >
              {promptOpen ? (
                <ChevronDownIcon className="size-3.5 shrink-0" />
              ) : (
                <ChevronRightIcon className="size-3.5 shrink-0" />
              )}
              <span>{t('workflow.ui.launchPrompt', 'Launch prompt')}</span>
            </button>
            <p
              className={cn('mt-1 whitespace-pre-wrap break-words text-sm text-po-text', !promptOpen && 'line-clamp-2')}
            >
              {run.prompt}
            </p>
          </section>
        ) : null}
        <ActiveNow run={run} now={now} onOpenStep={onOpenStep} />
        <WorkflowJobTree key={workflowRunIdentity(run)} run={run} now={now} onOpenStep={onOpenStep} current={current} />
      </div>
      {current !== undefined ? (
        <div
          data-testid="workflow-dock-viewer-note"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-po-border-soft px-3 py-2 text-sm text-po-dim"
        >
          <span className="min-w-0 flex-1">
            {t(
              'workflow.ui.theWorkflowSessionRunsThisWorkflowSoStoppingOrDeletingItHappensThere',
              'The workflow session runs this workflow, so stopping or deleting it happens there.',
            )}
          </span>
          {onOpenOwnerRun !== undefined ? (
            <Button
              variant="outline"
              size="xs"
              data-testid="workflow-dock-open-run"
              onClick={onOpenOwnerRun}
              className="shrink-0"
            >
              {openOwnerLabel ?? t('workflow.ui.openRunAction', 'Open run')}
            </Button>
          ) : null}
        </div>
      ) : isLive(run) ? (
        canControl ? (
          <div className="shrink-0">
            <StopWorkflowButton
              key={workflowRunIdentity(run)}
              run={run}
              sessionId={sessionId}
              canInteract={canInteract}
            />
          </div>
        ) : (
          <p
            data-testid="workflow-dock-readonly-note"
            className="shrink-0 border-t border-po-border-soft px-3 py-2 text-sm text-po-dim"
          >
            {ownerUnavailable
              ? t('workflow.ui.ownerSessionUnavailable', 'Owner session unavailable')
              : t('workflow.ui.viewOnlyControls', 'View-only: run actions are unavailable in this session.')}
          </p>
        )
      ) : (canDelete ?? canControl) ? (
        <div className="flex shrink-0 border-t border-po-border-soft p-1.5">
          <Button
            variant="danger-outline"
            size="xs"
            data-testid="delete-workflow"
            disabled={sessionId === null || !canInteract}
            onClick={() => setDeleting(true)}
            className="w-full"
          >
            {' '}
            {t('workflow.ui.deleteRun.lowercase', 'delete run')}{' '}
          </Button>
        </div>
      ) : (
        <p
          data-testid="workflow-dock-readonly-note"
          className="shrink-0 border-t border-po-border-soft px-3 py-2 text-sm text-po-dim"
        >
          {ownerUnavailable
            ? t('workflow.ui.ownerSessionUnavailable', 'Owner session unavailable')
            : t('workflow.ui.viewOnlyControls', 'View-only: run actions are unavailable in this session.')}
        </p>
      )}
      {sessionId !== null && deleting ? (
        <DeleteWorkflowDialog
          run={run}
          sessionId={sessionId}
          canInteract={canInteract}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            onDeleted();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * The `workflow` dock face: the run this workflow session owns, live from the runs channel. A step's
 * own session owns no run, so it views the run it is a step of, read-only, from where it sits.
 */
export function WorkflowDockPanel({
  sessionId,
  ownerLiveStatus,
  resolveSessionLiveStatus,
  sessionContext,
  canInteract,
  openSession,
  openHome,
  supportsSessionDockFace,
  openTransientTab,
  holdSessionChannels,
  surfaceVisible,
  sendSessionFrame,
  identity,
}: WebPluginSlotProps & { identity?: string }) {
  const t = useT();
  const [recovery, setRecovery] = useState<string>();
  const reported = useStore(workflows.store, (state) => workflows.select(state, sessionId).runs);
  const parentRuns = useStore(workflows.store, (state) => workflows.select(state, sessionId).parentRuns);
  const focused = useStore(workflows.store, (state) => workflows.select(state, sessionId).focusedRun);
  const focusedRunId = useStore(workflows.store, (state) => workflows.select(state, sessionId).focusedRunId);
  const pendingLaunch = useStore(workflows.store, (state) => workflows.select(state, sessionId).pendingLaunch);
  const owned = useMemo(() => reported.filter((candidate) => ownsRun(candidate, sessionId)), [reported, sessionId]);
  const place = owned.length === 0 ? stepPlace(parentRuns, sessionId, focusedRunId) : undefined;
  const runs = place === undefined ? owned : [place.run];

  const run =
    identity === undefined
      ? ((focusedRunId === undefined ? undefined : runs.find((candidate) => candidate.runId === focusedRunId)) ??
        runs.find((candidate) => workflowRunIdentity(candidate) === focused) ??
        runs[0])
      : runs.find((candidate) => workflowRunIdentity(candidate) === identity);
  const generationReplaced =
    identity === undefined &&
    focusedRunId !== undefined &&
    run !== undefined &&
    run.runId !== undefined &&
    run.runId !== focusedRunId;
  // ponytail: holds one channel set per customRun step of the shown run so their rows can say they
  // fanned out; a run with very many agent steps would want a server-side count on the step instead.
  useHeldDynamicRuns(
    surfaceVisible === false ? undefined : holdSessionChannels,
    run === undefined
      ? []
      : stepSessionIds(run).filter((id) => !resolveSessionLiveStatus || readable(resolveSessionLiveStatus(id))),
  );
  const onRetryPending =
    sessionId !== null && pendingLaunch?.line !== undefined
      ? () => requestLaunch(sendSessionFrame, sessionId, pendingLaunch.line!, pendingLaunch.workflowPath)
      : undefined;
  const onDismissPending = sessionId !== null ? () => dismissPendingLaunch(sessionId) : undefined;
  if (run === undefined) {
    const launchDisabledReason =
      sessionId === null
        ? t('workflow.ui.openSessionToLaunchWorkflow', 'Open a session to launch a workflow.')
        : sessionContext?.sessionId !== sessionId
          ? t('workflow.ui.sessionUnavailableForWorkflowLaunch', 'Workflow launch is unavailable in this session.')
          : undefined;
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {pendingLaunch === undefined ? null : (
          <div className="px-3 pt-3">
            <PendingLaunchBanner
              compact
              pending={pendingLaunch}
              onRetry={onRetryPending}
              onDismiss={onDismissPending}
            />
          </div>
        )}
        <EmptyState
          data-testid="workflow-dock-empty"
          icon={<WorkflowIcon />}
          title={t('workflow.ui.thisSessionHasNoWorkflowRun', 'This session has no workflow run')}
          description={
            launchDisabledReason ??
            t(
              'workflow.ui.aRunLaunchedFromHereShowsItsJobsAndStepsInThisDock',
              'A run launched from here shows its jobs and steps in this dock.',
            )
          }
          action={{
            label: t('workflow.extra.launchWorkflow', 'Launch workflow'),
            testId: 'workflow-dock-launch',
            disabled: launchDisabledReason !== undefined,
            onAction: () => {
              if (sessionId !== null && launchDisabledReason === undefined) openCatalog(sessionId);
            },
          }}
        />
      </div>
    );
  }
  const approvalSessionId = waitingStepSessionId(run);
  const onReviewApproval =
    approvalSessionId !== undefined && openSession !== undefined ? () => openSession(approvalSessionId) : undefined;
  const hostId = sessionId === null ? undefined : splitHostQualifiedId(sessionId)?.hostId;
  const onOpenHomeApprovals =
    openHome === undefined
      ? undefined
      : () => openHome({ section: 'approvals', ...(hostId === undefined ? {} : { hostId }) });
  const canControl = place === undefined && canControlRun(run, sessionId, canInteract);
  const canDelete = place === undefined && canDeleteRun(run, sessionId, canInteract);
  const onRecover =
    place === undefined && canRecoverRun(run, sessionId, canInteract) && canRecover(run)
      ? () => {
          setRecovery(
            dispatchRecovery(
              run,
              { sessionId, ownerLiveStatus, resolveSessionLiveStatus, canInteract, sendSessionFrame },
              t,
            ),
          );
        }
      : undefined;

  const ownerForJump = place === undefined ? undefined : (run.ownerSessionId ?? sessionContext?.parentSessionId);
  const onOpenOwnerRun =
    ownerForJump !== undefined && openSession !== undefined
      ? () => {
          focusRun(ownerForJump, workflowRunIdentity(run), run.runId);
          if (supportsSessionDockFace === true) openSession(ownerForJump, { dockFace: 'workflow' });
          else openSession(ownerForJump);
        }
      : undefined;
  const openOwnerLabel =
    supportsSessionDockFace === true
      ? t('workflow.ui.openRunAction', 'Open run')
      : t('workflow.ui.openOwnerSession', 'Open owner session');

  return (
    <WorkflowDockView
      runs={runs}
      run={run}
      sessionId={sessionId}
      canControl={canControl}
      canDelete={canDelete}
      canInteract={canInteract === true}
      ownerUnavailable={place === undefined && run.ownerLive === false}
      generationReplaced={generationReplaced}
      onOpenOwnerRun={onOpenOwnerRun}
      openOwnerLabel={openOwnerLabel}
      pendingLaunch={place === undefined ? pendingLaunch : undefined}
      onRetryPendingLaunch={onRetryPending}
      onDismissPendingLaunch={onDismissPending}
      onReviewApproval={onReviewApproval}
      onOpenHomeApprovals={onOpenHomeApprovals}
      onRecover={onRecover}
      recovery={recovery}
      current={place === undefined ? undefined : { job: place.job, step: place.step }}
      onSelectRun={(candidate) => {
        if (sessionId !== null) focusRun(sessionId, workflowRunIdentity(candidate));
      }}
      onOpenStep={(job, step) => openStep(run, job, step, { openSession, openTransientTab })}
      onDeleted={() => {
        if (sessionId !== null) removeRun(sessionId, workflowRunIdentity(run));
      }}
    />
  );
}
