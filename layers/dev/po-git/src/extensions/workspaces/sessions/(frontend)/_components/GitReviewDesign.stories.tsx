import { type ReviewComment } from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

import type { GitReviewFileEntry, GitReviewFileDiff } from '../../../../../types/gitReview';
import { GitReviewBrowser } from './GitReviewBrowser';
import { GitReviewView, type GitReviewViewProps, type ReviewFileState } from './GitReviewView';
import { GitSyncBar, type GitSyncBarProps } from './GitSyncBar';

const noop = (): void => undefined;
const handlers = {
  onSync: noop,
  onForcePush: noop,
  onAskAgent: noop,
  onDismissError: noop,
  onRefresh: noop,
  onOpenSettings: noop,
  onAskToCommit: noop,
};
const changes = {
  branch: 'feat/git',
  base: 'origin/main',
  added: 131,
  removed: 12,
  files: 4,
  upstream: { ref: 'origin/feat/git', ahead: 2, behind: 1 },
};
const syncStates: { label: string; props: GitSyncBarProps }[] = [
  { label: 'Ready', props: { changes, ...handlers } },
  {
    label: 'Up to date',
    props: { changes: { ...changes, upstream: { ref: 'origin/feat/git', ahead: 0, behind: 0 } }, ...handlers },
  },
  { label: 'No upstream yet', props: { changes: { ...changes, upstream: undefined }, ...handlers } },
  { label: 'Pushing...', props: { changes, pending: 'Pushing...', ...handlers } },
  {
    label: 'Push rejected',
    props: { changes, error: 'Push rejected', errorTarget: { action: 'push', forceRequired: true }, ...handlers },
  },
  {
    label: 'Auth refused',
    props: {
      changes,
      error: 'GitHub refused the token. Check your Git credentials in Settings.',
      errorTarget: { action: 'pull', code: 'auth_failed' },
      ...handlers,
    },
  },
  {
    label: 'Uncommitted changes block rebase',
    props: {
      changes,
      error: 'Commit or stash your changes before rebasing.',
      errorTarget: { action: 'rebase', code: 'worktree_dirty' },
      ...handlers,
    },
  },
  {
    label: 'Rebase paused on 2 files',
    props: {
      changes: {
        ...changes,
        branch: undefined,
        rebase: { conflicts: ['src/services/gitCli/index.ts', 'src/types/webWorktrees.ts'] },
      },
      ...handlers,
    },
  },
  { label: 'Detached HEAD', props: { changes: { ...changes, branch: undefined, upstream: undefined }, ...handlers } },
];

function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <p className="mb-2 text-sm text-po-dim">{label}</p>
      <div className="overflow-hidden rounded-lg border border-po-border-soft bg-po-rail">{children}</div>
    </section>
  );
}

const files: GitReviewFileEntry[] = [
  { path: 'src/services/gitAuth/index.ts', status: 'added', added: 80, removed: 0 },
  { path: 'src/services/gitCli/index.ts', status: 'modified', added: 40, removed: 8 },
  { path: 'src/types/webWorktrees.ts', status: 'modified', added: 11, removed: 4 },
  { path: 'README.md', status: 'untracked', added: 0, removed: 0 },
  {
    path: 'src/services/gitReview/resolveReviewCommentAnchorsForRenamedWorktreeFiles.ts',
    status: 'added',
    added: 42,
    removed: 0,
  },
  { path: 'src/types/gitReview.ts', status: 'conflicted', added: 8, removed: 3 },
  { path: 'src/services/gitAuth/legacyCredentials.ts', status: 'deleted', added: 0, removed: 64 },
  { path: 'tests/unit/gitReview.test.ts', status: 'modified', added: 26, removed: 2 },
  { path: 'src/extensions/workspaces/sessions/review.web.tsx', status: 'modified', added: 12, removed: 5 },
  { path: 'docs/git-review.md', status: 'untracked', added: 18, removed: 0 },
];
const commentsFixture: ReviewComment[] = [
  {
    id: 'c1',
    relPath: files[1]!.path,
    snippet: "import fs from 'node:fs';",
    path: files[1]!.path,
    side: 'old',
    startLine: 13,
    endLine: 13,
    body: 'Keep the sync import until removeWorktree uses the promises API too.',
  },
  {
    id: 'c2',
    relPath: files[0]!.path,
    snippet: 'return createCredentialsStore(homeDirectory);',
    path: files[0]!.path,
    side: 'new',
    startLine: 5,
    endLine: 5,
    body: 'Repair loose file modes on read, like remoteAccessStore does.',
  },
];
const diff: GitReviewFileDiff = {
  path: files[1]!.path,
  hunks: [
    {
      start: 10,
      rows: [
        { marker: ' ', line: 10, content: "import { execFile } from 'node:child_process';" },
        { marker: ' ', line: 11, content: "import { promisify } from 'node:util';" },
        { marker: ' ', line: 12, content: "import type { GitResult } from '../../types/git';" },
        { marker: '-', line: 13, content: "import fs from 'node:fs';" },
        { marker: '+', line: 13, content: "import fs from 'node:fs/promises';" },
        { marker: '+', line: 14, content: "import path from 'node:path';" },
        { marker: ' ', line: 15, content: '' },
        { marker: ' ', line: 16, content: 'export async function runGit(' },
        { marker: ' ', line: 17, content: '  cwd: string, args: readonly string[],' },
        { marker: ' ', line: 18, content: '): Promise<GitResult> {' },
        { marker: '-', line: 19, content: '  return run(cwd, args);' },
        { marker: '+', line: 19, content: '  return runGitCommand(cwd, args, { timeout: 30_000 });' },
        { marker: ' ', line: 20, content: '}' },
      ],
    },
  ],
};

