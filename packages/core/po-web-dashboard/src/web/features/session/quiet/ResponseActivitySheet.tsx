import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  CloseIcon,
  EmptyState,
  LoadingState,
  MessageItem,
  NavTab,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-web-components';
import { Store, useStore } from '@tanstack/react-store';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { pluginToolRenderer } from '../../../lib/pluginRegistry';
import type { TimelineEntry } from '../../../lib/sessionModel';
import {
  resolveGroupedResponseRows,
  responseTurns,
  transcriptTurns,
  type GroupedResponseFold,
} from '../../../lib/transcriptTurns';
import { useFollowBottom } from '../../../lib/useFollowBottom';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import { sessionsStore } from '../../../stores/sessionsStore';
import { requestActivityRun, sessionStoreFor, useActivityRun } from '../../../stores/sessionStore';
import { useInlineRetention } from '../../../stores/useInlineRetention';
import { ChildTranscriptSurfaceContext, useTranscriptSlotProps } from '../ChildTranscriptSurface';
import { ToolCard, toolActivitySummaries } from '../ToolCard';
import { DockedSheet } from './DockedSheet';

/** What a run folds away: its tool calls and the status notices that arrived alongside them. */
export type ActivityEntry = Extract<TimelineEntry, { kind: 'tool' | 'notice' }>;

type ToolRow = Extract<TimelineEntry, { kind: 'tool' }>;

export interface ResponseActivitySelection {
  sessionId: string | null;
  kind: 'run' | 'summary';
  /** Stable entry id within the selected run or summarized tool call. */
  entryId: string;
}

/** Lightweight selection reference for the activity sheet, resolved live from the transcript store. */
export const responseActivityStore = new Store<ResponseActivitySelection | null>(null);

export const ResponseActivitySurfaceContext = createContext<string | undefined>(undefined);
const surfaces = new Map<string, typeof responseActivityStore>();
/** The unnamed main surface remains compatible with older templates. */
export function responseActivityStoreFor(surfaceId?: string) {
  if (!surfaceId) return responseActivityStore;
  let store = surfaces.get(surfaceId);
  if (!store) {
    store = new Store<ResponseActivitySelection | null>(null);
    surfaces.set(surfaceId, store);
  }
  return store;
}
export function releaseResponseActivitySurface(surfaceId: string) {
  surfaces.get(surfaceId)?.setState(() => null);
  surfaces.delete(surfaceId);
}

/** How a quiet turn folds an entry; a tool its plugin draws as a message stays a row of its own. */
export function webFold(entry: TimelineEntry, statuses: Readonly<Record<string, string>> = {}): GroupedResponseFold {
  if (entry.kind === 'settled') return 'skip';
  if (entry.kind === 'assistant' && !entry.text.trim()) return 'skip';
  if (entry.kind === 'tool') {
    return pluginToolRenderer(entry.name, statuses, entry.result?.details)?.timelinePresentation === 'message'
      ? 'entry'
      : 'activity';
  }
  if (entry.kind === 'notice' && entry.tone === 'info') return 'activity';
  return 'entry';
}

export function resolveActivityItems(
  entries: readonly TimelineEntry[],
  streaming: boolean,
  selection: Pick<ResponseActivitySelection, 'kind' | 'entryId'>,
  slotProps: ReturnType<typeof useTranscriptSlotProps>,
  statuses: Readonly<Record<string, string>>,
  retained?: ReadonlyMap<string, string | undefined>,
): readonly ActivityEntry[] | null {
  if (retained?.has(selection.entryId)) return null;
  const visible = entries.filter((entry) => entry.kind !== 'queued');
  if (selection.kind === 'summary') {
    const target = visible.find((entry) => entry.id === selection.entryId);
    return target?.kind === 'tool' ? [target] : null;
  }
  const turn = responseTurns(transcriptTurns(visible), streaming).find(
    (row) => row.kind === 'turn' && row.sequence.some((entry) => entry.id === selection.entryId),
  );
  if (turn?.kind !== 'turn') return null;
  const fold = (entry: TimelineEntry): GroupedResponseFold =>
    retained?.has(entry.id) ||
    (entry.kind === 'tool' && entry.name !== 'exec' && toolActivitySummaries(entry, slotProps, statuses).length > 0)
      ? 'entry'
      : webFold(entry, statuses);
  const rows = resolveGroupedResponseRows(turn.sequence, fold);
  const matchingRun = rows.find(
    (row) => row.kind === 'activity' && row.items.some((item) => item.id === selection.entryId),
  );
  return matchingRun?.kind === 'activity' && matchingRun.items.length > 0
    ? (matchingRun.items as readonly ActivityEntry[])
    : null;
}

