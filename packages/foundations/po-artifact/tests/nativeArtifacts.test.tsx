import { bindNativeByteCodec, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { createElement, useRef, useState, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  list: vi.fn(),
  content: vi.fn(),
  media: vi.fn(),
  move: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (callback: unknown) => callback,
  useRef: vi.fn((await original<typeof import('react')>()).useRef),
  useState: vi.fn((await original<typeof import('react')>()).useState),
  useEffect: (effect: () => void | (() => void)) => runtime.effects.push(effect),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native', async (original) => ({
  ...(await original<typeof import('../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi.native')>()),
  moveArtifactToSpace: runtime.move,
  fetchArtifactPreview: vi.fn(),
  fetchArtifactMedia: runtime.media,
}));
vi.mock('../generated/client.native', () => ({
  api: { session: () => ({ list: runtime.list, content: runtime.content }) },
}));
vi.mock('react-native', () => ({
  Image: () => createElement('img'),
  View: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
  Text: ({ children }: { children?: unknown }) => createElement('span', null, children as never),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
// The shared browser and viewer are tested in po-native-components; here they only receive the artifact wiring.
vi.mock('@agimon-ai/po-native-components', async () => ({
  ...(await import('@agimon-ai/po-web-components/text')),
  ActivityIcon: () => null,
  ArrowUpRightIcon: () => null,
  Button: () => null,
  ChevronDownIcon: () => null,
  Dot: () => null,
  EmptyState: () => null,
  FileIcon: () => null,
  FileList: () => null,
  FileViewer: () => null,
  FolderIcon: () => null,
  ImageIcon: () => null,
  InfoStrip: () => null,
  Input: () => null,
  KebabIcon: () => null,
  LoadingState: () => null,
  SectionLabel: () => null,
  Sheet: () => null,
  SheetBody: () => null,
  SheetContent: () => null,
  SheetHeader: () => null,
  SheetTitle: () => null,
  useBoundedFileSave: () => ({ canSave: false, saving: false, save: vi.fn(), cancel: vi.fn() }),
  fontOf: () => '',
}));

import type { FileListProps, FileViewerProps } from '@agimon-ai/po-native-components';

import { ArtifactReadError } from '../src/dataTypes/artifactPreviewErrors';
import { useArtifacts } from '../src/extensions/workspaces/sessions/(frontend)/_components/artifactHooks.native';
import {
  ArtifactPanel,
  artifactTab,
} from '../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactPanel.native';
import { ArtifactsPanel } from '../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsPanel.native';
import { nativeArtifactBrowse } from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsBrowseStore.native';
import {
  artifactLayout,
  artifactActivitySource,
  artifactMoveNotice,
  artifactSeen,
  unviewedArtifactCount,
  artifacts,
  artifactsChannel,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore.native';
import fileLinks from '../src/extensions/workspaces/sessions/(frontend)/file-links/artifacts.native';

const items = [
  { path: 'one/brief.md', name: 'brief.md', size: 10, modifiedAt: 400 },
  { path: 'two/brief.md', name: 'brief.md', size: 20, modifiedAt: 300 },
  { path: 'third.txt', name: 'third.txt', size: 30, modifiedAt: 200 },
  { path: 'fourth.txt', name: 'fourth.txt', size: 40, modifiedAt: 100 },
];

afterEach(() => {
  artifacts.reset();
  artifactLayout.reset();
  artifactSeen.reset();
  nativeArtifactBrowse.reset();
  runtime.effects.length = 0;
  vi.clearAllMocks();
});

describe('native artifacts', () => {
  it('wires the browser filters, tree, selection and route, retaining only layout across mounts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 9, 18, 12));
    artifactsChannel.apply('one', { items });
    const openTransientTab = vi.fn();
    const root = ArtifactsPanel({ sessionId: 'one', openTransientTab } as never);
    const other = ArtifactsPanel({ sessionId: 'two', openTransientTab } as never);
    expect(root.key).toBe('one');
    expect(other.key).toBe('two');
    let values: unknown[] = [];
    let cursor = 0;
    vi.mocked(useState).mockImplementation(((initial: unknown) => {
      const index = cursor++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [
        values[index],
        (next: unknown) => {
          values[index] = typeof next === 'function' ? next(values[index]) : next;
        },
      ];
    }) as never);
    const render = () => {
      cursor = 0;
      const tree = (root.type as (props: typeof root.props) => ReactElement)(root.props);
      return tree.props as FileListProps;
    };
    let cleanupClock: void | (() => void) = undefined;
    try {
      let list = render();
      cleanupClock = runtime.effects.at(-1)?.();
      expect(list.browser?.layout).toBe('tree');
      expect(list.browser?.rows[0]).toMatchObject({ kind: 'dir', path: 'one', open: false });
      list.browser!.onToggleDirectory('one');
      expect(render().browser!.rows[0]).toMatchObject({ open: true });
      list.browser!.onToggleDirectory('one');
      list.browser!.onSelect(items[0]);
      list = render();
      expect(list.browser!.selected).toEqual(items[0]);
      list.onOpen(list.browser!.selected!.path);
      expect(openTransientTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: artifactTab('one', items[0].path).id }),
      );
      artifactsChannel.apply('one', { items: items.filter((item) => item.path !== items[0].path) });
      expect(render().browser!.selected).toBeUndefined();
      artifactsChannel.apply('one', { items });
      expect(render().browser!.selected).toBeUndefined();
      list.browser!.onSelect(items[0]);
      list.browser!.onCloseSelection();
      expect(render().browser!.selected).toBeUndefined();
      list.browser!.onQueryChange('brief');
      list.browser!.onTypeChange('Markdown');
      list.browser!.onSortChange('size');
      list.browser!.onDirectionChange('desc');
      list = render();
      expect(list.items).toEqual([items[1], items[0]]);
      expect(list.browser!.rows[0]).toMatchObject({ kind: 'dir', path: 'one', open: true });
      list.browser!.onModifiedChange('today');
      expect(render().items).toEqual([]);
      list.browser!.onQueryChange('');
      list.browser!.onTypeChange('any');
      vi.setSystemTime(Date.now() + 1000);
      const live = { path: 'live.md', name: 'live.md', size: 1, modifiedAt: Date.now() };
      artifactsChannel.apply('one', { items: [...items, live] });
      expect(render().items).toEqual([live]);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      // Modified windows refresh on interaction or channel pushes, not a panel clock.
      expect(render().items).toEqual([live]);
      artifactsChannel.apply('one', { items: [...items, live] });
      expect(render().items).toEqual([]);
      artifactsChannel.apply('one', { items });
      list.browser!.onLayoutChange('grid');
      // A fresh browser mount has new local controls, but shares the in-memory layout.
      values = [];
      list = render();
      expect(list.browser).toMatchObject({
        layout: 'grid',
        query: '',
        type: 'any',
        modified: 'any',
        sort: 'name',
        direction: 'asc',
      });
      expect(list.browser!.selected).toBeUndefined();
      expect(list.items).toHaveLength(4);
    } finally {
      if (cleanupClock) cleanupClock();
      vi.useRealTimers();
      vi.mocked(useState).mockRestore();
    }
  });
  it('loads thumbnails only when viewable and bounded, aborting disposed and revision-stale reads', async () => {
    const image = { path: 'image.png', name: 'image.png', size: 10, modifiedAt: 1 };
    artifactsChannel.apply('one', { items: [image] });
    artifactLayout.update(() => 'grid');
    const root = ArtifactsPanel({ sessionId: 'one' } as never);
    vi.mocked(useState).mockImplementation(((initial: unknown) => [initial, vi.fn()]) as never);
    let list: FileListProps;
    try {
      const tree = (root.type as (props: typeof root.props) => ReactElement)(root.props);
      list = tree.props as typeof list;
      const thumbnail = list.browser!.renderImage!(image, false) as ReactElement<{
        active: boolean;
        item: typeof image;
      }>;
      const render = (active: boolean, item = image) =>
        (thumbnail.type as (props: typeof thumbnail.props) => ReactElement)({ ...thumbnail.props, active, item });
      render(false);
      runtime.effects.pop()!();
      expect(runtime.media).not.toHaveBeenCalled();
      render(true, { ...image, size: 5 * 1024 * 1024 + 1 });
      runtime.effects.pop()!();
      expect(runtime.media).not.toHaveBeenCalled();
      let resolve!: (media: { data: string; mimeType: string }) => void;
      runtime.media.mockReturnValue(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const update = vi.fn();
      vi.mocked(useState).mockReturnValue([undefined, update]);
      render(true);
      const cleanup = runtime.effects.pop()!();
      expect(runtime.media).toHaveBeenCalledWith('one', 'image.png', expect.any(AbortSignal), 'artifacts');
      if (cleanup) cleanup();
      expect(runtime.media.mock.calls[0][2].aborted).toBe(true);
      resolve({ data: 'AQ==', mimeType: 'image/png' });
      await Promise.resolve();
      expect(update).not.toHaveBeenCalled();
      runtime.media.mockResolvedValue({ data: 'AQ==', mimeType: 'image/png' });
      render(true);
      const visibleCleanup = runtime.effects.pop()!();
      await Promise.resolve();
      expect(update).toHaveBeenCalledWith('data:image/png;base64,AQ==');
      if (visibleCleanup) visibleCleanup();
      vi.mocked(useState).mockReturnValue(['data:image/png;base64,AQ==', update]);
      render(false);
      runtime.effects.pop()!();
      render(true);
      runtime.effects.pop()!();
      expect(runtime.media).toHaveBeenCalledTimes(2);
      const revised = list.browser!.renderImage!({ ...image, modifiedAt: 2 }, false) as typeof thumbnail;
      expect(revised.key).not.toBe(thumbnail.key);
      // A revision remount starts without the old URI and must read the new bytes.
      vi.mocked(useState).mockReturnValue([undefined, update]);
      (revised.type as (props: typeof revised.props) => ReactElement)({ ...revised.props, active: true });
      const revisedCleanup = runtime.effects.pop()!();
      expect(runtime.media).toHaveBeenCalledTimes(3);
      if (revisedCleanup) revisedCleanup();
    } finally {
      vi.mocked(useState).mockRestore();
    }
  });
  it('lists linked sessions in one Linked folder and reads them by session id', () => {
    artifactsChannel.apply('one', { items: [items[2]] });
    const openTransientTab = vi.fn();
    const root = ArtifactsPanel({ sessionId: 'one', openTransientTab } as never);
    const linked = {
      sessionId: 'one',
      items: [{ path: 'child/shot.png', name: 'shot.png', size: 5, modifiedAt: 50 }],
      linked: [{ id: 'child', name: 'Blog Post' }],
    };
    // The linked listing is the panel's second state, after the list's retry attempt.
    let cursor = 0;
    vi.mocked(useState).mockImplementation(((initial: unknown) => [
      cursor++ === 1 ? linked : typeof initial === 'function' ? initial() : initial,
      vi.fn(),
    ]) as never);
    try {
      const list = (root.type as (props: typeof root.props) => ReactElement)(root.props).props as FileListProps;
      expect(list.items.map((item) => item.path).sort()).toEqual(['Linked/Blog Post/shot.png', 'third.txt']);
      expect(list.browser!.totalCount).toBe(2);
      list.onOpen('Linked/Blog Post/shot.png');
      expect(openTransientTab).toHaveBeenCalledWith(
        expect.objectContaining({ id: artifactTab('one', 'child/shot.png', 'linked').id }),
      );
      list.onOpen('third.txt');
      expect(openTransientTab).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: artifactTab('one', 'third.txt').id }),
      );
      const shot = list.items.find((item) => item.name === 'shot.png')!;
      const thumbnail = list.browser!.renderImage!(shot, true) as ReactElement<{ scope: string; item: typeof shot }>;
      expect(thumbnail.props).toMatchObject({ scope: 'linked', item: { path: 'child/shot.png' } });
      // Effects run in call order: the session's own list, then its linked sessions.
      runtime.list.mockResolvedValue({ ok: true, data: { items: [] } });
      const cleanup = runtime.effects[1]!();
      expect(runtime.list).toHaveBeenCalledWith(expect.objectContaining({ query: { scope: 'linked' } }));
      if (cleanup) cleanup();
    } finally {
      vi.mocked(useState).mockRestore();
    }
  });
  it('keeps inventories session scoped, validates frames, and never signals background work', () => {
    expect(
      artifactsChannel.parse({ items: [{ path: '../escape', name: 'escape', size: 0, modifiedAt: 0 }] }),
    ).toBeNull();
    artifactsChannel.apply('one', { items: [...items].reverse() });
    expect(artifacts.select(artifacts.store.state, 'one').items).toEqual(items);
    expect(artifacts.select(artifacts.store.state, 'two').items).toEqual([]);
    expect(artifactActivitySource.isActive()).toBe(false);
    const listener = vi.fn();
    const unsubscribe = artifactActivitySource.subscribe(listener);
    artifactsChannel.apply('one', { items: [] });
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    listener.mockClear();
    artifactsChannel.apply('one', { items });
    expect(listener).not.toHaveBeenCalled();
    artifactsChannel.drop('one');
    expect(artifacts.select(artifacts.store.state, 'one').loaded).toBe(false);
  });

  it('opens session/path-scoped read-only tabs', () => {
    expect(artifactTab('one', 'a.md').id).not.toBe(artifactTab('two', 'a.md').id);
    expect(artifactTab('one', 'a.md').id).not.toBe(artifactTab('one', 'b.md').id);
    expect(artifactTab('one', 'a.md', 'temporary').id).not.toBe(artifactTab('one', 'a.md').id);
  });

  it('seeds the rail, fetches on grid mount, and aborts disposed reads without overwriting a newer channel frame', async () => {
    let resolve!: (value: unknown) => void;
    runtime.list.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    useArtifacts('one');
    const cleanup = runtime.effects.pop()!();
    artifactsChannel.apply('one', { items });
    resolve({ ok: true, data: { items: [] } });
    await new Promise((done) => setTimeout(done, 0));
    expect(artifacts.select(artifacts.store.state, 'one').items).toEqual(items);
    if (cleanup) cleanup();
    runtime.list.mockResolvedValue({ ok: true, data: { items: [] } });
    useArtifacts('one', true);
    const gridCleanup = runtime.effects.pop()!();
    const signal = runtime.list.mock.calls.at(-1)![0].signal as AbortSignal;
    if (gridCleanup) gridCleanup();
    expect(signal.aborted).toBe(true);
    await new Promise((done) => setTimeout(done, 0));
    expect(artifacts.select(artifacts.store.state, 'one').items).toEqual(items);
  });
});

