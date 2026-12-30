import { t as translate, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  Dot,
  EmptyState,
  fontOf,
  LiveDuration,
  LoadingState,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { BackgroundScriptDetailFull } from '../../../../../types/backgroundScripts';
import { scriptStopUiState } from '../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../_lib/backgroundScriptsStore.native';
import { scriptDisplayName, scriptOutcomePresentation } from '../_lib/scriptFormat';
import { fetchScriptDetail } from '../_lib/scriptInspectApi.native';
import { type CachedScriptSnapshot, cachedSnapshotExpiryAt, isCachedSnapshotFresh } from '../_lib/scriptInspectorCache';
import {
  ExecInspectCallsSection,
  ExecInspectNotesSection,
  ExecInspectOutputSection,
  ExecInspectSourceSection,
} from './ExecDetailParts.native';
import { ScriptStopButton } from './ScriptStopButton.native';

const TAB_ID_PREFIX = 'codemode-script-';
const POLL_INTERVAL_MS = 2_000;

type TerminalErrorState =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'host-unavailable'; readonly message: string }
  | { readonly kind: 'offline'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

/** Opens a native transient tab inspecting one background script by id. */
export function scriptInspectorTab(script: { id: string; label?: string }) {
  const scriptId = script.id;
  return {
    id: `${TAB_ID_PREFIX}${scriptId}`,
    label: scriptDisplayName(script.label ?? '', translate),
    panel: (props: WebPluginSlotProps) => <ScriptInspectorPanel {...props} scriptId={scriptId} />,
  };
}

/**
 * Native script inspector tab. Polls strictly while `surfaceVisible === true` and `AppState === 'active'`,
 * updates `props.setTabHeader` with a static status-only subtitle and gated trailing Stop action,
 * wipes cache immediately on auth changes, and respects finite offline freshness bounds.
 */
export function ScriptInspectorPanel(props: WebPluginSlotProps & { scriptId: string }) {
  const t = useT();
  const {
    sessionId,
    scriptId,
    canInteract: rawCanInteract,
    authGeneration,
    surfaceVisible,
    setTabHeader,
    sendSessionFrame,
    fileTabFor,
    openTransientTab,
  } = props;
  const canInteract = rawCanInteract === true;
  const subscribe = useCallback((listener: () => void) => {
    const subscription = backgroundScripts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const session = useSyncExternalStore(subscribe, () =>
    backgroundScripts.select(backgroundScripts.store.state, sessionId),
  );
  const liveRow = session.scripts.find((entry) => entry.id === scriptId);

  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [cached, setCached] = useState<CachedScriptSnapshot | null>(null);
  const [statusError, setStatusError] = useState<TerminalErrorState | null>(null);
  const [loading, setLoading] = useState(sessionId !== null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const cachedRef = useRef<CachedScriptSnapshot | null>(null);
  cachedRef.current = cached;

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setAppActive(state === 'active'));
    return () => sub.remove();
  }, []);

  // Immediate cache wipe on auth identity changes, cleared auth, or script/session change.
  useEffect(() => {
    setCached((previous) => {
      if (previous === null) return null;
      if (
        authGeneration === undefined ||
        previous.authGeneration !== authGeneration ||
        previous.detail.script.id !== scriptId
      ) {
        return null;
      }
      return previous;
    });
  }, [authGeneration, sessionId, scriptId]);

  useEffect(() => {
    if (liveRow?.inspectable === false) {
      setCached(null);
      setStatusError({ kind: 'not-found' });
      setLoading(false);
    }
  }, [liveRow?.inspectable]);

  const active = surfaceVisible === true && appActive;
  const evicted = liveRow?.inspectable === false;
  const freshCached = isCachedSnapshotFresh(cached, authGeneration, nowTick) ? cached : null;
  const detail: BackgroundScriptDetailFull | null = freshCached?.detail ?? null;
  const handledRefreshRef = useRef(0);
  const terminalSettled = detail?.phase === 'terminal' || statusError !== null;

  // Expire cached offline snapshots automatically at their deadline.
  useEffect(() => {
    if (freshCached === null) return;
    const delay = cachedSnapshotExpiryAt(freshCached) - Date.now();
    if (delay <= 0) {
      setCached(null);
      return;
    }
    const timer = setTimeout(
      () => {
        setNowTick(Date.now());
        setCached((previous) => (isCachedSnapshotFresh(previous, authGeneration, Date.now()) ? previous : null));
      },
      Math.min(delay + 10, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [freshCached, authGeneration]);

  useEffect(() => {
    if (sessionId === null || evicted) {
      setLoading(false);
      return;
    }
    if (!active) return;
    const isManualRefresh = refreshNonce !== handledRefreshRef.current;
    if (terminalSettled && !isManualRefresh) return;
    handledRefreshRef.current = refreshNonce;

    const controller = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const runFetch = async () => {
      const currentCached = cachedRef.current;
      const sinceRev =
        currentCached !== null &&
        currentCached.detail.script.id === scriptId &&
        authGeneration !== undefined &&
        currentCached.authGeneration === authGeneration
          ? currentCached.detail.rev
          : undefined;
      if (currentCached === null) setLoading(true);
      const result = await fetchScriptDetail(sessionId, scriptId, sinceRev, controller.signal);
      if (controller.signal.aborted) return;
      setLoading(false);

      if (result.kind === 'ok') {
        setStatusError(null);
        const now = Date.now();
        setNowTick(now);
        if (authGeneration !== undefined) {
          setCached({ detail: result.detail, fetchedAt: now, authGeneration });
        } else {
          setCached(null);
        }
        if (result.detail.phase === 'live' && active) {
          pollTimer = setTimeout(() => void runFetch(), POLL_INTERVAL_MS);
        }
        return;
      }

      if (result.kind === 'unchanged') {
        setStatusError(null);
        const now = Date.now();
        setNowTick(now);
        setCached((previous) => {
          if (previous === null || authGeneration === undefined || previous.authGeneration !== authGeneration) {
            return null;
          }
          return {
            detail: { ...previous.detail, rev: result.rev, script: result.script },
            fetchedAt: now,
            authGeneration,
          };
        });
        if (result.script.status !== 'terminal' && active) {
          pollTimer = setTimeout(() => void runFetch(), POLL_INTERVAL_MS);
        }
        return;
      }

      if (result.kind === 'unauthorized') {
        setCached(null);
        setStatusError({ kind: 'unauthorized' });
        return;
      }

      if (result.kind === 'not-found') {
        setCached(null);
        setStatusError({ kind: 'not-found' });
        return;
      }

      if (result.kind === 'offline' && result.aborted) return;

      const now = Date.now();
      setNowTick(now);
      setCached((previous) => (isCachedSnapshotFresh(previous, authGeneration, now) ? previous : null));
      if (result.kind === 'host-unavailable') {
        setStatusError({ kind: 'host-unavailable', message: result.message });
      } else if (result.kind === 'offline') {
        setStatusError({ kind: 'offline', message: result.message });
      } else {
        setStatusError({ kind: 'error', message: result.message });
      }
    };

    void runFetch();
    return () => {
      controller.abort();
      clearTimeout(pollTimer);
    };
  }, [sessionId, scriptId, authGeneration, active, evicted, terminalSettled, refreshNonce]);

  const summary = detail?.script;
  const title = scriptDisplayName(summary?.label ?? liveRow?.label ?? '', t);
  const isRunning = summary?.status === 'running';
  const isLivePhase = detail?.phase === 'live';
  const isPolling = isLivePhase && active && statusError === null;
  const outcome = summary?.outcome ? scriptOutcomePresentation(summary.outcome, t) : null;
  const stopState = liveRow
    ? scriptStopUiState(session, liveRow)
    : summary?.stopping
      ? 'stopping'
      : session.stopRequested.includes(scriptId)
        ? 'stopping'
        : 'idle';

  // Static status-only subtitle (never a ticking clock) and gated trailing Stop action.
  const staticSubtitle =
    statusError?.kind === 'unauthorized'
      ? t('codemode.ui.accessUnavailableTitle', 'Access unavailable')
      : statusError?.kind === 'not-found'
        ? t('codemode.ui.expiredLabel', 'Expired')
        : statusError?.kind === 'host-unavailable'
          ? t('codemode.ui.hostUnavailableTitle', 'Host unavailable')
          : statusError?.kind === 'offline'
            ? t('codemode.ui.offlineTitle', 'Offline')
            : summary === undefined
              ? t('codemode.ui.loadingLabel', 'Loading')
              : summary.status === 'reporting'
                ? t('codemode.ui.wrappingUpLabel', 'Wrapping up')
                : isRunning
                  ? t('codemode.ui.runningLabel', 'Running')
                  : (outcome?.label ?? t('codemode.ui.completedLabel', 'Completed'));

  useEffect(() => {
    if (!setTabHeader) return;
    const action =
      canInteract && sessionId !== null && isRunning ? (
        <ScriptStopButton
          name={title}
          stopping={stopState === 'stopping'}
          retry={stopState === 'retry'}
          testID="script-inspector-stop"
          onStop={() => requestScriptStop(sendSessionFrame, sessionId, scriptId)}
        />
      ) : undefined;
    setTabHeader({
      subtitle: staticSubtitle,
      ...(action === undefined ? {} : { action }),
    });
  }, [setTabHeader, staticSubtitle, canInteract, sessionId, isRunning, title, stopState, sendSessionFrame, scriptId]);

  useEffect(() => {
    if (!setTabHeader) return;
    return () => setTabHeader({});
  }, [setTabHeader]);

  const handleRetry = useCallback(() => {
    setStatusError(null);
    setRefreshNonce((n) => n + 1);
  }, []);

  const handleOpenLog = useCallback(
    (path: string) => {
      const tab = fileTabFor(path);
      if (tab !== undefined) openTransientTab(tab);
    },
    [fileTabFor, openTransientTab],
  );

  if (sessionId === null) {
    return (
      <View testID="script-inspector-panel" style={styles.screen}>
        <EmptyState
          title={t('codemode.ui.openSessionToInspect', 'Open a session to inspect scripts.')}
          description={t(
            'codemode.ui.selectSessionHint',
            'Select an active session to view background script details.',
          )}
        />
      </View>
    );
  }

  if (loading && detail === null && statusError === null) {
    return (
      <View testID="script-inspector-panel" style={styles.screen}>
        <LoadingState
          testID="script-inspector-loading"
          label={t('codemode.ui.loadingScriptDetail', 'Loading script details')}
        />
      </View>
    );
  }

  if (detail === null) {
    if (statusError?.kind === 'unauthorized') {
      return (
        <View testID="script-inspector-panel" style={styles.screen}>
          <EmptyState
            testID="script-inspector-unauthorized"
            title={t('codemode.ui.accessUnavailableTitle', 'Access unavailable')}
            description={t('codemode.ui.accessUnavailableDesc', 'You no longer have access to inspect this script.')}
          />
        </View>
      );
    }
    if (statusError?.kind === 'not-found') {
      return (
        <View testID="script-inspector-panel" style={styles.screen}>
          <EmptyState
            testID="script-inspector-expired"
            title={t('codemode.ui.detailsUnavailableTitle', 'Details are no longer available')}
            description={t(
              'codemode.ui.detailsUnavailableDesc',
              'Finished script details are retained in memory for 10 minutes.',
            )}
          />
        </View>
      );
    }
    if (statusError?.kind === 'host-unavailable') {
      return (
        <View testID="script-inspector-panel" style={styles.screen}>
          <EmptyState
            testID="script-inspector-host-unavailable"
            title={t('codemode.ui.hostUnavailableTitle', 'Host unavailable')}
            description={t(
              'codemode.ui.hostUnavailableDesc',
              'The session host could not be reached. Retry once it reconnects.',
            )}
            action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
          />
        </View>
      );
    }
    if (statusError?.kind === 'offline') {
      return (
        <View testID="script-inspector-panel" style={styles.screen}>
          <EmptyState
            testID="script-inspector-offline"
            title={t('codemode.ui.offlineTitle', 'Offline')}
            description={t('codemode.ui.offlineDesc', 'Unable to reach the server. Retry when back online.')}
            action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
          />
        </View>
      );
    }
    return (
      <View testID="script-inspector-panel" style={styles.screen}>
        <EmptyState
          testID="script-inspector-error"
          title={t('codemode.ui.scriptLoadErrorTitle', 'Could not load script details')}
          description={statusError?.message ?? t('codemode.ui.scriptLoadErrorDesc', 'Try again in a moment.')}
          action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
        />
      </View>
    );
  }

  return (
    <ScrollView testID="script-inspector-panel" style={styles.screen} contentContainerStyle={styles.body}>
      {setTabHeader ? null : (
        <View style={styles.fallbackHeader}>
          <View style={styles.flex}>
            <Text numberOfLines={1} style={styles.title}>
              {title}
            </Text>
            <Text style={styles.sub}>{staticSubtitle}</Text>
          </View>
          {canInteract && isRunning ? (
            <ScriptStopButton
              name={title}
              stopping={stopState === 'stopping'}
              retry={stopState === 'retry'}
              testID="script-inspector-stop"
              onStop={() => requestScriptStop(sendSessionFrame, sessionId, scriptId)}
            />
          ) : null}
        </View>
      )}
      <View style={styles.metaRow}>
        <Dot tone={isLivePhase ? 'yellow' : (outcome?.dotTone ?? 'muted')} pulse={isPolling} />
        <StatusBadge tone={isLivePhase ? 'running' : (outcome?.nativeBadgeTone ?? 'neutral')}>
          {isLivePhase
            ? isPolling
              ? t('codemode.ui.liveLabel', 'Live')
              : t('codemode.ui.pausedLabel', 'Paused')
            : (outcome?.label ?? t('codemode.ui.completedLabel', 'Completed'))}
        </StatusBadge>
        {isRunning && summary ? (
          <LiveDuration label={t('codemode.ui.up', 'up')} since={Date.parse(summary.startedAt)} style={styles.sub} />
        ) : null}
      </View>

      {statusError !== null ? (
        <View testID="script-inspector-banner" style={styles.banner}>
          <Text numberOfLines={2} style={[styles.sub, styles.flex]}>
            {statusError.kind === 'host-unavailable'
              ? t('codemode.ui.hostUnavailableBanner', 'Host unavailable · Showing last snapshot')
              : statusError.kind === 'offline'
                ? t('codemode.ui.offlineBanner', 'Offline · Showing last snapshot')
                : 'message' in statusError
                  ? statusError.message
                  : ''}
          </Text>
          <Button variant="outline" size="sm" testID="script-inspector-banner-retry" onPress={handleRetry}>
            {t('codemode.ui.retryLabel', 'Retry')}
          </Button>
        </View>
      ) : null}

      <ExecInspectNotesSection
        {...(detail.approvals === undefined ? {} : { approvals: detail.approvals })}
        {...(detail.omittedApprovalsCount === undefined ? {} : { omittedApprovalsCount: detail.omittedApprovalsCount })}
        {...(detail.rejections === undefined ? {} : { rejections: detail.rejections })}
        {...(detail.omittedRejectionsCount === undefined
          ? {}
          : { omittedRejectionsCount: detail.omittedRejectionsCount })}
        {...(detail.failure === undefined ? {} : { failure: detail.failure })}
      />
      <ExecInspectCallsSection
        calls={detail.calls}
        totalCalls={detail.totalCalls}
        omittedCallsCount={detail.omittedCallsCount}
        callsTruncated={detail.callsTruncated}
      />
      <ExecInspectOutputSection
        phase={detail.phase}
        {...(detail.consoleTail === undefined ? {} : { consoleTail: detail.consoleTail })}
        {...(detail.outputText === undefined ? {} : { outputText: detail.outputText })}
        outputTruncated={detail.outputTruncated}
        imageCount={detail.imageCount}
        {...(detail.logPath === undefined ? {} : { logPath: detail.logPath })}
        onOpenLog={handleOpenLog}
      />
      <ExecInspectSourceSection code={detail.code} codeTruncated={detail.codeTruncated} />
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  body: { padding: theme.spacing(4), gap: theme.spacing(4) },
  fallbackHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingBottom: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  banner: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
  },
  flex: { flex: 1, minWidth: 0 },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  sub: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
}));
