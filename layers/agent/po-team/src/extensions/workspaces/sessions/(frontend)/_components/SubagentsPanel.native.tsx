import { useLocale, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Button,
  ChevronDownIcon,
  ChevronUpIcon,
  EmptyState,
  fontOf,
  InfoStrip,
  Input,
  ListRow,
  LoadingState,
  SearchIcon,
  SegmentedControl,
  Select,
  SendIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { TaskRunTarget, SubagentCatalogAgent, SubagentRun } from '../../../../../types/webSubagents';
import { readRuns } from '../_lib/catalog.native';
import { launchAgent } from '../_lib/catalog.native';
import { catalog, closeCatalog, loadCatalog, openCatalog } from '../_lib/catalogStore.native';
import { canControl } from '../_lib/control';
import { abbreviateCwd, agentDisplay, formatTokens } from '../_lib/format';
import { RUN_BADGE } from '../_lib/format';
import { agentMeta, filterCatalog, modelChoices } from '../_lib/launchCommand';
import { makeOpenRunAction } from '../_lib/openRun';
import { exactRunControl, formatRunDisplay } from '../_lib/subagentsStore.native';
import { appendRuns } from '../_lib/subagentsStore.native';
import {
  clearAutoOpen,
  dismissRun,
  expectLaunchRun,
  isTerminalRun,
  openRun,
  requestRunStop,
  subagents,
  visibleRuns,
} from '../_lib/subagentsStore.native';
import { useChildRun } from '../_lib/useChildRun';
import { CompactAgents, CompactRunDetails, RunElapsed, type CompactAgentAction } from './CompactAgents.native';
import { TaskRunView } from './TaskRun.native';
import { useRunHistory, useRunDetail } from './useRunHistory';

const NOT_REPORTED = (t: (key: string, fallback: string) => string) => t('team.ui.notReported', 'Not reported');
const END_NOTE = (t: (key: string, fallback: string) => string): Readonly<Record<string, string>> => ({
  done: t('team.ui.thisRunHasFinishedStartANewRunFromAgents', 'This run has finished. Start a new run from Agents.'),
  failed: t('team.ui.thisRunFailedStartANewRunFromAgents', 'This run failed. Start a new run from Agents.'),
  stopped: t('team.ui.thisRunWasStoppedStartANewRunFromAgents', 'This run was stopped. Start a new run from Agents.'),
});

export function useSubagents(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const sub = subagents.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => subagents.select(subagents.store.state, sessionId));
}

export function subagentsTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: 'subagents-fleet',
    label: 'Agents',
    translateLabel: (t) => t('team.activityGroup.label', 'Agents'),
    panel: SubagentsPanel,
  };
}

export function agentThreadTab(
  run: SubagentRun,
  origin?: TaskRunTarget,
): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  const runId = run.runId;
  return {
    // A task launch owns a return stack. Never replace a fleet thread's unsent guidance.
    id: origin?.taskContext ? `subagents-task-run-${runId}` : `subagents-run-${runId}`,
    replaceOnOpen: !!origin?.taskContext,
    presentation: 'childConversation',
    retainComposer: false,
    label: formatRunDisplay(run, origin ? subagents.select(subagents.store.state, origin.sessionId).runs : []).label,
    panel: (props) =>
      origin && props.sessionId !== origin.sessionId ? null : (
        <AgentThreadPanel
          key={`${props.authGeneration}:${props.sessionId}:${runId}`}
          {...props}
          runId={runId}
          initialRun={origin ? run : undefined}
          returnTab={origin?.returnTab}
          taskContext={origin?.taskContext}
        />
      ),
  };
}

export const subagentOpenRunAction = makeOpenRunAction(
  (sessionId) => subagents.select(subagents.store.state, sessionId),
  readRuns,
  agentThreadTab,
);

