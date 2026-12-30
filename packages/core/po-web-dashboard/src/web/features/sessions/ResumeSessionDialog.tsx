import { currentLocale, t, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionRow,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { PiSessionHistoryItem, RemovedSessionItem } from '../../../types/hub';
import { listRemovedSessions, listSessionHistory, listWorkspaceHistory } from '../../lib/hubApi';
import {
  restoreRemovedThread,
  resumeDashboardSession,
  resumeDraftStore,
  setResumeView,
  updateResumeDraft,
  type ResumeView,
} from '../../stores/railDialogStore';
import { useRailEntries } from '../../stores/sessionsStore';

function shortDate(iso: string): string {
  // English keeps the browser's own region; a chosen language formats in that language.
  const locale = currentLocale();
  return new Date(iso).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  });
}

function ThreadText({ thread }: { thread: PiSessionHistoryItem }) {
  const body = thread.firstMessage
    .trim()
    .replace(/^\[author: [^\]\r\n]+\]\s*/u, '')
    .trim();
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-base font-semibold text-po-hi">
        {thread.name?.trim() || t('webDashboard.resume.untitled', 'untitled')}
      </span>
      <span className="mt-0.5 line-clamp-2 wrap-anywhere text-base text-po-text">
        {body || t('webDashboard.resume.noMessages', 'No messages yet')}
      </span>
    </span>
  );
}

// The parent keys this list by source, tab and query. Each instance owns just one cursor chain.
function ThreadList<T extends PiSessionHistoryItem>({
  sourceId,
  query,
  read,
  removed = false,
  initial,
  exclude,
  children,
}: {
  sourceId: string;
  query: string;
  removed?: boolean;
  initial?: T;
  exclude?: Readonly<Record<string, unknown>>;
  read: (
    id: string,
    page: { query: string; cursor?: string; signal: AbortSignal },
  ) => Promise<{ sessions: T[]; nextCursor?: string } | { error: string }>;
  children: (thread: T) => ReactNode;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  const [threads, setThreads] = useState<T[]>(initial ? [initial] : []);
  const [cursor, setCursor] = useState<string>();
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const visible = exclude ? threads.filter((row) => exclude[row.id] === undefined) : threads;
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const result = await read(sourceId, { query, cursor, signal: controller.signal });
      if (controller.signal.aborted) return;
      setLoading(false);
      if ('error' in result) {
        setError(result.error);
        return;
      }
      setNext(result.nextCursor);
      setThreads((previous) => {
        const unique = new Map(previous.map((row) => [row.id, row]));
        // Older hosts ignore search parameters and return the entire list.
        for (const row of result.sessions) if (!query || matches(row, query)) unique.set(row.id, row);
        return [...unique.values()];
      });
    };
    const timer = setTimeout(() => void load(), query && !cursor ? 200 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [sourceId, read, query, cursor, attempt]);
  useEffect(() => {
    const element = list.current;
    if (!element || loading || error || !next) return;
    const check = () => {
      if (element.scrollHeight - element.scrollTop - element.clientHeight > 100) return;
      setLoading(true);
      setCursor(next);
    };
    check();
    element.addEventListener('scroll', check);
    return () => element.removeEventListener('scroll', check);
  }, [loading, error, next, visible.length]);
  return (
    <div
      ref={list}
      data-testid={removed ? 'session-removed-list' : 'session-history-list'}
      className="min-h-16 max-h-96 overflow-y-auto rounded border border-po-border bg-po-deep"
    >
      <div
        role={removed ? 'list' : 'listbox'}
        aria-busy={loading}
        aria-label={
          removed
            ? t('webDashboard.resume.removedList', 'Recently removed Pi threads')
            : t('webDashboard.resume.historyList', 'Pi thread history')
        }
        className="divide-y divide-po-border-soft"
      >
        {visible.map(children)}
      </div>
      {error ? (
        <div className="flex items-center justify-center gap-2 p-3">
          <span role="alert" data-testid="session-resume-error" className="text-sm text-po-red">
            {error}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              setError('');
              setLoading(true);
              setAttempt((value) => value + 1);
            }}
          >
            {t('webDashboard.resume.retry', 'retry')}
          </Button>
        </div>
      ) : loading ? (
        <div
          role="status"
          className="sticky bottom-0 flex items-center justify-center gap-2 bg-po-deep py-4 text-sm text-po-dim"
        >
          <Spinner className="size-4 text-po-green" />
          {cursor
            ? t('webDashboard.resume.loadingOlder', 'Loading older sessions…')
            : removed
              ? t('webDashboard.resume.loading', 'loading…')
              : t('webDashboard.resume.loadingHistory', 'loading history…')}
        </div>
      ) : !visible.length ? (
        <p className="px-3 py-6 text-center text-sm text-po-dim">
          {query
            ? t('webDashboard.resume.noMatch', 'no matching threads')
            : removed
              ? t('webDashboard.resume.noneRemoved', 'nothing removed in the last 7 days')
              : t('webDashboard.resume.noHistory', 'no Pi history for this workspace')}
        </p>
      ) : null}
    </div>
  );
}

function matches(thread: PiSessionHistoryItem, needle: string): boolean {
  return `${thread.name ?? ''}\n${thread.firstMessage}`.toLowerCase().includes(needle);
}

