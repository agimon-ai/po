import { t, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
/**
 * The review tab: this session's changes against its base, the comments on
 * them, and the manual sync beside them.
 *
 * DESIGN PATTERNS:
 * - Opened from the '# diff' group as a transient tab, one per session.
 * - The file list is a snapshot: it loads on open, on Refresh, and when a sync
 *   command finishes. Agent edits move the hub's counts but never reload it,
 *   so the person is not yanked mid-review. Each file's hunks load when opened.
 *   Nothing polls.
 * - Comments live in a session store and are cleared only after the host took
 *   the message. Both messages go as `enqueue_automatic`, which queues behind a
 *   running turn instead of failing.
 *
 * AVOID:
 * - Sending sync as a session frame. Sync is a channel command; the hub runs
 *   it with the configured auth, one command per session.
 */
import { buildReviewPrompt, type ReviewComment } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import { gitChanges, requestGitSync } from '../_lib/gitChangesStore';
import { fetchReviewFile, fetchReviewSummary } from '../_lib/gitReviewApi';
import {
  clearReviewComments,
  addReviewComment,
  gitReview,
  removeReviewComment,
  restoreQueuedReviewComments,
  restoreReviewComments,
} from '../_lib/gitReviewStore';
import { cleanTreePrompt, conflictPrompt, deliverToAgent, reviewHeading } from '../_lib/gitReviewView';
import { GitReviewView, type ReviewFileState, type ReviewSummaryState } from './GitReviewView';

const REVIEW_TAB_ID = 'git-review';

export function reviewTab(): TransientTab {
  return { id: REVIEW_TAB_ID, label: t('git.tab.review', 'review'), panel: GitReviewPanel };
}

export function GitReviewPanel({ sessionId, sendSessionFrame, openSettings }: WebPluginSlotProps) {
  const t = useT();
  const activity = useStore(gitChanges.store, (state) => gitChanges.select(state, sessionId));
  const comments = useStore(gitReview.store, (state) => gitReview.select(state, sessionId).comments);
  const focus = useStore(gitReview.store, (state) => gitReview.select(state, sessionId).focus);
  const [summary, setSummary] = useState<ReviewSummaryState>({ state: 'loading' });
  const [files, setFiles] = useState<Record<string, ReviewFileState | undefined>>({});
  const [sendError, setSendError] = useState<string>();
  const [dismissedError, setDismissedError] = useState<string>();
  // The last Discard, kept for Undo until a new comment or a send replaces it.
  const [discarded, setDiscarded] = useState<ReviewComment[]>([]);
  const [sentCount, setSentCount] = useState(0);
  const [summaryAttempt, setSummaryAttempt] = useState(0);
  const [seenSync, setSeenSync] = useState({ sessionId, pending: activity.pending });
  const changes = activity.changes;
  const generation = useRef(0);
  const pendingFiles = useRef(new Map<string, AbortController>());
  const readyGeneration = useRef(false);
  // A reload drops the in-memory queue; this tab's storage still holds it.
  useEffect(() => {
    if (sessionId !== null) restoreQueuedReviewComments(sessionId);
  }, [sessionId]);
  // A finished sync (pending cleared on the same session) changed the branch: reread once.
  if (seenSync.sessionId !== sessionId || seenSync.pending !== activity.pending) {
    const finished =
      seenSync.sessionId === sessionId && seenSync.pending !== undefined && activity.pending === undefined;
    setSeenSync({ sessionId, pending: activity.pending });
    if (finished) setSummaryAttempt((attempt) => attempt + 1);
  }
  useEffect(() => {
    generation.current += 1;
    readyGeneration.current = false;
    const pending = pendingFiles.current;
    for (const request of pending.values()) request.abort();
    pending.clear();
    // Invalidate the visible snapshot while it is being reread.
    // eslint-disable-next-line react/set-state-in-effect
    setSummary({ state: 'loading' });
    setFiles({});
    if (sessionId === null) return;
    const controller = new AbortController();
    fetchReviewSummary(sessionId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        readyGeneration.current = result.ok;
        setSummary(result.ok ? { state: 'ready', summary: result.summary } : { state: 'error', error: result.error });
        setFiles({});
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setSummary({
          state: 'error',
          error:
            error instanceof Error
              ? error.message
              : t('git.ui.theChangesCouldNotBeRead', 'The changes could not be read.'),
        });
      });
    return () => {
      controller.abort();
      generation.current += 1;
      readyGeneration.current = false;
      for (const request of pending.values()) request.abort();
      pending.clear();
    };
  }, [sessionId, summaryAttempt, t]);

  const loadFile = useCallback(
    (path: string): void => {
      if (sessionId === null || !readyGeneration.current || pendingFiles.current.has(path)) return;
      const requestGeneration = generation.current;
      const controller = new AbortController();
      pendingFiles.current.set(path, controller);
      setFiles((current) => ({ ...current, [path]: { state: 'loading' } }));
      const settle = (state: ReviewFileState): void => {
        if (controller.signal.aborted || requestGeneration !== generation.current) return;
        setFiles((current) => ({ ...current, [path]: state }));
      };
      fetchReviewFile(sessionId, path, controller.signal)
        .then((result) =>
          settle(result.ok ? { state: 'ready', diff: result.diff } : { state: 'error', error: result.error }),
        )
        .catch((error: unknown) =>
          settle({
            state: 'error',
            error:
              error instanceof Error ? error.message : t('git.ui.theDiffCouldNotBeRead', 'The diff could not be read.'),
          }),
        )
        .finally(() => {
          if (pendingFiles.current.get(path) === controller) pendingFiles.current.delete(path);
        });
    },
    [sessionId, t],
  );

  if (sessionId === null) return null;

  const branch = summary.state === 'ready' ? summary.summary.branch : changes?.branch;
  const base = summary.state === 'ready' ? summary.summary.base : changes?.base;
  const error = activity.error === dismissedError ? undefined : activity.error;

  const send = (message: string, onSent?: () => void): void => {
    const failure = deliverToAgent(t, sendSessionFrame, sessionId, message);
    setSendError(failure);
    if (failure === undefined) onSent?.();
  };

  return (
    <GitReviewView
      key={sessionId}
      {...(focus === undefined ? {} : { focus })}
      onRetrySummary={() => setSummaryAttempt((attempt) => attempt + 1)}
      sentCount={sentCount}
      sync={{
        ...(changes === undefined ? {} : { changes }),
        ...(activity.pending === undefined ? {} : { pending: activity.pending }),
        ...(error === undefined ? {} : { error }),
        ...(activity.errorTarget === undefined || error === undefined ? {} : { errorTarget: activity.errorTarget }),
        // GitSyncBar confirms Abort rebase before it calls here.
        onSync: (action) => requestGitSync(sessionId, action),
        onForcePush: () => requestGitSync(sessionId, 'push', true),
        onAskAgent: () => send(conflictPrompt(changes?.rebase?.branch ?? branch, changes?.rebase?.conflicts ?? [])),
        onDismissError: () => setDismissedError(activity.error),
        onAskToCommit: () => send(cleanTreePrompt(branch)),
        onRefresh: () => setSummaryAttempt((attempt) => attempt + 1),
        // The workspace's Git remote panel is registered as `repository-git`; hosts without settings omit this.
        ...(openSettings === undefined ? {} : { onOpenSettings: () => openSettings('repository-git') }),
      }}
      summary={summary}
      files={files}
      comments={comments}
      onLoadFile={loadFile}
      onAddComment={(comment) => {
        setDiscarded([]);
        setSentCount(0);
        addReviewComment(sessionId, comment);
      }}
      onRemoveComment={(id) => removeReviewComment(sessionId, id)}
      onSendReview={() =>
        send(buildReviewPrompt(comments, reviewHeading(comments.length, branch, base)), () => {
          setSentCount(comments.length);
          setDiscarded([]);
          clearReviewComments(sessionId);
        })
      }
      onDiscard={() => {
        setDiscarded([...comments]);
        setSentCount(0);
        clearReviewComments(sessionId);
      }}
      discardedCount={discarded.length}
      onUndoDiscard={() => {
        restoreReviewComments(sessionId, discarded);
        setDiscarded([]);
      }}
      {...(sendError === undefined ? {} : { sendError })}
    />
  );
}