/** The subagents tab: the focused session's fleet, one card per run. */
export function SubagentsPanel(props: WebPluginSlotProps) {
  const { sessionId, openTransientTab } = props;
  const state = useSubagents(sessionId);
  const runs = visibleRuns(state);
  const { next, openRunId, stopRequested, autoOpenRunId } = state;

  useEffect(() => {
    if (autoOpenRunId === undefined || sessionId === null) return;
    const run = runs.find((candidate) => candidate.runId === autoOpenRunId);
    if (!run) return;
    openTransientTab(agentThreadTab(run));
    clearAutoOpen(sessionId);
  }, [autoOpenRunId, runs, sessionId, openTransientTab]);

  const loadMore = useRunHistory(sessionId, next, appendRuns, readRuns);
  const shownRun = useRunDetail(
    sessionId,
    openRunId === undefined ? undefined : runs.find((run) => run.runId === openRunId),
    readRuns,
  );
  const stopping = (run: SubagentRun): boolean => stopRequested.includes(run.runId);
  const allowed = canControl(props);
  const [stopError, setStopError] = useState<{ runId: string; message: string }>();
  const onAction = (action: CompactAgentAction, run?: SubagentRun): void => {
    if (sessionId === null) return;
    if (action === 'launch' && allowed) {
      openRun(sessionId, undefined);
      openCatalog(sessionId);
    } else if (run) {
      if (action === 'thread') {
        closeCatalog(sessionId);
        openTransientTab(agentThreadTab(run));
      } else if (action === 'details') {
        closeCatalog(sessionId);
        openRun(sessionId, run.runId);
      } else if (action === 'clear') {
        dismissRun(sessionId, run.runId);
      } else if (action === 'stop' && allowed) {
        setStopError(undefined);
        requestRunStop(sessionId, run.runId).catch((cause: unknown) =>
          setStopError({ runId: run.runId, message: cause instanceof Error ? cause.message : String(cause) }),
        );
      }
    }
  };

  return (
    <View testID="subagents-panel" style={styles.screen}>
      <CompactAgents
        allowed={allowed}
        items={runs}
        onEndReached={next === undefined ? undefined : loadMore}
        loading={sessionId !== null && !state.loaded}
        stoppingRunIds={stopRequested}
        stopError={stopError?.message}
        stopErrorRunId={stopError?.runId}
        onAction={onAction}
      />
      {allowed ? <AgentCatalog {...props} /> : null}
      {shownRun && sessionId !== null ? (
        <CompactRunDetails
          key={shownRun.runId}
          allowed={allowed}
          item={shownRun}
          stopping={stopping(shownRun)}
          stopError={stopError?.runId === shownRun.runId ? stopError.message : undefined}
          onClose={() => openRun(sessionId, undefined)}
          onAction={onAction}
        />
      ) : null}
    </View>
  );
}

