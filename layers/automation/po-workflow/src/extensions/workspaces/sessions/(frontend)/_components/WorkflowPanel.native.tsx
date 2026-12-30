import { formatCollisionAwareShortIds } from '@agimon-ai/po-core/native';
import { t } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  InfoStrip,
  Input,
  Label,
  ListRow,
  LoadingState,
  SegmentedControl,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SearchIcon,
  StatusBadge,
  Switch,
  Textarea,
  WorkflowIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  STEP_ACTIVITY_SCOPE,
  STEP_SESSION_REF_KIND,
  type WorkflowCatalogEntryView,
  type WorkflowRunView,
} from '../../../../../types/webWorkflows';
import type { WorkflowTerminalCapabilitiesView } from '../../../../../types/webWorkflowTerminal';
import { catalog, closeCatalog, filterCatalog, openCatalog } from '../_lib/catalogStore.native';
import { currentAgentStep, stepSpec, readable, guidance, dispatchRecovery } from '../_lib/childWorkflow';
import { dynamicWorkflowRunsChannel } from '../_lib/dynamicWorkflowStore.native';
import {
  initialChoice,
  initialCommand,
  initialInputs,
  initialRunner,
  launchValidation,
  launchWarningText,
  workflowLaunchLine,
} from '../_lib/launchLine';
import {
  deleteWorkflowRun,
  pauseWorkflowRun,
  finiteScreenReader,
  readScreen,
  releaseControl,
  resizeRun,
  resumeWorkflowRun,
  sendKeys,
  steerStep,
  takeControl,
  stopWorkflowRun,
} from '../_lib/terminalApi.native';
import { useDynamicChannel } from '../_lib/useDynamicChannel';
import { useStepTarget } from '../_lib/useStepTarget';
import {
  canControlRun,
  canDeleteRun,
  canRecoverRun,
  splitHostQualifiedId,
  workflowRunIdentity,
} from '../_lib/workflowActivity';
import {
  canRecover,
  isLive,
  runPriority,
  waitingStepSessionId,
  workflowStateLabel,
} from '../_lib/workflowRunPresentation';
import {
  workflowRunsChannel,
  dismissPendingLaunch,
  focusRun,
  removeRun,
  requestLaunch,
  workflows,
} from '../_lib/workflowsStore.native';
import { WorkflowDockView, type WorkflowRunAction } from '../dock/_components/WorkflowDockView.native';
import { LaunchWorkflowDialog } from './LaunchWorkflowDialog.native';
import { StepDynamicRuns } from './StepDynamicRuns.native';

