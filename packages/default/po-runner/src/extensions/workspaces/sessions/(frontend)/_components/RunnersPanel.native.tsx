import { useT, t as translate } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  ArrowRightIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  EmptyState,
  fontOf,
  ListRow,
  LiveDuration,
  LoadingState,
  StatusBadge,
  TerminalIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { RunnerRunView } from '../../../../../types/webRunners';
import { formatRunnerUptime, opensTerminal, RUNNER_DOT_TONE, runnerBadge, runnerPicks } from '../_lib/format';
import { runnerRunRequest } from '../_lib/launchLine';
import {
  consumePanelFocusFailed,
  dismissActivityFailures,
  dismissRunnerFailure,
  eligibleUndoIds,
  requestPanelFocusFailed,
  requestRunnerStart,
  requestRunnerStop,
  requestRunnerStopAll,
  restoreDismissedRunners,
  runnerActivityGroups,
  runnerActivitySource,
  undoActivityDismiss,
} from '../_lib/runnersStore.native';
import { RunnerCommandBar } from './RunnerCommandBar.native';
import { useRunners, useRunnerTail } from './runnerHooks.native';
import { runnerLogTab } from './RunnerLogPanel.native';
import { runnerShellTab } from './RunnerShellPanel.native';
import { RunnerStopButton } from './RunnerStopButton.native';

const MAX_ACTIVITY_FAILURES = 5;

/** A runner's own screen: its terminal while interactive and permitted, its log otherwise. */
function runnerTab(run: RunnerRunView, canInteract: boolean) {
  return opensTerminal(run) && canInteract ? runnerShellTab(run) : runnerLogTab(run);
}

export function runnersTab() {
  const t = translate;
  return { id: 'runner-runs', label: t('runner.ui.runnersTab', 'runners'), panel: RunnersPanel };
}

function RunnerRow({
  run,
  props,
  canInteract,
  stopping,
  failed,
  onDismiss,
}: {
  run: RunnerRunView;
  props: WebPluginSlotProps;
  canInteract: boolean;
  stopping: boolean;
  failed: boolean;
  onDismiss?: () => void;
}) {
  const t = useT();
  const running = run.state === 'running';
  const tail = useRunnerTail(props.sessionId, run.id, running);
  const { sessionId } = props;
  // The row opens the runner and Stop/Dismiss sit beside it as sibling controls
  // so VoiceOver focuses each separately.
  return (
    <View style={styles.rowWrap}>
      <Pressable
        testID={`activity-runner-${run.id}`}
        accessibilityRole="button"
        accessibilityLabel={t('runner.ui.openRunner', 'Open {name}', { name: run.name })}
        onPress={() => props.openTransientTab(runnerTab(run, canInteract))}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <View style={styles.line}>
          {running ? <Dot tone="yellow" pulse /> : <Dot tone="red" />}
          <Text numberOfLines={1} style={styles.name}>
            {run.name}
          </Text>
          {running ? (
            stopping ? null : (
              <RunnerUptime startedAt={run.startedAt} />
            )
          ) : (
            <StatusBadge tone="error">{runnerBadge(run, t).label}</StatusBadge>
          )}
        </View>
        <Text numberOfLines={1} style={styles.tail}>
          {tail ?? `$ ${run.command}`}
        </Text>
      </Pressable>
      {sessionId !== null && running && canInteract ? (
        <RunnerStopButton
          testID={`activity-runner-stop-${run.id}`}
          name={run.name}
          stopping={stopping}
          failed={failed}
          onStop={() => requestRunnerStop(props.sendSessionFrame, sessionId, run.id)}
        />
      ) : null}
      {sessionId !== null && !running && canInteract && onDismiss !== undefined ? (
        <Button
          testID={`activity-runner-dismiss-${run.id}`}
          variant="ghost"
          size="icon"
          accessibilityLabel={t('runner.ui.dismissRunnerLabel', 'Dismiss {name}', { name: run.name })}
          onPress={onDismiss}
        >
          <CloseIcon />
        </Button>
      ) : null}
    </View>
  );
}

