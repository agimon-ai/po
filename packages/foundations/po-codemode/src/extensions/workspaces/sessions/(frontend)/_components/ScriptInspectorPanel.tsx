import { t as translate, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button, Dot, EmptyState, LiveDuration, LoadingState, RefreshIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { BackgroundScriptDetailFull } from '../../../../../types/backgroundScripts';
import { scriptStopUiState } from '../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../_lib/backgroundScriptsStore';
import { scriptDisplayName, scriptOutcomePresentation } from '../_lib/scriptFormat';
import { fetchScriptDetail } from '../_lib/scriptInspectApi';
import { type CachedScriptSnapshot, cachedSnapshotExpiryAt, isCachedSnapshotFresh } from '../_lib/scriptInspectorCache';
import {
  ExecInspectCallsSection,
  ExecInspectNotesSection,
  ExecInspectOutputSection,
  ExecInspectSourceSection,
} from './ExecDetailParts';
import { ScriptStopButton } from './ScriptStopButton';

const TAB_ID_PREFIX = 'codemode-script-';
const POLL_INTERVAL_MS = 2_000;

type TerminalErrorState =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'host-unavailable'; readonly message: string }
  | { readonly kind: 'offline'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

/** Opens a transient tab inspecting one background script by id. */
export function scriptInspectorTab(script: { id: string; label?: string }): TransientTab {
  const scriptId = script.id;
  return {
    id: `${TAB_ID_PREFIX}${scriptId}`,
    label: scriptDisplayName(script.label ?? '', translate),
    panel: (props: WebPluginSlotProps) => <ScriptInspectorPanel {...props} scriptId={scriptId} />,
  };
}

/**
 * Inspects one background code-mode script's calls, console/output, notes, and source.
 * Polls only while visible and active, wipes cached state immediately on auth changes,
 * and enforces finite offline freshness bounds.
 */
export function ScriptInspectorPanel(props: WebPluginSlotProps & { scriptId: string }) {
  const t = useT();
  const {
    sessionId,
    scriptId,
    canInteract: rawCanInteract,
    authGeneration,
    surfaceVisible,
    sendSessionFrame,
    fileTabFor,
    openTransientTab,
  } = props;
  const canInteract = rawCanInteract === true;
  const session = useStore(backgroundScripts.store, (state) => backgroundScripts.select(state, sessionId));
  const liveRow = session.scripts.find((entry) => entry.id === scriptId);

  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  const [cached, setCached] = useState<CachedScriptSnapshot | null>(null);
  const [statusError, setStatusError] = useState<TerminalErrorState | null>(null);
  const [loading, setLoading] = useState(sessionId !== null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const cachedRef = useRef<CachedScriptSnapshot | null>(null);
  cachedRef.current = cached;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Immediate cache wipe when auth identity changes, clears, or the target script/session changes.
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

  // Evict cache immediately if live channel explicitly marks the snapshot non-inspectable.
  useEffect(() => {
    if (liveRow?.inspectable === false) {
      setCached(null);
      setStatusError({ kind: 'not-found' });
      setLoading(false);
    }
  }, [liveRow?.inspectable]);

  const active = surfaceVisible !== false && docVisible;
  const evicted = liveRow?.inspectable === false;
  const freshCached = isCachedSnapshotFresh(cached, authGeneration, nowTick) ? cached : null;
  const detail: BackgroundScriptDetailFull | null = freshCached?.detail ?? null;
  const handledRefreshRef = useRef(0);
  const terminalSettled = detail?.phase === 'terminal' || statusError !== null;

  // Schedule automatic expiry while holding a cached snapshot so offline caches never outlive their ceiling.
  useEffect(() => {
    if (freshCached === null) return;
    const expiresAt = cachedSnapshotExpiryAt(freshCached);
    const delay = expiresAt - Date.now();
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

  // Foreground-only polling: active polls on mount/return and every 2s while live; inactive performs zero requests.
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
      <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
        <EmptyState
          title={t('codemode.ui.openSessionToInspect', 'Open a session to inspect scripts.')}
          description={t(
            'codemode.ui.selectSessionHint',
            'Select an active session to view background script details.',
          )}
        />
      </div>
    );
  }

  if (loading && detail === null && statusError === null) {
    return (
      <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
        <LoadingState
          data-testid="script-inspector-loading"
          label={t('codemode.ui.loadingScriptDetail', 'Loading script details')}
        />
      </div>
    );
  }

  if (detail === null) {
    if (statusError?.kind === 'unauthorized') {
      return (
        <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
          <EmptyState
            data-testid="script-inspector-unauthorized"
            title={t('codemode.ui.accessUnavailableTitle', 'Access unavailable')}
            description={t('codemode.ui.accessUnavailableDesc', 'You no longer have access to inspect this script.')}
          />
        </div>
      );
    }
    if (statusError?.kind === 'not-found') {
      return (
        <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
          <EmptyState
            data-testid="script-inspector-expired"
            title={t('codemode.ui.detailsUnavailableTitle', 'Details are no longer available')}
            description={t(
              'codemode.ui.detailsUnavailableDesc',
              'Finished script details are retained in memory for 10 minutes.',
            )}
          />
        </div>
      );
    }
    if (statusError?.kind === 'host-unavailable') {
      return (
        <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
          <EmptyState
            data-testid="script-inspector-host-unavailable"
            title={t('codemode.ui.hostUnavailableTitle', 'Host unavailable')}
            description={t(
              'codemode.ui.hostUnavailableDesc',
              'The session host could not be reached. Retry once it reconnects.',
            )}
            action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
          />
        </div>
      );
    }
    if (statusError?.kind === 'offline') {
      return (
        <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
          <EmptyState
            data-testid="script-inspector-offline"
            title={t('codemode.ui.offlineTitle', 'Offline')}
            description={t('codemode.ui.offlineDesc', 'Unable to reach the server. Retry when back online.')}
            action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
          />
        </div>
      );
    }
    return (
      <div data-testid="script-inspector-panel" className="flex flex-1 flex-col bg-po-bg p-6">
        <EmptyState
          data-testid="script-inspector-error"
          tone="error"
          title={t('codemode.ui.scriptLoadErrorTitle', 'Could not load script details')}
          description={statusError?.message ?? t('codemode.ui.scriptLoadErrorDesc', 'Try again in a moment.')}
          action={{ label: t('codemode.ui.retryLabel', 'Retry'), onAction: handleRetry }}
        />
      </div>
    );
  }

  const summary = detail.script;
  const title = scriptDisplayName(summary.label, t);
  const isRunning = summary.status === 'running';
  const isLivePhase = detail.phase === 'live';
  const isPolling = isLivePhase && active && statusError === null;
  const outcome = summary.outcome ? scriptOutcomePresentation(summary.outcome, t) : null;
  const stopState = liveRow
    ? scriptStopUiState(session, liveRow)
    : summary.stopping
      ? 'stopping'
      : session.stopRequested.includes(scriptId)
        ? 'stopping'
        : 'idle';

  return (
    <div data-testid="script-inspector-panel" className="@container flex min-h-0 flex-1 flex-col bg-po-bg">
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-po-border-soft px-4 py-2">
        <Dot tone={isLivePhase ? 'yellow' : (outcome?.dotTone ?? 'muted')} pulse={isPolling} />
        <span
          data-testid="script-inspector-title"
          className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi"
        >
          {title}
        </span>
        <Badge
          data-testid="script-inspector-status"
          tone={isLivePhase ? 'yellow' : (outcome?.webBadgeTone ?? 'neutral')}
          size="sm"
        >
          {summary.status === 'reporting'
            ? t('codemode.ui.wrappingUpLabel', 'Wrapping up')
            : isRunning
              ? t('codemode.ui.runningLabel', 'Running')
              : (outcome?.label ?? t('codemode.ui.completedLabel', 'Completed'))}
        </Badge>
        {isLivePhase ? (
          <span
            data-testid="script-inspector-polling"
            data-polling={isPolling ? 'live' : 'paused'}
            className="flex shrink-0 items-center gap-1 text-xs text-po-dim"
          >
            <Dot tone="yellow" size="xs" pulse={isPolling} />
            {isPolling ? t('codemode.ui.liveLabel', 'Live') : t('codemode.ui.pausedLabel', 'Paused')}
          </span>
        ) : null}
        {isRunning ? (
          <LiveDuration
            label={t('codemode.ui.up', 'up')}
            since={Date.parse(summary.startedAt)}
            className="shrink-0 tabular-nums text-xs text-po-dim"
          />
        ) : null}
        {canInteract && isRunning ? (
          <ScriptStopButton
            name={title}
            stopping={stopState === 'stopping'}
            retry={stopState === 'retry'}
            data-testid="script-inspector-stop"
            onStop={() => requestScriptStop(sendSessionFrame, sessionId, scriptId)}
          />
        ) : null}
        <Button
          variant="ghost"
          size="icon"
          data-testid="script-inspector-refresh"
          aria-label={t('codemode.ui.refreshScriptDetail', 'Refresh script details')}
          onClick={handleRetry}
          className="size-7 shrink-0"
        >
          <RefreshIcon className="size-3.5" />
        </Button>
      </div>

      {statusError !== null ? (
        <div
          role="status"
          data-testid="script-inspector-banner"
          data-banner-kind={statusError.kind}
          className="flex shrink-0 items-center justify-between gap-2 border-b border-po-border-soft bg-po-panel px-4 py-2 text-xs text-po-dim"
        >
          <span>
            {statusError.kind === 'host-unavailable'
              ? t('codemode.ui.hostUnavailableBanner', 'Host unavailable · Showing last snapshot')
              : statusError.kind === 'offline'
                ? t('codemode.ui.offlineBanner', 'Offline · Showing last snapshot')
                : 'message' in statusError
                  ? statusError.message
                  : ''}
          </span>
          <Button variant="outline" size="xs" data-testid="script-inspector-banner-retry" onClick={handleRetry}>
            {t('codemode.ui.retryLabel', 'Retry')}
          </Button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <ExecInspectNotesSection
          {...(detail.approvals === undefined ? {} : { approvals: detail.approvals })}
          {...(detail.omittedApprovalsCount === undefined
            ? {}
            : { omittedApprovalsCount: detail.omittedApprovalsCount })}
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
      </div>
    </div>
  );
}
