import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  DiffView,
  EmptyState,
  MessageIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ReviewCommentDraft,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Spinner,
  type DiffRow,
  type DiffSelection,
  type ReviewComment,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { GitReviewFileDiff, GitReviewFileEntry, GitReviewSummary } from '../../../../../types/gitReview';
import { GitReviewBrowser } from './GitReviewBrowser';
import { GitSyncBar, type GitSyncBarProps } from './GitSyncBar';

const NO_FILES: readonly GitReviewFileEntry[] = [];

export type ReviewSummaryState =
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | { state: 'ready'; summary: GitReviewSummary };

export type ReviewFileState =
  | { state: 'loading' }
  | { state: 'error'; error: string }
  | { state: 'ready'; diff: GitReviewFileDiff };

export interface GitReviewViewProps {
  sync: GitSyncBarProps;
  summary: ReviewSummaryState;
  files: Readonly<Record<string, ReviewFileState | undefined>>;
  comments: readonly ReviewComment[];
  onLoadFile: (path: string) => void;
  onAddComment: (comment: Omit<ReviewComment, 'id'>) => void;
  onRemoveComment: (id: string) => void;
  onSendReview: () => void;
  onDiscard: () => void;
  /** How many comments the last Discard dropped, while they can still come back. */
  discardedCount?: number;
  onUndoDiscard?: () => void;
  /** Defer refresh while an unsent draft owns local input state. */
  onDraftChange?: (open: boolean) => void;
  /** Why the last send did not reach the session; the comments are still here. */
  sendError?: string;
  /** How many comments the last send delivered, shown until the next comment. */
  sentCount?: number;
  /** Retries the file list after it could not be read. */
  onRetrySummary?: () => void;
  /** The file to open on: a story's fixed pick, or the one another surface asked to review. */
  initialPath?: string;
  /** A later ask to review a file; a new `at` moves there without dropping an open draft. */
  focus?: { path: string; at: number };
  /** Opens with this draft already raised. Stories use it; the panel never does. */
  initialDraft?: { path: string; selection: DiffSelection };
}

/** Stable, URL-safe element id for one file's section. */
function sectionId(index: number): string {
  return `git-review-file-${String(index)}`;
}

function sideOf(row: DiffRow): 'old' | 'new' {
  return row.marker === '-' ? 'old' : 'new';
}

