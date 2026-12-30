// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ detail: vi.fn() }));
vi.mock('react-native', () => {
  const Host = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  return { View: Host, Text: Host, ScrollView: Host };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/FilePreview.native', () => ({
  FilePreview: () => createElement('div', null, 'file preview'),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/filesApi.native', () => ({
  fetchFileDetail: calls.detail,
  deleteFile: vi.fn(),
  prepareFileSave: vi.fn(),
  saveFileContent: vi.fn(),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Button: ({
      children,
      onPress,
      accessibilityLabel,
      disabled,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
      disabled?: boolean;
    }) => createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel, disabled }, children),
    SegmentedControl: ({
      options,
      onValueChange,
    }: {
      options: { value: string; label: string }[];
      onValueChange: (value: string) => void;
    }) =>
      createElement(
        'div',
        null,
        options.map(({ value, label }) =>
          createElement('button', { key: value, onClick: () => onValueChange(value) }, label),
        ),
      ),
    Textarea: ({
      value,
      onChangeText,
      accessibilityLabel,
    }: {
      value: string;
      onChangeText: (text: string) => void;
      accessibilityLabel: string;
    }) =>
      createElement('textarea', {
        value,
        'aria-label': accessibilityLabel,
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      }),
    DropdownMenu: Host,
    DropdownMenuContent: Host,
    DropdownMenuItem: Host,
    DropdownMenuTrigger: Host,
    KebabIcon: Host,
    Label: Host,
    Sheet: Host,
    SheetBody: Host,
    SheetContent: Host,
    SheetHeader: Host,
    SheetTitle: Host,
    fontOf: () => '',
  };
});

