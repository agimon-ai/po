import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Step 0 visual design targets for ScriptInspectorPanel (D1 gate).
 * Deterministic mockups composed from shared primitives and semantic tokens only.
 */
import { Badge, Button, ChevronRightIcon, Dot, EmptyState, RefreshIcon } from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect } from 'react';

type InspectorMode =
  | 'live'
  | 'paused'
  | 'completed'
  | 'approval-pending'
  | 'failed'
  | 'truncated'
  | 'offline-cached'
  | 'host-502'
  | 'offline-expired'
  | 'expired'
  | 'access-denied'
  | 'view-only';

const STATUS_BADGE: Record<
  InspectorMode,
  { tone: 'yellow' | 'green' | 'red' | 'neutral'; label: string; pulse?: boolean }
> = {
  live: { tone: 'yellow', label: 'Running', pulse: true },
  paused: { tone: 'yellow', label: 'Running', pulse: false },
  completed: { tone: 'green', label: 'Completed' },
  'approval-pending': { tone: 'yellow', label: 'Sent for approval' },
  failed: { tone: 'red', label: 'Failed' },
  truncated: { tone: 'green', label: 'Completed' },
  'offline-cached': { tone: 'yellow', label: 'Running' },
  'host-502': { tone: 'yellow', label: 'Running' },
  'offline-expired': { tone: 'neutral', label: 'Disconnected' },
  expired: { tone: 'neutral', label: 'Expired' },
  'access-denied': { tone: 'red', label: 'Access unavailable' },
  'view-only': { tone: 'yellow', label: 'Running', pulse: true },
};