export function GitReviewView({
  sync,
  summary,
  files,
  comments,
  onLoadFile,
  onAddComment,
  onRemoveComment,
  onSendReview,
  onDiscard,
  discardedCount = 0,
  onUndoDiscard,
  onDraftChange,
  sendError,
  sentCount = 0,
  onRetrySummary,
  initialDraft,
  initialPath,
  focus,
}: GitReviewViewProps) {
  const t = useT();
  const entries = summary.state === 'ready' ? summary.summary.files : NO_FILES;
  const [picked, setPicked] = useState(focus?.path ?? initialPath ?? initialDraft?.path);
  const activePath = entries.some((entry) => entry.path === picked) ? picked : entries[0]?.path;
  const index = entries.findIndex((entry) => entry.path === activePath);
  const file = entries[index];
  const [draft, setDraft] = useState<{ path: string; selection: DiffSelection } | undefined>(initialDraft);
  // A file asked for while a draft is open waits here for the reader to drop the draft or keep it.
  const [pendingPick, setPendingPick] = useState<string>();
  const [filesOpen, setFilesOpen] = useState(false);
  // A new focus ask moves the view in render, so an open draft asks first instead of being remounted away.
  const [seenFocusAt, setSeenFocusAt] = useState(focus?.at);
  if (focus !== undefined && focus.at !== seenFocusAt) {
    setSeenFocusAt(focus.at);
    if (draft !== undefined && focus.path !== activePath) setPendingPick(focus.path);
    else setPicked(focus.path);
  }

  useEffect(() => {
    if (activePath !== undefined && files[activePath] === undefined) onLoadFile(activePath);
  }, [activePath, files, onLoadFile]);

  const commentCounts: Record<string, number> = {};
  for (const comment of comments) commentCounts[comment.path] = (commentCounts[comment.path] ?? 0) + 1;

  const pick = (path: string): void => {
    if (!entries.some((entry) => entry.path === path)) return;
    if (path !== activePath && draft !== undefined) {
      setPendingPick(path);
      return;
    }
    setPicked(path);
  };

  const submitDraft = (body: string): void => {
    if (draft === undefined) return;
    onAddComment({
      path: draft.path,
      relPath: draft.path,
      side: draft.selection.side,
      startLine: draft.selection.startLine,
      endLine: draft.selection.endLine,
      snippet: draft.selection.snippet,
      body: body.trim(),
    });
    setDraft(undefined);
    onDraftChange?.(false);
  };

  return (
    <div data-testid="git-review-panel" className="flex min-h-0 flex-1 flex-col">
      <GitSyncBar
        {...sync}
        secondary={comments.length > 0}
        onPickConflict={pick}
        {...(summary.state === 'ready' && summary.summary.mergeBase !== undefined
          ? { mergeBase: summary.summary.mergeBase }
          : {})}
      />

      {summary.state === 'loading' ? (
        <div
          data-testid="git-review-loading"
          className="flex min-h-48 flex-1 items-center justify-center gap-2 text-sm text-po-dim"
        >
          <Spinner className="h-4 w-4 text-po-dim" label={t('git.ui.readingChanges', 'Reading changes')} />
          <span className="text-sm text-po-dim">{t('git.ui.readingChangesPending', 'Reading changes...')}</span>
        </div>
      ) : summary.state === 'error' ? (
        <EmptyState
          data-testid="git-review-error"
          className="min-h-48 text-po-red"
          tone="error"
          title={<span className="text-po-red">{t('git.ui.changesCouldNotBeRead', 'Changes could not be read')}</span>}
          description={summary.error}
          {...(onRetrySummary === undefined
            ? {}
            : {
                action: { label: t('git.ui.retry', 'Retry'), onAction: onRetrySummary, testId: 'git-review-retry' },
              })}
        />
      ) : !summary.summary.repository ? (
        <EmptyState
          data-testid="git-review-no-repository"
          className="min-h-48"
          title={t('git.ui.notAGitCheckout', 'Not a Git checkout')}
          description={t(
            'git.ui.thisSessionSFolderIsNotInsideAGitRepository',
            "This session's folder is not inside a Git repository.",
          )}
        />
      ) : entries.length === 0 ? (
        <EmptyState
          data-testid="git-review-empty"
          className="min-h-48"
          title={t('git.ui.noChangesYet', 'No changes yet')}
          description={
            summary.summary.base === undefined
              ? t('git.ui.nothingUncommittedInThisCheckout', 'Nothing uncommitted in this checkout.')
              : t('git.review.nothingDiffers', 'Nothing differs from {base}, committed or not.', {
                  base: summary.summary.base,
                })
          }
        />
      ) : (
        <div data-testid="git-review-content" className="flex min-h-0 flex-1">
          <GitReviewBrowser
            files={entries}
            commentCounts={commentCounts}
            onPick={pick}
            {...(activePath === undefined ? {} : { activePath })}
          />
          <Sheet open={filesOpen} onOpenChange={setFilesOpen}>
            <SheetContent side="bottom" data-testid="git-review-files-sheet">
              <SheetHeader>
                <SheetTitle>{t('git.ui.changedFiles', 'Changed files')}</SheetTitle>
              </SheetHeader>
              <GitReviewBrowser
                layout="sheet"
                files={entries}
                commentCounts={commentCounts}
                onPick={(path) => {
                  setFilesOpen(false);
                  pick(path);
                }}
                {...(activePath === undefined ? {} : { activePath })}
              />
            </SheetContent>
          </Sheet>
          <main data-testid="git-review-diffs" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            {summary.summary.truncated ? (
              <p className="px-4 pt-2 text-sm text-po-dim">
                {t(
                  'git.ui.moreFilesChangedThanTheReviewListsTheRestAreLeftOut',
                  'More files changed than the review lists; the rest are left out.',
                )}
              </p>
            ) : null}
            {pendingPick === undefined ? null : (
              <div
                role="alert"
                data-testid="git-review-draft-guard"
                className="flex flex-wrap items-center gap-2 border-b border-po-edge-yellow bg-po-tint-yellow px-4 py-2"
              >
                <span className="min-w-0 flex-1 text-sm text-po-text">
                  {t(
                    'git.ui.discardTheUnsentCommentAndOpenAnotherFileConfirm',
                    'Discard the unsent comment and open another file?',
                  )}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="git-review-draft-keep"
                  onClick={() => setPendingPick(undefined)}
                >
                  {t('git.ui.keepEditing', 'Keep editing')}
                </Button>
                <Button
                  variant="danger-outline"
                  size="sm"
                  data-testid="git-review-draft-discard"
                  onClick={() => {
                    setDraft(undefined);
                    onDraftChange?.(false);
                    setPicked(pendingPick);
                    setPendingPick(undefined);
                  }}
                >
                  {t('git.ui.discardAndOpen', 'Discard and open')}
                </Button>
              </div>
            )}
            <div className="flex items-center justify-between border-b border-po-border-soft px-4 py-2">
              <Button variant="ghost" size="sm" disabled={index <= 0} onClick={() => pick(entries[index - 1]!.path)}>
                {t('git.ui.previousFile', 'Previous file')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                data-testid="git-review-files-open"
                className="md:hidden"
                onClick={() => setFilesOpen(true)}
              >
                {t('git.review.filesCount', 'Files ({count})', { count: entries.length })}
              </Button>
              <span className="text-sm text-po-dim">
                {index + 1} {t('git.ui.of', 'of')} {entries.length}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={index >= entries.length - 1}
                onClick={() => pick(entries[index + 1]!.path)}
              >
                {t('git.ui.nextFile', 'Next file')}
              </Button>
            </div>
            {file === undefined ? null : (
              <FileSection
                key={file.path}
                id={sectionId(index)}
                entry={file}
                state={files[file.path]}
                comments={comments.filter((comment) => comment.path === file.path)}
                draft={draft?.path === file.path ? draft.selection : undefined}
                onSelect={(selection) => {
                  setDraft({ path: file.path, selection });
                  onDraftChange?.(true);
                }}
                onSubmitDraft={submitDraft}
                onCancelDraft={() => {
                  setDraft(undefined);
                  onDraftChange?.(false);
                }}
                onRemoveComment={onRemoveComment}
                onRetry={() => onLoadFile(file.path)}
              />
            )}
          </main>
        </div>
      )}

      <div
        data-testid="git-review-footer"
        className="flex shrink-0 flex-wrap items-center gap-3 border-t border-po-border-soft bg-po-panel px-4 py-3"
      >
        <MessageIcon aria-hidden className="h-4 w-4 text-po-blue" />
        {comments.length === 0 ? (
          <output data-testid="git-review-comment-count" className="text-sm text-po-dim">
            {discardedCount > 0
              ? discardedCount === 1
                ? t('git.review.discardedOne', 'Discarded {count} comment', { count: discardedCount })
                : t('git.review.discarded', 'Discarded {count} comments', { count: discardedCount })
              : sentCount > 0
                ? sentCount === 1
                  ? t('git.review.sentOne', 'Sent {count} comment to Po', { count: sentCount })
                  : t('git.review.sent', 'Sent {count} comments to Po', { count: sentCount })
                : t(
                    'git.ui.noCommentsYetSelectLinesOrClickALineNumber',
                    'No comments yet: select lines or click a line number',
                  )}
          </output>
        ) : (
          <Popover>
            <PopoverTrigger
              data-testid="git-review-comment-count"
              className="text-sm text-po-dim underline-offset-2 hover:text-po-text hover:underline"
            >
              {comments.length === 1
                ? t('git.review.commentsQueuedOne', '{count} comment queued', { count: comments.length })
                : t('git.review.commentsQueued', '{count} comments queued', { count: comments.length })}
            </PopoverTrigger>
            <PopoverContent data-testid="git-review-queued" align="start" className="w-80 p-1">
              <ul className="flex max-h-72 flex-col overflow-y-auto">
                {comments.map((comment) => (
                  <li key={comment.id} className="flex items-start gap-2 rounded-md p-2 hover:bg-po-panel">
                    <button
                      type="button"
                      data-testid={`git-review-queued-open-${comment.id}`}
                      className="flex min-w-0 flex-1 flex-col text-left"
                      onClick={() => pick(comment.path)}
                    >
                      <span className="truncate font-mono text-sm text-po-hi">
                        {comment.path}:{comment.endLine ?? comment.startLine}
                      </span>
                      <span className="truncate text-sm text-po-dim">{comment.body}</span>
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={t('git.ui.removeComment', 'Remove comment')}
                      onClick={() => onRemoveComment(comment.id)}
                    >
                      {t('git.ui.remove', 'Remove')}
                    </Button>
                  </li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
        )}
        {comments.length === 0 && discardedCount > 0 && onUndoDiscard ? (
          <Button variant="link" size="sm" data-testid="git-review-discard-undo" onClick={onUndoDiscard}>
            {t('git.ui.undo', 'Undo')}
          </Button>
        ) : null}
        <span className="min-w-0 flex-1" />
        {sendError === undefined ? null : (
          <span role="alert" data-testid="git-review-send-error" className="min-w-0 truncate text-sm text-po-red">
            {sendError}
          </span>
        )}
        <Button
          variant="ghost"
          size="sm"
          data-testid="git-review-discard"
          disabled={comments.length === 0}
          onClick={onDiscard}
        >
          {t('git.ui.discard', 'Discard')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-testid="git-review-send"
          disabled={comments.length === 0}
          onClick={onSendReview}
        >
          {t('git.ui.sendReview', 'Send review')}
        </Button>
      </div>
    </div>
  );
}

/** One file: a pinned header, then its diff with comments drawn under the lines they are about. */
function FileSection({
  id,
  entry,
  state,
  comments,
  draft,
  onSelect,
  onSubmitDraft,
  onCancelDraft,
  onRemoveComment,
  onRetry,
}: {
  id: string;
  entry: GitReviewFileEntry;
  state: ReviewFileState | undefined;
  comments: readonly ReviewComment[];
  draft: DiffSelection | undefined;
  onSelect: (selection: DiffSelection) => void;
  onSubmitDraft: (body: string) => void;
  onCancelDraft: () => void;
  onRemoveComment: (id: string) => void;
  onRetry: () => void;
}) {
  const t = useT();
  const STATUS_WORD: Readonly<Record<GitReviewFileEntry['status'], string>> = {
    added: t('git.ui.added', 'Added'),
    modified: t('git.ui.modified', 'Modified'),
    deleted: t('git.ui.deleted', 'Deleted'),
    untracked: t('git.ui.untracked', 'Untracked'),
    conflicted: t('git.ui.conflicted', 'Conflicted'),
  };
  const renderAfterRow = (row: DiffRow) => {
    const side = sideOf(row);
    const here = comments.filter(
      (comment) => (comment.side ?? 'new') === side && (comment.endLine ?? comment.startLine) === row.line,
    );
    const drafting = draft !== undefined && draft.side === side && draft.endLine === row.line;
    if (here.length === 0 && !drafting) return null;
    return (
      <div className="font-sans whitespace-normal">
        {here.map((comment) => (
          <div
            key={comment.id}
            data-testid={`git-review-comment-${comment.id}`}
            className="m-3 flex items-start gap-3 rounded-md border border-po-border-soft bg-po-panel p-3 font-sans whitespace-normal"
          >
            <MessageIcon aria-hidden className="mt-1 h-4 w-4 shrink-0 text-po-blue" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="mb-1 text-sm text-po-dim">
                {t('git.ui.youLine', 'You · line')} {comment.endLine ?? comment.startLine}
              </span>
              <span className="text-base whitespace-pre-wrap text-po-text">{comment.body}</span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('git.ui.removeComment', 'Remove comment')}
              title={t('git.ui.removeComment', 'Remove comment')}
              onClick={() => onRemoveComment(comment.id)}
            >
              {t('git.ui.remove', 'Remove')}
            </Button>
          </div>
        ))}
        {drafting ? (
          <div className="m-3 rounded-md border border-po-border-soft bg-po-panel font-sans whitespace-normal [&_pre]:text-sm [&_p]:first-letter:uppercase">
            <ReviewCommentDraft
              snippet={draft.snippet}
              startLine={draft.startLine}
              endLine={draft.endLine}
              side={draft.side}
              testIdPrefix="git-review-comment"
              onSubmit={onSubmitDraft}
              onCancel={onCancelDraft}
            />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section id={id} data-review-path={entry.path} data-testid={`git-review-file-${entry.path}`}>
      <div className="flex flex-wrap items-center gap-3 border-b border-po-border-soft bg-po-panel px-4 py-3">
        <span className="min-w-0 flex-1 truncate font-mono text-base text-po-hi">{entry.path}</span>
        <span className="shrink-0 text-sm text-po-dim">{STATUS_WORD[entry.status]}</span>
        {entry.binary ? null : (
          <>
            <span className="text-sm text-po-green">+{entry.added}</span>
            <span className="text-sm text-po-red">-{entry.removed}</span>
          </>
        )}
        {comments.length === 0 ? null : (
          <span className="flex shrink-0 items-center gap-1 text-sm text-po-blue">
            <MessageIcon aria-hidden className="h-3 w-3" />
            {comments.length === 1
              ? t('git.ui.commentCount', '{count} comment', { count: comments.length })
              : t('git.ui.commentsCount', '{count} comments', { count: comments.length })}
          </span>
        )}
      </div>
      <div data-review-body={state === undefined || state.state === 'loading' ? 'loading' : 'measured'}>
        {state === undefined || state.state === 'loading' ? (
          <div className="flex items-center gap-2 px-4 py-3">
            <Spinner
              className="h-3 w-3 text-po-faint"
              label={t('git.review.loadingFile', 'Loading {path}', { path: entry.path })}
            />
            <span className="text-sm text-po-dim">{t('git.ui.loadingDiffPending', 'Loading diff...')}</span>
          </div>
        ) : state.state === 'error' ? (
          <div className="flex min-h-48 flex-col items-center justify-center gap-3">
            <span role="alert" className="text-base text-po-red">
              {state.error}
            </span>
            <Button variant="outline" size="sm" onClick={onRetry}>
              {t('git.ui.retry', 'Retry')}
            </Button>
          </div>
        ) : state.diff.binary ? (
          <EmptyState
            className="min-h-48"
            title={t('git.ui.binaryFile', 'Binary file')}
            description={t('git.review.binaryDescription', '{path} cannot be shown as a text diff.', {
              path: entry.path,
            })}
          />
        ) : state.diff.tooLarge ? (
          <EmptyState
            className="min-h-48"
            title={t('git.ui.thisDiffIsTooLargeToShow', 'This diff is too large to show')}
            description={t(
              'git.ui.otherChangedFilesAreStillAvailableToReview',
              'Other changed files are still available to review.',
            )}
          />
        ) : (
          <DiffView
            hunks={state.diff.hunks}
            testId={`git-review-diff-${id}`}
            onSelect={onSelect}
            renderAfterRow={renderAfterRow}
          />
        )}
      </div>
    </section>
  );
}