import { FileDiff } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FileDiff.native';
import { FilePanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FilePanel.native';
import {
  addComment,
  files,
  storeDetail,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/filesStore.native';
import type { FileEditsDetailView, FileEditsDiffHunk } from '../../src/types/fileEditsApi';

const hunks: FileEditsDiffHunk[] = Array.from({ length: 3 }, (_, index) => ({
  start: 340 + index * 400,
  rows: Array.from({ length: 200 }, (_, offset) => {
    const line = 340 + index * 400 + offset;
    return [
      { marker: '-' as const, line, content: `const item${line} = false;` },
      { marker: '+' as const, line, content: `const item${line} = true;` },
    ];
  }).flat(),
}));
const detail: FileEditsDetailView = {
  path: '/repo/settings.ts',
  relPath: 'settings.ts',
  working: { content: 'source', hash: 'hash', unavailable: false },
  cumulative: { additions: 600, removals: 600, hunks },
  versions: [1, 2].map((index) => ({
    index,
    tool: 'edit',
    at: index,
    origin: 'tool',
    additions: 600,
    removals: 600,
    hunks,
  })),
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  files.reset();
  calls.detail.mockResolvedValue({ ok: true, detail });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const rows = (element: ParentNode = container) => element.querySelectorAll('button[aria-label^="comment on"]');
const button = (text: string, element: ParentNode = container) => {
  const found = [...element.querySelectorAll('button')].find((item) => item.textContent === text);
  expect(found, text).toBeDefined();
  return found!;
};
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
};
const renderPanel = async (filePath = detail.path) => {
  await act(async () =>
    root.render(
      createElement(FilePanel, {
        ...slotPropsFixture({ sessionId: 'one' }).props,
        filePath,
        relPath: detail.relPath,
      }),
    ),
  );
};

it('mounts only200 rows, preserves source boundaries and reveals all1200 without modifying source', async () => {
  await act(async () => root.render(createElement(FileDiff, { hunks, comment: vi.fn() })));
  expect(rows()).toHaveLength(200);
  expect(rows()[199]!.textContent).toContain('+ 439');
  expect(container.textContent).toContain('Showing 200 of 1,200 rows');
  for (const count of [400, 600, 800, 1000, 1200]) {
    await click(button('Show 200 more rows'));
    expect(rows()).toHaveLength(count);
  }
  expect(rows()[399]!.textContent).toContain('+ 539');
  expect(rows()[400]!.textContent).toContain('- 740');
  expect(rows()[1199]!.textContent).toContain('+ 1339');
  expect(container.textContent).toContain('Showing 1,200 of 1,200 rows');
  expect(container.textContent).not.toContain('more rows');
  expect(hunks.map((hunk) => hunk.rows.length)).toEqual([400, 400, 400]);
});

it('returns exact original single-line old/new anchors after disclosure across hunks', async () => {
  const comment = vi.fn();
  await act(async () => root.render(createElement(FileDiff, { hunks, comment })));
  await click(button('Show 200 more rows'));
  await click(container.querySelector<HTMLButtonElement>('[aria-label="comment on removed line 440"]')!);
  expect(comment).toHaveBeenLastCalledWith({
    side: 'old',
    startLine: 440,
    endLine: 440,
    snippet: 'const item440 = false;',
  });
  await click(button('Show 200 more rows'));
  await click(container.querySelector<HTMLButtonElement>('[aria-label="comment on new line 740"]')!);
  expect(comment).toHaveBeenLastCalledWith({
    side: 'new',
    startLine: 740,
    endLine: 740,
    snippet: 'const item740 = true;',
  });
});

it('handles a partial final page, context rows and empty hunks', async () => {
  const comment = vi.fn();
  await act(async () =>
    root.render(
      createElement(FileDiff, {
        hunks: [
          { start: 1, rows: [] },
          {
            start: 30,
            rows: Array.from({ length: 201 }, (_, index) => ({
              marker: ' ' as const,
              line: 30 + index,
              content: `row${index}`,
            })),
          },
        ],
        comment,
      }),
    ),
  );
  expect(rows()).toHaveLength(200);
  expect(container.textContent).not.toContain('line 1');
  await click(button('Show 1 more rows'));
  await click(container.querySelector<HTMLButtonElement>('[aria-label="comment on new line 230"]')!);
  expect(comment).toHaveBeenCalledWith({ side: 'new', startLine: 230, endLine: 230, snippet: 'row200' });
  await act(async () => root.render(createElement(FileDiff, { hunks: [], comment })));
  expect(rows()).toHaveLength(0);
  expect(container.textContent).toBe('');
});

it('keeps cumulative and version limits independent; version collapse and Preview remount reset counts, not queued comments', async () => {
  addComment('one', {
    id: 'hidden',
    path: detail.path,
    relPath: detail.relPath,
    side: 'old',
    startLine: 1195,
    endLine: 1195,
    snippet: 'const item1195 = false;',
    body: 'hidden row note',
  });
  await renderPanel();
  expect(container.textContent).toContain('file preview');
  await click(button('diff'));
  expect(rows()).toHaveLength(200);
  await click(button('Show 200 more rows'));
  await click(button('#2 edit +600 -600'));
  expect(rows()).toHaveLength(600);
  const diffs = () => [...container.querySelectorAll('[data-testid="file-diff"]')];
  await click(button('Show 200 more rows', diffs()[1]!));
  expect(diffs().map((item) => rows(item).length)).toEqual([400, 400]);
  await act(async () =>
    addComment('one', { id: 'other', path: detail.path, relPath: detail.relPath, snippet: '', body: 'another note' }),
  );
  expect(diffs().map((item) => rows(item).length)).toEqual([400, 400]);
  await click(button('#1 edit +600 -600'));
  expect(diffs().map((item) => rows(item).length)).toEqual([400, 200]);
  await click(button('#2 edit +600 -600'));
  expect(diffs().map((item) => rows(item).length)).toEqual([400, 200]);
  await click(button('#2 edit +600 -600'));
  expect(diffs()).toHaveLength(1);
  await click(button('#2 edit +600 -600'));
  expect(diffs().map((item) => rows(item).length)).toEqual([400, 200]);
  await click(button('preview'));
  await click(button('diff'));
  expect(diffs().map((item) => rows(item).length)).toEqual([200, 200]);
  expect(container.textContent).toContain('settings.ts:1195 · hidden row note');
  expect(files.select(files.store.state, 'one').comments).toHaveLength(2);
  expect(files.select(files.store.state, 'one').comments[0]).toMatchObject({
    side: 'old',
    startLine: 1195,
    endLine: 1195,
    snippet: 'const item1195 = false;',
  });
});

it('opens the actual review sheet from a revealed row and resets disclosure across file identity', async () => {
  await renderPanel();
  await click(button('diff'));
  await click(button('Show 200 more rows'));
  await click(container.querySelector<HTMLButtonElement>('[aria-label="comment on removed line 440"]')!);
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="quotation"]')!.value).toBe(
    'const item440 = false;',
  );
  await click(button('cancel'));
  const other = { ...detail, path: '/repo/other.ts' };
  storeDetail('one', other);
  calls.detail.mockResolvedValue({ ok: true, detail: other });
  await renderPanel(other.path);
  expect(rows()).toHaveLength(200);
});

it('sends hidden queued anchors and revealed comments without substituting visible row positions', async () => {
  const sendSessionFrame = vi.fn();
  for (const [side, line] of [
    ['old', 1195],
    ['new', 740],
  ] as const) {
    addComment('one', {
      id: `${side}-${line}`,
      path: detail.path,
      relPath: detail.relPath,
      side,
      startLine: line,
      endLine: line,
      snippet: `original snippet ${line}`,
      body: `note ${line}`,
    });
  }
  await act(async () =>
    root.render(
      createElement(FilePanel, {
        ...slotPropsFixture({ sessionId: 'one' }).props,
        sendSessionFrame,
        filePath: detail.path,
        relPath: detail.relPath,
      }),
    ),
  );
  await click(button('diff'));
  expect(container.querySelector('[aria-label="comment on removed line 1195"]')).toBeNull();
  await click(button('send review (2)'));
  expect(sendSessionFrame).toHaveBeenCalledWith('one', {
    type: 'follow_up',
    message:
      'I left 2 review comments on files you changed. Please address them.\n\n### settings.ts (removed line 1195)\n\n> original snippet 1195\n\nnote 1195\n\n### settings.ts:740\n\n> original snippet 740\n\nnote 740',
  });
  expect(files.select(files.store.state, 'one').comments).toEqual([]);
});