export function useWorkflows(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const sub = workflows.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => workflows.select(workflows.store.state, sessionId));
}
export function workflowTab(run: WorkflowRunView): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  const identity = workflowRunIdentity(run);
  return {
    id: `workflows-run-${run.workspace}-${run.routeKey ?? run.runKey}`.replace(/[^\w-]+/g, '-'),
    label: run.displayName,
    retainComposer: true,
    panel: (props) => <WorkflowPanel {...props} identity={identity} />,
  };
}
/** The Workflows card's screen: the focused run, else the newest one. */
export function workflowsTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: 'workflows-runs',
    label: t('workflow.ui.workflows', 'Workflows'),
    retainComposer: true,
    panel: WorkflowPanel,
  };
}
export function WorkflowLauncher(props: WebPluginSlotProps) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const sub = catalog.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  const state = useSyncExternalStore(subscribe, () => catalog.select(catalog.store.state, props.sessionId));
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string>();
  if (props.sessionId === null || !state.open) return null;
  const workflow = state.workflows.find((item) => item.path === selected);
  if (
    workflow?.triggers.includes('user_prompt') &&
    !workflow.inputs.length &&
    !workflow.runners?.length &&
    !workflow.commands?.length &&
    !workflow.choices?.length
  ) {
    return (
      <LaunchWorkflowDialog
        key={workflow.path}
        workflow={workflow}
        initialPrompt={state.prompt}
        onClose={() => {
          closeCatalog(props.sessionId!);
          setSelected(undefined);
        }}
        onLaunch={(line) => requestLaunch(props.sendSessionFrame, props.sessionId!, line, workflow.path)}
      />
    );
  }
  const shown = filterCatalog(state.workflows, filter);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) {
          closeCatalog(props.sessionId!);
          setSelected(undefined);
        }
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>
            {workflow
              ? t('workflow.ui.launchNamedWorkflow', 'Launch {name}', { name: workflow.name })
              : t('workflow.extra.launchAWorkflow', 'Launch a workflow')}
          </SheetTitle>
        </SheetHeader>
        <SheetBody>
          {workflow ? (
            <WorkflowLaunch
              key={workflow.path}
              {...props}
              sessionId={props.sessionId}
              workflow={workflow}
              initialPrompt={state.prompt}
              onBack={() => setSelected(undefined)}
              onClose={() => {
                closeCatalog(props.sessionId!);
                setSelected(undefined);
              }}
            />
          ) : (
            <View style={styles.body}>
              <Input
                accessibilityLabel={t('workflow.ui.findAWorkflow', 'Find a workflow')}
                value={filter}
                onChangeText={setFilter}
                placeholder={t('workflow.ui.findAWorkflow', 'Find a workflow')}
              />
              {state.warning ? <Text style={styles.error}>{state.warning}</Text> : null}
              {shown.map((item) => (
                <ListRow
                  key={item.path}
                  title={item.name || item.relativePath}
                  // ListRow shows two lines; the tags and jobs line never fit under a real description.
                  description={
                    item.error !== undefined ? (
                      <Text style={styles.error}>{item.error}</Text>
                    ) : (
                      item.description || item.jobs.map((job) => job.name).join(', ')
                    )
                  }
                  trailing={
                    item.error !== undefined ? (
                      <StatusBadge tone="error">{t('workflow.ui.needsFixing', 'Needs fixing')}</StatusBadge>
                    ) : item.jobs.length > 0 ? (
                      <StatusBadge tone="neutral">
                        {t('workflow.ui.jobsCount', '{count} jobs', { count: item.jobs.length })}
                      </StatusBadge>
                    ) : undefined
                  }
                  disabled={item.error !== undefined}
                  onPress={() => {
                    if (item.error === undefined) setSelected(item.path);
                  }}
                />
              ))}
              {state.workflows.length === 0 && !state.loaded && !state.warning ? (
                <LoadingState
                  testID="catalog-loading"
                  size="compact"
                  label={t('workflow.ui.loadingWorkflows', 'Loading workflows')}
                />
              ) : state.workflows.length === 0 ? (
                <EmptyState
                  testID="catalog-empty"
                  size="compact"
                  surface="plain"
                  icon={<WorkflowIcon size={16} />}
                  title={t('workflow.ui.noWorkflowsFound', 'No workflows found')}
                  description={t(
                    'workflow.ui.addAWorkflowFileUnderAutomationsWorkflowsToLaunchItFromHere',
                    'Add a workflow file under automations/workflows to launch it from here.',
                  )}
                />
              ) : shown.length === 0 ? (
                <EmptyState
                  testID="catalog-no-match"
                  size="compact"
                  surface="plain"
                  icon={<SearchIcon size={16} />}
                  title={t('workflow.ui.noMatchingWorkflows', 'No matching workflows')}
                  description={t('workflow.ui.tryAnotherNameTagOrJob', 'Try another name, tag, or job.')}
                  secondaryAction={{
                    label: t('workflow.extra.clearFilter', 'Clear filter'),
                    onAction: () => setFilter(''),
                  }}
                />
              ) : null}
            </View>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
function Choice({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly string[];
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const items = options.map((option) => ({ value: option, label: option }));
  const useSegmented = value !== undefined && options.length <= 3 && options.every((option) => option.length <= 14);
  return (
    <View style={styles.field}>
      <Label>{label}</Label>
      {useSegmented ? (
        <SegmentedControl accessibilityLabel={label} options={items} value={value} onValueChange={onChange} />
      ) : (
        <Select
          title={label}
          placeholder={t('workflow.ui.selectOption', 'Select…')}
          options={items}
          value={value}
          onValueChange={onChange}
        />
      )}
    </View>
  );
}
function WorkflowLaunch({
  sessionId,
  workflow,
  initialPrompt,
  sendSessionFrame,
  onBack,
  onClose,
}: WebPluginSlotProps & {
  sessionId: string;
  workflow: WorkflowCatalogEntryView;
  initialPrompt: string;
  onBack?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [inputs, setInputs] = useState(() => initialInputs(workflow));
  const [runner, setRunner] = useState(() => initialRunner(workflow));
  const [command, setCommand] = useState(() => initialCommand(workflow));
  const [choice, setChoice] = useState(() => initialChoice(workflow));
  const [error, setError] = useState<string>();
  const needsPrompt = workflow.triggers.includes('user_prompt');
  const request = {
    workflow: workflow.name || workflow.relativePath,
    inputs,
    runner,
    command,
    choice,
    ...(prompt.trim() === '' ? {} : { prompt: prompt.trim() }),
  };
  const { problems, warnings } = launchValidation(workflow, request);
  const line = workflowLaunchLine(request);
  return (
    <View style={styles.body}>
      {onBack ? (
        <View style={styles.launchBackRow}>
          <Button variant="ghost" testID="launch-workflow-back" onPress={onBack}>
            {t('workflow.ui.allWorkflows', 'All workflows')}
          </Button>
        </View>
      ) : null}
      {workflow.description ? <Text style={styles.meta}>{workflow.description}</Text> : null}
      {workflow.inputs.map((input) => {
        const isBoolean = input.type === 'boolean' && !input.options;
        const label = `${input.name}${input.required ? t('workflow.extra.lower.required', ' (required)') : ''}`;
        return (
          <View key={input.name} style={styles.field}>
            {isBoolean ? (
              <View style={styles.switchRow}>
                <View style={styles.switchLabel}>
                  <Label>{label}</Label>
                  {input.description ? <Text style={styles.meta}>{input.description}</Text> : null}
                </View>
                <Switch
                  accessibilityLabel={input.name}
                  value={inputs[input.name] === 'true'}
                  onValueChange={(next) => setInputs((current) => ({ ...current, [input.name]: String(next) }))}
                />
              </View>
            ) : input.options ? (
              <>
                <Choice
                  label={label}
                  options={input.options}
                  value={inputs[input.name]}
                  onChange={(value) => setInputs((current) => ({ ...current, [input.name]: value }))}
                />
                {input.description ? <Text style={styles.meta}>{input.description}</Text> : null}
              </>
            ) : (
              <>
                <Label>{label}</Label>
                {input.description ? <Text style={styles.meta}>{input.description}</Text> : null}
                <Input
                  accessibilityLabel={input.name}
                  value={inputs[input.name] ?? ''}
                  onChangeText={(value) => setInputs((current) => ({ ...current, [input.name]: value }))}
                />
              </>
            )}
          </View>
        );
      })}
      {workflow.runners?.length ? (
        <Choice
          label={t('workflow.ui.runner', 'Runner')}
          options={workflow.runners}
          value={runner}
          onChange={setRunner}
        />
      ) : null}
      {workflow.commands?.length ? (
        <Choice
          label={t('workflow.ui.command', 'Command')}
          options={workflow.commands}
          value={command}
          onChange={setCommand}
        />
      ) : null}
      {workflow.choices?.length ? (
        <Choice
          label={t('workflow.ui.choice', 'Choice')}
          options={workflow.choices}
          value={choice}
          onChange={setChoice}
        />
      ) : null}
      <View style={styles.field}>
        <Label>
          {needsPrompt
            ? t('workflow.ui.promptRequired', 'Prompt (required)')
            : t('workflow.ui.promptOptional', 'Prompt (optional)')}
        </Label>
        <Textarea
          accessibilityLabel={t('workflow.ui.workflowPrompt', 'Workflow prompt')}
          placeholder={t('workflow.ui.whatShouldThisWorkflowDo', 'What should this workflow do?')}
          rows={4}
          style={styles.promptArea}
          value={prompt}
          onChangeText={setPrompt}
        />
      </View>
      <View style={styles.field}>
        <Label>{t('workflow.ui.commandPreview', 'Command preview')}</Label>
        <CodeBlock text={line} />
      </View>
      {warnings.map(({ code, resolution }) => (
        <InfoStrip key={code} message={launchWarningText(t, resolution)} />
      ))}
      {problems.map((problem) => (
        <Text accessibilityRole="alert" key={problem} style={styles.error}>
          {problem}
        </Text>
      ))}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.launchFooter}>
        <Button variant="outline" style={styles.launchButton} onPress={onClose}>
          {t('workflow.ui.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          style={styles.launchButton}
          testID="launch-workflow-submit"
          disabled={problems.length > 0}
          onPress={() => {
            if (problems.length > 0) return;
            try {
              requestLaunch(sendSessionFrame, sessionId, line, workflow.path);
              onClose();
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : String(cause));
            }
          }}
        >
          {t('workflow.ui.launch', 'Launch')}
        </Button>
      </View>
    </View>
  );
}

export function WorkflowPanel(props: WebPluginSlotProps & { identity?: string }) {
  const t = useT();
  const state = useWorkflows(props.sessionId);
  const identity = props.identity ?? state.focusedRun;
  const run =
    state.runs.find((item) => workflowRunIdentity(item) === identity) ??
    (props.identity === undefined ? state.runs[0] : undefined);
  if (props.identity !== undefined && !run)
    return <Text style={styles.meta}>{t('workflow.ui.thisRunIsNoLongerListed', 'This run is no longer listed.')}</Text>;
  return (
    <WorkflowRunPanel
      key={JSON.stringify([props.sessionId, run && workflowRunIdentity(run)])}
      {...props}
      run={run}
      runs={state.runs}
      onSelectRun={(item) => {
        if (props.sessionId !== null) focusRun(props.sessionId, workflowRunIdentity(item));
        props.openTransientTab(workflowTab(item));
      }}
    />
  );
}

/** One action/navigation controller, shared by transient run screens and the Workflow dock. */
export function WorkflowRunPanel(
  props: WebPluginSlotProps & {
    run?: WorkflowRunView;
    runs: WorkflowRunView[];
    sheet?: boolean;
    generationReplaced?: boolean;
    onSelectRun: (run: WorkflowRunView) => void;
    /** Set when a step session views the run it is a step of; see WorkflowDockView. */
    current?: { job: string; step: string };
  },
) {
  const { run, sessionId } = props;
  const t = useT();
  const [recovery, setRecovery] = useState<string>();
  const state = useWorkflows(sessionId);
  const ids =
    run?.jobs.flatMap((job) =>
      job.steps.flatMap((step) =>
        step.ref?.kind === 'session' &&
        (!props.resolveSessionLiveStatus || readable(props.resolveSessionLiveStatus(step.ref.id)))
          ? [step.ref.id]
          : [],
      ),
    ) ?? [];
  useDynamicChannel(
    dynamicWorkflowRunsChannel,
    props.surfaceVisible === false ? undefined : props.holdSessionChannels,
    ids,
  );
  const pendingLaunch = props.current === undefined ? state.pendingLaunch : undefined;
  const [busy, setBusy] = useState<WorkflowRunAction>();
  const [error, setError] = useState<string>();
  const operation = useRef<{ kind: WorkflowRunAction } | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const kind = operation.current?.kind;
    if (
      ((!run || !isLive(run)) && kind === 'stopping') ||
      (kind === 'pausing' && (run?.executionState === 'paused' || run?.executionState === 'pause_requested')) ||
      (kind === 'resuming' && (run?.executionState === 'running' || run?.executionState === 'resume_requested'))
    ) {
      operation.current = undefined;
      setBusy(undefined);
    }
  }, [run, run?.stage, run?.waiting, run?.executionState]);
  const runs = useMemo(
    () => [...props.runs].sort((left, right) => runPriority(left) - runPriority(right)),
    [props.runs],
  );
  const act = async (kind: WorkflowRunAction, action: () => Promise<void>) => {
    if (operation.current || !run || sessionId === null) return;
    const token = { kind };
    operation.current = token;
    setBusy(kind);
    setError(undefined);
    try {
      await action();
      if (kind === 'deleting' && mounted.current && operation.current === token) {
        operation.current = undefined;
        setBusy(undefined);
      }
      // An accepted stop stays pending until the registry channel settles the run.
    } catch (cause) {
      if (mounted.current && operation.current === token) {
        operation.current = undefined;
        setBusy(undefined);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };
  const [conflicted, setConflicted] = useState(false);
  const approvalSessionId = run ? waitingStepSessionId(run) : undefined;
  const onReviewApproval =
    approvalSessionId !== undefined && props.openSession !== undefined
      ? () => props.openSession?.(approvalSessionId)
      : undefined;
  const hostId = sessionId === null ? undefined : splitHostQualifiedId(sessionId)?.hostId;
  const onOpenHomeApprovals =
    props.openHome === undefined
      ? undefined
      : () => props.openHome?.({ section: 'approvals', ...(hostId === undefined ? {} : { hostId }) });
  const canControl =
    props.current === undefined && run !== undefined && canControlRun(run, sessionId, props.canInteract);
  const canDelete = props.current === undefined && run !== undefined && canDeleteRun(run, sessionId, props.canInteract);
  const onRecover =
    props.current === undefined &&
    sessionId !== null &&
    run !== undefined &&
    canRecoverRun(run, sessionId, props.canInteract) &&
    canRecover(run)
      ? () => {
          setRecovery(dispatchRecovery(run, props, t));
        }
      : undefined;
  const ownerForJump =
    props.current === undefined || !run ? undefined : (run.ownerSessionId ?? props.sessionContext?.parentSessionId);
  const onOpenOwnerRun =
    ownerForJump !== undefined && run !== undefined && props.openSession !== undefined
      ? () => {
          focusRun(ownerForJump, workflowRunIdentity(run), run.runId);
          if (props.supportsSessionDockFace === true) props.openSession?.(ownerForJump, { dockFace: 'workflow' });
          else props.openSession?.(ownerForJump);
        }
      : undefined;
  const openOwnerLabel =
    props.supportsSessionDockFace === true
      ? t('workflow.ui.openRunAction', 'Open run')
      : t('workflow.ui.openOwnerSession', 'Open owner session');
  return (
    <WorkflowDockView
      run={run}
      runs={runs}
      sheet={props.sheet}
      generationReplaced={props.generationReplaced}
      onOpenOwnerRun={onOpenOwnerRun}
      openOwnerLabel={openOwnerLabel}
      dockHeader={
        <>
          {props.dockHeader}
          {recovery && (
            <Text accessibilityLiveRegion="polite" style={styles.meta}>
              {recovery}
            </Text>
          )}
        </>
      }
      busy={busy}
      error={error}
      canAct={canControl}
      canDelete={canDelete}
      conflicted={conflicted}
      onDismissConflict={() => {
        setConflicted(false);
        setError(undefined);
      }}
      ownerUnavailable={props.current === undefined && run?.ownerLive === false}
      onSelectRun={props.onSelectRun}
      current={props.current}
      pendingLaunch={pendingLaunch}
      onReviewApproval={onReviewApproval}
      onOpenHomeApprovals={onOpenHomeApprovals}
      onRecover={onRecover}
      onRetryPendingLaunch={
        sessionId !== null && pendingLaunch?.line !== undefined
          ? () => requestLaunch(props.sendSessionFrame, sessionId, pendingLaunch.line!, pendingLaunch.workflowPath)
          : undefined
      }
      onDismissPendingLaunch={sessionId !== null ? () => dismissPendingLaunch(sessionId) : undefined}
      onLaunch={() => {
        if (sessionId !== null) openCatalog(sessionId);
      }}
      onOpenStep={(job, step) => {
        const target = run?.jobs.find((item) => item.name === job)?.steps.find((item) => item.name === step);
        if (!run || !target || target.status === 'pending') return;
        // A step that ran as its own agent session opens that session; a command step keeps its terminal tab.
        if (target.ref?.kind === STEP_SESSION_REF_KIND && props.openSession) props.openSession(target.ref.id);
        else props.openTransientTab(stepTab(run, job, step, sessionId));
      }}
      onPause={() => {
        if (!run || run.stage !== 'running') return;
        void act('pausing', async () => {
          const result = await pauseWorkflowRun(run.workspace, run.routeKey ?? run.runKey, sessionId, {
            expectedRunId: run.runId,
          });
          if ('error' in result) throw new Error(result.error);
        });
      }}
      onResume={() => {
        if (!run || run.stage !== 'running') return;
        void act('resuming', async () => {
          const result = await resumeWorkflowRun(run.workspace, run.routeKey ?? run.runKey, sessionId, {
            expectedRunId: run.runId,
          });
          if ('error' in result) throw new Error(result.error);
        });
      }}
      onStop={() => {
        if (!run || !isLive(run)) return;
        const expectedRunId = run.runId;
        const targetWorkspace = run.workspace;
        const targetRunKey = run.routeKey ?? run.runKey;
        setConflicted(false);
        void act('stopping', async () => {
          const result = await stopWorkflowRun(targetWorkspace, targetRunKey, sessionId, { expectedRunId });
          if ('error' in result) {
            if (result.status === 409) setConflicted(true);
            throw new Error(result.error);
          }
        });
      }}
      onDelete={() => {
        if (!run || isLive(run)) return;
        const expectedRunId = run.runId;
        const targetWorkspace = run.workspace;
        const targetRunKey = run.routeKey ?? run.runKey;
        const deletedIdentity = workflowRunIdentity(run);
        const deletedTabId = workflowTab(run).id;
        setConflicted(false);
        void act('deleting', async () => {
          const result = await deleteWorkflowRun(targetWorkspace, targetRunKey, sessionId, { expectedRunId });
          if ('error' in result) {
            if (result.status === 409) setConflicted(true);
            throw new Error(result.error);
          }
          if (sessionId !== null) removeRun(sessionId, deletedIdentity);
          props.closeTransientTab(deletedTabId);
        });
      }}
    />
  );
}
function stepTab(
  run: WorkflowRunView,
  job: string,
  step?: string,
  ownerSessionId: string | null = null,
): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  const workspace = run.workspace;
  const runKey = run.routeKey ?? run.runKey;
  const steps = run.jobs.find((item) => item.name === job)?.steps;
  const target = step === undefined ? steps?.at(-1) : steps?.find((item) => item.name === step);
  const session = target?.ref?.kind === 'session' ? target.ref.id : undefined;
  const tabId = `workflows-step-${workspace}-${runKey}-${job}${step === undefined ? '' : `-${step}`}`.replace(
    /[^\w-]+/g,
    '-',
  );
  return {
    targetSessionId: session,
    presentation: session ? 'childConversation' : undefined,
    activityScope: STEP_ACTIVITY_SCOPE,
    retainComposer: false,
    id: tabId,
    label: `${run.displayName} › ${step ?? job}`,
    panel: (props) => (
      <WorkflowStep
        {...props}
        tabId={tabId}
        sessionId={ownerSessionId}
        workspace={workspace}
        runKey={runKey}
        job={job}
        step={step}
        knownSession={session}
      />
    ),
  };
}
function NativeStepSteerBar({ onSteer }: { onSteer: (message: string) => Promise<{ error?: string }> }) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string }>();

  const send = async (): Promise<void> => {
    const message = draft.trim();
    if (message === '' || sending) return;
    setSending(true);
    setFeedback(undefined);
    const result = await onSteer(message);
    setSending(false);
    if (result.error !== undefined) {
      setFeedback({ kind: 'error', text: result.error });
      return;
    }
    setDraft('');
    setFeedback({ kind: 'ok', text: t('workflow.ui.steerSent', 'Guidance sent to step.') });
  };

  return (
    <View testID="step-steer-form" style={styles.body}>
      <Input
        testID="step-steer-input"
        value={draft}
        onChangeText={setDraft}
        disabled={sending}
        placeholder={t('workflow.ui.steerPlaceholder', 'Send guidance to the running step…')}
        accessibilityLabel={t('workflow.ui.steerStep', 'Steer step')}
      />
      <Button
        variant="primary"
        size="sm"
        testID="step-steer-send"
        disabled={sending || draft.trim() === ''}
        onPress={() => void send()}
      >
        {t('workflow.ui.steer', 'Steer')}
      </Button>
      {feedback === undefined ? null : (
        <Text
          accessibilityRole={feedback.kind === 'error' ? 'alert' : undefined}
          testID="step-steer-feedback"
          style={feedback.kind === 'error' ? styles.error : styles.meta}
        >
          {feedback.text}
        </Text>
      )}
    </View>
  );
}

export function WorkflowStep({
  sessionId,
  canInteract,
  workspace,
  runKey,
  job,
  step,
  renderSessionTranscript,
  renderRunnerTerminal,
  openSession,
  tabId,
  knownSession,
  ...rest
}: WebPluginSlotProps & {
  workspace: string;
  runKey: string;
  job: string;
  step?: string;
  tabId: string;
  /** The step's agent session as seen when the tab opened. */
  knownSession?: string;
}) {
  const t = useT();
  const state = useWorkflows(sessionId);
  const run = state.runs.find((item) => item.workspace === workspace && (item.routeKey ?? item.runKey) === runKey);
  const steps = run?.jobs.find((item) => item.name === job)?.steps;
  const target = step === undefined ? steps?.at(-1) : steps?.find((item) => item.name === step);
  const ref = target?.ref;
  // The owner's run list can be empty on this screen (the host may drop and not yet replay it), so the
  // session known at open keeps an agent step on its conversation instead of the run's terminal.
  const session = target === undefined ? knownSession : ref?.kind === 'session' ? ref.id : undefined;
  const live = session !== undefined && run?.stage === 'running' && target?.status === 'running';
  const canSteer = live && !!run?.runId && canControlRun(run, sessionId, canInteract);
  const props = { ...rest, sessionId, canInteract, renderSessionTranscript, renderRunnerTerminal, openSession };
  const refresh = useStepTarget(props, tabId, session, workflowRunsChannel);
  const footer = session ? (
    <StepDynamicRuns
      stepSessionId={session}
      openSession={openSession}
      holdSessionChannels={props.holdSessionChannels}
      surfaceVisible={props.surfaceVisible}
    />
  ) : null;
  const send = (message: string, expectedRunId: string) =>
    steerStep(workspace, runKey, message, sessionId, session, { expectedRunId });
  if (session && props.renderChildConversation)
    return (
      <>
        {props.renderChildConversation(
          stepSpec(
            props,
            session,
            run,
            () =>
              currentAgentStep(
                workflows.select(workflows.store.state, sessionId).runs,
                { workspace, runKey, job, step },
                session,
              ),
            step ?? job,
            formatCollisionAwareShortIds([session]).get(session)!,
            footer,
            send,
            refresh,
            t,
          ),
        )}
      </>
    );
  if (
    session &&
    props.resolveSessionLiveStatus &&
    (!readable(props.resolveSessionLiveStatus(session)) || !readable(props.ownerLiveStatus))
  )
    return null;
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>
        {job}
        {step === undefined ? '' : ` › ${step}`}
        {target === undefined ? '' : ` · ${workflowStateLabel(t, target.status)}`}
      </Text>
      {session ? (
        <>
          {renderSessionTranscript?.(session)}
          {canSteer ? (
            <NativeStepSteerBar
              key={JSON.stringify([session, run.runId])}
              onSteer={async (message) => {
                const result = await guidance(() => send(message, run.runId!), t);
                return result.status === 'delivered'
                  ? {}
                  : {
                      error:
                        result.status === 'conflict'
                          ? result.error
                          : t(
                              'workflow.ui.deliveryUnconfirmed',
                              'Delivery unconfirmed. Check the step before sending again.',
                            ),
                    };
              }}
            />
          ) : null}
          {footer}
        </>
      ) : (
        <WorkflowTerminal
          key={`${sessionId}:${workspace}:${runKey}:${ref?.id ?? ''}`}
          sessionId={sessionId}
          workspace={workspace}
          runKey={runKey}
          pane={ref?.kind === 'pane' ? ref.id : undefined}
          renderRunnerTerminal={renderRunnerTerminal}
        />
      )}
    </View>
  );
}
const MIN_TERMINAL_COLS = 40;
const MIN_TERMINAL_ROWS = 10;
const APPROX_CHAR_WIDTH = 8;
const APPROX_LINE_HEIGHT = 18;