export function RunnersActivitySection(props: WebPluginSlotProps) {
  const t = useT();
  const canInteract = props.canInteract === true;
  const session = useRunners(props.sessionId);
  const [failuresExpanded, setFailuresExpanded] = useState(false);

  const activitySnapshot = () => {
    const now = Date.now();
    const { running, failed } = runnerActivityGroups(session, now);
    const undo = eligibleUndoIds(session, now);
    return `${running.length}:${failed.length}:${undo.length}`;
  };
  // Subscribe to visible runs AND eligible Undo ids so staggered expiry re-renders without incoming frames.
  useSyncExternalStore(runnerActivitySource.subscribe, activitySnapshot, activitySnapshot);

  const { running, failed } = runnerActivityGroups(session);
  const queued = session.queuedSequences ?? [];
  const undoIds = canInteract ? eligibleUndoIds(session) : [];
  const scriptsPresent = session.scriptsPresent === true || session.scriptsActive === true;

  if (running.length === 0 && queued.length === 0 && failed.length === 0 && undoIds.length === 0) {
    if (scriptsPresent) return null;
    if (props.sessionId === null) {
      return (
        <Text testID="activity-summary-runners" style={styles.meta}>
          {t('runner.ui.openSessionHint', 'Open a session to start a runner.')}
        </Text>
      );
    }
    if (!canInteract) {
      return (
        <Text testID="activity-summary-runners" style={styles.meta}>
          {t('runner.ui.noActiveRunners', 'No active runners')}
        </Text>
      );
    }
    return (
      <Pressable
        accessibilityRole="button"
        testID="activity-runner-launch"
        hitSlop={10}
        onPress={() => props.openTransientTab(runnersTab())}
        style={styles.launch}
      >
        <Text style={styles.launchText}>{t('runner.ui.launchARunnerLabel', 'Launch a runner')}</Text>
        <ArrowRightIcon size={14} color="green" />
      </Pressable>
    );
  }

  const shownFailed = failed.slice(0, MAX_ACTIVITY_FAILURES);
  const overflowCount = Math.max(0, failed.length - shownFailed.length);
  const undoLabel =
    undoIds.length === 1
      ? t('runner.ui.dismissedOneFailed', 'Dismissed 1 failed run')
      : t('runner.ui.dismissedManyFailed', 'Dismissed {count} failed runs', { count: undoIds.length });

  return (
    <View testID="activity-runner-runs">
      {running.map((run) => (
        <RunnerRow
          key={run.id}
          run={run}
          props={props}
          canInteract={canInteract}
          stopping={session.stopRequested.includes(run.id)}
          failed={session.stopFailure?.runId === run.id}
        />
      ))}
      {queued.map(({ id, name }, index) => (
        <View
          key={id}
          testID={`activity-runner-queued-${id}`}
          accessible
          style={[styles.queuedRow, (index > 0 || running.length > 0) && styles.queuedSpacing]}
        >
          <Dot tone="muted" />
          <Text style={styles.queuedName} numberOfLines={1}>
            {name}
          </Text>
          <Text style={styles.queuedStatus}>{t('runner.ui.queued', 'Queued')}</Text>
        </View>
      ))}
      {failed.length > 0 ? (
        <View testID="activity-failed-group" style={running.length || queued.length ? styles.failedDivider : undefined}>
          <Pressable
            testID="activity-failed-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: failuresExpanded }}
            onPress={() => setFailuresExpanded((open) => !open)}
            style={({ pressed }) => [styles.disclosure, pressed && styles.pressed]}
          >
            {failuresExpanded ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
            <Dot tone="red" size="xs" />
            <Text style={styles.name}>{t('runner.ui.failedRunsGroup', 'Failed runs')}</Text>
            <StatusBadge tone="error">{String(failed.length)}</StatusBadge>
          </Pressable>
          {failuresExpanded ? (
            <View testID="activity-failed-list">
              {shownFailed.map((run) => (
                <RunnerRow
                  key={run.id}
                  run={run}
                  props={props}
                  canInteract={canInteract}
                  stopping={false}
                  failed={false}
                  onDismiss={
                    props.sessionId !== null && canInteract
                      ? () => {
                          dismissActivityFailures(props.sessionId!, [run.id]);
                          if (failed.length === 1) setFailuresExpanded(false);
                        }
                      : undefined
                  }
                />
              ))}
              {overflowCount > 0 || (props.sessionId !== null && canInteract) ? (
                <View style={styles.failedFooter}>
                  {overflowCount > 0 ? (
                    <Pressable
                      testID="activity-failed-more"
                      accessibilityRole="button"
                      onPress={() => {
                        if (props.sessionId !== null) requestPanelFocusFailed(props.sessionId);
                        props.openTransientTab(runnersTab());
                      }}
                      style={({ pressed }) => [styles.disclosureAction, pressed && styles.pressed]}
                    >
                      <Text style={styles.failedMoreText}>
                        {t('runner.ui.moreInRunners', '{count} more in Runners', { count: overflowCount })}
                      </Text>
                      <ArrowRightIcon size={14} color="dim" />
                    </Pressable>
                  ) : (
                    <View />
                  )}
                  {props.sessionId !== null && canInteract ? (
                    <Button
                      testID="activity-failed-dismiss-all"
                      variant="ghost"
                      size="sm"
                      onPress={() => {
                        dismissActivityFailures(
                          props.sessionId!,
                          failed.map((entry) => entry.id),
                        );
                        setFailuresExpanded(false);
                      }}
                    >
                      {t('runner.ui.dismissAllFailures', 'Dismiss all {count}', { count: failed.length })}
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
      {undoIds.length > 0 && props.sessionId !== null && canInteract ? (
        <View testID="activity-failed-undo" accessibilityLiveRegion="polite" style={styles.undoRow}>
          <Text numberOfLines={1} style={[styles.meta, styles.shrink]}>
            {undoLabel}
          </Text>
          <Button
            testID="activity-failed-undo-button"
            variant="ghost"
            size="sm"
            onPress={() => undoActivityDismiss(props.sessionId!)}
          >
            {t('runner.ui.undoLabel', 'Undo')}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Every running runner and the one place to start another: type a command
 * and Run hosts it on a terminal (plain output when the host has no rmux or
 * tmux), or leave it empty for a login shell. The started runner opens on
 * its own screen.
 */
export function RunnersPanel(props: WebPluginSlotProps) {
  const t = useT();
  const { openTransientTab } = props;
  const canInteract = props.canInteract === true;
  const session = useRunners(props.sessionId);
  const running = session.runs.filter((run) => run.state === 'running');
  const stoppable = running.filter((run) => !session.stopRequested.includes(run.id));
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [showAllFinished, setShowAllFinished] = useState(false);
  const [failedExpanded, setFailedExpanded] = useState(false);
  // Dismissed finished runs leave this list too; their records and logs stay.
  const listed = session.runs.filter((run) => run.state === 'running' || !session.dismissed?.includes(run.id));
  const {
    picks,
    running: runningPicks,
    failed: failedPicks,
    recentFinished,
    folded,
  } = runnerPicks(listed, undefined, showAllFinished);
  const dismissedCount = session.dismissed?.length ?? 0;
  const scriptsPresent = session.scriptsPresent === true || session.scriptsActive === true;
  const baseline = useRef<ReadonlySet<string> | null>(null);
  /** What the pending launch ran, put back if the start fails. */
  const launched = useRef('');
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Mirrors `baseline` for the bar: Run waits while a launch is on its way. */
  const [pending, setPending] = useState(false);
  const settle = (): void => {
    baseline.current = null;
    clearTimeout(timeout.current);
    setPending(false);
  };
  const [handledFocusNonce, setHandledFocusNonce] = useState<number | undefined>(undefined);
  const focusNonce = session.panelFocusFailedNonce;
  if (focusNonce !== undefined && focusNonce !== handledFocusNonce) {
    setHandledFocusNonce(focusNonce);
    setFailedExpanded(true);
  }
  useEffect(() => {
    if (props.sessionId === null || focusNonce === undefined) return;
    consumePanelFocusFailed(props.sessionId, focusNonce);
  }, [props.sessionId, focusNonce]);
  // ponytail: the first runner to appear after a launch is taken to be it, the
  // same guess the web panel makes.
  useEffect(() => {
    if (baseline.current === null) return;
    const started = session.runs.find((run) => run.state === 'running' && !baseline.current?.has(run.id));
    if (started === undefined) return;
    settle();
    openTransientTab(runnerTab(started, canInteract));
  }, [session.runs, openTransientTab, canInteract]);
  // A start that did not happen hands the command back beside its problem.
  const failureId = session.startFailure?.id;
  useEffect(() => {
    if (failureId === undefined || baseline.current === null) return;
    settle();
    setCommand(launched.current);
  }, [failureId]);
  useEffect(() => () => clearTimeout(timeout.current), []);
  const launch = () => {
    // The ref, not the state: a second Go can land before the re-render, and
    // with the input already cleared it would open a stray login shell.
    if (props.sessionId === null || !canInteract || baseline.current !== null) return;
    baseline.current = new Set(session.runs.map((run) => run.id));
    setPending(true);
    clearTimeout(timeout.current);
    timeout.current = setTimeout(settle, 30_000);
    requestRunnerStart(props.sendSessionFrame, props.sessionId, runnerRunRequest(command, cwd));
    launched.current = command;
    setCommand('');
  };
  const stopAll = (): void => {
    setConfirmStopAll(false);
    const { sessionId } = props;
    if (sessionId === null || !canInteract) return;
    requestRunnerStopAll(
      props.sendSessionFrame,
      sessionId,
      stoppable.map((run) => run.id),
    );
  };
  const panelSlot = props.renderSlot('runner.panel');
  const hasPanelSlot =
    panelSlot !== null &&
    panelSlot !== undefined &&
    panelSlot !== false &&
    (!Array.isArray(panelSlot) || panelSlot.length > 0);
  const renderFinishedRow = (run: RunnerRunView) => {
    const badge = runnerBadge(run, t);
    return (
      // The row and Dismiss are siblings, never nested, so VoiceOver focuses each separately.
      <View key={run.id} style={styles.rowWrap}>
        <View style={styles.row}>
          <ListRow
            leading={<Dot tone={RUNNER_DOT_TONE[badge.tone]} />}
            title={run.name}
            description={
              <Text numberOfLines={1} style={styles.meta}>
                {run.command} ·{' '}
                {formatRunnerUptime(
                  run.startedAt,
                  run.exit === undefined ? Date.parse(run.startedAt) : Date.parse(run.exit.finishedAt),
                  t,
                )}
              </Text>
            }
            trailing={<StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>}
            disclosure
            onPress={() => openTransientTab(runnerTab(run, canInteract))}
          />
        </View>
        {props.sessionId !== null && canInteract ? (
          <Button
            testID={`runners-panel-dismiss-${run.id}`}
            variant="ghost"
            size="icon"
            accessibilityLabel={t('runner.ui.dismissRunnerLabel', 'Dismiss {name}', { name: run.name })}
            onPress={() => props.sessionId !== null && dismissRunnerFailure(props.sessionId, run.id)}
          >
            <CloseIcon />
          </Button>
        ) : null}
      </View>
    );
  };
  return (
    <View style={styles.panel}>
      <View style={styles.header}>
        <Text style={styles.title}>{t('runner.ui.runnersLabel', 'Runners')}</Text>
        {session.loaded === true ? (
          <Text style={styles.meta}>
            {running.length === 0
              ? t('runner.ui.nothingRunningLabel', 'Nothing running')
              : t('runner.ui.runningCount', '{count} running', { count: running.length })}
          </Text>
        ) : null}
        {props.sessionId !== null && canInteract && stoppable.length > 1 ? (
          <Button
            testID="runners-panel-stop-all"
            variant="ghost"
            size="sm"
            accessibilityLabel={t('runner.ui.stopAllShellRunners', 'Stop all {count} shell runners', {
              count: stoppable.length,
            })}
            style={styles.stopAll}
            onPress={() => setConfirmStopAll(true)}
          >
            {t('runner.ui.stopAll', 'Stop all')}
          </Button>
        ) : null}
      </View>
      <Dialog open={confirmStopAll} onOpenChange={setConfirmStopAll}>
        <DialogContent width="sm">
          <DialogHeader>
            <DialogTitle>
              {t('runner.ui.stopAllTitle', 'Stop {count} runners?', { count: stoppable.length })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody testID="runners-panel-stop-all-dialog">
            <DialogDescription>
              {t(
                'runner.ui.stopAllShellDetail',
                'Each shell runner gets a stop request. Background scripts are unaffected, and logs stay available.',
              )}
            </DialogDescription>
            <DialogFooter>
              <Button variant="ghost" size="sm" onPress={() => setConfirmStopAll(false)}>
                {t('runner.ui.cancel', 'Cancel')}
              </Button>
              <Button testID="runners-panel-stop-all-confirm" variant="danger" size="sm" onPress={stopAll}>
                {t('runner.ui.stopAll', 'Stop all')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
      {props.sessionId !== null && canInteract ? (
        <RunnerCommandBar
          command={command}
          onCommandChange={setCommand}
          cwd={cwd}
          onCwdChange={setCwd}
          folders={running.map((run) => run.cwd)}
          {...(session.sessionDirectory === undefined ? {} : { sessionDirectory: session.sessionDirectory })}
          {...(session.startFailure === undefined ? {} : { problem: session.startFailure.message })}
          {...(session.startFailure?.code === undefined ? {} : { problemCode: session.startFailure.code })}
          pending={pending}
          onLaunch={launch}
        />
      ) : null}
      <ScrollView>
        {hasPanelSlot ? <View testID="runners-panel-slot">{panelSlot}</View> : null}
        {picks.length === 0 && props.sessionId !== null && session.loaded !== true ? (
          <LoadingState testID="runners-panel-loading" label={t('runner.ui.loadingRunnersLabel', 'Loading runners')} />
        ) : picks.length === 0 ? (
          <EmptyState
            testID="runners-panel-empty"
            icon={<TerminalIcon size={20} />}
            title={
              scriptsPresent || !canInteract
                ? t('runner.ui.noShellRunnersYet', 'No shell runners yet')
                : t('runner.ui.nothingRunningYetLabel', 'Nothing running yet')
            }
            description={
              props.sessionId === null
                ? t('runner.ui.openSessionHint', 'Open a session to start a runner.')
                : !canInteract
                  ? t('runner.ui.viewOnlyEmptyHint', 'Shell runners for this session appear here when started.')
                  : t(
                      'runner.ui.launchHint',
                      'Type a command above, like pnpm dev, and it opens here as a live terminal.',
                    )
            }
            {...(dismissedCount > 0 && props.sessionId !== null
              ? {
                  action: {
                    label: t('runner.ui.showHiddenRunners', '{count} hidden · Show', { count: dismissedCount }),
                    onAction: () => restoreDismissedRunners(props.sessionId!),
                  },
                }
              : {})}
          />
        ) : (
          <>
            {runningPicks.map((run) => (
              <ListRow
                key={run.id}
                leading={<Dot tone="yellow" pulse />}
                title={run.name}
                description={
                  <View style={styles.line}>
                    <Text numberOfLines={1} style={[styles.meta, styles.shrink]}>
                      {run.command} ·{' '}
                    </Text>
                    <RunnerUptime startedAt={run.startedAt} />
                  </View>
                }
                disclosure
                onPress={() => openTransientTab(runnerTab(run, canInteract))}
              />
            ))}
            {failedPicks.length > 0 ? (
              <View>
                <Pressable
                  testID="runners-panel-failed-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: failedExpanded }}
                  onPress={() => setFailedExpanded((open) => !open)}
                  style={({ pressed }) => [styles.disclosure, pressed && styles.pressed]}
                >
                  {failedExpanded ? (
                    <ChevronDownIcon size={16} color="dim" />
                  ) : (
                    <ChevronRightIcon size={16} color="dim" />
                  )}
                  <Dot tone="red" size="xs" />
                  <Text style={styles.name}>{t('runner.ui.failedGroup', 'Failed')}</Text>
                  <StatusBadge tone="error">{String(failedPicks.length)}</StatusBadge>
                </Pressable>
                {failedExpanded ? failedPicks.map(renderFinishedRow) : null}
              </View>
            ) : null}
            {recentFinished.length > 0 ? (
              <Text testID="runners-panel-finished" accessibilityRole="header" style={styles.section}>
                {t('runner.ui.recentlyFinishedLabel', 'Recently finished')}
              </Text>
            ) : null}
            {recentFinished.map(renderFinishedRow)}
            {folded > 0 ? (
              <Button
                testID="runners-panel-more"
                variant="ghost"
                size="sm"
                accessibilityState={{ expanded: showAllFinished }}
                onPress={() => setShowAllFinished((open) => !open)}
              >
                {showAllFinished
                  ? t('runner.ui.showFewerFinished', 'Show fewer')
                  : t('runner.ui.showMoreFinished', '{count} more finished', { count: folded })}
              </Button>
            ) : null}
            {dismissedCount > 0 && props.sessionId !== null ? (
              <Button
                testID="runners-panel-restore-dismissed"
                variant="ghost"
                size="sm"
                onPress={() => restoreDismissedRunners(props.sessionId!)}
              >
                {t('runner.ui.showHiddenRunners', '{count} hidden · Show', { count: dismissedCount })}
              </Button>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}
function RunnerUptime({ startedAt }: { startedAt: string }) {
  const t = useT();
  return <LiveDuration label={t('runner.ui.running', 'running')} since={Date.parse(startedAt)} style={styles.meta} />;
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  stopAll: { marginLeft: 'auto' },
  rowWrap: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  row: { flex: 1, minWidth: 0, gap: theme.spacing(1), paddingVertical: theme.spacing(2) },
  shrink: { flexShrink: 1 },
  section: {
    marginTop: theme.spacing(3),
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  pressed: { opacity: 0.6 },
  queuedRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  queuedSpacing: { marginTop: theme.spacing(1.5) },
  queuedName: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  queuedStatus: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  name: {
    flex: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  tail: {
    // Under the name: the small dot plus the line's gap.
    paddingLeft: theme.spacing(3.5),
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  launch: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  launchText: {
    color: theme.colors.green,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
  failedDivider: {
    marginTop: theme.spacing(2),
    paddingTop: theme.spacing(1),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
  disclosure: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  failedFooter: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
  },
  disclosureAction: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1),
  },
  failedMoreText: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
  },
  undoRow: {
    minHeight: 44,
    marginTop: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
  },
}));