it('offers session mentions with the same native resolver and five-item limit, leaving space references to po-space', () => {
  artifactsChannel.apply('one', {
    items: [...items, ...items.map((item) => ({ ...item, path: `more/${item.path}` }))],
  });
  expect(fileLinks.mentions!('one', 'one/brief')).toEqual([
    { path: 'artifact:more/one/brief.md', detail: 'Artifact' },
    { path: 'artifact:one/brief.md', detail: 'Artifact' },
  ]);
  expect(fileLinks.mentions!('one', '')).toHaveLength(5);
  expect(fileLinks.resolve('one', 'artifact:one/brief.md')?.id).toBe(artifactTab('one', 'one/brief.md').id);
  expect(fileLinks.resolve('one', 'artifact:host/one/brief.md')).toBeUndefined();
});

it.each([undefined, 'Source retained'])(
  'moves only session files into a chosen space, keeping failed previews and reporting partial results: %s',
  async (partial) => {
    artifactsChannel.apply('one', {
      items,
      spaces: [
        { id: 'personal', label: 'Personal' },
        { id: 'team', label: 'Team' },
      ],
    });
    const closeTransientTab = vi.fn();
    const openPage = vi.fn();
    let values: unknown[] = [];
    const refs: { current: unknown }[] = [];
    let cursor = 0;
    let refCursor = 0;
    vi.mocked(useState).mockImplementation(((initial: unknown) => {
      const index = cursor++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [
        values[index],
        (next: unknown) => {
          values[index] = next;
        },
      ];
    }) as never);
    vi.mocked(useRef).mockImplementation(
      ((initial: unknown) => refs[refCursor++] ?? (refs[refCursor - 1] = { current: initial })) as never,
    );
    const render = (scope = 'artifacts') => {
      cursor = 0;
      refCursor = 0;
      return ArtifactPanel({
        sessionId: 'one',
        path: items[0].path,
        scope,
        openTransientTab: vi.fn(),
        closeTransientTab,
        openPage,
      } as never).props as FileViewerProps;
    };
    const action = () =>
      render().actions as ReactElement<{
        spaces: { id: string }[];
        confirm?: boolean;
        pendingSpace?: string;
        error?: string;
        onAsk: () => void;
        onMove: (space: string) => void;
      }>;
    try {
      expect(render('temporary').actions).toBeUndefined();
      expect(action().props.spaces.map((space) => space.id)).toEqual(['personal', 'team']);
      action().props.onAsk();
      expect(action().props.confirm).toBe(true);
      runtime.move.mockRejectedValueOnce(new ArtifactReadError({ message: '/Users/x/brief.md exists', status: 409 }));
      action().props.onMove('team');
      expect(runtime.move).toHaveBeenLastCalledWith('one', items[0].path, 'team');
      expect(action().props.pendingSpace).toBe('team');
      await new Promise((done) => setTimeout(done, 0));
      expect(action().props.error).toBe('A file named brief.md is already in Team. Nothing was moved.');
      expect(closeTransientTab).not.toHaveBeenCalled();
      runtime.move.mockResolvedValueOnce({ path: items[0].path, reference: '@space:team/one/brief.md', partial });
      action().props.onMove('team');
      await new Promise((done) => setTimeout(done, 0));
      expect(artifactMoveNotice.select(artifactMoveNotice.store.state, 'one')).toEqual({
        path: items[0].path,
        space: 'Team',
        reference: '@space:team/one/brief.md',
        partial: Boolean(partial),
      });
      // No jump into the space: the notice offers it instead.
      expect(openPage).not.toHaveBeenCalled();
      if (partial) {
        expect(closeTransientTab).not.toHaveBeenCalled();
        const actionsGroup = render().actions as ReactElement<{ children: ReactElement[] }>;
        const receipt = actionsGroup.props.children[0] as ReactElement<{
          message: string;
          actionLabel?: string;
          dismissLabel?: string;
          onAction?: () => void;
          onDismiss?: () => void;
        }>;
        expect(receipt.props.message).toBe('brief.md is in Team. The session copy was kept.');
        expect(receipt.props.actionLabel).toBe('Open in Space');
        expect(receipt.props.dismissLabel).toBe('Dismiss');
        receipt.props.onAction?.();
        expect(openPage).toHaveBeenCalledWith('space', '@space:team/one/brief.md');
        receipt.props.onDismiss?.();
        expect(artifactMoveNotice.select(artifactMoveNotice.store.state, 'one')).toBeNull();
      } else {
        expect(closeTransientTab).toHaveBeenCalledWith(artifactTab('one', items[0].path).id);
      }
    } finally {
      vi.mocked(useState).mockRestore();
      vi.mocked(useRef).mockRestore();
      values = [];
      artifactMoveNotice.reset();
    }
  },
);