function InspectorView({ mode, narrow = false }: { mode: InspectorMode; narrow?: boolean }) {
  const badge = STATUS_BADGE[mode];
  const canStop = mode === 'live' || mode === 'paused';
  const showEmpty = mode === 'offline-expired' || mode === 'expired' || mode === 'access-denied';
  const banner =
    mode === 'offline-cached'
      ? 'Offline · Showing last snapshot'
      : mode === 'host-502'
        ? 'Host unavailable (502) · Showing last snapshot'
        : mode === 'approval-pending'
          ? 'Sent for approval: browser.fill awaits approval before continuing.'
          : mode === 'failed'
            ? 'Failed: TimeoutError waiting for #welcome selector.'
            : undefined;

  return (
    <div
      className={`flex ${narrow ? 'w-[375px]' : 'w-[760px]'} flex-col overflow-hidden rounded-lg border border-po-border bg-po-bg`}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-po-border-soft px-4 py-2.5">
        <Dot tone={badge.tone} pulse={badge.pulse === true} />
        <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">Crawl the docs site</span>
        <Badge tone={badge.tone} size="xs">
          {badge.label}
        </Badge>
        {mode === 'live' || mode === 'view-only' ? (
          <span className="flex items-center gap-1 text-xs text-po-dim">
            <Dot tone="yellow" size="xs" pulse />
            Live
          </span>
        ) : mode === 'paused' ? (
          <span className="text-xs text-po-dim">Paused</span>
        ) : null}
        <span className="text-xs text-po-dim">4m 12s</span>
        {canStop ? (
          <Button variant="outline" size="xs">
            Stop
          </Button>
        ) : null}
        <Button variant="ghost" size="xs" aria-label="Refresh">
          <RefreshIcon className="size-3.5" />
        </Button>
      </div>
      {banner ? (
        <div
          className={`flex items-center justify-between gap-2 border-b border-po-border-soft px-4 py-2 text-xs ${
            mode === 'failed' ? 'bg-po-red/10 text-po-red' : 'bg-po-panel text-po-text'
          }`}
        >
          <span>{banner}</span>
          {mode === 'offline-cached' || mode === 'host-502' ? (
            <Button variant="outline" size="xs">
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      {showEmpty ? (
        <div className="p-8">
          <EmptyState
            tone={mode === 'access-denied' ? 'error' : 'neutral'}
            title={
              mode === 'offline-expired'
                ? 'Connection lost before completion'
                : mode === 'access-denied'
                  ? 'Access unavailable'
                  : 'Details are no longer available'
            }
            description={
              mode === 'offline-expired'
                ? 'Cached snapshot expired after 10 minutes offline. Retry when reconnected.'
                : mode === 'access-denied'
                  ? 'You no longer have permission to inspect this session.'
                  : 'Finished script details are retained in memory for 10 minutes.'
            }
            action={mode === 'offline-expired' ? { label: 'Retry', onAction: () => undefined } : undefined}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-4 p-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
                {mode === 'truncated' ? 'Calls (50 of 64 calls)' : 'Calls (2)'}
              </span>
              {mode === 'truncated' ? (
                <Badge tone="neutral" size="xs">
                  14 earlier calls omitted
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-col divide-y divide-po-border-soft rounded-md border border-po-border-soft bg-po-panel/50">
              <div className="flex items-center gap-2 px-3 py-2 text-sm">
                <Dot tone="green" size="xs" />
                <span className="font-mono text-xs text-po-hi">logsink.search</span>
                <span className="min-w-0 flex-1 truncate text-xs text-po-dim">{'{"query":"timeout"}'}</span>
                <span className="text-xs text-po-dim">142ms</span>
              </div>
              <div className="flex items-center gap-2 px-3 py-2 text-sm">
                <Dot tone={mode === 'failed' ? 'red' : 'green'} size="xs" />
                <span className="font-mono text-xs text-po-hi">browser.navigate</span>
                <span className="min-w-0 flex-1 truncate text-xs text-po-dim">{'{"url":"https://docs.po.dev"}'}</span>
                <span className="text-xs text-po-dim">820ms</span>
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
              {mode === 'completed' || mode === 'truncated' ? 'Output' : 'Console'}
            </span>
            <pre className="overflow-x-auto rounded-md border border-po-border-soft bg-po-deep p-3 font-mono text-xs leading-relaxed text-po-text">
              {mode === 'completed' || mode === 'truncated'
                ? '{"pagesVisited": 12, "brokenLinks": 0}'
                : '[13:18:02] Visiting https://docs.po.dev\n[13:18:03] Found 12 links, checking status codes...'}
            </pre>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-po-border-soft bg-po-panel/40 px-3 py-2 text-xs text-po-dim">
            <ChevronRightIcon className="size-3.5" />
            <span>Source code (collapsed)</span>
          </div>
        </div>
      )}
    </div>
  );
}

function Frame({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium tracking-wide text-po-dim uppercase">{caption}</span>
      {children}
    </div>
  );
}

const meta = {
  title: 'Codemode/ScriptInspectorPanel Target',
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Live polling inspector">
        <InspectorView mode="live" />
      </Frame>
    </div>
  ),
};

function ThemeWrap({ mode, children }: { mode?: 'dark' | 'light'; children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const theme = builtinTheme(mode === 'dark' ? 'po-nord-dark' : 'po-one-light');
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute('data-theme');
    if (theme !== undefined) applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousName);
    };
  }, [mode]);
  return children;
}

export const Live = {
  render: () => (
    <ThemeWrap mode="light">
      <div className="bg-po-bg p-6">
        <InspectorView mode="live" />
      </div>
    </ThemeWrap>
  ),
};
export const LiveDark = {
  name: 'Live Dark',
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="live" />
      </div>
    </ThemeWrap>
  ),
};
export const Paused = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="paused" />
      </div>
    </ThemeWrap>
  ),
};
export const Completed = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="completed" />
      </div>
    </ThemeWrap>
  ),
};
export const ApprovalPending = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="approval-pending" />
      </div>
    </ThemeWrap>
  ),
};
export const Failed = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="failed" />
      </div>
    </ThemeWrap>
  ),
};
export const TruncatedCalls = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="truncated" />
      </div>
    </ThemeWrap>
  ),
};
export const OfflineCached = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="offline-cached" />
      </div>
    </ThemeWrap>
  ),
};
export const HostUnavailable502 = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="host-502" />
      </div>
    </ThemeWrap>
  ),
};
export const OfflineLiveExpired = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="offline-expired" />
      </div>
    </ThemeWrap>
  ),
};
export const Expired = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="expired" />
      </div>
    </ThemeWrap>
  ),
};
export const AccessUnavailable = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="access-denied" />
      </div>
    </ThemeWrap>
  ),
};
export const ViewOnly = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="view-only" />
      </div>
    </ThemeWrap>
  ),
};
export const Narrow = {
  render: () => (
    <ThemeWrap mode="dark">
      <div className="bg-po-bg p-6">
        <InspectorView mode="live" narrow />
      </div>
    </ThemeWrap>
  ),
};
