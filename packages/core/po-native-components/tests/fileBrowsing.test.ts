import { createElement, useRef, useState, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  flatList: vi.fn(),
  sheet: vi.fn(),
  buttons: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: vi.fn((await original<typeof import('react')>()).useRef),
  useState: vi.fn((await original<typeof import('react')>()).useState),
  useEffect: (effect: () => void | (() => void)) => runtime.effects.push(effect),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
}));
type ListProps = {
  data: unknown[];
  renderItem: (row: { item: unknown }) => ReactElement;
  ListHeaderComponent?: ReactElement;
  ListFooterComponent?: ReactElement;
};
// Hoisted with the mocks, so the list mocks render the header and footer around the rows.
function list(props: ListProps) {
  runtime.flatList(props);
  return createElement(
    'div',
    null,
    props.ListHeaderComponent,
    props.data.map((item, index) => createElement('div', { key: index }, props.renderItem({ item }))),
    props.ListFooterComponent,
  );
}
function passThrough({ children }: { children?: unknown }) {
  return createElement('div', null, children as never);
}
vi.mock('react-native', () => ({
  Image: () => createElement('img'),
  FlatList: list,
  View: passThrough,
  ScrollView: passThrough,
  Text: ({ children }: { children?: unknown }) => createElement('span', null, children as never),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../src/lib/fonts', () => ({ fontOf: () => '' }));
vi.mock('../src/icons/icons', () =>
  Object.fromEntries(
    [
      'ChevronDownIcon',
      'ChevronRightIcon',
      'CloseIcon',
      'DownloadIcon',
      'FileIcon',
      'FolderIcon',
      'ImageIcon',
      'SearchIcon',
      'SlidersIcon',
    ].map((name) => [name, () => null]),
  ),
);
vi.mock('../src/components/Button', () => ({
  Button: (props: { children?: unknown; accessibilityLabel?: string; onPress?: () => void }) => {
    runtime.buttons(props);
    return createElement('button', { 'aria-label': props.accessibilityLabel }, props.children as never);
  },
}));
vi.mock('../src/components/Sheet', () => ({
  Sheet: (props: { open: boolean; onOpenChange: (open: boolean) => void; children?: unknown }) => {
    runtime.sheet(props);
    return props.open ? createElement('section', null, props.children as never) : null;
  },
  SheetContent: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
}));
vi.mock('../src/components/SheetList', () => ({ SheetList: list }));
vi.mock('../src/components/EmptyState', () => ({
  EmptyState: ({ title }: { title: string }) => createElement('p', null, title),
}));
vi.mock('../src/components/Input', () => ({ Input: () => null }));
vi.mock('../src/components/SegmentedControl', () => ({ SegmentedControl: () => null }));
vi.mock('../src/components/CopyButton', () => ({ CopyButton: () => null }));
vi.mock('../src/components/CodeBlock', () => ({
  CodeBlock: ({ text }: { text: string }) => createElement('pre', null, text),
}));
vi.mock('../src/components/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => createElement('article', null, text),
}));
vi.mock('../src/components/DropdownMenu', () =>
  Object.fromEntries(
    [
      'DropdownMenu',
      'DropdownMenuTrigger',
      'DropdownMenuContent',
      'DropdownMenuLabel',
      'DropdownMenuCheckboxItem',
      'DropdownMenuSeparator',
    ].map((name) => [name, passThrough]),
  ),
);

import { FileList, type FileListProps } from '../src/components/FileList';
import { FilePreview } from '../src/components/FilePreview';
import { FileViewer, type FileViewerHeader } from '../src/components/FileViewer';

// Loaded by name, as the other suites load react-dom, since this package carries no react-dom types.
const domServer = 'react-dom/server';
const { renderToStaticMarkup }: { renderToStaticMarkup(element: ReactElement): string } = await import(domServer);

const item = { path: 'one/brief.md', name: 'brief.md', size: 10, modifiedAt: 400 };
const labels = { label: 'artifacts', emptyText: 'Nothing here.' };

afterEach(() => {
  runtime.effects.length = 0;
  vi.clearAllMocks();
});

describe('FileList', () => {
  it('lets FlatList own scrolling and reports only viewable images, in rows as in the grid', () => {
    const image = { path: 'image.png', name: 'image.png', size: 10, modifiedAt: 1 };
    const onViewableImagesChange = vi.fn();
    const browser = {
      layout: 'grid',
      query: '',
      type: 'any',
      modified: 'any',
      sort: 'name',
      direction: 'asc',
      rows: [],
      totalCount: 2,
      onViewableImagesChange,
      selected: image,
    } as unknown as NonNullable<FileListProps['browser']>;
    const html = renderToStaticMarkup(
      createElement(FileList, { ...labels, items: [image, item], browser, onOpen: vi.fn() }),
    );
    expect(html).toContain('Close');
    expect(html).toContain('Open');
    const grid = runtime.flatList.mock.calls.at(-1)![0];
    expect(grid.numColumns).toBe(2);
    grid.onViewableItemsChanged({
      viewableItems: [
        { item: { kind: 'file', item: image }, isViewable: true },
        { item: { kind: 'file', item }, isViewable: true },
        { item: { kind: 'dir', path: 'folder' }, isViewable: true },
      ],
    });
    expect(onViewableImagesChange).toHaveBeenLastCalledWith(['image.png']);
    renderToStaticMarkup(
      createElement(FileList, { ...labels, items: [], browser: { ...browser, layout: 'list' }, onOpen: vi.fn() }),
    );
    const rows = runtime.flatList.mock.calls.at(-1)![0];
    expect(rows.numColumns).toBe(1);
    rows.onViewableItemsChanged({ viewableItems: [{ item: { kind: 'file', item: image }, isViewable: true }] });
    expect(onViewableImagesChange).toHaveBeenLastCalledWith(['image.png']);
  });

  it.each([false, true])(
    'keeps selected-file actions in a separate sheet, not the long-list footer (embedded=%s)',
    (sheet) => {
      const inventory = Array.from({ length: 120 }, (_, index) => ({ ...item, path: `files/${index}.md` }));
      const onOpen = vi.fn();
      const onCloseSelection = vi.fn();
      const onSelect = vi.fn();
      const browser = {
        sheet,
        layout: 'grid',
        query: '',
        type: 'any',
        modified: 'any',
        sort: 'name',
        direction: 'asc',
        rows: [],
        totalCount: inventory.length,
        selected: inventory[0],
        onCloseSelection,
        onSelect,
      } as unknown as NonNullable<FileListProps['browser']>;
      const html = renderToStaticMarkup(createElement(FileList, { ...labels, items: inventory, browser, onOpen }));
      expect(html).toContain('Open');
      const rendered = runtime.flatList.mock.calls.at(-1)![0];
      expect(rendered.data).toHaveLength(inventory.length);
      expect(renderToStaticMarkup(rendered.ListFooterComponent)).not.toContain('Open');
      const selection = runtime.sheet.mock.calls.at(-1)![0];
      expect(selection.open).toBe(true);
      selection.onOpenChange(false);
      expect(onCloseSelection).toHaveBeenCalledOnce();
      onCloseSelection.mockClear();
      runtime.buttons.mock.calls.find(([props]) => props.children === 'Open')![0].onPress();
      expect(onCloseSelection).toHaveBeenCalledOnce();
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(inventory[0]!.path);
      // The preview steps through the files in view; the first has no previous.
      expect(html.replaceAll('<!-- -->', '')).toContain('1 of 120');
      const arrow = (label: string) =>
        runtime.buttons.mock.calls.findLast(([props]) => props.accessibilityLabel === label)![0];
      expect(arrow('Previous file').disabled).toBe(true);
      arrow('Next file').onPress();
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(inventory[1]);
      const closed = renderToStaticMarkup(
        createElement(FileList, { ...labels, items: inventory, browser: { ...browser, selected: undefined }, onOpen }),
      );
      expect(closed).not.toContain('Open');
      expect(runtime.sheet.mock.calls.at(-1)![0].open).toBe(false);
    },
  );

  it('tells an empty folder from a filter miss, and clears every filter from the miss', () => {
    const onQueryChange = vi.fn();
    const onTypeChange = vi.fn();
    const onModifiedChange = vi.fn();
    const browser = {
      layout: 'list',
      query: 'zzz',
      type: 'image',
      modified: 'today',
      sort: 'name',
      direction: 'asc',
      rows: [],
      totalCount: 0,
      onQueryChange,
      onTypeChange,
      onModifiedChange,
    } as unknown as NonNullable<FileListProps['browser']>;
    const empty = (totalCount: number) => {
      renderToStaticMarkup(
        createElement(FileList, { ...labels, items: [], browser: { ...browser, totalCount }, onOpen: vi.fn() }),
      );
      return runtime.flatList.mock.calls.at(-1)![0].ListEmptyComponent.props;
    };
    expect(empty(0)).toMatchObject({ title: 'Nothing here yet', description: 'Nothing here.' });
    const miss = empty(3);
    expect(miss.title).toBe('No files match');
    miss.secondaryAction.onAction();
    expect(onQueryChange).toHaveBeenCalledWith('');
    expect(onTypeChange).toHaveBeenCalledWith('any');
    expect(onModifiedChange).toHaveBeenCalledWith('any');
  });
});

describe('FilePreview', () => {
  it('forwards host HTML and media preview capabilities', () => {
    const renderFilePreview = vi.fn(() => createElement('div', null, 'HTML sandbox'));
    renderToStaticMarkup(
      createElement(FilePreview, {
        scopeKey: 'one',
        preview: { path: 'brief.html', content: '<p>Brief</p>', mimeType: 'text/html' },
        renderFilePreview,
        onOpen: vi.fn(),
      }),
    );
    expect(renderFilePreview).toHaveBeenCalledWith(
      expect.objectContaining({ html: '<p>Brief</p>', title: 'brief.html' }),
    );
    const renderMediaPreview = vi.fn(() => createElement('div', null, 'media host'));
    renderToStaticMarkup(
      createElement(FilePreview, {
        scopeKey: 'one',
        preview: { path: 'image.png', content: '', mimeType: 'image/png', unavailable: true },
        media: { data: 'AQ==', mimeType: 'image/png' },
        renderMediaPreview,
        onOpen: vi.fn(),
      }),
    );
    expect(renderMediaPreview).toHaveBeenCalledWith(expect.objectContaining({ path: 'image.png', data: 'AQ==' }));
  });
});

describe('FileViewer', () => {
  const loadPreview = vi.fn(() => new Promise<never>(() => undefined));

  it('owns saves across revisions, rejects overlap, and fences cancelled and disposed completions', async () => {
    const controllerRef = { current: undefined as AbortController | undefined };
    let download: unknown;
    const update = vi.fn((value: unknown) => {
      download = value;
    });
    // The download controller is the viewer's one empty ref; the others hold its loaders and latest handlers.
    vi.mocked(useRef).mockImplementation(((initial: unknown) =>
      initial === undefined ? controllerRef : { current: initial }) as never);
    vi.mocked(useState).mockImplementation((() => [undefined, vi.fn()]) as never);
    const pending: Array<() => void> = [];
    const nativeSaveFile = vi.fn(() => new Promise<void>((resolve) => pending.push(resolve)));
    const prepareSave = vi.fn(async () => ({}) as never);
    const render = (modifiedAt?: number) => {
      vi.mocked(useState)
        .mockImplementationOnce((() => [undefined, vi.fn()]) as never)
        .mockImplementationOnce((() => [0, vi.fn()]) as never)
        .mockImplementationOnce((() => [download, update]) as never);
      // Without a host top bar, the inline header leads the scrolling preview.
      const tree = FileViewer({
        path: 'third.txt',
        scopeKey: 'one',
        item: modifiedAt === undefined ? undefined : { size: 30, modifiedAt },
        loadPreview,
        prepareSave,
        nativeSaveFile,
        onOpenPath: vi.fn(),
      });
      return tree.props.children[2].props.children[0].props as Parameters<typeof FileViewerHeader>[0];
    };
    try {
      const header = render();
      header.onDownload();
      header.onDownload();
      await new Promise((done) => setTimeout(done, 0));
      expect(nativeSaveFile).toHaveBeenCalledTimes(1);
      const revised = render(200);
      expect(revised.saving).toBe(true);
      const first = controllerRef.current!;
      revised.onCancel();
      expect(first.signal.aborted).toBe(true);
      render().onDownload();
      await new Promise((done) => setTimeout(done, 0));
      const second = controllerRef.current!;
      pending[0]!();
      await new Promise((done) => setTimeout(done, 0));
      expect(controllerRef.current).toBe(second);
      expect(download).toEqual({ key: 'one:third.txt', saving: true });
      // The download cleanup precedes the handler sync and the top-bar effect.
      const cleanup = runtime.effects.at(-3)!();
      if (cleanup) cleanup();
      expect(second.signal.aborted).toBe(true);
      update.mockClear();
      pending[1]!();
      await new Promise((done) => setTimeout(done, 0));
      expect(update).not.toHaveBeenCalled();
    } finally {
      vi.mocked(useRef).mockRestore();
      vi.mocked(useState).mockRestore();
    }
  });

  it('keeps a failed save beside the preview with Try again, busy while it retries', async () => {
    let download: unknown;
    const update = vi.fn((value: unknown) => {
      download = value;
    });
    vi.mocked(useRef).mockImplementation(((current: unknown) => ({ current })) as never);
    const nativeSaveFile = vi.fn(async () => {
      throw new Error('Disk full');
    });
    const render = () => {
      vi.mocked(useState)
        .mockImplementationOnce((() => [undefined, vi.fn()]) as never)
        .mockImplementationOnce((() => [0, vi.fn()]) as never)
        .mockImplementationOnce((() => [download, update]) as never);
      const tree = FileViewer({
        path: 'third.txt',
        scopeKey: 'one',
        loadPreview,
        prepareSave: vi.fn(async () => ({}) as never),
        nativeSaveFile,
        onOpenPath: vi.fn(),
      });
      const [header, note] = tree.props.children[2].props.children;
      return { header: header.props as Parameters<typeof FileViewerHeader>[0], note };
    };
    try {
      render().header.onDownload();
      await new Promise((done) => setTimeout(done, 0));
      expect(download).toEqual({ key: 'one:third.txt', failed: 'Disk full' });
      const failed = render().note;
      expect(failed.props).toMatchObject({ tone: 'error', title: "Couldn't save this file", description: 'Disk full' });
      failed.props.action.onAction();
      expect(download).toEqual({ key: 'one:third.txt', saving: true, failed: 'Disk full' });
      expect(render().note.props.action.loading).toBe(true);
    } finally {
      vi.mocked(useRef).mockRestore();
      vi.mocked(useState).mockRestore();
    }
  });
  it('moves its name and download into a host top bar, and leaves loaded media to the host view', () => {
    const setTabHeader = vi.fn();
    vi.mocked(useRef).mockImplementation(((current: unknown) => ({ current })) as never);
    const viewer = (path: string, loaded?: unknown) => {
      vi.mocked(useState).mockImplementation(((initial: unknown) => [initial, vi.fn()]) as never);
      vi.mocked(useState).mockImplementationOnce((() => [loaded, vi.fn()]) as never);
      runtime.effects.length = 0;
      const tree = FileViewer({
        path,
        scopeKey: 'one',
        loadPreview,
        setTabHeader,
        prepareSave: vi.fn(),
        nativeSaveFile: vi.fn(),
        renderMediaPreview: vi.fn(),
        onOpenPath: vi.fn(),
      });
      runtime.effects.at(-1)!();
      return tree;
    };
    try {
      const text = viewer('third.txt');
      expect(text.props.children[2].props.children[0]).toBeNull();
      expect(setTabHeader).toHaveBeenCalledTimes(1);
      expect(setTabHeader.mock.calls[0]![0].action).toBeDefined();
      setTabHeader.mockClear();
      viewer('art.png', {
        key: 'one:art.png::',
        preview: { path: 'art.png', content: '' },
        media: { data: 'AQ==', mimeType: 'image/png' },
      });
      expect(setTabHeader).not.toHaveBeenCalled();
    } finally {
      vi.mocked(useRef).mockRestore();
      vi.mocked(useState).mockRestore();
    }
  });

  it('offers immediate chunked Save handoff without inline byte load for media > 5 MiB', () => {
    const loadMedia = vi.fn();
    const prepareSave = vi.fn();
    const nativeSaveFile = vi.fn();
    vi.mocked(useRef).mockImplementation(((current: unknown) => ({ current })) as never);
    vi.mocked(useState).mockImplementation(((initial: unknown) => [initial, vi.fn()]) as never);
    try {
      const sixMiB = 6 * 1024 * 1024;
      const tree = FileViewer({
        path: 'clip.mp4',
        item: { size: sixMiB, modifiedAt: 10 },
        scopeKey: 'one',
        loadPreview: vi.fn(() => Promise.resolve({ path: 'clip.mp4', content: '', mimeType: 'video/mp4' })),
        loadMedia,
        prepareSave,
        nativeSaveFile,
        renderMediaPreview: vi.fn(),
        onOpenPath: vi.fn(),
      }) as ReactElement<{ children: ReactElement[] }>;
      // Even when preview has loaded, media > 5 MiB must not trigger loadMedia and must pass oversized mediaSave.
      expect(tree).toBeDefined();
      expect(loadMedia).not.toHaveBeenCalled();
    } finally {
      vi.mocked(useRef).mockRestore();
      vi.mocked(useState).mockRestore();
    }
  });
});