const handlersReview = {
  onLoadFile: noop,
  onAddComment: noop,
  onRemoveComment: noop,
  onSendReview: noop,
  onDiscard: noop,
  onRetrySummary: noop,
};
function ReviewPreview() {
  const entries = files.slice(0, 4);
  const [comments, setComments] = useState(commentsFixture);
  const loaded: Record<string, ReviewFileState> = Object.fromEntries(
    entries.map((entry, index) => [
      entry.path,
      {
        state: 'ready',
        diff:
          index === 1
            ? diff
            : {
                path: entry.path,
                hunks: [
                  {
                    start: 1,
                    rows: [
                      {
                        marker: '+',
                        line: 1,
                        content:
                          index === 0
                            ? 'export function createGitAuthStore(homeDirectory: string) {'
                            : index === 2
                              ? 'export interface WebWorktree { path: string; branch: string; }'
                              : '# Git review',
                      },
                      {
                        marker: '+',
                        line: 2,
                        content: index === 0 ? '  return createCredentialsStore(homeDirectory);' : '',
                      },
                      { marker: '+', line: 3, content: index === 0 ? '}' : '' },
                    ],
                  },
                ],
              },
      },
    ]),
  );
  return (
    <div className="w-screen max-w-7xl bg-po-bg p-6 text-po-text [&_[data-testid=git-review-content]]:min-h-160">
      <Frame label="Review · one file at a time, with inline comments">
        <GitReviewView
          sync={{ changes, ...handlers }}
          summary={{ state: 'ready', summary: { repository: true, files: entries } }}
          files={loaded}
          comments={comments}
          initialPath={files[1]!.path}
          initialDraft={{
            path: files[1]!.path,
            selection: {
              side: 'new',
              startLine: 13,
              endLine: 14,
              snippet: "import fs from 'node:fs/promises';\nimport path from 'node:path';",
            },
          }}
          {...handlersReview}
          onAddComment={(comment) => setComments([...comments, { ...comment, id: 'draft' }])}
          onRemoveComment={(id) => setComments(comments.filter((comment) => comment.id !== id))}
          onDiscard={() => setComments([])}
        />
      </Frame>
    </div>
  );
}

function StatePreview({ summary, file }: { summary?: GitReviewViewProps['summary']; file?: ReviewFileState }) {
  const entry = {
    path: file?.state === 'ready' && file.diff.binary ? 'assets/logo.png' : 'file.ts',
    status: 'modified' as const,
    added: 0,
    removed: 0,
  };
  return (
    <div className="[&_[data-testid=git-sync-bar]]:hidden [&_[data-testid=git-review-footer]]:hidden [&_[data-testid=git-review-browser]]:hidden [&_[data-testid=git-review-diffs]>div]:hidden [&_[data-review-path]>div:first-child]:hidden [&_[data-testid=git-review-content]]:min-h-0">
      <GitReviewView
        sync={{ ...handlers }}
        summary={summary ?? { state: 'ready', summary: { repository: true, files: [entry] } }}
        files={file ? { [entry.path]: file } : {}}
        comments={[]}
        {...handlersReview}
      />
    </div>
  );
}

const meta = { title: 'Git/Design/Review', component: ReviewPreview, tags: ['style-system'] };
export default meta;
export const Playground = { render: () => <ReviewPreview /> };
export const Review = { render: () => <ReviewPreview /> };
export const SyncBar = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {syncStates.map((s) => (
        <Frame key={s.label} label={s.label}>
          <GitSyncBar {...s.props} />
        </Frame>
      ))}
    </div>
  ),
};
export const FileList = {
  render: () => (
    <div className="bg-po-bg p-6">
      <div className="w-80">
        <Frame label="Changed files · flat list">
          <GitReviewBrowser
            files={files}
            activePath={files[4]!.path}
            commentCounts={Object.fromEntries(commentsFixture.map((c) => [c.path, 1]))}
            onPick={noop}
          />
        </Frame>
      </div>
    </div>
  ),
};
export const ReviewStates = {
  render: () => (
    <div className="grid grid-cols-2 gap-6 bg-po-bg p-6">
      <Frame label="Loading">
        <StatePreview summary={{ state: 'loading' }} />
      </Frame>
      <Frame label="Summary error">
        <StatePreview
          summary={{ state: 'error', error: 'The session is unreachable. Your queued comments are kept.' }}
        />
      </Frame>
      <Frame label="Not a Git checkout">
        <StatePreview summary={{ state: 'ready', summary: { repository: false, files: [] } }} />
      </Frame>
      <Frame label="No changes yet">
        <StatePreview summary={{ state: 'ready', summary: { repository: true, base: 'origin/main', files: [] } }} />
      </Frame>
      <Frame label="Binary file">
        <StatePreview file={{ state: 'ready', diff: { path: 'assets/logo.png', binary: true, hunks: [] } }} />
      </Frame>
      <Frame label="Diff too large">
        <StatePreview file={{ state: 'ready', diff: { path: 'file.ts', tooLarge: true, hunks: [] } }} />
      </Frame>
      <Frame label="File load error">
        <StatePreview file={{ state: 'error', error: 'The file could not be loaded.' }} />
      </Frame>
    </div>
  ),
};
