/// <reference types="node" />
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Root } from '../../../../../packages/clients/po-web/node_modules/@types/react-dom/client';
import { GitReviewPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewPanel';
import * as changesStore from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore';
import { gitChanges } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore';
import {
  fetchReviewFile,
  fetchReviewSummary,
  type ReviewFileResult,
  type ReviewSummaryResult,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewApi';
import { gitReview } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewStore';

// Radix selects its layout effect when it loads, so portals only mount under the per-test JSDOM
// if a document exists at import time. Removed again below so nothing else sees it.
vi.hoisted(() => {
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true, writable: true });
});
Reflect.deleteProperty(globalThis, 'document');
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewApi', () => ({
  fetchReviewSummary: vi.fn(),
  fetchReviewFile: vi.fn(),
}));
const requireFixture = createRequire(new URL('../../../../../packages/clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom');
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const summary: ReviewSummaryResult = {
  ok: true,
  summary: {
    repository: true,
    files: [{ path: 'a.ts', status: 'modified', added: 1, removed: 0 }],
  },
};
const file = (content: string): ReviewFileResult => ({
  ok: true,
  diff: {
    path: 'a.ts',
    hunks: [{ start: 1, rows: [{ marker: '+', line: 1, content }] }],
  },
});

describe('Git review panel requests (simulated DOM, not layout)', () => {
  let dom: InstanceType<typeof JSDOM>;
  let root: Root;
  let summaries: ReturnType<typeof deferred<ReviewSummaryResult>>[];
  let files: ReturnType<typeof deferred<ReviewFileResult>>[];
  let fixture = slotPropsFixture({ sessionId: 'panel-a' });
  const render = async (sessionId: string | null = 'panel-a') =>
    act(async () => root.render(<GitReviewPanel {...fixture.props} sessionId={sessionId} />));
  const click = async (selector: string) => {
    const element = document.querySelector(selector);
    expect(element).not.toBeNull();
    await act(async () => element!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
  };
  const change = async (added: number) =>
    act(async () => {
      gitChanges.update('panel-a', (current) => ({
        ...current,
        changes: { branch: 'topic', added, removed: 0, files: 1 },
      }));
    });
  const pending = async (sessionId: string, value: string | undefined) =>
    act(async () => {
      gitChanges.update(sessionId, (current) => ({ ...current, pending: value }));
    });
  beforeEach(() => {
    vi.clearAllMocks();
    fixture = slotPropsFixture({ sessionId: 'panel-a' });
    summaries = [];
    files = [];
    vi.mocked(fetchReviewSummary).mockImplementation(() => {
      const request = deferred<ReviewSummaryResult>();
      summaries.push(request);
      return request.promise;
    });
    vi.mocked(fetchReviewFile).mockImplementation(() => {
      const request = deferred<ReviewFileResult>();
      files.push(request);
      return request.promise;
    });
    dom = new JSDOM('<div id="root"></div>');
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
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom.window.HTMLElement.prototype.scrollIntoView = vi.fn();
    const { createRoot } = requireFixture('react-dom/client') as {
      createRoot: (element: Element) => Root;
    };
    root = createRoot(document.getElementById('root')!);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    for (const id of ['panel-a', 'panel-b']) {
      gitChanges.drop(id);
      gitReview.drop(id);
    }
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('refetches on session switch, Refresh and sync end, never on count notifications', async () => {
    await render();
    await render('panel-b');
    expect(vi.mocked(fetchReviewSummary).mock.calls[0]![1]!.aborted).toBe(true);
    await act(async () => summaries[1]!.resolve(summary));
    await act(async () => summaries[0]!.resolve({ ok: false, error: 'stale session' }));
    expect(document.body.textContent).not.toContain('stale session');
    await render();
    await change(2);
    await change(3);
    expect(fetchReviewSummary).toHaveBeenCalledTimes(3);
    await pending('panel-a', 'pulling');
    expect(fetchReviewSummary).toHaveBeenCalledTimes(3);
    await pending('panel-a', undefined);
    expect(fetchReviewSummary).toHaveBeenCalledTimes(4);
    expect(vi.mocked(fetchReviewSummary).mock.calls[2]![1]!.aborted).toBe(true);
    await act(async () => summaries[2]!.resolve(summary));
    expect(document.querySelector('[data-testid="git-review-loading"]')).not.toBeNull();
    await act(async () => summaries[3]!.resolve(summary));
    expect(document.querySelector('[data-review-path="a.ts"]')).not.toBeNull();
    await click('[data-testid="git-sync-refresh"]');
    expect(fetchReviewSummary).toHaveBeenCalledTimes(5);
    await act(async () => summaries[4]!.reject(new Error('Current summary failed')));
    expect(document.body.textContent).toContain('Current summary failed');
    // Leaving a session mid-sync is a session switch, not a finished sync: one fetch only.
    await pending('panel-a', 'pushing');
    await render('panel-b');
    expect(fetchReviewSummary).toHaveBeenCalledTimes(6);
    await render(null);
    expect(document.querySelector('[data-testid="git-review-panel"]')).toBeNull();
  });

  it('shares pending file loads and rejects old generations without clearing the new pending request', async () => {
    await render();
    await act(async () => summaries[0]!.resolve(summary));
    await click('[data-git-review-row]');
    await click('[data-git-review-row]');
    expect(fetchReviewFile).toHaveBeenCalledTimes(1);
    await click('[data-testid="git-sync-refresh"]');
    expect(vi.mocked(fetchReviewFile).mock.calls[0]![2]!.aborted).toBe(true);
    await act(async () => summaries[1]!.resolve(summary));
    expect(fetchReviewFile).toHaveBeenCalledTimes(2);
    await act(async () => files[0]!.resolve(file('STALE HUNK')));
    expect(document.body.textContent).not.toContain('STALE HUNK');
    await click('[data-git-review-row]');
    expect(fetchReviewFile).toHaveBeenCalledTimes(2);
    await act(async () => files[1]!.reject(new Error('Retry current generation')));
    expect(document.body.textContent).toContain('Retry current generation');
    await click('[data-review-body] button');
    expect(fetchReviewFile).toHaveBeenCalledTimes(3);
    await act(async () => files[2]!.resolve(file('CURRENT HUNK')));
    expect(document.body.textContent).toContain('CURRENT HUNK');
  });

  it('dismisses a rejected push, forces only on explicit request, and confirms aborting a paused rebase', async () => {
    const sync = vi.spyOn(changesStore, 'requestGitSync').mockImplementation(() => undefined);
    try {
      await act(async () =>
        gitChanges.update('panel-a', (current) => ({
          ...current,
          changes: { branch: 'topic', base: 'main', added: 1, removed: 0, files: 1 },
          error: 'Rejected',
          errorTarget: { action: 'push', forceRequired: true },
        })),
      );
      await render();
      await click('[data-testid="git-push-force-cancel"]');
      expect(sync).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="git-push-force-confirm"]')).toBeNull();
      await act(async () => gitChanges.update('panel-a', (current) => ({ ...current, error: 'Rejected again' })));
      await click('[data-testid="git-push-force"]');
      expect(sync).toHaveBeenCalledExactlyOnceWith('panel-a', 'push', true);
      await act(async () =>
        gitChanges.update('panel-a', (current) => ({
          ...current,
          error: undefined,
          errorTarget: undefined,
          changes: {
            branch: 'topic',
            base: 'main',
            added: 1,
            removed: 0,
            files: 1,
            rebase: { conflicts: ['src/a.ts'] },
          },
        })),
      );
      await click('[data-testid="git-rebase-abort"]');
      expect(document.querySelector('[data-testid="git-rebase-abort-dialog"]')?.textContent).toContain('Abort rebase?');
      expect(sync).toHaveBeenCalledTimes(1);
      await click('[data-testid="git-rebase-abort-confirm"]');
      expect(sync).toHaveBeenLastCalledWith('panel-a', 'abort-rebase');
      await click('[data-testid="git-rebase-ask-agent"]');
      expect(JSON.stringify(fixture.frames())).toContain('src/a.ts');
    } finally {
      sync.mockRestore();
    }
  });

  it('sends stored snippets from unseen files without fetching their diffs', async () => {
    gitReview.update('panel-a', () => ({
      comments: [
        {
          id: 'unseen',
          path: 'unseen.ts',
          relPath: 'unseen.ts',
          snippet: 'const unseen = true;',
          body: 'Keep the unseen snippet',
          side: 'new',
          startLine: 2,
          endLine: 2,
        },
      ],
    }));
    await render();
    await act(async () => summaries[0]!.resolve(summary));
    expect(fetchReviewFile).toHaveBeenCalledExactlyOnceWith('panel-a', 'a.ts', expect.any(AbortSignal));
    await click('[data-testid="git-review-send"]');
    expect(JSON.stringify(fixture.frames())).toContain('const unseen = true;');
    expect(JSON.stringify(fixture.frames())).toContain('Keep the unseen snippet');
    expect(gitReview.select(gitReview.store.state, 'panel-a').comments).toHaveLength(0);
    expect(fetchReviewFile).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'send'] as const)(
    'keeps draft input and the list through notifications until %s',
    async (ending) => {
      await render();
      await act(async () => summaries[0]!.resolve(summary));
      await click('[data-git-review-row]');
      await act(async () => files[0]!.resolve(file('current line')));
      await click('[data-diff-gutter="1"]');
      const textarea = document.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
          textarea,
          'Keep my draft',
        );
        textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      await change(2);
      await change(3);
      expect(fetchReviewSummary).toHaveBeenCalledTimes(1);
      expect(document.querySelector('textarea')).toBe(textarea);
      expect(textarea.value).toBe('Keep my draft');
      if (ending === 'cancel') await click('[data-testid="git-review-comment-cancel"]');
      else {
        await click('[data-testid="git-review-comment-add"]');
        await click('[data-testid="git-review-send"]');
        expect(fixture.frames()).toHaveLength(1);
        expect(JSON.stringify(fixture.frames())).toContain('Keep my draft');
        expect(gitReview.select(gitReview.store.state, 'panel-a').comments).toHaveLength(0);
      }
      expect(fetchReviewSummary).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-review-path="a.ts"]')).not.toBeNull();
    },
  );
});