it('offers no move without po-space or without a session', () => {
  vi.mocked(useState).mockImplementation(((initial: unknown) => [initial, vi.fn()]) as never);
  vi.mocked(useRef).mockImplementation(((current: unknown) => ({ current })) as never);
  artifactsChannel.apply('one', { items });
  expect(
    (ArtifactPanel({ sessionId: 'one', path: items[0].path } as never).props as FileViewerProps).actions,
  ).toBeUndefined();
  const offline = ArtifactPanel({ sessionId: null, path: items[0].path } as never).props as FileViewerProps;
  expect(offline.unavailable).toBe('The session is unavailable.');
  expect(offline.actions).toBeUndefined();
  vi.mocked(useState).mockRestore();
  vi.mocked(useRef).mockRestore();
});

it.each([false, true])('marks artifacts on panel activation, with canvas fill: %s', (canvasInstalled) => {
  const sessionId = 'viewed-boards';
  const path = 'boards/map.canvas.json';
  const Board = () => null;
  const board = { id: 'author-board', label: 'Map', panel: Board };
  const author = { version: 1, createTab: vi.fn(), createCanvasTab: () => (canvasInstalled ? board : undefined) };
  const slotData: WebPluginSlotProps['slotData'] = (slot) => {
    const data = slot.slot === 'author.open-source' ? slot.parse?.(author) : undefined;
    return data == null ? [] : [{ pluginId: 'author', id: 'open-source', order: 0, data }];
  };
  artifactsChannel.apply(sessionId, { items: [] });
  artifactsChannel.apply(sessionId, { items: [{ path, name: 'map.canvas.json', size: 1, modifiedAt: 10 }] });

  const resolved = fileLinks.resolve(sessionId, `artifact:${path}`, slotData)!;
  const opened = fileLinks.openPath?.(sessionId, `artifact:${path}`, slotData);
  expect(opened?.id).toBe(resolved.id);
  expect(resolved.id).toBe(canvasInstalled ? board.id : artifactTab(sessionId, path).id);
  expect(unviewedArtifactCount(sessionId)).toBe(1);
  expect(runtime.effects).toHaveLength(0);

  for (const link of [fileLinks.resolve, fileLinks.openPath!]) {
    const temporary = link(sessionId, `temporary:${path}`, slotData);
    expect(temporary?.id).toBe(canvasInstalled ? board.id : artifactTab(sessionId, path, 'temporary').id);
    (temporary!.panel as (props: WebPluginSlotProps) => ReactElement)({ sessionId, slotData } as WebPluginSlotProps);
    expect(runtime.effects).toHaveLength(0);
  }

  const element = (resolved.panel as (props: WebPluginSlotProps) => ReactElement)({
    sessionId,
    slotData,
  } as WebPluginSlotProps);
  if (canvasInstalled) expect(element.type).toBe(Board);
  expect(runtime.effects).toHaveLength(1);
  expect(unviewedArtifactCount(sessionId)).toBe(1);
  runtime.effects[0]!();
  expect(unviewedArtifactCount(sessionId)).toBe(0);
});