type ResumeSource = { sessionId: string; workspaceId?: never } | { workspaceId: string; sessionId?: never };

/** Searchable saved history for either replacing a session or adding one to a workspace. */
export function ResumeSessionDialog({ sessionId, workspaceId, onClose }: ResumeSource & { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const sourceId = workspaceId ?? sessionId;
  const byId = useRailEntries();
  // Removed sessions are listed per workspace; a session source borrows its rail entry's workspace.
  const removedWorkspaceId = workspaceId ?? byId[sessionId]?.summary.workspaceId;
  const { view, query, selectedId, resumedId, busy, error } = useStore(resumeDraftStore);
  const needle = query.trim().toLowerCase();
  const showingRemoved = view === 'removed' && removedWorkspaceId !== undefined;
  const [restored, setRestored] = useState<PiSessionHistoryItem>();
  const restore = async (thread: RemovedSessionItem): Promise<void> => {
    if (removedWorkspaceId && (await restoreRemovedThread(removedWorkspaceId, thread.id))) setRestored(thread);
  };

  const submit = async (): Promise<void> => {
    const resumed = await resumeDashboardSession(workspaceId === undefined ? { sessionId } : { workspaceId });
    if (resumed === undefined) return;
    onClose();
    await navigate({ to: '/session/$sessionId', params: { sessionId: resumed } });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent width="md" data-testid={`session-resume-dialog-${sourceId}`} aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('webDashboard.resume.title', 'resume Pi thread')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {removedWorkspaceId === undefined ? null : (
            <Tabs value={view} onValueChange={(next) => setResumeView(next as ResumeView)}>
              <TabsList aria-label={t('webDashboard.resume.tabs', 'Which threads')}>
                <TabsTrigger value="history" data-testid="session-history-tab" disabled={busy}>
                  {t('webDashboard.resume.history', 'history')}
                </TabsTrigger>
                <TabsTrigger value="removed" data-testid="session-removed-tab" disabled={busy}>
                  {t('webDashboard.resume.removed', 'recently removed')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          <Input
            data-testid="session-history-search"
            value={query}
            autoFocus
            disabled={busy}
            aria-label={
              showingRemoved
                ? t('webDashboard.resume.searchRemoved', 'search recently removed')
                : t('webDashboard.resume.searchHistory', 'search thread history')
            }
            onChange={(event) => updateResumeDraft({ query: event.target.value, selectedId: null })}
            placeholder={
              showingRemoved
                ? t('webDashboard.resume.searchRemoved', 'search recently removed')
                : t('webDashboard.resume.searchHistory', 'search thread history')
            }
          />
          {showingRemoved ? (
            <ThreadList<RemovedSessionItem>
              key={JSON.stringify(['removed', removedWorkspaceId, needle])}
              sourceId={removedWorkspaceId}
              query={needle}
              read={listRemovedSessions}
              removed
            >
              {(thread) => (
                <div
                  key={thread.id}
                  role="listitem"
                  data-testid={`session-removed-${thread.id}`}
                  className="flex items-start gap-3 flex-wrap px-3 py-2.5"
                >
                  <ThreadText thread={thread} />
                  <span className="flex flex-col items-end gap-1.5">
                    <span className="text-sm text-po-dim">
                      {t('webDashboard.resume.removedDates', 'removed {removed}, deleted {purge}', {
                        removed: shortDate(thread.removedAt),
                        purge: shortDate(thread.purgeAt),
                      })}
                    </span>
                    <Button
                      variant="outline"
                      size="xs"
                      data-testid={`session-restore-${thread.id}`}
                      disabled={busy}
                      onClick={() => void restore(thread)}
                    >
                      {t('webDashboard.resume.restore', 'restore')}
                    </Button>
                  </span>
                </div>
              )}
            </ThreadList>
          ) : (
            <ThreadList<PiSessionHistoryItem>
              key={JSON.stringify([sessionId, workspaceId, needle, restored?.id])}
              initial={restored?.id === selectedId ? restored : undefined}
              exclude={byId}
              sourceId={sourceId}
              query={needle}
              read={workspaceId === undefined ? listSessionHistory : listWorkspaceHistory}
            >
              {(thread) => (
                <OptionRow
                  key={thread.id}
                  density="compact"
                  active={selectedId === thread.id}
                  disabled={busy}
                  aria-selected={selectedId === thread.id}
                  data-testid={`session-history-${thread.id}`}
                  onClick={() => updateResumeDraft({ selectedId: thread.id })}
                  className="w-full items-start rounded-none px-3 py-2.5 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-po-green"
                >
                  <ThreadText thread={thread} />
                  <span className="shrink-0 text-sm text-po-dim">{shortDate(thread.updatedAt)}</span>
                </OptionRow>
              )}
            </ThreadList>
          )}
          {error ? (
            <p data-testid="session-resume-error" role="alert" className="text-sm text-po-red">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={onClose} disabled={busy}>
              {t('webDashboard.resume.cancel', 'cancel')}
            </Button>
            {showingRemoved ? null : (
              <Button
                variant="primary"
                data-testid="session-resume-confirm"
                onClick={() => void submit()}
                disabled={selectedId === null || busy || (!resumedId && byId[selectedId] !== undefined)}
              >
                {busy ? t('webDashboard.resume.resuming', 'resuming…') : t('webDashboard.resume.resume', 'resume')}
              </Button>
            )}
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
