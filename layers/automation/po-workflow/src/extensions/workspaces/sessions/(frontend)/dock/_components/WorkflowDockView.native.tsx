import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  EmptyState,
  InfoStrip,
  Input,
  ListRow,
  SearchIcon,
  SheetList,
  StatusBadge,
  WorkflowIcon,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { WorkflowJobView, WorkflowRunView } from '../../../../../../types/webWorkflows';
import { StepDynamicRunsNote } from '../../_components/StepDynamicRuns.native';
import { WorkflowDuration } from '../../_components/WorkflowDuration.native';
import { buildJobTree, type WorkflowJobTreeModel } from '../../_lib/jobTree';
import { formatRunDuration } from '../../_lib/runDuration';
import { PENDING_LAUNCH_STALL_MS, pendingLaunchName, workflowRunIdentity } from '../../_lib/workflowActivity';
import {
  activeSteps,
  attentionFor,
  canRecover,
  dotToneForState,
  failedStepLocation,
  isLive,
  RUN_FILTERS,
  type RunFilter,
  runFilterOf,
  runHeaderSubtitle,
  runSearchText,
  runState,
  selectionNotices,
  statusToneForState,
  workflowStateLabel,
} from '../../_lib/workflowRunPresentation';
import type { PendingLaunch } from '../../_lib/workflowsStore.native';

export type WorkflowRunAction = 'stopping' | 'deleting' | 'pausing' | 'resuming';
type ViewMode = 'overview' | 'picker' | 'delete' | 'stop';