it('opens non-folder artifact links in Author and falls back for kinds Author refuses', () => {
  const sessionId = 'author-routing';
  const authored = { id: 'author-tab', label: 'report.html', panel: () => null };
  const author = {
    version: 1,
    createTab: vi.fn(({ path }: { path: string }) => {
      if (path.endsWith('.pdf')) throw new Error('unsupported');
      return authored;
    }),
  };
  const slotData: WebPluginSlotProps['slotData'] = (slot) => {
    const data = slot.slot === 'author.open-source' ? slot.parse?.(author) : undefined;
    return data == null ? [] : [{ pluginId: 'author', id: 'open-source', order: 0, data }];
  };
  artifactsChannel.apply(sessionId, {
    items: [
      { path: 'approvals/x/report.html', name: 'report.html', size: 1, modifiedAt: 1 },
      { path: 'approvals/x/shot.png', name: 'shot.png', size: 1, modifiedAt: 1 },
      { path: 'doc.pdf', name: 'doc.pdf', size: 1, modifiedAt: 1 },
    ],
  });
  for (const link of [fileLinks.resolve, fileLinks.openPath!]) {
    expect(link(sessionId, 'artifact:approvals/x/report.html', slotData)?.id).toBe('author-tab');
    expect(link(sessionId, 'artifact:approvals/x/shot.png', slotData)?.id).toBe('author-tab');
    expect(link(sessionId, 'artifact:doc.pdf', slotData)?.id).toBe(artifactTab(sessionId, 'doc.pdf').id);
    expect(link(sessionId, 'artifact:approvals/x/', slotData)?.id).toBe(artifactTab(sessionId, 'approvals/x/').id);
  }
});