function WorkflowTerminal({
  sessionId,
  workspace,
  runKey,
  pane,
  renderRunnerTerminal,
}: Pick<WebPluginSlotProps, 'sessionId' | 'renderRunnerTerminal'> & {
  workspace: string;
  runKey: string;
  pane?: string;
}) {
  const t = useT();
  const [capabilities, setCapabilities] = useState<WorkflowTerminalCapabilitiesView>();
  const [token, setToken] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [viewport, setViewport] = useState<{ columns: number; rows: number }>();
  const [busy, setBusy] = useState(false);
  const [lifetime] = useState(() => new AbortController());
  const lastResized = useRef<string | undefined>(undefined);
  useEffect(() => () => lifetime.abort(), [lifetime]);
  useEffect(() => {
    if (token === undefined) return;
    return () => {
      // Best effort on unmount: the panel is gone, so there is nobody to tell. The server-side
      // control lease expires on its own (workflowTerminal leaseMs), which frees the terminal anyway.
      void releaseControl(workspace, runKey, token, sessionId, pane).catch(() => undefined);
    };
  }, [workspace, runKey, token, sessionId, pane]);
  useEffect(() => {
    if (token === undefined || capabilities?.resizable !== true || viewport === undefined) return;
    const key = `${token}:${viewport.columns}x${viewport.rows}`;
    if (lastResized.current === key) return;
    lastResized.current = key;
    void resizeRun(workspace, runKey, token, viewport.columns, viewport.rows, sessionId, pane).catch(
      (cause: unknown) => {
        if (!lifetime.signal.aborted) setNotice(cause instanceof Error ? cause.message : String(cause));
      },
    );
  }, [token, capabilities?.resizable, viewport, workspace, runKey, sessionId, pane, lifetime]);
  const request = useMemo(
    () => ({
      key: `${sessionId}:${workspace}:${runKey}:${pane ?? ''}`,
      read: finiteScreenReader(async (signal) => {
        const frame = await readScreen(workspace, runKey, sessionId, pane, signal);
        if (!signal.aborted && !lifetime.signal.aborted) setCapabilities(frame.capabilities);
        return frame;
      }),
      write: async (text: string) => {
        if (token === undefined) throw new Error('Take control before typing into this run.');
        const result = await sendKeys(workspace, runKey, token, text, sessionId, pane);
        if (result.error) {
          if (!lifetime.signal.aborted) {
            setNotice(result.error);
            setToken(undefined);
          }
          throw new Error(result.error);
        }
      },
    }),
    [sessionId, workspace, runKey, pane, token, lifetime],
  );
  const arm = async () => {
    setBusy(true);
    try {
      const grant = await takeControl(workspace, runKey, undefined, sessionId, pane);
      if (lifetime.signal.aborted) {
        if (grant.held && grant.token) await releaseControl(workspace, runKey, grant.token, sessionId, pane);
        return;
      }
      if (grant.held && grant.token) {
        setToken(grant.token);
        setNotice(undefined);
      } else setNotice(grant.reason ?? 'The keyboard is not available for this run.');
    } catch (cause) {
      if (!lifetime.signal.aborted) setNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!lifetime.signal.aborted) setBusy(false);
    }
  };
  return (
    <View style={styles.transcript}>
      <View style={styles.terminalBar}>
        <Badge>
          {token
            ? t('workflow.extra.lower.keyboardYours', 'keyboard yours')
            : t('workflow.extra.lower.watching', 'watching')}
        </Badge>
        {capabilities?.writable ? (
          <Button
            variant="outline"
            disabled={busy}
            onPress={() => {
              if (token) setToken(undefined);
              else void arm();
            }}
          >
            {token
              ? t('workflow.extra.releaseKeyboard', 'Release keyboard')
              : t('workflow.extra.takeControl', 'Take control')}
          </Button>
        ) : null}
      </View>
      <View
        style={styles.transcript}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          if (width <= 0 || height <= 0) return;
          const columns = Math.max(MIN_TERMINAL_COLS, Math.floor(width / APPROX_CHAR_WIDTH));
          const rows = Math.max(MIN_TERMINAL_ROWS, Math.floor(height / APPROX_LINE_HEIGHT));
          setViewport((current) =>
            current?.columns === columns && current?.rows === rows ? current : { columns, rows },
          );
        }}
      >
        <ScrollView horizontal contentContainerStyle={styles.terminalScroll}>
          <View style={styles.transcript}>{renderRunnerTerminal?.(request)}</View>
        </ScrollView>
      </View>
      {capabilities?.reason ? <Text style={styles.meta}>{capabilities.reason}</Text> : null}
      {notice ? <Text style={styles.meta}>{notice}</Text> : null}
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg, padding: theme.spacing(3) },
  transcript: { flex: 1 },
  body: { padding: theme.spacing(3), gap: theme.spacing(2) },
  title: { color: theme.colors.hi, fontSize: theme.fontSize.base, fontWeight: '600' },
  meta: { color: theme.colors.dim, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.red, fontSize: theme.fontSize.sm },
  field: { gap: theme.spacing(1) },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(3) },
  switchLabel: { flex: 1, gap: theme.spacing(0.5) },
  promptArea: { backgroundColor: theme.colors.bg, borderColor: theme.colors.border, color: theme.colors.hi },
  launchBackRow: { alignItems: 'flex-start' },
  launchFooter: { flexDirection: 'row', gap: theme.spacing(2), paddingTop: theme.spacing(1) },
  launchButton: { flex: 1 },
  terminalBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    marginBottom: theme.spacing(2),
  },
  terminalScroll: { flexGrow: 1 },
}));
