/// <reference types="node" />
import { createRequire } from 'node:module';

import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Root } from '../../../../../packages/clients/po-web/node_modules/@types/react-dom/client';
import {
  WorktreesPanel,
  WorktreesPanelView,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/WorktreesPanel';
import { gitChanges } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore';
import * as worktreeStore from '../../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore';
import { worktreeActivity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore';
import gitGroup from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/git.web';
import { WorktreeCreateView } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorktreeCreateDialog';
import { WorktreesActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/WorktreesActivitySection';
import reviewBinding from '../../src/extensions/workspaces/sessions/(frontend)/leader/review.web';
import { RunWorktreeToolMessageView } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/RunWorktreeToolMessage';

// This check owns the dock body, not the panels its buttons launch.
// Radix selects its layout effect when it loads, so portals only mount under the per-test JSDOM
// if a document exists at import time. Removed again below so nothing else sees it.
vi.hoisted(() => {
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true, writable: true });
});
Reflect.deleteProperty(globalThis, 'document');
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewPanel', () => ({
  reviewTab: () => ({ id: 'git-review', label: 'review', panel: () => null }),
}));
const SESSION = 'git-activity-test';

afterEach(() => {
  gitChanges.drop(SESSION);
  worktreeActivity.drop(SESSION);
});

