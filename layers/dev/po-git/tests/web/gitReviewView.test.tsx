/// <reference types="node" />
import { createRequire } from 'node:module';

import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { Root } from '../../../../../packages/clients/po-web/node_modules/@types/react-dom/client';
import {
  GitReviewView,
  type GitReviewViewProps,
  type ReviewSummaryState,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewView';
import {
  GitSyncBar,
  type GitSyncBarProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitSyncBar';

// Radix selects its layout effect when it loads, so portals only mount under the per-test JSDOM
// if a document exists at import time. Removed again below so the static renders never see it.
vi.hoisted(() => {
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true, writable: true });
});
Reflect.deleteProperty(globalThis, 'document');
const entries = Array.from({ length: 300 }, (_, index) => ({
  path: `src/file-${String(index)}.ts`,
  status: 'modified' as const,
  added: 1,
  removed: 0,
}));
function props(): GitReviewViewProps {
  return {
    sync: { onSync: vi.fn(), onForcePush: vi.fn(), onAskAgent: vi.fn(), onDismissError: vi.fn() },
    summary: { state: 'ready', summary: { repository: true, files: entries } },
    files: Object.fromEntries(
      entries.map(({ path }) => [
        path,
        {
          state: 'ready',
          diff: { path, hunks: [{ start: 1, rows: [{ marker: '+', line: 1, content: 'const value = 1;' }] }] },
        },
      ]),
    ),
    comments: [],
    onLoadFile: vi.fn(),
    onAddComment: vi.fn(),
    onRemoveComment: vi.fn(),
    onSendReview: vi.fn(),
    onDiscard: vi.fn(),
  };
}

// Static rendering checks structure only. Observer delivery, navigation and keyboard
// interactions require separate real-browser acceptance.
describe('Git review view structure', () => {
  it('translates review controls while keeping Git paths, branch names, and diff contents intact', () => {
    const remove = registerLocaleCatalog('zh-CN', {
      'git.ui.previousFile': '上一个文件',
      'git.ui.nextFile': '下一个文件',
      'git.ui.modified': '已修改',
      'git.ui.commentCount': '{count} 条评论',
      'git.ui.commentsCount': '{count} 条评论',
    });
    try {
      setLocale('zh-CN');
      const input = props();
      input.sync.changes = { branch: 'raw/分支', files: 300, added: 300, removed: 0 };
      input.comments = [0, 1].map((index) => ({
        id: `c${index}`,
        path: entries[0]!.path,
        relPath: entries[0]!.path,
        side: 'new',
        startLine: 1,
        endLine: 1,
        body: 'Raw review comment',
        snippet: 'const value = 1;',
      }));
      const rendered = renderPlugin(GitReviewView, input);
      expect(rendered.error).toBeUndefined();
      expect(rendered.html).toContain('2 条评论');
      input.comments = input.comments.slice(0, 1);
      expect(renderPlugin(GitReviewView, input).html).toContain('1 条评论');
      expect(rendered.html).toContain('上一个文件');
      expect(rendered.html).toContain('下一个文件');
      expect(rendered.html).toContain('已修改');
      expect(rendered.html).toContain('raw/分支');
      expect(rendered.html).toContain('src/file-0.ts');
      expect(rendered.html).toContain('const value = 1;');
    } finally {
      setLocale('en');
      remove();
    }
    expect(renderPlugin(GitReviewView, props()).html).toContain('Previous file');
  });
  it('lists 300 files but mounts only the selected diff', () => {
    const rendered = renderPlugin(GitReviewView, props());
    expect(rendered.error).toBeUndefined();
    expect(rendered.html.match(/data-review-path=/gu)).toHaveLength(1);
    expect(rendered.html).toContain('src/file-299.ts');
    expect(rendered.html).toContain('const value = 1;');
    expect(rendered.includes('1 of 300')).toBe(true);
    expect(rendered.includes('Previous file')).toBe(true);
    expect(rendered.includes('Next file')).toBe(true);
  });

  it('shows the initial draft inline without mounting other commented files', () => {
    const input = props();
    input.initialDraft = {
      path: entries[299]!.path,
      selection: { side: 'new', startLine: 1, endLine: 1, snippet: 'const value = 1;' },
    };
    input.comments = [298, 299].map((index) => ({
      id: `c${index}`,
      path: entries[index]!.path,
      relPath: entries[index]!.path,
      side: 'new',
      startLine: 1,
      endLine: 1,
      body: `Comment for ${index}`,
      snippet: 'const value = 1;',
    }));
    const rendered = renderPlugin(GitReviewView, input);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html.match(/data-review-body="measured"/gu)).toHaveLength(1);
    expect(rendered.html).toContain('git-review-comment-body');
    expect(rendered.includes('Comment for 299')).toBe(true);
    expect(rendered.includes('Comment for 298')).toBe(false);
    expect(rendered.includes('2 comments queued')).toBe(true);
    expect(rendered.html).toContain('Remove comment');
  });

  it('preserves send errors, merge base and truncation notices', () => {
    const input = props();
    input.summary = {
      state: 'ready',
      summary: { repository: true, truncated: true, mergeBase: 'main', files: entries },
    };
    input.sendError = 'Session did not accept review';
    const rendered = renderPlugin(GitReviewView, input);
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Session did not accept review')).toBe(true);
    expect(rendered.includes('More files changed than the review lists')).toBe(true);
    // The merge base sits in the base label's tooltip, which a static render does not open.
    expect(rendered.html).toContain('data-testid="git-review-base"');
  });

  it.each([
    [undefined, 'Loading diff'],
    [{ state: 'loading' }, 'Loading diff'],
    [{ state: 'error', error: 'File read failed' }, 'File read failed'],
    [{ state: 'ready', diff: { path: entries[0]!.path, binary: true, hunks: [] } }, 'Binary file'],
    [{ state: 'ready', diff: { path: entries[0]!.path, tooLarge: true, hunks: [] } }, 'This diff is too large'],
  ] satisfies [GitReviewViewProps['files'][string], string][])('renders pinned file state %j', (state, text) => {
    const input = props();
    input.initialDraft = { path: entries[0]!.path, selection: { side: 'new', startLine: 1, endLine: 1, snippet: '' } };
    input.files = { [entries[0]!.path]: state };
    const rendered = renderPlugin(GitReviewView, input);
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes(text)).toBe(true);
    expect(rendered.html.match(/data-review-body=/gu)).toHaveLength(1);
  });

  it.each([
    [{ state: 'loading' }, 'Reading changes'],
    [{ state: 'error', error: 'Read failed.' }, 'Read failed.'],
    [{ state: 'ready', summary: { repository: false, files: [] } }, 'Not a Git checkout'],
    [{ state: 'ready', summary: { repository: true, files: [] } }, 'No changes yet'],
  ] satisfies [ReviewSummaryState, string][])('renders summary state %j', (summary, text) => {
    const rendered = renderPlugin(GitReviewView, { ...props(), summary });
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes(text)).toBe(true);
  });
});