export function AgentCatalog({ sessionId, skipLoad = false }: WebPluginSlotProps & { skipLoad?: boolean }) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const sub = catalog.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  const state = useSyncExternalStore(subscribe, () => catalog.select(catalog.store.state, sessionId));
  const [filter, setFilter] = useState('');
  const [agent, setAgent] = useState<SubagentCatalogAgent>();
  const [lastOpenId, setLastOpenId] = useState(state.openId);
  const [retryKey, setRetryKey] = useState(0);
  if (lastOpenId !== state.openId) {
    setLastOpenId(state.openId);
    setAgent(undefined);
    setFilter('');
  }
  useEffect(() => {
    if (!skipLoad && sessionId !== null && state.open) return loadCatalog(sessionId);
    return undefined;
  }, [sessionId, state.open, retryKey, skipLoad]);
  if (sessionId === null || !state.open) return null;
  const shown = filterCatalog(state.agents, filter);
  const retry = () => setRetryKey((count) => count + 1);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) {
          closeCatalog(sessionId);
          setAgent(undefined);
        }
      }}
    >
      <SheetContent>
        <SheetHeader>
          {agent ? (
            <Button
              variant="ghost"
              size="sm"
              testID="catalog-back"
              style={styles.touchTarget}
              onPress={() => setAgent(undefined)}
            >
              {t('team.ui.back', 'Back')}
            </Button>
          ) : null}
          <SheetTitle>
            {agent
              ? t('team.ui.launchNamed', 'Launch {name}', { name: agent.name })
              : t('team.ui.launchAnAgent', 'Launch an agent')}
          </SheetTitle>
        </SheetHeader>
        <SheetBody>
          {agent ? (
            <AgentLaunch
              key={`${state.openId}:${agent.name}`}
              sessionId={sessionId}
              agent={agent}
              models={state.models}
              initialTask={state.task}
              onClose={() => {
                closeCatalog(sessionId);
                setAgent(undefined);
              }}
            />
          ) : state.loading && state.agents.length === 0 ? (
            <LoadingState label={t('team.ui.loadingAgents', 'Loading agents…')} testID="catalog-loading" />
          ) : state.warning && state.agents.length === 0 ? (
            <EmptyState
              testID="catalog-error"
              size="compact"
              surface="plain"
              title={t('team.ui.couldNotLoadAgents', 'Could not load agents')}
              description={state.warning}
              action={{ label: t('team.ui.retry', 'Retry'), onAction: retry }}
            />
          ) : state.agents.length === 0 ? (
            <EmptyState
              testID="catalog-empty"
              size="compact"
              surface="plain"
              title={t('team.ui.noAgentsConfigured', 'No agents configured')}
              description={t(
                'team.ui.addAnAgentInWorkspaceOrHostSettings',
                'Add an agent definition in this workspace or host to launch one.',
              )}
            />
          ) : (
            <View style={styles.body}>
              <Input
                accessibilityLabel={t('team.ui.filterAgents', 'Filter agents')}
                placeholder={t('team.ui.findAnAgent', 'Find an agent')}
                value={filter}
                onChangeText={setFilter}
              />
              {state.warning ? (
                <InfoStrip message={state.warning} actionLabel={t('team.ui.retry', 'Retry')} onAction={retry} />
              ) : null}
              {shown.map((item) => (
                <ListRow
                  key={item.name}
                  title={item.name}
                  description={item.description || agentMeta(item, t)}
                  onPress={() => setAgent(item)}
                />
              ))}
              {shown.length === 0 && filter.trim() !== '' ? (
                <EmptyState
                  testID="catalog-no-match"
                  size="compact"
                  surface="plain"
                  icon={<SearchIcon size={16} />}
                  title={t('team.ui.noMatchingAgents', 'No matching agents')}
                  description={t('team.ui.tryAnotherName', 'Try another name.')}
                  secondaryAction={{ label: t('team.ui.clearFilter', 'Clear filter'), onAction: () => setFilter('') }}
                />
              ) : null}
            </View>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export function AgentLaunch({
  sessionId,
  agent,
  models,
  initialTask,
  initialError,
  onClose,
}: {
  sessionId: string;
  agent: SubagentCatalogAgent;
  models: string[];
  initialTask: string;
  initialError?: string;
  onClose: () => void;
}) {
  const t = useT();
  const [task, setTask] = useState(initialTask);
  const [fork, setFork] = useState(agent.defaultContext === 'fork');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(initialError);
  const submitting = useRef(false);
  const trimmedTask = task.trim();
  const choices = modelChoices(agent, models);
  const defaultModelLabel = agent.model
    ? `${t('team.ui.agentDefault', 'Agent default')} · ${agent.model}`
    : t('team.ui.agentDefault', 'Agent default');
  const launch = async () => {
    if (submitting.current || busy || trimmedTask === '') return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const runId = await launchAgent(sessionId, {
        agent: agent.name,
        task: trimmedTask,
        fork,
        ...(model === '' ? {} : { model }),
      });
      expectLaunchRun(sessionId, runId);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return (
    <View style={styles.body}>
      {agent.description ? <Text style={styles.meta}>{agent.description}</Text> : null}
      <Textarea
        testID="launch-agent-task"
        accessibilityLabel={t('team.ui.task', 'Task')}
        value={task}
        onChangeText={(next) => {
          setTask(next);
          if (error !== undefined) setError(undefined);
        }}
        placeholder={t('team.ui.whatShouldThisAgentDo', 'What should this agent do?')}
      />
      <SegmentedControl
        value={fork ? 'fork' : 'fresh'}
        onValueChange={(value) => setFork(value === 'fork')}
        options={[
          { value: 'fresh', label: t('team.ui.fresh', 'Fresh') },
          { value: 'fork', label: t('team.ui.forkThisSession', 'Fork this session') },
        ]}
      />
      <Text style={styles.meta}>{t('team.ui.model', 'Model')}</Text>
      <Select
        title={t('team.ui.model', 'Model')}
        placeholder={defaultModelLabel}
        clearLabel={defaultModelLabel}
        onClear={() => setModel('')}
        value={model || undefined}
        onValueChange={setModel}
        disabled={choices.length === 0}
        options={choices.map((choice) => ({ value: choice, label: choice }))}
      />
      {error ? (
        <View style={styles.errorBanner}>
          <Text accessibilityRole="alert" testID="launch-agent-error" style={styles.error}>
            {error}
          </Text>
        </View>
      ) : null}
      <Button
        variant="primary"
        testID="launch-agent-submit"
        style={styles.touchTarget}
        disabled={busy || trimmedTask === ''}
        onPress={() => void launch()}
      >
        {busy ? t('team.ui.launching', 'Launching…') : t('team.ui.launch', 'Launch')}
      </Button>
    </View>
  );
}

/**
 * The one control a run offers: stop while it is active, clear once it is not.
 * Stop is a request the runtime acknowledges in its own time, so the button
 * reads "Stopping…" until the run's own status says otherwise.
 */
function RunControl({
  sessionId,
  run,
  stopping,
  initialConfirm = false,
  shortId,
}: {
  initialConfirm?: boolean;
  shortId?: string;
  sessionId: string;
  run: SubagentRun;
  stopping: boolean;
}) {
  const t = useT();
  const [error, setError] = useState<string | undefined>();
  const [confirming, confirm] = useState(initialConfirm);
  if (isTerminalRun(run)) {
    return (
      <Button
        variant="outline"
        size="md"
        style={styles.touchTarget}
        testID={`run-clear-${run.runId}`}
        onPress={() => dismissRun(sessionId, run.runId)}
      >
        {t('team.ui.clearLabel', 'Clear')}
      </Button>
    );
  }
  return (
    <>
      {confirming ? (
        <Button variant="outline" onPress={() => confirm(false)}>
          {t('team.ui.cancel', 'Cancel')}
        </Button>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" testID={`run-stop-error-${run.runId}`} style={styles.error}>
          {error}
        </Text>
      ) : null}
      <Button
        variant={stopping ? 'outline' : 'danger-outline'}
        size="md"
        style={styles.touchTarget}
        testID={`run-stop-${run.runId}`}
        disabled={stopping}
        onPress={() => {
          if (!confirming) {
            confirm(true);
            return;
          }
          confirm(false);
          setError(undefined);
          requestRunStop(sessionId, run.runId).catch((cause: unknown) =>
            setError(cause instanceof Error ? cause.message : String(cause)),
          );
        }}
      >
        {stopping
          ? t('team.ui.stopping', 'Stopping…')
          : confirming
            ? t('team.ui.control.confirm', 'Stop {name}?', {
                name: agentDisplay(run).name + ' ' + (shortId ?? formatRunDisplay(run, []).shortId),
              })
            : t('team.ui.stop', 'Stop')}
      </Button>
    </>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.infoRow}>
      <Text style={[styles.dim, styles.infoLabel]}>{label}</Text>
      <View style={styles.infoValue}>{children}</View>
    </View>
  );
}

/** What the run is: the agent, what it was asked, and how it thinks. Only what the runtime recorded. */
function RunInfo({ run }: { run?: SubagentRun }) {
  const t = useT();
  const locale = useLocale();
  const usage = [
    run?.toolCount === undefined ? undefined : t('team.ui.toolCount', '{count} tools', { count: run.toolCount }),
    run?.tokens === undefined
      ? undefined
      : t('team.ui.tokenCount', '{count} tokens', { count: formatTokens(run.tokens, locale) }),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <InfoRow label={t('team.ui.agent', 'Agent')}>
        <Text style={styles.name}>{run?.agent ?? NOT_REPORTED(t)}</Text>
        {run?.agentDescription ? <Text style={styles.bodyDim}>{run.agentDescription}</Text> : null}
        {run?.agentFilePath ? <Text style={styles.monoDim}>{run.agentFilePath}</Text> : null}
      </InfoRow>
      <InfoRow label={t('team.ui.model', 'Model')}>
        <Text style={styles.bodyText}>
          {run?.model ?? NOT_REPORTED(t)}
          {run?.model && run.modelSource === 'configured' ? (
            <Text style={styles.bodyDim}>
              {t('team.ui.configuredNotConfirmedByTheRuntime', '· configured, not confirmed by the runtime')}
            </Text>
          ) : null}
        </Text>
      </InfoRow>
      <InfoRow label={t('team.ui.thinking', 'Thinking')}>
        <Text style={[styles.bodyText, styles.capitalize]}>{run?.thinking ?? NOT_REPORTED(t)}</Text>
      </InfoRow>
      <InfoRow label={t('team.ui.prompt', 'Prompt')}>
        {run?.promptWithheld ? (
          <Text style={styles.bodyDim}>
            {t('team.ui.withheldThisTaskWasMarkedSensitive', 'Withheld: this task was marked sensitive.')}
          </Text>
        ) : (
          <ScrollView style={styles.prompt} nestedScrollEnabled>
            <Text style={styles.bodyText}>{run?.task || NOT_REPORTED(t)}</Text>
          </ScrollView>
        )}
      </InfoRow>
      {run?.taskRef ? (
        <InfoRow label={t('team.ui.task', 'Task')}>
          <Badge tone="violet" size="xs">
            {run.taskRef}
          </Badge>
        </InfoRow>
      ) : null}
      <InfoRow label={t('team.ui.folder', 'Folder')}>
        <Text style={styles.mono}>{run?.cwd ? abbreviateCwd(run.cwd) : NOT_REPORTED(t)}</Text>
      </InfoRow>
      <InfoRow label={t('team.ui.usage', 'Usage')}>
        <Text style={styles.bodyDim}>{usage || NOT_REPORTED(t)}</Text>
      </InfoRow>
    </>
  );
}

/**
 * A run's own conversation on the host's transcript, with its live actions.
 * The run can leave the fleet feed before the reader is done; the thread and
 * what the run last reported stay, and the panel says so.
 */
export function AgentThreadPanel({
  sessionId,
  runId,
  initialRun,
  initialReceipt,
  initialConfirm,
  returnTab,
  taskContext,
  canInteract,
  ownerLiveStatus,
  renderChildConversation,
  updateTransientTabLabel,
  surfaceVisible,
  handoffComposerDraft,
  renderThread,
  openTransientTab,
  initialInfoOpen = false,
  initialSteerError,
}: WebPluginSlotProps & {
  initialRun?: SubagentRun;
  initialReceipt?: { notice: string; held?: string };
  initialConfirm?: boolean;
  returnTab?: TaskRunTarget['returnTab'];
  taskContext?: TaskRunTarget['taskContext'];
  runId: string;
  initialInfoOpen?: boolean;
  initialSteerError?: string;
}) {
  const t = useT();
  const { loaded, runs, stopRequested, uncertain } = useSubagents(sessionId);
  const listed = runs.find((candidate) => candidate.runId === runId);
  const [seen, setSeen] = useState(listed);
  if (listed !== undefined && listed !== seen) setSeen(listed);
  const run = listed ?? seen ?? initialRun;
  const waitingForFeed = sessionId !== null && !loaded && run === undefined;
  const gone = loaded && listed === undefined && (!initialRun || seen !== undefined);
  const [guidance, setGuidance] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>(initialSteerError);
  const [notice, setNotice] = useState<string | undefined>(initialReceipt?.notice);
  const [held, hold] = useState(initialReceipt?.held);
  const [infoOpen, setInfoOpen] = useState(initialInfoOpen);

  const host = { canInteract, ownerLiveStatus, surfaceVisible, updateTransientTabLabel };
  const live = canControl(host) && sessionId !== null && listed !== undefined && !isTerminalRun(listed);
  const stopping = stopRequested.includes(runId);
  const child = useChildRun(
    t,
    host,
    sessionId,
    run,
    run ? formatRunDisplay(run, runs) : undefined,
    (taskContext ? 'subagents-task-run-' : 'subagents-run-') + runId,
    exactRunControl,
    live,
    stopping,
    !!uncertain?.includes(runId),
  );
  const canSteer = live && listed.canSteer !== false;
  const onChangeGuidance = (next: string): void => {
    setGuidance(next);
    if (error !== undefined) setError(undefined);
    if (notice !== undefined) setNotice(undefined);
  };
  const submitGuidance = async (): Promise<void> => {
    const message = guidance.trim();
    if (!canSteer || stopping || !message || sending || held || !child?.steer) return;
    setSending(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await child.steer.send(message);
      if (result.status === 'unconfirmed') hold(message);
      if (result.status === 'rejected') {
        setError(result.error);
        return;
      }
      setGuidance('');
      if ('notice' in result) setNotice(result.notice);
    } catch {
      // The run may already have received this message. Hold it for explicit recovery instead of resending.
      hold(message);
      setGuidance('');
      setNotice(t('team.ui.control.unknown', 'Delivery is unconfirmed. Check the run before sending again.'));
    } finally {
      setSending(false);
    }
  };

  const [threadOpen, setThreadOpen] = useState(false);
  const detail = useRunDetail(
    sessionId,
    ownerLiveStatus?.authorization !== 'denied' &&
      ownerLiveStatus?.authorization !== 'unknown' &&
      taskContext &&
      !threadOpen &&
      !run?.promptWithheld &&
      run?.state !== 'failed'
      ? run
      : undefined,
    readRuns,
  );

  if (waitingForFeed) {
    return (
      <View testID="agent-thread-panel" style={styles.screen}>
        <LoadingState label={t('team.ui.loadingAgentRun', 'Loading agent run')} testID="agent-thread-loading" />
      </View>
    );
  }

  const who = run ? agentDisplay(run) : undefined;
  const badge = run ? RUN_BADGE(t)[run.state] : undefined;
  const metaSummary = [run?.agent ?? t('team.ui.agent', 'Agent'), run?.thinking].filter(Boolean).join(' · ');
  // A run that left the feed mid-flight stops its clock where it was last seen.
  const endNote =
    run && isTerminalRun(run)
      ? END_NOTE(t)[run.state]
      : run?.canSteer === false && !gone
        ? t('team.ui.thisRuntimeDoesNotTakeGuidanceWhileItRuns', 'This runtime does not take guidance while it runs.')
        : t('team.ui.guidanceIsUnavailableForThisRun', 'Guidance is unavailable for this run.');
  const toggleInfo = () => setInfoOpen((current) => !current);

  if (ownerLiveStatus && (ownerLiveStatus.authorization === 'denied' || ownerLiveStatus.authorization === 'unknown'))
    return null;
  if (taskContext && returnTab && run && !threadOpen && !gone)
    return (
      <TaskRunView
        run={detail ?? run}
        task={taskContext}
        onBack={() => openTransientTab(returnTab)}
        onThread={() => setThreadOpen(true)}
        handoffComposerDraft={canControl(host) ? handoffComposerDraft : undefined}
      />
    );
  if (renderChildConversation && child && run) {
    const status = RUN_BADGE(t)[run.state];
    return renderChildConversation({
      ...child,
      status: {
        label: status.label,
        tone: status.tone,
        live: !gone && !isTerminalRun(run),
        startedAt: run.startedAt,
        endedAt: run.endedAt,
      },
      details: <RunInfo run={run} />,
      back: {
        label: returnTab?.translateLabel?.(t) ?? returnTab?.label ?? t('team.activityGroup.label', 'Agents'),
        onPress: () => openTransientTab(returnTab ?? subagentsTab()),
      },
      notice: gone
        ? { tone: 'warning', text: t('team.ui.control.gone', 'This run is no longer listed.') }
        : child.notice,
    });
  }
  return (
    <View testID="agent-thread-panel" style={styles.screen}>
      <View testID="agent-thread-header" style={styles.threadHead}>
        <Button
          variant="ghost"
          size="sm"
          testID="agent-thread-all-agents"
          style={styles.touchTarget}
          onPress={() => openTransientTab(returnTab ?? subagentsTab())}
        >
          {returnTab?.translateLabel?.(t) ?? returnTab?.label ?? t('team.ui.allAgents', 'All agents')}
        </Button>
        {run && who ? <AgentAvatar name={who.name} seed={who.seed} size="sm" /> : null}
        <View style={styles.headIdentity}>
          <Text testID="agent-thread-agent" numberOfLines={1} style={styles.name}>
            {who?.name ?? t('team.ui.agentRun', 'Agent run')}
          </Text>
          {who?.role ? (
            <Text numberOfLines={1} style={styles.dim}>
              {who.role}
            </Text>
          ) : null}
        </View>
        {child ? <Text style={[styles.dim, styles.id]}>{child.identity.shortId}</Text> : null}
        {badge && run ? (
          <StatusBadge
            tone={badge.tone}
            testID="agent-thread-state"
            style={[styles.centered, badge.tone === 'neutral' ? styles.neutralBadge : undefined]}
          >
            {stopping && !isTerminalRun(run) ? t('team.ui.stoppingUpper', 'STOPPING…') : badge.label}
          </StatusBadge>
        ) : null}
        {run ? (
          <RunElapsed
            item={gone ? { ...run, endedAt: run.endedAt ?? run.lastUpdate } : run}
            active={!gone}
            style={styles.dim}
          />
        ) : null}
        {live ? (
          <RunControl
            shortId={child?.identity.shortId}
            initialConfirm={initialConfirm}
            sessionId={sessionId}
            run={listed}
            stopping={stopping}
          />
        ) : null}
      </View>
      {gone ? (
        <View testID="agent-thread-gone" style={styles.gone}>
          <InfoStrip
            message={t(
              'team.ui.thisRunIsNoLongerListedItsThreadStaysReadable',
              'This run is no longer listed. Its thread stays readable.',
            )}
          />
        </View>
      ) : null}
      <View style={styles.transcript}>{renderThread(runId)}</View>
      {infoOpen ? (
        <ScrollView
          accessibilityLabel={t('team.ui.runInfo', 'Run info')}
          testID="run-info"
          style={styles.info}
          contentContainerStyle={styles.infoBody}
        >
          <RunInfo run={run} />
        </ScrollView>
      ) : null}
      {child?.notice ? <Text style={styles.dim}>{child.notice.text}</Text> : null}
      {held ? (
        <View style={styles.receipt}>
          <Text accessibilityLiveRegion="polite" style={styles.name}>
            {notice}
          </Text>
          <Text numberOfLines={3} style={styles.dim}>
            {held}
          </Text>
          <View style={styles.composerFoot}>
            <Button
              variant="outline"
              onPress={() => {
                setGuidance(held);
                hold(undefined);
                setNotice(undefined);
              }}
            >
              {t('team.ui.control.copy', 'Copy to draft')}
            </Button>
            <Button
              variant="outline"
              onPress={() => {
                hold(undefined);
                setNotice(undefined);
              }}
            >
              {t('team.ui.control.dismiss', 'Dismiss')}
            </Button>
          </View>
        </View>
      ) : null}
      {canSteer ? (
        <View testID="agent-steer-composer" style={styles.composerWrap}>
          <View style={styles.composer}>
            <Textarea
              variant="bare"
              testID="agent-steer-input"
              accessibilityLabel={t('team.ui.steeringGuidance', 'Steering guidance')}
              rows={2}
              value={guidance}
              readOnly={sending || !!held}
              disabled={stopping}
              placeholder={
                stopping
                  ? t('team.ui.stoppingGuidancePaused', 'Stopping, guidance paused')
                  : (child?.steer?.placeholder ??
                    t(
                      'team.ui.guideThisAgentItReadsThisAtItsNextStep',
                      'Guide this agent · it reads this at its next step',
                    ))
              }
              style={styles.composerInput}
              onChangeText={onChangeGuidance}
            />
            {error ? (
              <Text accessibilityRole="alert" testID="agent-steer-error" style={[styles.error, styles.composerPad]}>
                {error}
              </Text>
            ) : null}
            <View style={styles.composerFoot}>
              <Text testID="agent-steer-hint" numberOfLines={1} style={[styles.dim, styles.grow]}>
                {held ? undefined : notice}
              </Text>
              <Button
                testID="agent-steer-submit"
                variant="primary"
                size="lg"
                disabled={stopping || sending || !!held || guidance.trim() === ''}
                onPress={() => void submitGuidance()}
              >
                <SendIcon size={16} />
                {sending ? t('team.ui.sending', 'Sending…') : t('team.ui.send', 'Send')}
              </Button>
            </View>
          </View>
        </View>
      ) : (
        <Text testID="agent-thread-end" style={[styles.dim, styles.end]}>
          {endNote}
        </Text>
      )}
      <View style={styles.metaFoot}>
        <Text numberOfLines={1} style={[styles.dim, styles.grow]}>
          {metaSummary}
        </Text>
        <Button
          variant="outline"
          size="md"
          testID="run-details-toggle"
          accessibilityState={{ expanded: infoOpen }}
          onPress={toggleInfo}
          style={styles.touchTarget}
        >
          {t('team.ui.runDetails', 'Run details')}
          {infoOpen ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const gutter = theme.spacing(4);
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  const sm = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm };
  const base = { fontFamily: sans, fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base };
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    transcript: { flex: 1, minHeight: 0 },
    body: { padding: theme.spacing(3), gap: theme.spacing(2) },
    grow: { flex: 1, minWidth: 0 },
    headIdentity: { flexGrow: 1, flexShrink: 1, minWidth: 72 },
    id: { flexShrink: 0 },
    touchTarget: { minHeight: 44 },
    neutralBadge: { backgroundColor: theme.colors.rail },
    errorBanner: {
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.red,
      backgroundColor: theme.colors['tint-red'],
      padding: theme.spacing(3),
    },
    // StatusBadge pins itself to flex-start; in a row that lifts it off the text's centre line.
    centered: { alignSelf: 'center' },
    spacer: { flex: 1 },
    title: { color: theme.colors.hi, fontSize: theme.fontSize.base, fontWeight: '600' },
    meta: { color: theme.colors.dim, fontSize: theme.fontSize.sm },
    dim: { ...sm, color: theme.colors.dim, flexShrink: 1 },
    error: { ...sm, color: theme.colors.red, flexShrink: 1 },
    name: { ...base, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi, flexShrink: 1 },
    bodyText: { ...base, color: theme.colors.text },
    bodyDim: { ...base, color: theme.colors.dim },
    bodyRed: { ...base, color: theme.colors.red },
    violet: { ...base, color: theme.colors.violet },
    mono: { fontFamily: mono, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.text },
    monoDim: {
      fontFamily: mono,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
    },
    capitalize: { textTransform: 'capitalize' },
    // The run's thread.
    receipt: { paddingHorizontal: gutter, paddingVertical: theme.spacing(2), gap: theme.spacing(2) },
    threadHead: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: theme.spacing(2),
      minHeight: 44,
      paddingHorizontal: gutter,
      paddingVertical: theme.spacing(1.5),
      borderBottomWidth: 1,
      borderBottomColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.rail,
    },
    gone: {
      paddingHorizontal: gutter,
      paddingVertical: theme.spacing(2),
      borderBottomWidth: 1,
      borderBottomColor: theme.colors['border-soft'],
    },
    info: {
      marginHorizontal: gutter,
      marginBottom: theme.spacing(2),
      maxHeight: '40%',
      flexGrow: 0,
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    infoBody: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
    infoRow: { flexDirection: 'row', gap: theme.spacing(3) },
    infoLabel: { width: 96, flexShrink: 0 },
    infoValue: { flex: 1, minWidth: 0 },
    prompt: {
      maxHeight: 160,
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.deep,
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
    },
    composerWrap: { paddingHorizontal: gutter, paddingTop: theme.spacing(2), paddingBottom: theme.spacing(2) },
    composer: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    composerInput: {
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(3),
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeightRelaxed.lg,
    },
    composerPad: { paddingHorizontal: theme.spacing(4), paddingTop: theme.spacing(1) },
    composerFoot: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(1),
      paddingBottom: theme.spacing(3),
    },
    end: { paddingHorizontal: gutter, paddingTop: theme.spacing(3), paddingBottom: theme.spacing(2) },
    metaFoot: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: gutter,
      paddingBottom: theme.spacing(4),
    },
  };
});