describe('Git activity group', () => {
  it.each(['feat/git', 'wt/fix-auth'])('shows %s and its diff without child worktrees', (branch) => {
    gitChanges.update(SESSION, (current) => ({
      ...current,
      changes: { branch, base: 'origin/main', added: 64, removed: 12, files: 4 },
    }));
    const rendered = renderPlugin(WorktreesActivitySection, slotPropsFixture({ sessionId: SESSION }).props);
    expect(rendered.error).toBeUndefined();
    const markup = rendered.html;
    expect(markup).toContain(branch);
    expect(markup).toContain('64 added, 12 removed vs origin/main');
    expect(markup).toContain('activity-diff-changes');
    expect(markup).toContain('Create a worktree');
    expect(markup).not.toContain('activity-git-worktrees');
  });

  it('keeps a clean worktree reviewable and never invents counts before a report', () => {
    const props = slotPropsFixture({ sessionId: SESSION }).props;
    expect(renderPlugin(WorktreesActivitySection, props).html).not.toContain('activity-diff-changes');
    gitChanges.update(SESSION, (current) => ({
      ...current,
      changes: { branch: 'wt/fix-auth', added: 0, removed: 0, files: 0 },
    }));
    const clean = renderPlugin(WorktreesActivitySection, props).html;
    expect(clean).toContain('0 added, 0 removed uncommitted');
    expect(clean).toContain('No changes yet');
    expect(clean).not.toContain('>+0<');
    expect(clean).not.toContain('>-0<');
    expect(renderPlugin(WorktreesActivitySection, { ...props, sessionId: null }).html).not.toContain(
      'activity-diff-changes',
    );
  });

  it('shows a top-level worktree only as the current branch, while keeping other worktrees listed', () => {
    gitChanges.update(SESSION, (current) => ({
      ...current,
      changes: { branch: 'wt/self', added: 3, removed: 1, files: 1 },
    }));
    worktreeActivity.update(SESSION, (current) => ({
      ...current,
      worktrees: [
        { id: 'self', branch: 'wt/self', path: '/self', sessionId: SESSION, orphaned: false, unowned: false },
        {
          id: 'child',
          branch: 'wt/child',
          path: '/child',
          sessionId: 'child-session',
          orphaned: false,
          unowned: false,
        },
      ],
    }));
    const rendered = renderPlugin(WorktreesActivitySection, slotPropsFixture({ sessionId: SESSION }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('3 added, 1 removed uncommitted');
    expect(rendered.html).not.toContain('activity-git-worktree-self');
    expect(rendered.html).toContain('activity-git-worktree-child');
  });

  it('tracks sync and worktree activity, and unsubscribes from both', () => {
    const source = gitGroup.activeSource!;
    const listener = vi.fn();
    const stop = source.subscribe(listener);
    expect(source.isActive(SESSION)).toBe(false);
    gitChanges.update(SESSION, (current) => ({ ...current, pending: 'pushing…' }));
    expect(source.isActive(SESSION)).toBe(true);
    gitChanges.update(SESSION, (current) => ({ ...current, pending: undefined }));
    worktreeActivity.update(SESSION, (current) => ({ ...current, pending: 'creating wt/one…' }));
    expect(source.isActive(SESSION)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    gitChanges.update(SESSION, (current) => ({ ...current, pending: 'pulling…' }));
    worktreeActivity.update(SESSION, (current) => ({ ...current, pending: undefined }));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('preserves the review shortcut separately from the worktrees heading', () => {
    expect(gitGroup.transientTab?.().id).toBe('git-worktrees');
    expect(reviewBinding.path.map((segment) => segment.key).join(' ')).toBe('g d');
    expect(reviewBinding.path[0]?.label).toBe('goal');
    const fixture = slotPropsFixture({ sessionId: SESSION });
    if ('run' in reviewBinding) reviewBinding.run(fixture.props);
    expect(fixture.actions).toEqual([{ action: 'openTransientTab', target: 'git-review' }]);
  });
});

describe('Worktree views', () => {
  const worktrees = [
    { id: 'one', branch: 'wt/one', path: '/one', sessionId: 'child', orphaned: false, unowned: false },
    { id: 'two', branch: 'wt/two', path: '/two', sessionId: null, orphaned: true, unowned: false },
    { id: 'three', branch: 'wt/three', path: '/three', sessionId: null, orphaned: false, unowned: true },
  ];
  it('groups worktrees and keeps a close refusal on its row', () => {
    const view = renderPlugin(WorktreesPanelView, {
      worktrees,
      error: 'Dirty worktree',
      closeErrorId: 'one',
      onOpen: () => undefined,
    });
    expect(view.error).toBeUndefined();
    for (const text of [
      'Working',
      'Needs a look',
      'need cleanup',
      'its folder is missing',
      'its session has ended',
      'Dirty worktree',
      'New worktree',
    ])
      expect(view.html).toContain(text);
    expect(view.html).toContain('git-worktree-close-one');
    expect(view.html).toContain('git-worktree-open-one');
    expect(view.html).toContain('git-worktree-error-open-one');
    expect(view.html).toContain('role="alert"');
    expect(view.html).not.toContain('git-worktree-open-two');
    expect(view.html).not.toContain('danger-outline');
  });
  it('offers one New worktree step in the empty card and hides it while the form is open', () => {
    const empty = renderPlugin(WorktreesPanelView, { worktrees: [], onNew: () => {} });
    expect(empty.error).toBeUndefined();
    expect(empty.html).toContain('git-worktrees-empty');
    expect(empty.html.match(/>New worktree</gu)).toHaveLength(1);
    const withForm = renderPlugin(WorktreesPanelView, { worktrees: [], onNew: () => {}, form: <form /> });
    expect(withForm.html).not.toContain('>New worktree<');
  });
  it('shows a requested branch while starting without inventing a path or Close action', () => {
    const view = renderPlugin(WorktreesPanelView, {
      worktrees: [],
      startingBranch: 'wt/requested',
      pending: 'starting session…',
    });
    expect(view.error).toBeUndefined();
    expect(view.html).toContain('wt/requested');
    expect(view.html).toContain('Starting session...');
    expect(view.html).not.toContain('git-worktree-close-');
    expect(view.html).not.toContain('No worktrees yet');
  });
  it('shows create labels, backend errors and busy state', () => {
    const view = renderPlugin(WorktreeCreateView, {
      branch: 'wt/one',
      baseRef: '',
      busy: true,
      error: 'Backend refusal',
    });
    expect(view.error).toBeUndefined();
    for (const text of [
      'Create a worktree session',
      'Branch',
      'Start from',
      'Cancel',
      'Creating worktree...',
      'Backend refusal',
    ])
      expect(view.html).toContain(text);
    expect(view.html).toContain('disabled');
  });
  it('swaps the error for a copyable Rift install when the CLI is missing', () => {
    const view = renderPlugin(WorktreeCreateView, {
      branch: 'wt/one',
      baseRef: '',
      error: 'raw backend text',
      riftMissing: true,
    });
    expect(view.error).toBeUndefined();
    expect(view.html).toContain('rift-install-notice');
    expect(view.html).toContain('npm install -g rift-snapshot');
    expect(view.html).toContain('Try again');
    expect(view.html).not.toContain('raw backend text');
  });
  it.each([
    ['spawn_worktree', true, false, 'is creating', 'Running'],
    ['spawn_worktree', false, false, 'created', 'Completed'],
    ['close_worktree', false, true, 'could not close', 'Failed'],
    ['list', true, false, 'is listing', 'Running'],
  ])('uses the correct outcome tense for %s', (action, running, isError, outcome, badge) => {
    const view = renderPlugin(RunWorktreeToolMessageView, {
      action,
      subject: 'wt/one',
      running,
      isError,
      output: 'first failure line\nraw detail',
    });
    expect(view.error).toBeUndefined();
    expect(view.html).toContain(outcome);
    expect(view.html).toContain(badge);
    expect(view.html).not.toContain('raw detail');
    if (isError) expect(view.html).toContain('first failure line');
  });
  it('renders real tool list output as a table without dropping relationships', () => {
    const view = renderPlugin(RunWorktreeToolMessageView, {
      action: 'list',
      defaultExpanded: true,
      output: '1 worktree(s):\na1b2  wt/one  running  (parent)  /one',
    });
    expect(view.error).toBeUndefined();
    for (const text of ['table', 'Branch', 'Path', 'Status', 'wt/one', '(parent)', '/one', '1 worktree'])
      expect(view.html).toContain(text);
  });
  it('humanizes a dirty-close refusal and offers no empty Details', () => {
    const dirty = renderPlugin(RunWorktreeToolMessageView, {
      action: 'close_worktree',
      subject: 'feat/x',
      isError: true,
      output: 'Worktree has uncommitted changes; pass force: true to discard them.',
    });
    expect(dirty.html).toContain('the worktree has uncommitted changes');
    expect(dirty.html).not.toContain('pass force');
    expect(dirty.html).toContain('data-testid="tool-expand"');
    const quiet = renderPlugin(RunWorktreeToolMessageView, { action: 'prune', output: '' });
    expect(quiet.html).not.toContain('data-testid="tool-expand"');
  });
});

describe('Worktrees panel interactions (simulated DOM, not layout)', () => {
  it('reveals creation, shows a requested branch while pending, then drops it on failure or arrival', async () => {
    const requireFixture = createRequire(
      new URL('../../../../../packages/clients/po-web/package.json', import.meta.url),
    );
    const { JSDOM } = requireFixture('jsdom');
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
    const { createRoot } = requireFixture('react-dom/client') as { createRoot: (element: Element) => Root };
    const root = createRoot(document.getElementById('root')!);
    const create = vi.spyOn(worktreeStore, 'requestWorktreeCreate').mockImplementation(() => {});
    const close = vi.spyOn(worktreeStore, 'requestWorktreeClose').mockImplementation(() => {});
    const fixture = slotPropsFixture({ sessionId: SESSION });
    const click = async (element: Element) =>
      act(async () => {
        element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });
    try {
      await act(async () => root.render(<WorktreesPanel {...fixture.props} />));
      expect(document.querySelector('form')).toBeNull();
      await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'New worktree')!);
      expect(document.querySelector('form')).not.toBeNull();
      const input = document.querySelector('[data-testid="git-worktree-branch"]') as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(input, 'wt/requested');
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      await act(async () =>
        document
          .querySelector('form')!
          .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(create).toHaveBeenCalledWith(SESSION, 'wt/requested', '', undefined);
      await act(async () =>
        worktreeActivity.update(SESSION, (current) => ({ ...current, pending: 'starting session…' })),
      );
      const starting = document.querySelector('[data-testid="git-worktree-starting"]');
      expect(starting?.textContent).toContain('wt/requested');
      expect(starting?.querySelector('button')).toBeNull();
      await act(async () =>
        worktreeActivity.update(SESSION, (current) => ({
          ...current,
          pending: undefined,
          error: 'Backend refusal',
          errorTarget: { action: 'create' },
        })),
      );
      expect(document.querySelector('[data-testid="git-worktree-starting"]')).toBeNull();
      expect(document.querySelector('form')?.textContent).toContain('Backend refusal');
      await act(async () =>
        document
          .querySelector('form')!
          .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })),
      );
      await act(async () =>
        worktreeActivity.update(SESSION, (current) => ({
          ...current,
          pending: 'starting session…',
          error: undefined,
          errorTarget: undefined,
        })),
      );
      await act(async () =>
        worktreeActivity.update(SESSION, () => ({
          worktrees: [
            { id: 'real', branch: 'wt/requested', path: '/real', sessionId: 'child', orphaned: false, unowned: false },
          ],
          pending: undefined,
          error: undefined,
        })),
      );
      expect(document.querySelector('[data-testid="git-worktree-starting"]')).toBeNull();
      expect(document.body.textContent).toContain('/real');
      // A finished create folds the form away; the failed one above kept it open with its error.
      expect(document.querySelector('form')).toBeNull();
      await click(document.querySelector('[data-testid="git-worktree-close-real"]')!);
      // Closing stops a session and removes a checkout, so it waits for the dialog's confirm.
      expect(close).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="git-worktree-close-dialog"]')?.textContent).toContain('/real');
      await click(document.querySelector('[data-testid="git-worktree-close-confirm"]')!);
      expect(close).toHaveBeenCalledWith(SESSION, 'real');
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
      create.mockRestore();
      close.mockRestore();
    }
  });
});