export function PendingLaunchBanner({
  pending,
  onRetry,
  onDismiss,
}: {
  pending: PendingLaunch;
  onRetry?: () => void;
  onDismiss?: () => void;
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
    <View
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      testID="workflow-pending-launch"
      style={styles.pending}
    >
      <View style={styles.row}>
        <Dot tone="yellow" pulse />
        <Text style={styles.name}>{t('workflow.ui.startingWorkflow', 'Starting {name}…', { name })}</Text>
      </View>
      {stalled ? (
        <View style={styles.pendingActions}>
          <Text style={styles.meta}>{t('workflow.ui.pendingLaunchStalled', 'Taking longer than usual to start.')}</Text>
          <View style={styles.row}>
            {onRetry && pending.line !== undefined ? (
              <Button variant="outline" size="xs" testID="workflow-pending-retry" onPress={onRetry}>
                {t('workflow.ui.retry', 'Retry')}
              </Button>
            ) : null}
            {onDismiss ? (
              <Button variant="ghost" size="xs" testID="workflow-pending-dismiss" onPress={onDismiss}>
                {t('workflow.ui.dismiss', 'Dismiss')}
              </Button>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function Status({ state }: { state: string }) {
  const t = useT();
  return <StatusBadge tone={statusToneForState(state)}>{workflowStateLabel(t, state)}</StatusBadge>;
}
function Heading({ title, count }: { title: string; count?: string }) {
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={styles.heading}>
        {title}
      </Text>
      <Text style={styles.meta}>{count}</Text>
    </View>
  );
}
function Duration({ start, end, now }: { start?: string; end?: string; now?: number }) {
  const t = useT();
  // A pinned story clock needs no animated native clock, and keeps browser previews deterministic.
  return now === undefined ? (
    <WorkflowDuration startedAt={start} endedAt={end} style={styles.meta} />
  ) : (
    <Text style={styles.meta}>
      {start === undefined
        ? ''
        : formatRunDuration(Math.max(0, (end === undefined ? now : Date.parse(end)) - Date.parse(start)), t)}
    </Text>
  );
}
function Job({
  run,
  tree,
  job,
  now,
  onOpen,
  autoCollapsed,
  current,
  path = [],
  label = job.name,
}: {
  run: WorkflowRunView;
  tree: WorkflowJobTreeModel;
  job: WorkflowJobView;
  now?: number;
  onOpen: (job: string, step: string) => void;
  autoCollapsed: ReadonlySet<string>;
  /** The step of this run a step session is viewing from. */
  current?: { job: string; step: string };
  path?: readonly string[];
  label?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(() => current?.job === job.name || !autoCollapsed.has(job.name));
  if (path.includes(job.name)) {
    return (
      <Text style={styles.childError}>
        {t('workflow.ui.cyclicChildOwnership', 'Cyclic child ownership: {name}', { name: job.name })}
      </Text>
    );
  }
  const done = job.steps.filter((step) => step.status === 'completed' || step.status === 'skipped').length;
  const children = tree.childrenOf(job.name);
  const currentStep = current?.job === job.name ? current.step : undefined;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}, ${workflowStateLabel(t, job.status)}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.job}
      >
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
        <Text style={styles.name}>{label}</Text>
        <Text style={styles.meta}>
          {done}/{job.steps.length}
        </Text>
        <Duration start={job.startedAt} end={job.endedAt} now={now} />
        <Status state={job.status} />
      </Pressable>
      {job.reason ? <Text style={styles.reason}>{job.reason}</Text> : null}
      {open ? (
        <View>
          {job.steps.map((step) => (
            <ListRow
              key={step.name}
              style={styles.step}
              selected={step.name === currentStep}
              accessibilityLabel={`${step.name}, ${workflowStateLabel(t, step.status)}`}
              title={step.name}
              leading={<Dot tone={dotToneForState(step.status)} />}
              description={
                <View>
                  <Text style={styles.meta}>
                    {[
                      step.name === currentStep ? t('workflow.extra.youAreHere', 'You are here') : undefined,
                      workflowStateLabel(t, step.status),
                      step.group ? `∥ ${step.group}` : undefined,
                      step.reason,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                  {step.ref?.kind === 'session' ? <StepDynamicRunsNote stepSessionId={step.ref.id} /> : null}
                </View>
              }
              trailing={<Duration start={step.startedAt} end={step.endedAt} now={now} />}
              disabled={step.status === 'pending'}
              onPress={step.status === 'pending' ? undefined : () => onOpen(job.name, step.name)}
            />
          ))}
          {children.length > 0 ? (
            <View
              accessibilityLabel={t('workflow.ui.child.jobsOf', 'Child jobs of {name}', { name: job.name })}
              style={styles.childJobs}
            >
              <Text accessibilityRole="header" style={styles.childHeader}>
                {t('workflow.ui.childJobs', 'Child jobs')} ({children.length})
              </Text>
              {children.map(({ child, name }, index) => (
                <View key={`${name}/${index}`}>
                  {tree.duplicateNames.has(name) ? (
                    <Text style={styles.childError}>
                      {t(
                        'workflow.ui.child.duplicate',
                        'Duplicate child identity: {name}. Recorded parent: {parent}.',
                        { name, parent: job.name },
                      )}
                    </Text>
                  ) : null}
                  {run.jobs
                    .filter((candidate) => candidate.name === name)
                    .map((recorded) => (
                      <Job
                        key={recorded.name}
                        run={run}
                        tree={tree}
                        job={recorded}
                        now={now}
                        onOpen={onOpen}
                        autoCollapsed={autoCollapsed}
                        current={current}
                        path={[...path, job.name]}
                        label={child.job}
                      />
                    ))}
                  {!run.jobs.some((candidate) => candidate.name === name) ? (
                    <Text style={styles.childNote}>
                      {t('workflow.ui.child.noProgress', '{name}: {state}. No progress recorded.', {
                        name,
                        state: workflowStateLabel(t, child.state),
                      })}
                    </Text>
                  ) : null}
                  {(child.state === 'failed' || child.state === 'interrupted') &&
                  run.jobs.some((recorded) => recorded.name === name && recorded.status !== child.state) ? (
                    <Text style={styles.childError}>
                      {t('workflow.ui.child.invocation', 'Invocation {name}: {state}.', {
                        name,
                        state: workflowStateLabel(t, child.state),
                      })}
                    </Text>
                  ) : null}
                  {child.error === undefined ? null : <Text style={styles.childError}>{child.error}</Text>}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export interface WorkflowDockViewProps {
  run?: WorkflowRunView;
  runs: WorkflowRunView[];
  now?: number;
  sheet?: boolean;
  dockHeader?: ReactNode;
  busy?: WorkflowRunAction;
  error?: string;
  canAct?: boolean;
  canDelete?: boolean;
  conflicted?: boolean;
  onDismissConflict?: () => void;
  ownerUnavailable?: boolean;
  initialMode?: ViewMode;
  onSelectRun: (run: WorkflowRunView) => void;
  onOpenStep: (job: string, step: string) => void;
  onStop: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onDelete: () => void;
  onLaunch: () => void;
  pendingLaunch?: PendingLaunch;
  onRetryPendingLaunch?: () => void;
  onDismissPendingLaunch?: () => void;
  onReviewApproval?: () => void;
  onOpenHomeApprovals?: () => void;
  onRecover?: () => void;
  generationReplaced?: boolean;
  onOpenOwnerRun?: () => void;
  openOwnerLabel?: string;
  /**
   * Set when a step session views the run it is a step of: the step is marked "You are here" and
   * the run's stop and delete stay with the session that owns it.
   */
  current?: { job: string; step: string };
}

/** Data and callbacks only. The host owns the sheet, navigation and API transport. */
export function WorkflowDockView({
  run,
  runs,
  now,
  sheet = false,
  dockHeader,
  busy,
  error,
  canAct = true,
  canDelete,
  conflicted = false,
  onDismissConflict,
  ownerUnavailable = false,
  initialMode = 'overview',
  onSelectRun,
  onOpenStep,
  onStop,
  onPause,
  onResume,
  onDelete,
  onLaunch,
  pendingLaunch,
  onRetryPendingLaunch,
  onDismissPendingLaunch,
  onReviewApproval,
  onOpenHomeApprovals,
  onRecover,
  generationReplaced = false,
  onOpenOwnerRun,
  openOwnerLabel,
  current,
}: WorkflowDockViewProps) {
  const t = useT();
  const [mode, setMode] = useState<ViewMode>(initialMode);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<RunFilter>('all');
  const visibleRuns = runs.filter(
    (item) =>
      runSearchText(item).includes(search.trim().toLowerCase()) && (filter === 'all' || runFilterOf(item) === filter),
  );
  const active = run ? activeSteps(run) : [];
  const tree = useMemo(() => (run ? buildJobTree(run) : undefined), [run]);
  const autoCollapsed = useMemo(() => tree?.defaultCollapsed(current) ?? new Set<string>(), [tree, current]);
  const attention = run ? attentionFor(run, t) : undefined;
  const notices = run ? selectionNotices(run, t) : [];
  const recoverable = run ? canRecover(run) : false;
  const failedStep = run ? failedStepLocation(run) : undefined;
  const live = run ? isLive(run) : false;
  const effectiveMode: ViewMode =
    mode === 'stop' && !live ? 'overview' : mode === 'delete' && (!run || live) ? 'overview' : mode;
  const attentionText =
    attention?.kind === 'paused'
      ? t('workflow.ui.attention.resumeNotice', 'Waiting to be resumed.')
      : attention?.kind === 'waiting'
        ? `${attention.text.charAt(0).toUpperCase()}${attention.text.slice(1)}.`
        : (run?.staleReason ??
          (attention?.kind === 'stale'
            ? t('workflow.ui.attention.staleNotice', 'This run is no longer reporting progress.')
            : attention?.text));
  const List = sheet ? SheetList<WorkflowJobView> : FlatList<WorkflowJobView>;
  const header = (
    <>
      {dockHeader}
      {pendingLaunch ? (
        <PendingLaunchBanner
          pending={pendingLaunch}
          onRetry={onRetryPendingLaunch}
          onDismiss={onDismissPendingLaunch}
        />
      ) : null}
      {run ? (
        <View style={styles.header}>
          <View style={styles.row}>
            <Text accessibilityRole="header" style={styles.title}>
              {run.workflowName ?? run.displayName}
            </Text>
            <Status state={runState(run)} />
          </View>
          <View style={styles.row}>
            <Text style={styles.flexMeta}>{runHeaderSubtitle(run, t)}</Text>
            <Duration start={run.startedAt} end={run.finishedAt} now={now} />
          </View>
          {run.workflowDescription ? (
            <Text testID="workflow-dock-description" numberOfLines={2} style={styles.body}>
              {run.workflowDescription}
            </Text>
          ) : null}
          {runs.length > 1 ? (
            <Button variant="outline" onPress={() => setMode('picker')}>
              {' '}
              {t('workflow.ui.switchRun', 'Switch run')} <ChevronDownIcon size={16} />
            </Button>
          ) : null}
        </View>
      ) : null}
      {notices.length > 0 ? (
        <View testID="workflow-dock-selection" style={styles.selection}>
          <InfoStrip message={notices.join('\n')} />
        </View>
      ) : null}
      {generationReplaced ? (
        <Text testID="workflow-dock-generation-replaced" style={styles.notice}>
          {t('workflow.ui.generationReplaced', 'That workflow generation has ended; showing the latest run.')}
        </Text>
      ) : null}
      {attention ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.attention,
            attention.kind === 'waiting' ? styles.ask : attention.kind === 'paused' ? styles.paused : styles.failure,
          ]}
        >
          <Text style={styles.heading}>
            {attention.kind === 'error'
              ? t('workflow.extra.runFailed', 'Run failed')
              : attention.kind === 'stale'
                ? t('workflow.extra.progressStopped', 'Progress stopped')
                : attention.kind === 'waiting'
                  ? t('workflow.extra.waitingForYourApproval', 'Waiting for your approval')
                  : t('workflow.extra.paused', 'Paused')}
          </Text>
          <Text style={styles.body}>{attentionText}</Text>
          <Text style={styles.meta}>
            {attention.kind === 'paused'
              ? t(
                  'workflow.ui.attention.resumeNext',
                  'Use Resume to continue. Unfinished steps replay cleanly; already completed steps stay protected.',
                )
              : attention.kind === 'waiting'
                ? t('workflow.extra.itCarriesOnOnceYouAnswer', 'It carries on once you answer.')
                : t(
                    'workflow.ui.attention.inspectNext',
                    'Ask the agent to inspect why it stopped and recover it if the cause is safe to replay.',
                  )}
          </Text>
          {attention.kind === 'waiting' ? (
            onReviewApproval ? (
              <View style={styles.attentionActions}>
                <Button variant="primary" testID="workflow-dock-review-approval" onPress={onReviewApproval}>
                  {t('workflow.ui.reviewApproval', 'Review approval')}
                </Button>
              </View>
            ) : onOpenHomeApprovals ? (
              <View style={styles.attentionActions}>
                <Button variant="primary" testID="workflow-dock-open-home-approvals" onPress={onOpenHomeApprovals}>
                  {t('workflow.ui.openHomeApprovals', 'Open Home approvals')}
                </Button>
              </View>
            ) : (
              <Text style={styles.meta}>
                {t(
                  'workflow.ui.reviewInHomeApprovals',
                  'Open Home approvals to approve or reject the pending request.',
                )}
              </Text>
            )
          ) : null}
          {recoverable && (onRecover || failedStep) ? (
            <View style={styles.attentionActions}>
              {onRecover && current === undefined ? (
                <Button variant="primary" testID="workflow-dock-recover" onPress={onRecover}>
                  {t('workflow.ui.askAgentToRecover', 'Ask agent to recover')} · {run?.ownerSessionId}
                </Button>
              ) : null}
              {failedStep ? (
                <Button
                  variant="outline"
                  testID="workflow-dock-inspect-failed"
                  onPress={() => onOpenStep(failedStep.job, failedStep.step)}
                >
                  {t('workflow.ui.inspectStep', 'Inspect step')}
                </Button>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
      {run?.prompt ? (
        <View testID="workflow-dock-prompt" style={styles.promptBox}>
          <Text style={styles.meta}>{t('workflow.ui.launchPrompt', 'Launch prompt')}</Text>
          <Text numberOfLines={promptExpanded ? undefined : 3} style={styles.body}>
            {run.prompt}
          </Text>
          <Button variant="ghost" size="xs" onPress={() => setPromptExpanded((open) => !open)}>
            {promptExpanded ? t('workflow.ui.showLess', 'Show less') : t('workflow.ui.showMore', 'Show more')}
          </Button>
        </View>
      ) : null}
      {active.length ? (
        <View style={styles.activeStrip}>
          <View style={styles.activeStripHeader}>
            <Text accessibilityRole="header" style={styles.meta}>
              {t('workflow.ui.activeNow', 'Active now')}
            </Text>
            <Text style={styles.meta}>{String(active.length)}</Text>
          </View>
          {active.map(({ job, step }) => {
            const displayState = run?.waiting ? 'waiting' : step.status;
            return (
              <ListRow
                key={`${job}/${step.name}`}
                accessibilityLabel={`${step.name}, ${workflowStateLabel(t, displayState)}, ${job}`}
                title={step.name}
                description={[job, step.group ? `∥ ${step.group}` : undefined].filter(Boolean).join(' · ')}
                leading={
                  <Dot
                    tone={dotToneForState(displayState)}
                    pulse={!run?.waiting && (step.status === 'running' || step.status === 'resumed')}
                  />
                }
                trailing={<Duration start={step.startedAt} end={step.endedAt} now={now} />}
                onPress={() => onOpenStep(job, step.name)}
              />
            );
          })}
        </View>
      ) : null}
      {run && tree ? (
        <Heading title={t('workflow.ui.jobs', 'Jobs')} count={`${tree.progress.settled}/${tree.progress.total}`} />
      ) : null}
    </>
  );
  const details =
    effectiveMode === 'picker' ? (
      <View style={styles.picker}>
        <View style={styles.row}>
          <Text accessibilityRole="header" style={styles.title}>
            {' '}
            {t('workflow.ui.switchRun', 'Switch run')}{' '}
          </Text>
          <Button variant="ghost" onPress={() => setMode('overview')}>
            {' '}
            {t('workflow.ui.done', 'Done')}{' '}
          </Button>
        </View>
        <Input
          accessibilityLabel={t('workflow.ui.findARun', 'Find a run')}
          placeholder={t('workflow.ui.findARun', 'Find a run')}
          value={search}
          onChangeText={setSearch}
        />
        <View style={styles.filters}>
          {RUN_FILTERS.map((value) => (
            <Button
              key={value}
              variant={filter === value ? 'secondary' : 'ghost'}
              accessibilityState={{ selected: filter === value }}
              onPress={() => setFilter(value)}
            >
              {workflowStateLabel(t, value)}
            </Button>
          ))}
        </View>
        {visibleRuns.length === 0 ? (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<SearchIcon size={16} />}
            title={t('workflow.ui.noMatchingRuns', 'No matching runs')}
            description={t('workflow.ui.tryAnotherNameOrStatus', 'Try another name or status.')}
            secondaryAction={{
              label: t('workflow.extra.clearFilters', 'Clear filters'),
              onAction: () => {
                setSearch('');
                setFilter('all');
              },
            }}
          />
        ) : null}

        {visibleRuns.map((item) => (
          <ListRow
            key={workflowRunIdentity(item)}
            title={item.displayName}
            description={item.runKey}
            trailing={<Status state={runState(item)} />}
            selected={
              run?.workspace === item.workspace && (run.routeKey ?? run.runKey) === (item.routeKey ?? item.runKey)
            }
            onPress={() => {
              onSelectRun(item);
              setMode('overview');
            }}
          />
        ))}
      </View>
    ) : effectiveMode === 'stop' ? (
      <View style={styles.picker}>
        <Text accessibilityRole="header" style={styles.title}>
          {run?.waiting
            ? t('workflow.ui.stopWaitingWorkflow', 'Stop waiting workflow?')
            : t('workflow.ui.stopRunTitle', 'Stop {name}?', { name: run?.displayName ?? '' })}
        </Text>
        <Text style={styles.body}>
          {run?.waiting
            ? t(
                'workflow.ui.stopWaitingBody',
                'This run is waiting for your approval. Stopping cancels the run and withdraws pending approval requests so nothing stays stuck in your inbox.',
              )
            : t(
                'workflow.ui.stopRunningBody',
                'Stopping cancels the active step and ends this run early. You can still inspect its logs and artifacts afterward.',
              )}
        </Text>
        <Text style={styles.meta}>{run?.displayName}</Text>
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <Button
          variant="danger"
          testID="stop-workflow-confirm"
          disabled={!canAct || conflicted || busy !== undefined || !live}
          onPress={onStop}
        >
          {busy === 'stopping'
            ? t('workflow.extra.stopping.progress', 'Stopping…')
            : run?.waiting
              ? t('workflow.ui.stopAndWithdrawApproval', 'Stop and withdraw approval')
              : t('workflow.extra.stopWorkflow', 'Stop workflow')}
        </Button>
        <Button
          variant="ghost"
          disabled={busy !== undefined}
          onPress={() => {
            onDismissConflict?.();
            setMode('overview');
          }}
        >
          {conflicted ? t('workflow.ui.closeAndRefresh', 'Close & refresh') : t('workflow.ui.cancel', 'Cancel')}
        </Button>
      </View>
    ) : effectiveMode === 'delete' ? (
      <View style={styles.picker}>
        <Text accessibilityRole="header" style={styles.title}>
          {' '}
          {t('workflow.ui.deleteThisRun', 'Delete this run?')}{' '}
        </Text>
        <Text style={styles.body}>
          {' '}
          {t(
            'workflow.ui.thisPermanentlyRemovesTheWorkflowRunIncludingItsLogsAndArtifactsThisActionCannotBeUndone',
            'This permanently removes this workflow run, all prior generations under this run key, and its logs and artifacts. This action cannot be undone.',
          )}{' '}
        </Text>
        <Text style={styles.meta}>{run?.displayName}</Text>
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <Button
          variant="danger-outline"
          testID="delete-workflow-confirm"
          disabled={!(canDelete ?? canAct) || conflicted || busy !== undefined || !run || live}
          onPress={onDelete}
        >
          {busy === 'deleting'
            ? t('workflow.extra.deleting.progress', 'Deleting…')
            : t('workflow.extra.deleteRun', 'Delete run')}
        </Button>
        <Button
          variant="ghost"
          disabled={busy !== undefined}
          onPress={() => {
            onDismissConflict?.();
            setMode('overview');
          }}
        >
          {' '}
          {conflicted ? t('workflow.ui.closeAndRefresh', 'Close & refresh') : t('workflow.ui.cancel', 'Cancel')}{' '}
        </Button>
      </View>
    ) : null;
  return (
    <View style={styles.frame}>
      {details ? (
        sheet ? (
          <SheetList<never>
            embedded
            data={[]}
            renderItem={() => null}
            ListHeaderComponent={details}
            keyboardShouldPersistTaps="handled"
          />
        ) : (
          <ScrollView keyboardShouldPersistTaps="handled">{details}</ScrollView>
        )
      ) : (
        <>
          <List
            {...(sheet ? { embedded: true } : {})}
            style={styles.list}
            data={tree?.roots ?? []}
            keyExtractor={(job) => job.name}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={header}
            renderItem={({ item }) =>
              run && tree ? (
                <Job
                  key={`${run.workspace}/${run.routeKey ?? run.runKey}/${item.name}`}
                  run={run}
                  tree={tree}
                  job={item}
                  now={now}
                  onOpen={onOpenStep}
                  autoCollapsed={autoCollapsed}
                  current={current}
                />
              ) : null
            }
            ListFooterComponent={
              run && tree && (tree.unattached.length > 0 || run.childStatusErrors?.length) ? (
                <>
                  {tree.unattached.map(({ child, lead, name }, index) => (
                    <View key={`${name}/${index}`} style={styles.childJobs}>
                      <Text style={styles.childError}>
                        {t(
                          'workflow.ui.child.unattached',
                          'Unattached child {name}: parent {parent} is missing or cyclic. State: {state}.',
                          { name, parent: lead, state: workflowStateLabel(t, child.state) },
                        )}
                      </Text>
                      {run.jobs
                        .filter((job) => job.name === name)
                        .map((job) => (
                          <Job
                            key={job.name}
                            run={run}
                            tree={tree}
                            job={job}
                            now={now}
                            onOpen={onOpenStep}
                            autoCollapsed={autoCollapsed}
                            current={current}
                          />
                        ))}
                      {child.error === undefined ? null : <Text style={styles.childError}>{child.error}</Text>}
                    </View>
                  ))}
                  {run.childStatusErrors?.length ? (
                    <Text style={styles.childNote}>
                      {t(
                        'workflow.ui.incompleteChildHierarchyJournalEvidenceIsUnavailableUnmatchedProgressIsRetainedInJobs',
                        'Incomplete child hierarchy: journal evidence is unavailable. Unmatched progress is retained in Jobs.',
                      )}
                    </Text>
                  ) : null}
                  {run.childStatusErrors?.map((journalError, index) => (
                    <Text key={index} style={styles.childError}>
                      {t('workflow.ui.childJournal', 'Child journal')}
                      {journalError.lead === undefined ? '' : ` (${journalError.lead})`}: {journalError.message}
                    </Text>
                  ))}
                </>
              ) : undefined
            }
            ListEmptyComponent={
              !run ? (
                <EmptyState
                  icon={<WorkflowIcon size={20} />}
                  title={t('workflow.ui.noWorkflowRuns', 'No workflow runs')}
                  description={t(
                    'workflow.ui.launchAWorkflowToSeeItsProgressHere',
                    'Launch a workflow to see its progress here.',
                  )}
                  action={{
                    label: t('workflow.extra.launchWorkflow', 'Launch workflow'),
                    onAction: onLaunch,
                    disabled: !canAct,
                  }}
                />
              ) : undefined
            }
          />
          {run && current !== undefined ? (
            <View style={styles.actions} testID="workflow-dock-viewer-note">
              <Text style={styles.meta}>
                {t(
                  'workflow.ui.theWorkflowSessionRunsThisWorkflowSoStoppingOrDeletingItHappensThere',
                  'The workflow session runs this workflow, so stopping or deleting it happens there.',
                )}
              </Text>
              {onOpenOwnerRun ? (
                <Button variant="outline" testID="workflow-dock-open-owner" onPress={onOpenOwnerRun}>
                  {openOwnerLabel ?? t('workflow.ui.openRunAction', 'Open run')}
                </Button>
              ) : null}
            </View>
          ) : run && (live ? canAct : (canDelete ?? canAct)) ? (
            <View style={styles.actions}>
              {error ? (
                <Text accessibilityRole="alert" style={styles.error}>
                  {error}
                </Text>
              ) : null}
              <View style={styles.actionRow}>
                {run.stage === 'running' && canAct && (onPause || onResume) ? (
                  run.executionState === 'paused' || run.executionState === 'resume_requested' ? (
                    <Button
                      variant="outline"
                      testID="resume-workflow"
                      disabled={
                        !canAct ||
                        busy !== undefined ||
                        run.stopping === true ||
                        run.executionState === 'resume_requested' ||
                        !onResume
                      }
                      onPress={onResume}
                      style={styles.actionButton}
                    >
                      {busy === 'resuming' || run.executionState === 'resume_requested'
                        ? t('workflow.ui.resuming', 'Resuming…')
                        : t('workflow.ui.resume', 'Resume')}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      testID="pause-workflow"
                      disabled={
                        !canAct ||
                        busy !== undefined ||
                        run.stopping === true ||
                        run.executionState === 'pause_requested' ||
                        !onPause
                      }
                      onPress={onPause}
                      style={styles.actionButton}
                    >
                      {busy === 'pausing' || run.executionState === 'pause_requested'
                        ? t('workflow.ui.pausing', 'Pausing…')
                        : t('workflow.ui.pause', 'Pause')}
                    </Button>
                  )
                ) : null}
                <Button
                  variant="danger-outline"
                  testID={live ? 'stop-workflow' : 'delete-workflow'}
                  disabled={(live ? !canAct || run.stopping === true : !(canDelete ?? canAct)) || busy !== undefined}
                  onPress={live ? () => setMode('stop') : () => setMode('delete')}
                  style={styles.actionButton}
                >
                  {busy === 'stopping' || run.stopping === true
                    ? t('workflow.extra.stopping.progress', 'Stopping…')
                    : live
                      ? t('workflow.extra.stopWorkflow', 'Stop workflow')
                      : t('workflow.extra.deleteRun.progress', 'Delete run…')}
                </Button>
              </View>
            </View>
          ) : run ? (
            <View style={styles.actions} testID="workflow-dock-readonly-note">
              <Text style={styles.meta}>
                {ownerUnavailable
                  ? t('workflow.ui.ownerSessionUnavailable', 'Owner session unavailable')
                  : t('workflow.ui.viewOnlyControls', 'View-only: run actions are unavailable in this session.')}
              </Text>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const text = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  };
  return {
    frame: { flex: 1, backgroundColor: theme.colors.rail },
    list: { flex: 1 },
    error: { ...text, color: theme.colors.red },
    header: {
      gap: theme.spacing(3),
      padding: theme.spacing(4),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    title: {
      ...text,
      flex: 1,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeight.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    heading: {
      ...text,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    name: { ...text, flex: 1, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
    body: text,
    promptBox: {
      marginHorizontal: theme.spacing(4),
      marginTop: theme.spacing(3),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
      gap: theme.spacing(1),
    },
    meta: { ...text, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
    flexMeta: { ...text, flex: 1, fontSize: theme.fontSize.sm, color: theme.colors.dim },
    section: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(4),
      paddingBottom: theme.spacing(2),
    },
    job: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
      minHeight: 44,
    },
    step: { paddingLeft: theme.spacing(9) },
    childJobs: {
      marginLeft: theme.spacing(4),
      paddingLeft: theme.spacing(2),
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderLeftColor: theme.colors.border,
    },
    childHeader: {
      ...text,
      color: theme.colors.dim,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      paddingHorizontal: theme.spacing(2),
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(1),
    },
    childNote: {
      ...text,
      color: theme.colors.dim,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(1),
    },
    childError: {
      ...text,
      color: theme.colors.red,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(1),
    },
    reason: { ...text, color: theme.colors.dim, paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2) },
    attention: {
      margin: theme.spacing(3),
      padding: theme.spacing(3),
      gap: theme.spacing(2),
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
    },
    attentionActions: { gap: theme.spacing(2), paddingTop: theme.spacing(1) },
    failure: { backgroundColor: theme.colors['tint-red'], borderColor: theme.colors['edge-red'] },
    ask: { backgroundColor: theme.colors['tint-magenta'], borderColor: theme.colors['edge-magenta'] },
    paused: { backgroundColor: theme.colors['tint-blue'], borderColor: theme.colors['edge-blue'] },
    activeStrip: {
      marginHorizontal: theme.spacing(3),
      marginTop: theme.spacing(2),
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
      overflow: 'hidden',
    },
    activeStripHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(2),
    },
    actions: {
      gap: theme.spacing(2),
      padding: theme.spacing(4),
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    actionRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    actionButton: { flex: 1 },
    picker: { padding: theme.spacing(4), gap: theme.spacing(3) },
    filters: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1) },
    pending: {
      marginHorizontal: theme.spacing(3),
      marginTop: theme.spacing(3),
      padding: theme.spacing(3),
      gap: theme.spacing(2),
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    pendingActions: { gap: theme.spacing(2) },
    notice: { ...text, color: theme.colors.dim, padding: theme.spacing(3) },
    selection: { marginHorizontal: theme.spacing(3), marginTop: theme.spacing(3) },
  };
});
