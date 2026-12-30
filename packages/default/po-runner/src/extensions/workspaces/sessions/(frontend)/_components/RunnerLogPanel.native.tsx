import { useT, t as translate } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { EmptyState, fontOf, Button, Input, LoadingState, StatusBadge } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, type NativeScrollEvent, type NativeSyntheticEvent, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { RunnerLogErrorKind, RunnerLogResponse } from '../../../../../types/webRunnerLog';
import type { RunnerRunView } from '../../../../../types/webRunners';
import { logViewLines, runnerApiErrorText, runnerBadge, runnerFolderLabel, tailLineNumbers } from '../_lib/format';
import { runnerRunRequest } from '../_lib/launchLine';
import { fetchRunnerLog } from '../_lib/logApi.native';
import { requestRunnerStart, requestRunnerStop } from '../_lib/runnersStore.native';
import { useRunners, useRunnerForeground } from './runnerHooks.native';
import { RunnerStopButton } from './RunnerStopButton.native';

/** The top of both runner screens: name, outcome, an action, and the command in its folder. */
export function RunnerRunHeader({
  run,
  name,
  sessionDirectory,
  action,
}: {
  run: RunnerRunView | undefined;
  name: string;
  sessionDirectory: string | undefined;
  action?: ReactNode;
}) {
  const t = useT();
  const badge = runnerBadge(run, t);
  /** A long command would eat a phone screen, so it starts as one truncated line. */
  const [commandOpen, setCommandOpen] = useState(false);
  return (
    <>
      <View style={styles.header}>
        <Text numberOfLines={1} style={styles.title}>
          {name}
        </Text>
        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
        <View style={styles.grow} />
        {action}
      </View>
      {run ? (
        <Pressable
          testID="runner-log-command-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: commandOpen }}
          accessibilityHint={
            commandOpen
              ? t('runner.ui.collapsesTheCommandLabel', 'Collapses the command')
              : t('runner.ui.showsTheFullCommandLabel', 'Shows the full command')
          }
          style={styles.commandBox}
          onPress={() => setCommandOpen((open) => !open)}
        >
          <Text selectable={commandOpen} numberOfLines={commandOpen ? undefined : 1} style={styles.command}>
            <Text style={styles.prompt}>$ </Text>
            {run.command}
          </Text>
          {commandOpen ? (
            <Text numberOfLines={1} style={styles.folder}>
              {t('runner.ui.inDirectory', 'in {directory}', {
                directory: runnerFolderLabel(run.cwd, sessionDirectory, t),
              })}
            </Text>
          ) : null}
        </Pressable>
      ) : (
        <Text style={styles.meta}>
          {t('runner.ui.noLongerListedItsLogStaysReadableLabel', 'No longer listed; its log stays readable.')}
        </Text>
      )}
    </>
  );
}

export function runnerLogTab(run: RunnerRunView) {
  const t = translate;
  return {
    id: `runner-log-${run.id}`,
    label: t('runner.ui.logTab', 'log · {name}', { name: run.name }),
    panel: (props: WebPluginSlotProps) => <RunnerLogPanel {...props} runId={run.id} />,
  };
}

