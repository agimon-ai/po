import { useT } from '@agimon-ai/po-core/web';
import { AlertIcon, Button, MonitorIcon, Spinner, cn } from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

export type HistoryEdgeDirection = 'older' | 'newer';
export type HistoryEdgeView = 'idle' | 'loading' | 'error' | 'offline' | 'start' | 'turnHeadMissing';

/** Which face a paging edge shows, from its structured state. Null when the edge has nothing to say. */
export function historyEdgeView(edge: {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  offline: boolean;
  /** Only the older edge can reach the start of the conversation. */
  reachedStart?: boolean;
  turnHeadMissing?: boolean;
}): HistoryEdgeView | null {
  if (edge.offline) return 'offline';
  if (edge.error !== null) return 'error';
  if (edge.loading) return 'loading';
  if (edge.hasMore) return 'idle';
  if (edge.reachedStart) return edge.turnHeadMissing ? 'turnHeadMissing' : 'start';
  return null;
}

/**
 * One end of a paged transcript window. Idle, loading and failed share one button element,
 * so keyboard focus stays put while a page loads or fails. Offline waits for the connection and retries itself.
 */
export function HistoryEdge({
  direction,
  view,
  onLoad,
  onRetry,
}: {
  direction: HistoryEdgeDirection;
  view: HistoryEdgeView;
  onLoad: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  const older = direction === 'older';
  useEffect(() => {
    if (view !== 'offline' || typeof window === 'undefined') return;
    window.addEventListener('online', onRetry);
    return () => window.removeEventListener('online', onRetry);
  }, [view, onRetry]);

  let body;
  if (view === 'start' || view === 'turnHeadMissing') {
    body = (
      <span data-testid="timeline-history-start" className="text-sm text-po-dim">
        {view === 'start'
          ? t('webDashboard.session.historyStart', 'Start of conversation')
          : t('webDashboard.session.historyStartedEarlier', 'Started earlier')}
      </span>
    );
  } else if (view === 'offline') {
    body = (
      <span data-testid="timeline-history-offline" className="flex items-center gap-2 text-sm text-po-dim">
        <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
        {older
          ? t('webDashboard.session.historyOfflineEarlier', 'Offline. Earlier messages will load when reconnected.')
          : t('webDashboard.session.historyOfflineNewer', 'Offline. Newer messages will load when reconnected.')}
      </span>
    );
  } else {
    const loading = view === 'loading';
    const failed = view === 'error';
    body = (
      <>
        {failed ? (
          <span data-testid="timeline-history-error" className="flex items-center gap-2 text-sm text-po-red">
            <AlertIcon aria-hidden className="size-3.5 shrink-0" />
            {older
              ? t('webDashboard.session.historyErrorEarlier', 'Could not load earlier messages')
              : t('webDashboard.session.historyErrorNewer', 'Could not load newer messages')}
          </span>
        ) : null}
        <Button
          variant="subtle"
          size="sm"
          data-testid={older ? 'timeline-load-earlier' : 'timeline-load-newer'}
          aria-disabled={loading || undefined}
          className={cn('[@media(pointer:coarse)]:min-h-11', loading && 'cursor-default')}
          onClick={() => {
            if (loading) return;
            if (failed) onRetry();
            else onLoad();
          }}
        >
          {loading ? <Spinner /> : null}
          {loading
            ? older
              ? t('webDashboard.session.historyLoadingEarlier', 'Loading earlier messages')
              : t('webDashboard.session.historyLoadingNewer', 'Loading newer messages')
            : failed
              ? t('webDashboard.common.tryAgain', 'Try again')
              : older
                ? t('webDashboard.session.loadEarlier', 'Load earlier')
                : t('webDashboard.session.historyLoadNewer', 'Load newer')}
        </Button>
      </>
    );
  }
  return (
    <div
      data-testid={older ? 'timeline-history-older' : 'timeline-history-newer'}
      data-state={view}
      aria-live="polite"
      className={cn('flex flex-wrap items-center justify-center gap-2', older ? 'pb-3' : 'pt-3')}
    >
      {body}
    </div>
  );
}
