/// <reference types="node" />
import { createRequire } from 'node:module';

import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Root } from '../../../../../packages/clients/po-web/node_modules/@types/react-dom/client';
import {
  GitReviewView,
  type GitReviewViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewView.native';
import {
  selectReviewLine,
  reviewRangeRows,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewSelection';
import type { GitReviewFileDiff } from '../../src/types/gitReview';

vi.mock('react-native', () => {
  const Box = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    View: Box,
    ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-scroll': 'true' }, children),
    Text: Box,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
    }) => createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
  };
});
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
  useUnistyles: () => ({ theme: { scheme: 'dark', colors: {} } }),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Icon = () => null;
  return {
    fontOf: () => '',
    BranchIcon: Icon,
    ChevronRightIcon: Icon,
    MessageIcon: Icon,
    AlertIcon: Icon,
    SyntaxLine: ({ text }: { text: string }) => createElement('code', null, text),
    Textarea: Icon,
    Input: ({
      accessibilityLabel,
      value,
      onChangeText,
    }: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (text: string) => void;
    }) =>
      createElement('input', {
        'aria-label': accessibilityLabel,
        value,
        onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
      }),
    EmptyState: ({
      title,
      description,
      action,
    }: {
      title: ReactNode;
      description?: ReactNode;
      action?: { label: string; onAction: () => void };
    }) =>
      createElement(
        'div',
        null,
        title,
        description,
        action ? createElement('button', { onClick: action.onAction }, action.label) : null,
      ),
    Button: ({ children, onPress, disabled }: { children?: ReactNode; onPress?: () => void; disabled?: boolean }) =>
      createElement('button', { onClick: onPress, disabled }, children),
  };
});
const requireFixture = createRequire(new URL('../../../../../packages/clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom');
const file: GitReviewFileDiff = {
  path: 'large.ts',
  hunks: Array.from({ length: 3 }, (_, hunk) => ({
    start: 340 + hunk * 400,
    rows: Array.from({ length: 200 }, (_, index) => {
      const line = 340 + hunk * 400 + index;
      return [
        { line, marker: '-' as const, content: `old${line}` },
        { line, marker: '+' as const, content: `new${line}` },
      ];
    }).flat(),
  })),
};
let root: Root;
let dom: InstanceType<typeof JSDOM>;
let props: GitReviewViewProps;
const render = async () => act(async () => root.render(<GitReviewView {...props} />));
const click = async (label: string) => {
  const button = [...document.querySelectorAll('button')].find(
    (node) => node.textContent === label || node.getAttribute('aria-label') === label,
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
};
const visible = () => document.querySelectorAll('button[aria-label^="Select "]');
beforeEach(() => {
  dom = new JSDOM('<div id="root"></div>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = requireFixture('react-dom/client').createRoot(document.getElementById('root')!);
  props = {
    screen: 'file',
    activity: {},
    file,
    path: file.path,
    summary: {
      repository: true,
      files: [
        { path: file.path, status: 'modified', added: 600, removed: 600 },
        { path: 'other.ts', status: 'added', added: 1, removed: 0 },
      ],
    },
    comments: [
      {
        id: 'hidden',
        path: file.path,
        relPath: file.path,
        side: 'old',
        startLine: 1195,
        endLine: 1195,
        snippet: 'old1195',
        body: 'Hidden comment',
      },
    ],
    onScreen: (screen) => {
      props = { ...props, screen };
      void render();
    },
    onFile: vi.fn(),
    onLine: vi.fn(),
    onSync: vi.fn(),
    onForce: vi.fn(),
    onAbort: vi.fn(),
    onResolve: vi.fn(),
    onDismiss: vi.fn(),
    onComment: vi.fn(),
    onRemove: vi.fn(),
    onSend: vi.fn(),
    onDiscard: vi.fn(),
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
});

it('bounds initial rendering to200 and reveals all1200 original rows and final1339', async () => {
  await render();
  expect(visible()).toHaveLength(200);
  expect(document.body.textContent).toContain('200 of 1200 diff rows shown');
  expect(document.querySelector('code')!.textContent).toBe('old340');
  for (let i = 0; i < 5; i++) await click('Show 200 more rows');
  expect(visible()).toHaveLength(1200);
  expect(visible()[1199]!.getAttribute('aria-label')).toBe('Select new line 1339');
  expect(document.body.textContent).toContain('All diff rows shown');
  expect(document.body.textContent).toContain('Hidden comment');
});
it('keeps original side/range anchors across disclosure and resets only for file/diff identity', async () => {
  props.onLine = (row) => {
    props = { ...props, selection: selectReviewLine(props.selection, row).range };
    void render();
  };
  await render();
  await click('Select new line 439');
  await click('Show 200 more rows');
  await click('Select new line 442');
  expect(props.selection).toEqual({ side: 'new', startLine: 439, endLine: 442 });
  expect(
    reviewRangeRows(
      file.hunks.flatMap((hunk) => hunk.rows),
      props.selection!,
    )
      .map((row) => row.content)
      .join('\n'),
  ).toBe('new439\nnew440\nnew441\nnew442');
  props = { ...props, comments: [...props.comments] };
  await render();
  expect(visible()).toHaveLength(400);
  props = { ...props, file: { ...file, hunks: [...file.hunks] } };
  await render();
  expect(visible()).toHaveLength(200);
  await click('Show 200 more rows');
  props = { ...props, path: 'other.ts', file: { ...file, path: 'other.ts' } };
  await render();
  expect(visible()).toHaveLength(200);
});
it('filters the changed files by path and offers to clear a search that matches nothing', async () => {
  props = { ...props, screen: 'changes' };
  await render();
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search paths"]')!;
  const type = async (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(search, text);
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  await type('OTHER');
  expect(document.body.textContent).toContain('1 files');
  expect(document.body.textContent).not.toContain('large.ts');
  await type('nothing-here');
  expect(document.body.textContent).toContain('No paths match');
  await click('Clear filter');
  expect(document.body.textContent).toContain('large.ts');
});
it('keeps hidden queued old-side comments reachable through Review without revealing rows', async () => {
  await render();
  expect(document.body.textContent).not.toContain('Hidden comment');
  await click('Review queued comments');
  expect(document.body.textContent).toContain('Hidden comment');
  expect(document.body.textContent).toContain('Line 1195');
  await click('File diff');
  expect(visible()).toHaveLength(200);
  await click('Next');
  expect(props.onFile).toHaveBeenLastCalledWith('other.ts');
  props = { ...props, path: 'other.ts', file: { path: 'other.ts', hunks: [] } };
  await render();
  await click('Previous');
  expect(props.onFile).toHaveBeenLastCalledWith(file.path);
});

it('preserves loading, retry, binary and server-too-large states without a disclosure control', async () => {
  props = { ...props, file: undefined };
  await render();
  expect(document.body.textContent).toContain('Loading diff…');
  props = { ...props, error: 'Offline' };
  await render();
  expect(document.body.textContent).toContain('The diff could not be loaded');
  await click('Retry');
  expect(props.onFile).toHaveBeenCalledWith(file.path);
  props = { ...props, error: undefined, file: { ...file, binary: true } };
  await render();
  expect(document.body.textContent).toContain('Binary file');
  expect(visible()).toHaveLength(0);
  props = { ...props, file: { ...file, tooLarge: true } };
  await render();
  expect(document.body.textContent).toContain('Diff too large to display');
  expect(document.body.textContent).not.toContain('diff rows shown');
  props = { ...props, path: undefined, file: undefined };
  await render();
  expect(document.body.textContent).toContain('Loading diff…');
});
it('preserves loading/empty/non-repository changes and truncated file-list feedback', async () => {
  props = { ...props, screen: 'changes', summary: undefined };
  await render();
  expect(document.body.textContent).toContain('Loading changes…');
  props = { ...props, summaryError: 'Read failed', onRetrySummary: vi.fn() };
  await render();
  expect(document.body.textContent).toContain('Read failed');
  expect(document.body.textContent).not.toContain('Loading changes…');
  await click('Retry');
  expect(props.onRetrySummary).toHaveBeenCalledOnce();
  props = { ...props, summaryError: undefined };
  props = { ...props, summary: { repository: true, files: [] } };
  await render();
  expect(document.body.textContent).toContain('No changes yet');
  props = { ...props, summary: { repository: false, files: [] } };
  await render();
  expect(document.body.textContent).toContain('Not a Git checkout');
  props = {
    ...props,
    summary: {
      repository: true,
      truncated: true,
      files: [
        { path: 'added.ts', status: 'added', added: 1, removed: 0 },
        { path: 'new.ts', status: 'untracked', added: 1, removed: 0 },
        { path: file.path, status: 'modified', added: 600, removed: 600 },
        { path: 'logo.png', status: 'modified', added: 0, removed: 0, binary: true },
      ],
    },
  };
  await render();
  expect(document.body.textContent).toContain('The file list was truncated.');
  const logoRow = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('logo.png'));
  expect(logoRow?.textContent).toContain('Binary');
  expect(logoRow?.textContent).not.toContain('+0');
  const fileButton = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('large.ts'));
  await act(async () => fileButton!.click());
  expect(props.onFile).toHaveBeenCalledWith(file.path);
});
it('keeps sync, force, rebase and dismiss callbacks wired in the real changes View', async () => {
  props = {
    ...props,
    screen: 'changes',
    forceRequired: true,
    activity: {
      error: 'Push refused',
      pending: 'push',
      changes: {
        branch: 'topic',
        base: 'main',
        added: 0,
        removed: 0,
        files: 1,
        upstream: { ref: 'origin/topic', ahead: 1, behind: 0 },
      },
    },
  };
  await render();
  await click('Force push with lease');
  expect(props.onForce).toHaveBeenCalledOnce();
  await click('Dismiss');
  expect(props.onDismiss).toHaveBeenCalledOnce();
  props = {
    ...props,
    activity: {
      changes: {
        branch: 'topic',
        base: 'main',
        added: 0,
        removed: 0,
        files: 1,
        upstream: { ref: 'origin/topic', ahead: 1, behind: 0 },
      },
    },
  };
  await render();
  await click('Pull');
  await click('Push');
  await click('Rebase');
  expect(props.onSync).toHaveBeenCalledTimes(3);
  props = {
    ...props,
    forceRequired: false,
    activity: {
      error: 'Conflict',
      changes: { added: 0, removed: 0, files: 1, rebase: { conflicts: ['large.ts'], branch: 'topic' } },
    },
  };
  await render();
  expect(document.body.textContent).toContain('Rebasing topic');
  const pull = [...document.querySelectorAll('button')].find((node) => node.textContent === 'Pull');
  expect(pull?.disabled === true || pull?.getAttribute('aria-disabled') === 'true').toBe(true);
  await click('Ask Po to resolve');
  await click('Abort rebase');
  expect(props.onResolve).toHaveBeenCalledOnce();
  expect(props.onAbort).toHaveBeenCalledOnce();
  await click('large.ts');
  expect(props.onFile).toHaveBeenCalledWith('large.ts');
});

it('offers the phone a direct recovery for auth and dirty-tree sync failures', async () => {
  const onAskToCommit = vi.fn();
  const onOpenSettings = vi.fn();
  const changes = { branch: 'topic', base: 'main', added: 0, removed: 0, files: 1 };
  props = {
    ...props,
    screen: 'changes',
    forceRequired: false,
    onAskToCommit,
    onOpenSettings,
    activity: { error: 'Rebase refused', errorTarget: { action: 'rebase', code: 'worktree_dirty' }, changes },
  };
  await render();
  expect(document.body.textContent).not.toContain('Open Git remote settings');
  await click('Ask Po to stash or commit');
  expect(onAskToCommit).toHaveBeenCalledOnce();
  props = {
    ...props,
    activity: { error: 'Pull refused', errorTarget: { action: 'pull', code: 'auth_failed' }, changes },
  };
  await render();
  expect(document.body.textContent).not.toContain('Ask Po to stash or commit');
  await click('Open Git remote settings');
  expect(onOpenSettings).toHaveBeenCalledOnce();
});
it('indexes multiple same-anchor comments without losing file comments or review actions', async () => {
  props = {
    ...props,
    file: { path: file.path, hunks: [{ start: 1, rows: [{ marker: '+', line: 1, content: '' }] }] },
    comments: [
      { id: 'a', path: file.path, relPath: file.path, side: 'new', startLine: 1, body: 'First', snippet: '' },
      {
        id: 'b',
        path: file.path,
        relPath: file.path,
        side: 'new',
        startLine: 1,
        endLine: 2,
        body: 'Range',
        snippet: 'new',
      },
      {
        id: 'c',
        path: file.path,
        relPath: file.path,
        side: 'new',
        startLine: 1,
        endLine: 1,
        body: 'Second',
        snippet: '',
      },
      { id: 'd', path: file.path, relPath: file.path, body: 'File-level', snippet: '' },
    ],
  };
  await render();
  expect(document.body.textContent).toContain('First');
  expect(document.body.textContent).toContain('Second');
  expect(document.body.textContent).toContain('Queued file comment');
  await click('Comment on file');
  expect(props.onComment).toHaveBeenCalledOnce();
  await click('Review queued comments');
  expect(document.body.textContent).toContain('Lines 1 to 2');
  await click('Send review');
  expect(props.onSend).toHaveBeenCalledOnce();
  await click('Discard');
  expect(props.onDiscard).toHaveBeenCalledOnce();
  await click('Remove');
  expect(props.onRemove).toHaveBeenCalledWith('a');
  await click('Changes');
  expect(props.screen).toBe('changes');
});
it('renders side-less inline comments and announces selection on a short diff without a row count', async () => {
  props = {
    ...props,
    file: { path: file.path, hunks: [{ start: 1, rows: [{ marker: '+', line: 1, content: 'x' }] }] },
    comments: [{ id: 'a', path: file.path, relPath: file.path, startLine: 1, body: 'No side', snippet: '' }],
    selection: { side: 'new', startLine: 1, endLine: 1 },
  };
  await render();
  expect(document.body.textContent).toContain('No side');
  expect(document.body.textContent).toContain('new line 1 selected');
  expect(document.body.textContent).not.toContain('diff rows shown');
});

it('starts a new scroll surface for screen changes and Previous/Next paths, but retains it during disclosure', async () => {
  await render();
  const scroller = () => document.querySelector('[data-scroll]');
  const initial = scroller();
  await click('Show 200 more rows');
  expect(scroller()).toBe(initial);
  await click('Review queued comments');
  expect(scroller()).not.toBe(initial);
  const reviewScroll = scroller();
  await click('File diff');
  expect(scroller()).not.toBe(reviewScroll);
  expect(visible()).toHaveLength(400);
  const fileScroll = scroller();
  props = { ...props, path: 'other.ts', file: { ...file, path: 'other.ts' } };
  await render();
  expect(scroller()).not.toBe(fileScroll);
  expect(visible()).toHaveLength(200);
});
