import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  buildReviewPrompt,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Text } from 'react-native';

import type { GitDiffRow, GitReviewFileDiff, GitReviewSummary, GitSyncAction } from '../../../../../types/gitReview';
import { gitChanges, requestGitSync } from '../_lib/gitChangesStore.native';
import { fetchReviewFile, fetchReviewSummary } from '../_lib/gitReviewApi.native';
import { selectReviewLine, reviewRangeRows, type GitLineRange } from '../_lib/gitReviewSelection';
import { addReviewComment, clearReviewComments, gitReview, removeReviewComment } from '../_lib/gitReviewStore.native';
import { cleanTreePrompt, conflictPrompt, deliverToAgent, reviewHeading } from '../_lib/gitReviewView';
import { GitReviewView, CommentSheet, styles } from './GitReviewView.native';

export function useGitChanges(sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => {
    const sub = gitChanges.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => gitChanges.select(gitChanges.store.state, sessionId));
}
export function reviewTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return { id: 'git-review', label: t('git.tab.review', 'review'), panel: GitReviewPanel };
}
export function GitReviewPanel(props: WebPluginSlotProps) {
  return <GitReviewPanelSession key={props.sessionId} {...props} />;
}
function GitReviewPanelSession({ sessionId, sendSessionFrame, openSettings }: WebPluginSlotProps) {
  const t = useT();
  const activity = useGitChanges(sessionId);
  const subscribe = useCallback((listener: () => void) => {
    const sub = gitReview.store.subscribe(listener);
    return () => sub.unsubscribe();
  }, []);
  const comments = useSyncExternalStore(subscribe, () => gitReview.select(gitReview.store.state, sessionId).comments);
  const [summary, setSummary] = useState<GitReviewSummary>();
  const [file, setFile] = useState<GitReviewFileDiff>();
  const [error, setError] = useState<string>();
  const [summaryError, setSummaryError] = useState<string>();
  const [summaryAttempt, setSummaryAttempt] = useState(0);
  const [dismissedError, setDismissedError] = useState<string>();
  const [confirm, setConfirm] = useState<'force' | 'abort' | 'discard'>();
  const [screen, setScreen] = useState<'changes' | 'file' | 'review'>('changes');
  const [path, setPath] = useState<string>();
  const [selection, setSelection] = useState<GitLineRange>();
  const [draft, setDraft] = useState<{ path: string; range?: GitLineRange; snippet: string }>();
  const request = useRef<AbortController | undefined>(undefined);
  // The summary is a snapshot: agent edits move the counts but never reload it. A finished sync does.
  const [seenPending, setSeenPending] = useState(activity.pending);
  if (seenPending !== activity.pending) {
    setSeenPending(activity.pending);
    if (seenPending !== undefined && activity.pending === undefined) setSummaryAttempt((attempt) => attempt + 1);
  }
  useEffect(() => {
    if (sessionId === null) return undefined;
    const controller = new AbortController();
    void fetchReviewSummary(sessionId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setSummaryError(result.ok ? undefined : result.error);
          if (result.ok) setSummary(result.summary);
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setSummaryError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [sessionId, summaryAttempt]);
  const loadFile = async (path: string) => {
    if (sessionId === null) return;
    setScreen('file');
    setPath(path);
    setSelection(undefined);
    setDraft(undefined);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setFile(undefined);
    setError(undefined);
    try {
      const result = await fetchReviewFile(sessionId, path, controller.signal);
      if (!controller.signal.aborted) {
        if (result.ok) setFile(result.diff);
        else setError(result.error);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  if (sessionId === null) return null;
  const changes = activity.changes;
  const send = (message: string, onSent?: () => void) => {
    const failure = deliverToAgent(t, sendSessionFrame, sessionId, message);
    setError(failure);
    if (failure === undefined) onSent?.();
  };
  const sync = (action: GitSyncAction) => requestGitSync(sessionId, action);
  const forceRequired =
    activity.error !== dismissedError &&
    activity.errorTarget?.action === 'push' &&
    activity.errorTarget.forceRequired === true;
  const sendReview = () => {
    if (comments.length === 0) return;
    send(buildReviewPrompt(comments, reviewHeading(comments.length, summary?.branch, summary?.base)), () =>
      clearReviewComments(sessionId),
    );
  };
  const selectLine = (row: GitDiffRow) => {
    if (!file) return;
    const next = selectReviewLine(selection, row);
    setSelection(next.range);
    if (next.complete) {
      const rows = reviewRangeRows(
        file.hunks.flatMap((hunk) => hunk.rows),
        next.range,
      );
      setDraft({ path: file.path, range: next.range, snippet: rows.map((item) => item.content).join('\n') });
    }
  };
  return (
    <>
      <GitReviewView
        screen={screen}
        activity={{ ...activity, error: activity.error === dismissedError ? undefined : activity.error }}
        summary={summary}
        file={file}
        path={path}
        comments={comments}
        error={error}
        summaryError={summaryError}
        onRetrySummary={() => {
          setSummaryError(undefined);
          setSummaryAttempt((attempt) => attempt + 1);
        }}
        forceRequired={forceRequired}
        selection={selection}
        onScreen={setScreen}
        onFile={(path) => void loadFile(path)}
        onLine={selectLine}
        onSync={sync}
        onForce={() => setConfirm('force')}
        onAbort={() => setConfirm('abort')}
        onResolve={() =>
          send(conflictPrompt(changes?.rebase?.branch ?? changes?.branch, changes?.rebase?.conflicts ?? []))
        }
        onDismiss={() => setDismissedError(activity.error)}
        onAskToCommit={() => send(cleanTreePrompt(summary?.branch ?? changes?.branch))}
        // The workspace's Git remote panel is registered as `repository-git`; hosts without settings omit this.
        {...(openSettings === undefined ? {} : { onOpenSettings: () => openSettings('repository-git') })}
        onComment={() => {
          if (path) {
            setSelection(undefined);
            setDraft({ path, snippet: '' });
          }
        }}
        onRemove={(id) => removeReviewComment(sessionId, id)}
        onSend={sendReview}
        onDiscard={() => setConfirm('discard')}
      />
      <Sheet
        open={draft !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setDraft(undefined);
            setSelection(undefined);
          }
        }}
      >
        <SheetContent>
          <SheetBody>
            <CommentEditor
              key={draft ? 'open' : 'closed'}
              range={draft?.range}
              snippet={draft?.snippet ?? ''}
              onCancel={() => {
                setDraft(undefined);
                setSelection(undefined);
              }}
              onAdd={(comment) => {
                if (!draft || !comment.trim()) return;
                addReviewComment(sessionId, {
                  path: draft.path,
                  relPath: draft.path,
                  body: comment.trim(),
                  snippet: draft.snippet,
                  ...draft.range,
                });
                setDraft(undefined);
                setSelection(undefined);
              }}
            />
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Sheet
        open={confirm !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirm(undefined);
        }}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>
              {confirm === 'force'
                ? t('git.ui.forcePushWithLeaseConfirm', 'Force push with lease?')
                : confirm === 'abort'
                  ? t('git.ui.abortRebaseConfirm', 'Abort rebase?')
                  : t('git.ui.discardReviewConfirm', 'Discard review?')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <Text style={styles.dim}>
              {confirm === 'force'
                ? t(
                    'git.ui.gitRefusesThisIfTheRemoteHoldsCommitsYouNeverFetchedAndIntegrated',
                    'Git refuses this if the remote holds commits you never fetched and integrated.',
                  )
                : confirm === 'abort'
                  ? t(
                      'git.ui.abortDiscardsAnyConflictResolutionInProgress',
                      'Abort discards any conflict resolution in progress.',
                    )
                  : t('git.ui.yourQueuedCommentsWillBeRemoved', 'Your queued comments will be removed.')}
            </Text>
            <Button
              variant="danger"
              disabled={confirm !== 'discard' && activity.pending !== undefined}
              onPress={() => {
                if (confirm === 'force') requestGitSync(sessionId, 'push', true);
                else if (confirm === 'abort') sync('abort-rebase');
                else clearReviewComments(sessionId);
                setConfirm(undefined);
              }}
            >
              {confirm === 'force'
                ? t('git.ui.forcePushWithLease', 'Force push with lease')
                : confirm === 'abort'
                  ? t('git.ui.abortRebase', 'Abort rebase')
                  : t('git.ui.discard', 'Discard')}
            </Button>
            <Button variant="ghost" onPress={() => setConfirm(undefined)}>
              {t('git.ui.cancel', 'Cancel')}
            </Button>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}

// Keep keystrokes local: the diff container only updates when a draft is submitted or closed.
function CommentEditor({
  onAdd,
  ...props
}: Omit<Parameters<typeof CommentSheet>[0], 'value' | 'onChange' | 'onAdd'> & { onAdd: (body: string) => void }) {
  const [body, setBody] = useState('');
  return <CommentSheet {...props} value={body} onChange={setBody} onAdd={() => onAdd(body)} />;
}