export function RunnerLogPanel({
  sessionId,
  canInteract: rawCanInteract,
  runId,
  sendSessionFrame,
}: WebPluginSlotProps & { runId: string }) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const session = useRunners(sessionId);
  const foreground = useRunnerForeground();
  const run = session.runs.find((candidate) => candidate.id === runId);
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [context, setContext] = useState(2);
  const [following, setFollowing] = useState(true);
  /** Bumped by "Try again" so the same question is asked once more. */
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${sessionId}:${runId}:${query}:${ignoreCase}:${context}:${following}:${attempt}`;
  const [loaded, setLoaded] = useState<{ key: string; slice?: RunnerLogResponse; error?: LogError }>();
  const slice = loaded?.key === requestKey ? loaded.slice : undefined;
  const error = loaded?.key === requestKey ? loaded.error : undefined;
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed), 200);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => {
    if (sessionId === null || !foreground) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const result = await fetchRunnerLog(
        sessionId,
        runId,
        { lines: 2000, grep: query, ignoreCase, contextLines: context },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setLoaded((previous) => {
        const next =
          'error' in result
            ? {
                key: requestKey,
                error: { message: runnerApiErrorText(result.code, result.error, translate), kind: result.kind },
              }
            : { key: requestKey, slice: result.slice };
        if (previous?.key !== next.key || previous.error?.message !== next.error?.message) return next;
        const before = previous.slice;
        const after = next.slice;
        if (before === after) return previous;
        if (!before || !after) return next;
        const equal =
          before.text === after.text &&
          before.totalLines === after.totalLines &&
          before.lineCount === after.lineCount &&
          before.fileSize === after.fileSize &&
          before.completeBytes === after.completeBytes &&
          before.path === after.path &&
          before.exists === after.exists &&
          before.truncated === after.truncated &&
          before.runId === after.runId &&
          before.running === after.running &&
          before.lineNumbers?.length === after.lineNumbers?.length &&
          (before.lineNumbers?.every((number, index) => number === after.lineNumbers?.[index]) ?? true);
        return equal ? previous : next;
      });
      if (following && query === '' && ('error' in result || result.slice.running))
        timer = setTimeout(() => void read(), 2_000);
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [sessionId, runId, query, ignoreCase, context, following, requestKey, foreground]);
  // Stable so typing in search does not re-render the memoised output.
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const clearSearch = useCallback(() => {
    setTyped('');
    setQuery('');
  }, [setTyped]);
  const stopping = session.stopRequested.includes(runId);
  const live = following && query === '' && slice?.running === true;
  return (
    <View testID="runner-log-panel" style={styles.panel}>
      <RunnerRunHeader
        run={run}
        name={run?.name ?? runId}
        sessionDirectory={session.sessionDirectory}
        action={
          !canInteract || sessionId === null ? null : run?.state === 'running' ? (
            <RunnerStopButton
              testID="runner-log-stop"
              name={run.name}
              stopping={stopping}
              failed={session.stopFailure?.runId === runId}
              onStop={() => requestRunnerStop(sendSessionFrame, sessionId, runId)}
            />
          ) : run !== undefined ? (
            <Button
              testID="runner-log-rerun"
              variant="outline"
              size="sm"
              accessibilityLabel={t('runner.ui.rerunName', 'Rerun {name}', { name: run.name })}
              onPress={() => requestRunnerStart(sendSessionFrame, sessionId, runnerRunRequest(run.command, run.cwd))}
            >
              {t('runner.ui.rerunLabel', 'Rerun')}
            </Button>
          ) : null
        }
      />
      <View style={styles.searchRow}>
        <View style={styles.grow}>
          <Input
            testID="runner-log-search"
            accessibilityLabel={t('runner.ui.searchThisLogLabel', 'Search this log')}
            placeholder={t('runner.ui.searchOutputLabel', 'Search output')}
            value={typed}
            onChangeText={setTyped}
            autoCapitalize="none"
            returnKeyType="search"
          />
        </View>
        <Button
          testID="runner-log-ignore-case"
          variant={ignoreCase ? 'outline' : 'subtle'}
          size="sm"
          accessibilityState={{ selected: !ignoreCase }}
          onPress={() => setIgnoreCase((value) => !value)}
        >
          {t('runner.ui.matchCaseLabel', 'Match case')}
        </Button>
      </View>
      <View style={styles.actions}>
        {query === '' ? null : (
          <Button
            variant={context > 0 ? 'subtle' : 'outline'}
            size="sm"
            onPress={() => setContext((value) => (value === 0 ? 2 : 0))}
          >
            {t('runner.ui.contextLines', '± {count} lines', { count: context })}
          </Button>
        )}
        {query === '' && slice?.running === true ? (
          <Button
            variant={live ? 'subtle' : 'outline'}
            size="sm"
            accessibilityState={{ selected: live }}
            onPress={() => setFollowing((value) => !value)}
          >
            {live ? t('runner.ui.followingLabel', 'Following') : t('runner.ui.followLabel', 'Follow')}
          </Button>
        ) : null}
      </View>
      <RunnerLogOutput
        slice={slice}
        error={error}
        query={query}
        live={live}
        onRetry={retry}
        onClearSearch={clearSearch}
      />
    </View>
  );
}

interface LogError {
  message: string;
  kind: RunnerLogErrorKind;
}

const RunnerLogOutput = memo(function RunnerLogOutput({
  slice,
  error,
  query,
  live,
  onRetry,
  onClearSearch,
}: {
  slice: RunnerLogResponse | undefined;
  error: LogError | undefined;
  query: string;
  live: boolean;
  onRetry: () => void;
  onClearSearch: () => void;
}) {
  const t = useT();
  const list = useRef<FlatList<{ key: string; number: string; text: string }>>(null);
  /** False once the reader scrolls up: a live tail must not drag them back down. */
  const [atBottom, setAtBottom] = useState(true);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    setAtBottom(contentSize.height - contentOffset.y - layoutMeasurement.height <= NEAR_BOTTOM_PT);
  }, []);
  const lines = useMemo(() => logViewLines(slice?.text ?? '', [], 2000).lines, [slice?.text]);
  const rows = useMemo(() => {
    const numbers = query === '' ? tailLineNumbers(slice?.totalLines ?? 0, lines.length) : (slice?.lineNumbers ?? []);
    const gutter = String(numbers.at(-1) ?? 0).length;
    return lines.map((text, index) => ({
      key: String(numbers[index] ?? index),
      number: `${String(numbers[index] ?? '').padStart(gutter)}  `,
      text,
    }));
  }, [lines, query, slice?.totalLines, slice?.lineNumbers]);
  const renderItem = useCallback(
    ({ item }: { item: (typeof rows)[number] }) => (
      <Text selectable style={styles.line}>
        <Text style={styles.number}>{item.number}</Text>
        {item.text}
      </Text>
    ),
    [],
  );
  const keyExtractor = useCallback((item: (typeof rows)[number]) => item.key, []);
  // Open at the newest line and stay there while the reader has not scrolled up.
  useEffect(() => {
    if (live && atBottom && rows.length > 0) list.current?.scrollToEnd({ animated: false });
  }, [live, atBottom, rows]);
  const empty =
    error !== undefined ? (
      <EmptyState
        testID="runner-log-error"
        size="compact"
        surface="plain"
        tone={error.kind === 'error' ? 'error' : 'neutral'}
        title={
          error.kind === 'offline'
            ? t('runner.ui.logOfflineTitle', 'Po is offline')
            : error.kind === 'missing'
              ? t('runner.ui.logMissingTitle', 'This log is gone')
              : t('runner.ui.logErrorTitle', 'Could not read this log')
        }
        description={
          error.kind === 'offline'
            ? t('runner.ui.logOfflineDescription', 'The hub did not answer. Check Po is running, then try again.')
            : error.kind === 'missing'
              ? t('runner.ui.logMissingDescription', 'The runner or its log file no longer exists.')
              : error.message
        }
        {...(error.kind === 'missing'
          ? {}
          : {
              secondaryAction: {
                label: t('runner.ui.tryAgainLabel', 'Try again'),
                onAction: onRetry,
                testId: 'runner-log-retry',
              },
            })}
      />
    ) : slice?.exists === false ? (
      <EmptyState
        size="compact"
        surface="plain"
        title={t('runner.ui.thisRunnerHasNotWrittenALogYetLabel', 'This runner has not written a log yet.')}
      />
    ) : slice ? (
      query === '' ? (
        <EmptyState size="compact" surface="plain" title={t('runner.ui.theLogIsEmptyLabel', 'The log is empty.')} />
      ) : (
        <EmptyState
          testID="runner-log-no-matches"
          size="compact"
          surface="plain"
          title={t('runner.ui.nothingMatchedLabel', 'Nothing matched.')}
          secondaryAction={{
            label: t('runner.ui.clearSearchLabel', 'Clear search'),
            onAction: onClearSearch,
            testId: 'runner-log-clear-search',
          }}
        />
      )
    ) : (
      <LoadingState size="compact" rows={3} label={t('runner.ui.readingLogLabel', 'Reading log')} />
    );
  return (
    <>
      <Text style={styles.meta}>
        {slice === undefined
          ? ''
          : query !== ''
            ? t('runner.ui.matchingLines', '{count} matching of {total} lines', {
                count: slice.lineCount,
                total: slice.totalLines,
              })
            : live
              ? t('runner.ui.tailingLines', 'Tailing last {count} of {total} lines', {
                  count: lines.length,
                  total: slice.totalLines,
                })
              : t('runner.ui.showingLines', 'Showing last {count} of {total} lines', {
                  count: lines.length,
                  total: slice.totalLines,
                })}
        {slice?.truncated === true
          ? t('runner.ui.outputCapped', ' · capped at the read limit, older lines not shown')
          : ''}
      </Text>
      <View style={styles.logFrame}>
        <FlatList
          ref={list}
          style={styles.log}
          contentContainerStyle={styles.logBody}
          onScroll={onScroll}
          scrollEventThrottle={SCROLL_THROTTLE_MS}
          automaticallyAdjustKeyboardInsets
          data={error !== undefined || slice?.exists === false ? [] : rows}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          ListEmptyComponent={empty ?? undefined}
          initialNumToRender={20}
          maxToRenderPerBatch={20}
          windowSize={5}
          accessibilityLabel={t('runner.ui.runnerLogOutputLabel', 'Runner log output')}
        />
        {live && !atBottom ? (
          <View style={styles.jump}>
            <Button
              testID="runner-log-jump"
              variant="subtle"
              size="sm"
              onPress={() => {
                setAtBottom(true);
                list.current?.scrollToEnd({ animated: true });
              }}
            >
              {t('runner.ui.jumpToLatestLabel', 'Jump to latest')}
            </Button>
          </View>
        ) : null}
      </View>
    </>
  );
});

/** How close to the end still counts as "at the bottom" for a live tail. */
const NEAR_BOTTOM_PT = 24;
/** onScroll at roughly one event per frame. */
const SCROLL_THROTTLE_MS = 16;

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { flex: 1, gap: theme.spacing(2), padding: theme.spacing(3), backgroundColor: theme.colors.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: theme.spacing(8) },
  grow: { flex: 1 },
  title: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.semibold,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
  },
  commandBox: {
    gap: theme.spacing(1),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  command: { color: theme.colors.hi, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm },
  prompt: { color: theme.colors.faint },
  folder: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', gap: theme.spacing(2), flexWrap: 'wrap' },
  logFrame: { flex: 1 },
  log: { flex: 1, borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.deep },
  // Bottom clearance so the last line sits above the home indicator, not under it.
  logBody: { padding: theme.spacing(3), paddingBottom: theme.spacing(8) },
  jump: { position: 'absolute', right: theme.spacing(3), bottom: theme.spacing(3) },
  line: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.sm,
  },
  number: { color: theme.colors.faint },
}));