describe('Git sync bar presentation', () => {
  const syncProps = (): GitSyncBarProps => ({
    ...props().sync,
    changes: {
      branch: 'topic',
      base: 'main',
      added: 2,
      removed: 1,
      files: 1,
      upstream: { ref: 'origin/topic', ahead: 2, behind: 1 },
    },
  });
  it('suggests pull before push and uses only an outline suggestion while comments own the primary', () => {
    const ready = renderPlugin(GitSyncBar, syncProps());
    expect(ready.includes('2 to push, 1 new on')).toBe(true);
    expect(ready.html).toMatch(/<button(?=[^>]*data-testid="git-sync-pull")[^>]*bg-po-selected/u);
    const review = renderPlugin(GitReviewView, {
      ...props(),
      sync: syncProps(),
      comments: [{ id: 'c1', path: entries[0]!.path, relPath: entries[0]!.path, body: 'Fix this', snippet: 'value' }],
    });
    expect(review.html).not.toMatch(/<button(?=[^>]*data-testid="git-sync-pull")[^>]*bg-po-selected/u);
    expect(review.html).toMatch(/<button(?=[^>]*data-testid="git-review-send")[^>]*bg-po-selected/u);
  });
  it('keeps the ahead-only summary when the helper does not include an upstream path', () => {
    const input = syncProps();
    input.changes = { ...input.changes!, upstream: { ref: 'origin/topic', ahead: 2, behind: 0 } };
    const ready = renderPlugin(GitSyncBar, input);
    expect(ready.includes('2 to push')).toBe(true);
    expect(ready.html).toMatch(/<button(?=[^>]*data-testid="git-sync-push")[^>]*bg-po-selected/u);
  });

  it('uses caution for rejected pushes and paused rebases, failure for auth errors', () => {
    const rejected = renderPlugin(GitSyncBar, {
      ...syncProps(),
      error: 'Rejected',
      errorTarget: { action: 'push', forceRequired: true },
    });
    expect(rejected.html).toContain('bg-po-tint-yellow');
    expect(rejected.includes('Force push with lease')).toBe(true);
    expect(rejected.includes('Not now')).toBe(true);
    expect(rejected.html).not.toContain('data-testid="git-sync-error"');
    // With an upstream the safe recovery comes before the destructive one, and the banner is announced.
    expect(rejected.html).toMatch(/role="alert"[^>]*data-testid="git-push-force-confirm"/u);
    expect(rejected.html.indexOf('git-push-rejected-pull')).toBeLessThan(rejected.html.indexOf('git-push-force"'));
    const paused = renderPlugin(GitSyncBar, {
      ...syncProps(),
      changes: { ...syncProps().changes!, rebase: { conflicts: ['src/a.ts'] } },
    });
    expect(paused.html).toContain('bg-po-tint-yellow');
    expect(paused.includes('Conflicts in 1 file')).toBe(true);
    expect(paused.includes('Ask Po to resolve')).toBe(true);
    expect(paused.includes('Abort rebase')).toBe(true);
    const auth = renderPlugin(GitSyncBar, { ...syncProps(), error: 'Token refused' });
    expect(auth.html).toContain('bg-po-tint-red');
    expect(auth.includes('Dismiss')).toBe(true);
    // Without a recovery code or handler, no recovery button appears.
    expect(auth.html).not.toContain('git-sync-open-settings');
    expect(auth.html).not.toContain('git-sync-ask-commit');
  });

  it('offers the recovery each tagged refusal needs, only when the host can do it, and a quiet Refresh', () => {
    const handlers = { onOpenSettings: vi.fn(), onAskToCommit: vi.fn(), onRefresh: vi.fn() };
    const auth = renderPlugin(GitSyncBar, {
      ...syncProps(),
      ...handlers,
      error: 'Token refused',
      errorTarget: { action: 'pull', code: 'auth_failed' },
    });
    expect(auth.html).toContain('data-testid="git-sync-open-settings"');
    expect(auth.html).not.toContain('git-sync-ask-commit');
    expect(auth.html).toMatch(/data-testid="git-sync-refresh"[^>]*aria-label="Refresh changes"/u);
    const dirty = renderPlugin(GitSyncBar, {
      ...syncProps(),
      ...handlers,
      error: 'Uncommitted changes',
      errorTarget: { action: 'rebase', code: 'worktree_dirty' },
    });
    expect(dirty.includes('Ask Po to stash or commit')).toBe(true);
    expect(dirty.html).not.toContain('git-sync-open-settings');
    // A host without settings navigation gets no dead button.
    const noSettings = renderPlugin(GitSyncBar, {
      ...syncProps(),
      error: 'Token refused',
      errorTarget: { action: 'pull', code: 'auth_failed' },
    });
    expect(noSettings.html).not.toContain('git-sync-open-settings');
    expect(noSettings.html).not.toContain('git-sync-refresh');
  });
});