it('keeps temporary scope read-only, reads exact temporary bytes on Save, and loads scoped Markdown images', async () => {
  vi.mocked(useState).mockImplementation(((initial: unknown) => [initial, vi.fn()]) as never);
  vi.mocked(useRef).mockImplementation(((current: unknown) => ({ current })) as never);
  artifactsChannel.apply('s-temp', {
    items: [{ path: 'same.bin', name: 'same.bin', size: 12, modifiedAt: 100 }],
    spaces: [{ id: 'personal', label: 'Personal' }],
  });
  const artifactBytes = new TextEncoder().encode('ARTIFACT-BYTES');
  const temporaryBytes = new TextEncoder().encode('TEMPORARY-BYTES');
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  runtime.content.mockImplementation(
    async ({ query, headers }: { query: { path: string; scope?: string }; headers?: Record<string, string> }) => {
      const payload = query.path.endsWith('.png')
        ? pngBytes
        : query.scope === 'temporary'
          ? temporaryBytes
          : artifactBytes;
      const mime = query.path.endsWith('.png') ? 'image/png' : 'application/octet-stream';
      const match = /^bytes=(\d+)-(\d+)$/u.exec(headers?.Range ?? headers?.range ?? '');
      const start = match ? Number(match[1]) : 0;
      const end = match ? Math.min(Number(match[2]), payload.byteLength - 1) : payload.byteLength - 1;
      const slice = payload.slice(start, end + 1);
      return {
        ok: true,
        status: 206,
        response: new Response(slice, {
          status: 206,
          headers: {
            'accept-ranges': 'bytes',
            'content-type': mime,
            'content-range': `bytes ${start}-${end}/${payload.byteLength}`,
            'content-length': String(slice.byteLength),
            etag: `"${query.scope ?? 'artifacts'}-${query.path}"`,
          },
        }),
      };
    },
  );
  bindNativeByteCodec({
    encode: (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    decode: (input) => new Uint8Array(Buffer.from(input, 'base64')),
  });
  try {
    const tempViewer = ArtifactPanel({
      sessionId: 's-temp',
      path: 'same.bin',
      scope: 'temporary',
      openTransientTab: vi.fn(),
      closeTransientTab: vi.fn(),
    } as never).props as FileViewerProps;

    expect(tempViewer.actions).toBeUndefined();
    expect(tempViewer.note).toContain('Temporary scratch file (read-only)');
    const source = await tempViewer.prepareSave!(new AbortController().signal);
    const chunk = await source.read(0, source.size, new AbortController().signal);
    expect(new TextDecoder().decode(chunk)).toBe('TEMPORARY-BYTES');

    const mdViewer = ArtifactPanel({
      sessionId: 's-temp',
      path: 'docs/guide.md',
      scope: 'artifacts',
      openTransientTab: vi.fn(),
      closeTransientTab: vi.fn(),
    } as never).props as FileViewerProps;
    const relativeImg = await mdViewer.loadImage!('diagram.png');
    expect(relativeImg.url).toMatch(/^data:image\/png;base64,/);
    expect(runtime.content).toHaveBeenCalledWith(
      expect.objectContaining({ query: { preview: 'image', path: 'docs/diagram.png' } }),
    );
    const tempImg = await mdViewer.loadImage!('temporary:shots/preview.png');
    expect(tempImg.url).toMatch(/^data:image\/png;base64,/);
    expect(runtime.content).toHaveBeenCalledWith(
      expect.objectContaining({ query: { preview: 'image', path: 'shots/preview.png', scope: 'temporary' } }),
    );
  } finally {
    bindNativeByteCodec(undefined);
    vi.mocked(useState).mockRestore();
    vi.mocked(useRef).mockRestore();
  }
});
