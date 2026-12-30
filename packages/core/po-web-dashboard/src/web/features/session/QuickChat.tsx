import { useT } from '@agimon-ai/po-core/web';
import {
  EmptyState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { railSessionStatus } from '../../lib/sessionRailModel';
import { type SessionMeta, sessionsStore, useRailEntries } from '../../stores/sessionsStore';
import { Composer } from './Composer';
import { Timeline } from './Timeline';

/** How long a settled session stays in the quick chat list after it last moved. */
export const QUICK_CHAT_RECENT_MS = 15 * 60_000;
const CLOCK_MS = 30_000;

/**
 * The rail's sessions worth a quick look: working, waiting on the person, running background work,
 * or moved in the last 15 minutes. Newest first; `keep` stays listed so a selection never vanishes.
 */
export function quickChatSessions(
  byId: Readonly<Record<string, SessionMeta>>,
  order: readonly string[],
  now: number,
  keep: string | null = null,
): string[] {
  const movedAt = (id: string): number => Date.parse(byId[id]?.summary.updatedAt ?? '') || 0;
  return order
    .filter((id) => {
      const summary = byId[id]?.summary;
      if (summary === undefined) return false;
      return (
        id === keep ||
        summary.phase !== 'idle' ||
        summary.awaitingInput ||
        summary.backgroundWorkActive === true ||
        now - movedAt(id) <= QUICK_CHAT_RECENT_MS
      );
    })
    .sort((left, right) => movedAt(right) - movedAt(left));
}

/** The sessions `quickChatSessions` lists right now, refreshed as time passes as well as on hub events. */
export function useQuickChatSessions(keep: string | null): string[] {
  useRailEntries();
  const order = useStore(sessionsStore, (state) => state.order);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
  // The rail hook skips updatedAt-only changes, so recency reads the live state.
  return quickChatSessions(sessionsStore.state.byId, order, now, keep);
}

/** Approvals wait in the full window: the popup only says so and points there. */
export function quickChatAwaitsApproval(meta: SessionMeta | undefined): boolean {
  return meta?.summary.dormant !== true && (meta?.summary.pendingApprovalCount ?? 0) > 0;
}

/**
 * A compact conversation for the desktop menu bar: pick one of the sessions worth a look, read it,
 * and reply. The caller owns the selection and makes it the active session.
 */
export function QuickChat({
  sessions,
  selectedId,
  onSelect,
  onOpenPo,
}: {
  sessions: readonly string[];
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
  onOpenPo: () => void;
}) {
  const t = useT();
  const entries = useRailEntries();
  const now = Date.now();
  if (selectedId === null || sessions.length === 0) {
    return (
      <div className="flex h-full items-center justify-center bg-po-bg p-4">
        <EmptyState
          size="compact"
          title={t('webDashboard.quickChat.emptyTitle', 'Nothing needs you right now')}
          description={t(
            'webDashboard.quickChat.emptyDescription',
            'Sessions that are working, or that you used in the last 15 minutes, show here.',
          )}
          action={{ label: t('webDashboard.quickChat.openPo', 'Open Po'), onAction: onOpenPo }}
        />
      </div>
    );
  }
  const sessionHref = `/session/${encodeURIComponent(selectedId)}`;
  return (
    <div className="flex h-full min-h-0 flex-col bg-po-bg">
      <header className="flex shrink-0 items-center gap-2 border-b border-po-border-soft px-3 py-2">
        <Select value={selectedId} onValueChange={onSelect}>
          <SelectTrigger
            aria-label={t('webDashboard.quickChat.session', 'Session')}
            data-testid="quick-chat-session"
            className="h-8 min-w-0 flex-1"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {sessions.map((id) => {
              const meta = entries[id];
              if (meta === undefined) return null;
              return (
                <SelectItem key={id} value={id}>
                  <span className="truncate">{meta.summary.name}</span>
                  <span className="text-sm text-po-dim"> · {railSessionStatus(meta, now).status}</span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
        <a
          href={sessionHref}
          data-testid="quick-chat-open"
          className="shrink-0 rounded px-2 py-1 text-base font-medium text-po-green outline-none hover:bg-po-deep focus-visible:ring-2 focus-visible:ring-po-green/70"
        >
          {t('webDashboard.quickChat.openInPo', 'Open in Po')}
        </a>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <Timeline dense showThinking={false} />
      </div>
      {quickChatAwaitsApproval(entries[selectedId]) ? (
        <p
          role="status"
          data-testid="quick-chat-approval"
          className="mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 rounded border border-po-edge-magenta bg-po-tint-magenta px-3 py-1.5 text-sm text-po-hi"
        >
          {t('webDashboard.quickChat.awaitingApproval', 'Waiting for your approval')}
          <a
            href={sessionHref}
            className="shrink-0 rounded font-medium text-po-magenta outline-none hover:underline focus-visible:ring-2 focus-visible:ring-po-green/75"
          >
            {t('webDashboard.quickChat.openInPo', 'Open in Po')}
          </a>
        </p>
      ) : null}
      <div className="shrink-0 px-3 pt-2 pb-3">
        <Composer quiet />
      </div>
    </div>
  );
}