/** One message's tool calls, docked on the right; it keeps the last list while it slides closed. */
export function ResponseActivitySheet({
  sessionId: sessionProp,
  presentation,
  container,
  surfaceId,
}: {
  /** The window's own session; the active session when unset. */
  sessionId?: string | null;
  /** `modal` opens as a sheet over the surface, `docked` narrows the column. Unset follows the viewport. */
  presentation?: 'docked' | 'modal';
  container?: HTMLElement | null;
  surfaceId?: string;
} = {}) {
  const t = useT();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const surface = useContext(ChildTranscriptSurfaceContext);
  const named = useContext(ResponseActivitySurfaceContext);
  const selectionStore = responseActivityStoreFor(surface?.surfaceId ?? surfaceId ?? named);
  const close = () => selectionStore.setState(() => null);
  const sessionId = surface
    ? surface.source.kind === 'session'
      ? surface.source.sessionId
      : surface.ownerSessionId
    : sessionProp === undefined
      ? activeId
      : sessionProp;
  const slotProps = useTranscriptSlotProps(sessionId);
  const storeKey = surface?.storeKey ?? sessionId;
  const store = sessionStoreFor(storeKey);
  const entries = useStore(store, (state) => state.entries);
  const streaming = useStore(store, (state) => state.streaming);
  const statuses = useStore(store, (state) => state.statuses);
  const retained = useInlineRetention(surface ? null : sessionId, surface ? [] : entries, statuses);
  const selection = useStore(selectionStore, (state) => state);
  const matching = selection !== null && selection.sessionId === sessionId ? selection : null;
  const resolved = useMemo(
    () =>
      matching === null ? null : resolveActivityItems(entries, streaming, matching, slotProps, statuses, retained),
    [entries, streaming, matching, slotProps, statuses, retained],
  );
  const open = resolved !== null;
  const [shown, setShown] = useState<readonly ActivityEntry[]>([]);
  if (open && resolved !== shown) setShown(resolved);

  useEffect(() => {
    if (matching !== null && resolved === null) {
      selectionStore.setState((current) => (current === matching ? null : current));
    }
  }, [matching, resolved, selectionStore]);

  const selectionIdentity =
    matching !== null && open ? `${matching.sessionId ?? ''}\u0000${matching.kind}\u0000${matching.entryId}` : null;
  const { bindContainer, bindContent, unread, jumpToBottom } = useFollowBottom({
    resetKey: selectionIdentity,
    headId: shown[0]?.id ?? null,
    tailId: shown.at(-1)?.id ?? null,
  });
  const narrowViewport = useMediaQuery('(max-width: 767px)');
  const narrow = presentation === undefined ? narrowViewport : presentation === 'modal';

  // A run cut by paging reads its omitted middle once the person opens it.
  const groupId = shown.find((entry) => entry.activityGroupId !== undefined)?.activityGroupId;
  const run = useActivityRun(storeKey, open ? groupId : undefined);
  const gapCursor = run !== undefined && run.omittedCalls > 0 ? run.groupCursor : null;
  const runLoading = run?.loading === true;
  const runError = run?.error ?? null;
  useEffect(() => {
    if (gapCursor !== null && !runLoading && runError === null) requestActivityRun(storeKey, gapCursor);
  }, [gapCursor, runLoading, runError, storeKey]);

  const visible = shown.filter((entry) => !retained.has(entry.id));
  const tools = visible.filter((entry): entry is ToolRow => entry.kind === 'tool');
  const working = tools.some((entry) => entry.running);
  const failures = tools.filter((entry) => entry.isError);
  const failed = failures.length;
  const [failedSelection, setFailedSelection] = useState<string | null>(null);
  const failedOnly = failedSelection !== null && failedSelection === selectionIdentity && failed > 0;
  if (failedSelection !== null && !failedOnly) setFailedSelection(null);
  const subtitle = [
    tools.length === 1
      ? t('webDashboard.quiet.activity.toolsOne', '1 tool')
      : t('webDashboard.quiet.activity.toolsMany', '{count} tools', { count: String(tools.length) }),
    working
      ? t('webDashboard.quiet.activity.working', 'Working')
      : failed > 0
        ? t('webDashboard.quiet.activity.erroredCount', '{count} failed', { count: String(failed) })
        : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const title = t('webDashboard.quiet.activity.title', 'Activity');

  // Docked (md+): focus the heading when the person opens it, and hand focus back on close.
  const panelRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!narrow && open && !wasOpen.current) {
      openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      headingRef.current?.focus();
    } else if (!narrow && !open && wasOpen.current) {
      const active = document.activeElement;
      if (active === null || active === document.body || panelRef.current?.contains(active)) {
        const opener = openerRef.current;
        (opener?.isConnected ? opener : document.querySelector<HTMLElement>('main'))?.focus();
      }
    }
    wasOpen.current = open;
  }, [open, narrow]);
  useEffect(() => {
    const panel = panelRef.current;
    if (narrow || !open || panel === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    panel.addEventListener('keydown', onKeyDown);
    return () => panel.removeEventListener('keydown', onKeyDown);
  }, [narrow, open]);

  const body = (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {failed > 0 ? (
        <div role="group" aria-label={title} className="flex shrink-0 gap-1 px-4 pb-2">
          <NavTab active={!failedOnly} aria-pressed={!failedOnly} onClick={() => setFailedSelection(null)}>
            {t('webDashboard.quiet.activity.filterAll', 'All {count}', { count: visible.length })}
          </NavTab>
          <NavTab active={failedOnly} aria-pressed={failedOnly} onClick={() => setFailedSelection(selectionIdentity)}>
            {t('webDashboard.quiet.activity.filterFailed', 'Failed {count}', { count: failed })}
          </NavTab>
        </div>
      ) : null}
      <div ref={bindContainer} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 outline-none">
        {/* Inside an item, each tool drops its own card and reads as a row; this item draws no frame either. */}
        {gapCursor !== null && runError !== null ? (
          <EmptyState
            size="compact"
            tone="error"
            data-testid="response-activity-gap-error"
            title={t('webDashboard.quiet.activity.gapFailed', 'Some earlier steps could not load')}
            description={runError}
            action={{
              label: t('webDashboard.quiet.activity.retry', 'Try again'),
              onAction: () => requestActivityRun(storeKey, gapCursor),
            }}
          />
        ) : gapCursor !== null ? (
          <LoadingState
            size="compact"
            rows={2}
            data-testid="response-activity-gap-loading"
            label={t('webDashboard.quiet.activity.gapLoading', 'Loading earlier steps')}
          />
        ) : null}
        <MessageItem ref={bindContent} className="divide-y divide-po-border-soft rounded-none border-0">
          {(failedOnly ? failures : visible).map((entry) => (
            <div key={entry.id} data-entry-id={entry.id} className="py-1.5">
              {entry.kind === 'tool' ? (
                <ToolCard entry={entry} slotProps={slotProps} statuses={statuses} suppressOutputs />
              ) : (
                <p className="py-1 text-sm text-po-dim">{entry.text}</p>
              )}
            </div>
          ))}
        </MessageItem>
      </div>
      {unread ? (
        <Button
          variant="subtle"
          size="sm"
          data-testid="response-activity-jump"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 border border-po-border shadow-lg animate-po-rise"
          onClick={jumpToBottom}
        >
          <ChevronDownIcon className="h-3 w-3" />
          {t('webDashboard.quiet.activity.newActivityBelow', 'New activity below')}
        </Button>
      ) : null}
      <output aria-live="polite" className="sr-only">
        {working ? '' : subtitle}
      </output>
    </div>
  );

  if (narrow) {
    return (
      <Sheet modal={container === undefined} open={open} onOpenChange={(next) => (next ? undefined : close())}>
        <SheetContent
          container={container}
          contained={container !== undefined}
          onOpenAutoFocus={() => {
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            const opener = openerRef.current;
            if (
              opener?.isConnected &&
              (!container || container.contains(opener)) &&
              (!container || container.contains(document.activeElement) || document.activeElement === document.body)
            ) {
              event.preventDefault();
              opener.focus();
            }
          }}
          side="right"
          width="sm"
          data-testid="response-activity-sheet"
          data-open={open}
        >
          <SheetHeader closeLabel={t('webDashboard.quiet.activity.close', 'Close activity')}>
            <div className="min-w-0">
              <SheetTitle>{title}</SheetTitle>
              <SheetDescription className="text-sm text-po-dim">{subtitle}</SheetDescription>
            </div>
          </SheetHeader>
          {open ? body : null}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <DockedSheet
      side="right"
      open={open}
      label={title}
      defaultWidth={384}
      minWidth={280}
      maxWidth={800}
      testId="response-activity-sheet"
    >
      <div ref={panelRef} className="flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2">
          <div className="min-w-0">
            <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-po-hi outline-none">
              {title}
            </h2>
            <p className="truncate text-sm text-po-dim">{subtitle}</p>
          </div>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('webDashboard.quiet.activity.close', 'Close activity')}
            onClick={close}
          >
            <CloseIcon aria-hidden className="size-4" />
          </Button>
        </header>
        {open ? body : null}
      </div>
    </DockedSheet>
  );
}