// Reuse the installed web client's DOM fixture dependency, without adding a package dependency.
const requireWebFixture = createRequire(
  new URL('../../../../../packages/clients/po-web/package.json', import.meta.url),
);
const { JSDOM } = createRequire(new URL('../../../../../packages/clients/po-web/package.json', import.meta.url))(
  'jsdom',
);

describe('Git review component events (simulated DOM, not browser layout)', () => {
  it('loads only the shown file, retries, navigates, filters, and cancels an inline draft', async () => {
    vi.useFakeTimers();
    const dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    const input = props();
    const path = entries[299]!.path;
    input.initialDraft = { path, selection: { side: 'new', startLine: 1, endLine: 1, snippet: 'value' } };
    input.onDraftChange = vi.fn();
    input.files = {};
    const { createRoot } = requireWebFixture('react-dom/client') as { createRoot: (container: Element) => Root };
    const root = createRoot(document.getElementById('root')!);
    const click = async (selector: string) => {
      const element = document.querySelector(selector);
      expect(element).not.toBeNull();
      await act(async () => element!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    };
    try {
      await act(async () => root.render(<GitReviewView {...input} />));
      expect(input.onLoadFile).toHaveBeenCalledExactlyOnceWith(path);
      expect(document.querySelectorAll('[data-review-body="loading"]')).toHaveLength(1);
      input.files = { [path]: { state: 'error', error: 'Retry this diff' } };
      await act(async () => root.render(<GitReviewView {...input} />));
      expect(document.body.textContent).toContain('Retry this diff');
      await click('[data-review-body] button');
      expect(input.onLoadFile).toHaveBeenCalledTimes(2);
      input.files = props().files;
      await act(async () => root.render(<GitReviewView {...input} />));
      await click('[data-git-review-row][data-path="src/file-0.ts"]');
      expect(document.querySelector('[data-testid="git-review-draft-guard"]')?.textContent).toContain(
        'Discard the unsent comment and open another file?',
      );
      expect(document.querySelector('[data-review-path]')?.getAttribute('data-review-path')).toBe(path);
      await click('[data-testid="git-review-draft-keep"]');
      expect(document.querySelector('[data-testid="git-review-draft-guard"]')).toBeNull();
      expect(document.querySelector('[data-review-path]')?.getAttribute('data-review-path')).toBe(path);
      await click('[data-testid="git-review-comment-cancel"]');
      expect(input.onDraftChange).toHaveBeenCalledWith(false);
      expect(document.querySelectorAll('[data-review-body="measured"]')).toHaveLength(1);
      const button = (label: string) =>
        [...document.querySelectorAll('button')].find((element) => element.textContent === label)!;
      await act(async () => button('Previous file').click());
      expect(document.querySelector('[data-review-path]')?.getAttribute('data-review-path')).toBe(entries[298]!.path);
      await act(async () => button('Next file').click());
      expect(document.querySelector('[data-review-path]')?.getAttribute('data-review-path')).toBe(path);
      expect(button('Next file').disabled).toBe(true);
      await click('[data-git-review-row][data-path="src/file-0.ts"]');
      expect(button('Previous file').disabled).toBe(true);
      await act(async () =>
        document
          .querySelector('[data-git-review-row]')!
          .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })),
      );
      expect(document.querySelector('[data-review-path]')?.getAttribute('data-review-path')).toBe(entries[1]!.path);
      // Left closes the folder row and Right opens it again.
      const folderKey = async (key: string) =>
        act(async () =>
          document
            .querySelector('[data-dir="src"]')!
            .dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })),
        );
      await folderKey('ArrowLeft');
      expect(document.querySelector('[data-dir="src"]')?.getAttribute('aria-expanded')).toBe('false');
      expect(document.querySelectorAll('[data-git-review-row]')).toHaveLength(0);
      await folderKey('ArrowRight');
      expect(document.querySelectorAll('[data-git-review-row]').length).toBeGreaterThan(0);
      // The sidebar edge is a keyboard splitter, clamped to its bounds; double-click resets it.
      const resize = document.querySelector<HTMLElement>('[data-testid="git-review-browser-resize"]')!;
      const resizeKey = async (key: string) =>
        act(async () => resize.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })));
      expect(resize.getAttribute('aria-valuenow')).toBe('320');
      await resizeKey('ArrowRight');
      expect(resize.getAttribute('aria-valuenow')).toBe('336');
      await resizeKey('End');
      expect(resize.getAttribute('aria-valuenow')).toBe('640');
      await resizeKey('ArrowRight');
      expect(resize.getAttribute('aria-valuenow')).toBe('640');
      expect(
        document
          .querySelector<HTMLElement>('[data-testid="git-review-browser"]')
          ?.style.getPropertyValue('--browser-width'),
      ).toBe('640px');
      await act(async () => resize.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true })));
      expect(resize.getAttribute('aria-valuenow')).toBe('320');
      // Change the native input value and notify React through its delegated input listener.
      const search = document.querySelector('input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(search, 'file-299');
        search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      expect(document.querySelectorAll('[data-git-review-row]')).toHaveLength(1);
      expect(document.body.textContent).toContain('1 changed');
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(search, 'nope');
        search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      expect(document.querySelector('[data-testid="git-review-browser-no-match"]')?.textContent).toContain(
        'No paths match',
      );
      await act(async () => button('Clear filter').click());
      expect(document.querySelector('[data-testid="git-review-browser-no-match"]')).toBeNull();
      expect(document.querySelectorAll('[data-git-review-row]')).toHaveLength(300);
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('confirms Abort rebase in a dialog and offers Undo after Discard', async () => {
    const dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    // Radix Dialog reads these from the global scope.
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('MutationObserver', dom.window.MutationObserver);
    vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
    vi.stubGlobal('NodeFilter', dom.window.NodeFilter);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { createRoot } = requireWebFixture('react-dom/client') as { createRoot: (container: Element) => Root };
    const root = createRoot(document.getElementById('root')!);
    const click = async (selector: string) => {
      const element = document.querySelector(selector);
      expect(element).not.toBeNull();
      await act(async () => element!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    };
    try {
      const onSync = vi.fn();
      await act(async () =>
        root.render(
          <GitSyncBar
            {...props().sync}
            onSync={onSync}
            changes={{ branch: 'topic', added: 1, removed: 0, files: 1, rebase: { conflicts: ['a.ts'] } }}
          />,
        ),
      );
      await click('[data-testid="git-rebase-abort"]');
      expect(onSync).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="git-rebase-abort-dialog"]')).not.toBeNull();
      await click('[data-testid="git-rebase-abort-confirm"]');
      expect(onSync).toHaveBeenCalledExactlyOnceWith('abort-rebase');

      const input: GitReviewViewProps = {
        ...props(),
        summary: { state: 'ready', summary: { repository: true, files: [] } },
      };
      const onUndoDiscard = vi.fn();
      await act(async () => root.render(<GitReviewView {...input} discardedCount={2} onUndoDiscard={onUndoDiscard} />));
      expect(document.body.textContent).toContain('Discarded 2 comments');
      await click('[data-testid="git-review-discard-undo"]');
      expect(onUndoDiscard).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });

  it('guards focus jumps, lists queued comments, reports sends, retries the summary, and opens conflicts', async () => {
    const dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    // Radix Popover reads these from the global scope.
    vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
    vi.stubGlobal('MutationObserver', dom.window.MutationObserver);
    vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
    vi.stubGlobal('NodeFilter', dom.window.NodeFilter);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    const { createRoot } = requireWebFixture('react-dom/client') as { createRoot: (container: Element) => Root };
    const root = createRoot(document.getElementById('root')!);
    const click = async (selector: string) => {
      const element = document.querySelector(selector);
      expect(element).not.toBeNull();
      await act(async () => element!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    };
    const shownPath = () => document.querySelector('[data-review-path]')?.getAttribute('data-review-path');
    try {
      const first = entries[0]!.path;
      const second = entries[1]!.path;
      const input = props();
      input.initialDraft = { path: first, selection: { side: 'new', startLine: 1, endLine: 1, snippet: 'value' } };
      await act(async () => root.render(<GitReviewView {...input} />));
      await act(async () => root.render(<GitReviewView {...input} focus={{ path: second, at: 1 }} />));
      expect(document.querySelector('[data-testid="git-review-draft-guard"]')).not.toBeNull();
      expect(shownPath()).toBe(first);
      await click('[data-testid="git-review-draft-discard"]');
      expect(shownPath()).toBe(second);

      const onRemoveComment = vi.fn();
      const comment = { id: 'c1', path: first, relPath: first, startLine: 1, body: 'Fix this', snippet: 'value' };
      await act(async () =>
        root.render(<GitReviewView {...props()} comments={[comment]} onRemoveComment={onRemoveComment} />),
      );
      await click('[data-testid="git-review-comment-count"]');
      expect(document.querySelector('[data-testid="git-review-queued"]')?.textContent).toContain(`${first}:1`);
      await click('[data-testid="git-review-queued-open-c1"]');
      expect(shownPath()).toBe(first);
      await click('[data-testid="git-review-comment-count"]');
      await click('[aria-label="Remove comment"]');
      expect(onRemoveComment).toHaveBeenCalledExactlyOnceWith('c1');

      await act(async () => root.render(<GitReviewView {...props()} sentCount={3} />));
      expect(document.querySelector('[data-testid="git-review-comment-count"]')?.textContent).toBe(
        'Sent 3 comments to Po',
      );

      const onRetrySummary = vi.fn();
      await act(async () =>
        root.render(
          <GitReviewView
            {...props()}
            summary={{ state: 'error', error: 'git failed' }}
            onRetrySummary={onRetrySummary}
          />,
        ),
      );
      await click('[data-testid="git-review-retry"]');
      expect(onRetrySummary).toHaveBeenCalledOnce();

      const onPickConflict = vi.fn();
      await act(async () =>
        root.render(
          <GitSyncBar
            {...props().sync}
            changes={{ added: 1, removed: 0, files: 1, rebase: { conflicts: ['a.ts'], branch: 'topic' } }}
            onPickConflict={onPickConflict}
          />,
        ),
      );
      expect(document.body.textContent).toContain('Rebasing topic');
      expect(document.querySelector<HTMLButtonElement>('[data-testid="git-sync-rebase"]')?.disabled).toBe(true);
      await click('[data-testid="git-rebase-conflict"]');
      expect(onPickConflict).toHaveBeenCalledExactlyOnceWith('a.ts');
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });
});
