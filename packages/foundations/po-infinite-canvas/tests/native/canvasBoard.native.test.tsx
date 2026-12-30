/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CanvasBoardDocument } from '../../src/types/canvasBoard';
import { canvasNodeTypeSlot } from '../../src/types/canvasNodeType';

/*
 * React Native and the shared native components are drawn as plain DOM here, keeping the props the board relies on
 * (labels, presses, values), so the test plays taps and typing against the real container and view.
 */
type Props = Record<string, unknown> & { children?: ReactNode };
const press = (props: Props) => props.onPress as (() => void) | undefined;
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}), absoluteFillObject: {} },
  useUnistyles: () => ({
    theme: { colors: {}, fontSize: { base: 14 }, lineHeight: { base: 20 }, spacing: (n: number) => n * 4 },
  }),
}));
vi.mock('react-native', () => ({
  View: ({ children, style }: Props) => {
    const transform = Array.isArray(style) ? style.find((item) => item?.transform)?.transform : undefined;
    return createElement('div', { 'data-transform': transform ? JSON.stringify(transform) : undefined }, children);
  },
  ScrollView: ({ children }: Props) => createElement('div', null, children),
  Text: ({ children }: Props) => createElement('span', null, children),
  Image: (props: Props) =>
    createElement('img', {
      src: (props.source as { uri?: string } | undefined)?.uri,
      'data-mode': props.resizeMode,
      onError: props.onError as () => void,
    }),
  AccessibilityInfo: { isReduceMotionEnabled: async () => true },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Pressable: (props: Props) =>
    createElement(
      'button',
      { 'aria-label': props.accessibilityLabel as string, onClick: press(props), disabled: props.disabled as boolean },
      typeof props.children === 'function' ? null : props.children,
    ),
}));
const fileReads = vi.hoisted(() => ({ source: vi.fn(), bytes: vi.fn(), list: vi.fn() }));
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  createApiClient: () => ({ session: () => ({ list: fileReads.list }) }),
  encodeBase64: (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)),
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const Host = ({ children }: Props) => createElement('div', null, children);
  const Icon = () => null;
  return {
    Badge: Host,
    BoxIcon: Icon,
    CheckIcon: Icon,
    ChevronDownIcon: Icon,
    ChevronLeftIcon: Icon,
    ChevronRightIcon: Icon,
    ChevronUpIcon: Icon,
    CloseIcon: Icon,
    Dot: Icon,
    EditIcon: Icon,
    FileIcon: Icon,
    FitIcon: Icon,
    ImageIcon: Icon,
    KebabIcon: Icon,
    MessageIcon: Icon,
    MinusIcon: Icon,
    NoteIcon: Icon,
    PaletteIcon: Icon,
    PlayCircleIcon: Icon,
    PlusIcon: Icon,
    PointerIcon: Icon,
    SparklesIcon: Icon,
    StepBackIcon: Icon,
    StepForwardIcon: Icon,
    TrashIcon: Icon,
    UndoIcon: Icon,
    Button: (props: Props) =>
      createElement(
        'button',
        {
          'aria-label': props.accessibilityLabel as string,
          onClick: press(props),
          disabled: props.disabled as boolean,
        },
        props.children,
      ),
    EmptyState: ({ title, description, children }: Props) =>
      createElement('div', null, title as string, description as string, children),
    fontOf: () => '',
    selectionTick: vi.fn(),
    Input: (props: Props) =>
      createElement('input', {
        'aria-label': props.accessibilityLabel as string,
        value: props.value as string,
        onChange: (event: { target: { value: string } }) =>
          (props.onChangeText as (text: string) => void)(event.target.value),
      }),
    SectionLabel: Host,
    SegmentedControl: (props: Props) =>
      createElement(
        'div',
        null,
        (props.options as { value: string; label: string }[]).map((option) =>
          createElement(
            'button',
            {
              key: option.value,
              onClick: () => (props.onValueChange as (value: string) => void)(option.value),
            },
            option.label,
          ),
        ),
      ),
    Select: (props: Props) =>
      createElement(
        'select',
        {
          'aria-label': props.title as string,
          value: (props.value as string | undefined) ?? '',
          onChange: (event: { target: { value: string } }) =>
            (props.onValueChange as (value: string) => void)(event.target.value),
        },
        createElement('option', { value: '' }, 'Choose'),
        (props.options as { value: string; label: string }[]).map((option) =>
          createElement('option', { key: option.value, value: option.value }, option.label),
        ),
      ),
    Sheet: ({ open, children }: Props) => (open ? createElement('div', { 'data-testid': 'sheet' }, children) : null),
    SheetBody: Host,
    SheetContent: Host,
    SheetDescription: Host,
    SheetHeader: Host,
    SheetTitle: Host,
    Spinner: () => createElement('div', { role: 'status' }),
    Textarea: (props: Props) =>
      createElement('textarea', {
        'aria-label': props.accessibilityLabel as string,
        value: props.value as string,
        onChange: (event: { target: { value: string } }) =>
          (props.onChangeText as (text: string) => void)(event.target.value),
      }),
    boundedFileSource: fileReads.source,
    readMediaBytes: fileReads.bytes,
  };
});
vi.mock('../../generated/client.native', () => ({ api: { session: () => ({}) } }));

const { CanvasNativeApiError } = await import('../../src/dataTypes/canvasNativeApiErrors');
const { CanvasBoard } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoard.native');
const { nativePreviewsInBatches } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi.native');
const { canvasNativeChanges, canvasNativeChangedChannel } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasChangedStore.native');
const {
  canvasBoardLocalKey,
  getCanvasBoardLocal,
  replaceCanvasBoardLocal,
  resetCanvasBoardLocal,
  updateCanvasBoardLocal,
} = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardLocalStore.native');
type CanvasBoardProps =
  import('../../src/extensions/workspaces/sessions/(frontend)/_components/CanvasBoard.native').CanvasBoardProps;
type CanvasNativeApi =
  import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi.native').CanvasNativeApi;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'boards/checkout.canvas.json';
const board = (): CanvasBoardDocument => ({
  version: 1,
  title: 'Checkout',
  nodes: [
    { id: 'home', type: 'frame', position: { x: 0, y: 0 }, label: 'Home', ref: { path: 'shots/home.png' } },
    { id: 'cart', type: 'frame', position: { x: 300, y: 40 }, label: 'Checkout', ref: { path: 'shots/cart.png' } },
    { id: 'pay', type: 'note', position: { x: 600, y: 80 }, label: 'Payment', text: 'Card form' },
  ],
  edges: [{ id: 'e1', source: 'cart', target: 'pay', kind: 'flow' }],
});

let host: HTMLDivElement;
let root: Root;
let api: {
  read: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  previews: ReturnType<typeof vi.fn>;
  media: ReturnType<typeof vi.fn>;
  searchFiles: ReturnType<typeof vi.fn>;
};
let openTransientTab: ReturnType<typeof vi.fn>;
let createTab: ReturnType<typeof vi.fn>;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
const button = (label: string) => {
  const found = [...host.querySelectorAll('button')].find(
    (entry) =>
      entry.getAttribute('aria-label') === label || (!entry.getAttribute('aria-label') && entry.textContent === label),
  );
  if (!found)
    throw new Error(
      `No button ${label}: ${[...host.querySelectorAll('button')].map((entry) => entry.getAttribute('aria-label') ?? entry.textContent).join(' | ')}`,
    );
  return found;
};
const click = async (label: string) => {
  await act(async () => button(label).click());
  await settle();
};
const type = async (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
};
const openCard = (title: string) => {
  const row = [...host.querySelectorAll('button')].find((entry) =>
    entry.getAttribute('aria-label')?.startsWith(`${title}, `),
  );
  if (!row) throw new Error(`No row ${title}`);
  return act(async () => row.click());
};
const lastWritten = (): CanvasBoardDocument => api.write.mock.calls.at(-1)?.[1] as CanvasBoardDocument;

async function mount(extra: Record<string, unknown> = {}) {
  const props = {
    sessionId: 's1',
    source: { path: PATH },
    canvasApi: api as unknown as CanvasNativeApi,
    saveDelayMs: 0,
    slotData: () => [{ data: { version: 1, createTab } }],
    openTransientTab,
    ...extra,
  } as unknown as CanvasBoardProps;
  await act(async () => root.render(createElement(CanvasBoard, props)));
  await settle();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const local = (sessionId = 's1', path = PATH) => getCanvasBoardLocal(canvasBoardLocalKey(sessionId, path));

async function back() {
  await act(async () => root.unmount());
  root = createRoot(host);
}

async function makeConflict(extra?: Record<string, unknown>) {
  api.write.mockRejectedValueOnce(new CanvasNativeApiError({ message: 'Changed elsewhere', status: 409 }));
  await mount(extra);
  await openCard('Checkout');
  await click('Remove connection to Payment');
  return local(extra?.sessionId as string | undefined);
}

beforeEach(() => {
  fileReads.source.mockReset();
  fileReads.bytes.mockReset();
  fileReads.list.mockReset().mockResolvedValue({ ok: true, data: { items: [] } });
  api = {
    read: vi.fn(async () => ({ document: board(), sha256: 's1', writable: true })),
    write: vi.fn(async () => ({ sha256: 's2' })),
    create: vi.fn(async () => ({ sha256: 'c1' })),
    previews: vi.fn(async () => ({ home: { kind: 'text', text: 'Welcome back', truncated: false } })),
    media: vi.fn(async () => Promise.reject(new Error('none'))),
    searchFiles: vi.fn(async () => []),
  };
  openTransientTab = vi.fn();
  createTab = vi.fn(({ path }: { path: string }) => ({ id: path }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  canvasNativeChanges.reset();
  resetCanvasBoardLocal();
});

describe('the phone canvas board', () => {
  it('loads the board and asks for previews of referenced cards', async () => {
    await mount();
    expect(api.read).toHaveBeenCalledWith(PATH, expect.anything());
    expect(api.previews).toHaveBeenCalledWith(PATH, ['home', 'cart'], expect.anything());
    expect(host.textContent).toContain('Checkout');
    expect(host.textContent).toContain('Welcome back');
    expect(button('Edit connection Checkout to Payment')).toBeTruthy();
  });

  it('contains images and saved HTML captures without replacing the HTML source or editing the board', async () => {
    const doc = board();
    doc.nodes[1]!.ref = { path: 'page.html', capture: 'artifact:shots/checkout.png' };
    api.read.mockResolvedValueOnce({ document: doc, sha256: 'html', writable: true });
    const html = '<h1>Checkout source</h1>';
    api.previews.mockResolvedValueOnce({
      home: { kind: 'image', src: { scope: 'workspace', path: 'shots/home.png' }, mimeType: 'image/png' },
      cart: { kind: 'html', html, truncated: false },
    });
    api.media.mockResolvedValueOnce('data:image/png;base64,AQ==').mockResolvedValueOnce('data:image/png;base64,Ag==');
    const renderFilePreview = vi.fn();
    await mount({ renderFilePreview });
    expect(api.media).toHaveBeenCalledWith({ scope: 'artifacts', path: 'shots/checkout.png' }, expect.anything());
    const images = host.querySelectorAll('img');
    expect([...images].map((image) => image.dataset.mode)).toEqual(['contain', 'contain']);
    expect(images[1]?.src).toBe('data:image/png;base64,Ag==');
    await openCard('Checkout');
    expect(host.querySelector<HTMLImageElement>('[data-testid="sheet"] img')?.dataset.mode).toBe('contain');
    await click('Inspect preview');
    expect(renderFilePreview).toHaveBeenCalledWith({ key: 'cart', html, title: 'Checkout' });
    await click('Close details');
    await act(async () => {
      images[1]!.dispatchEvent(new Event('error'));
    });
    expect(host.textContent).toContain('source');
    expect(api.write).not.toHaveBeenCalled();
  });

  it('keeps HTML excerpts for unreadable and non-raster captures', async () => {
    const doc = board();
    doc.nodes[0]!.ref = { path: 'home.html', capture: 'temporary:missing.png' };
    doc.nodes[1]!.ref = { path: 'cart.html', capture: 'unsafe.svg' };
    api.read.mockResolvedValueOnce({ document: doc, sha256: 'html', writable: true });
    api.previews.mockResolvedValueOnce({
      home: { kind: 'html', html: '<p>First excerpt</p>', truncated: false },
      cart: { kind: 'html', html: '<p>Second excerpt</p>', truncated: false },
    });
    await mount();
    expect(api.media).toHaveBeenCalledTimes(1);
    expect(api.media).toHaveBeenCalledWith({ scope: 'temporary', path: 'missing.png' }, expect.anything());
    expect(host.textContent).toContain('First excerpt');
    expect(host.textContent).toContain('Second excerpt');
    expect(host.querySelector('img')).toBeNull();
  });

  it('arranges a card with a nudge, adds a note, and undoes and redoes the edits', async () => {
    await mount();
    await click('Arrange');
    await openCard('Checkout');
    await click('Move right');
    expect(lastWritten().nodes.find((node) => node.id === 'cart')?.position).toEqual({ x: 320, y: 40 });
    await click('Arrange');
    await click('Add a note');
    expect(lastWritten().nodes.at(-1)).toMatchObject({ type: 'note', text: 'New note' });
    expect(host.querySelector('textarea[aria-label="Note text"]')).toBeTruthy();
    await click('Close details');
    await click('Undo');
    expect(lastWritten().nodes).toHaveLength(3);
    await click('Undo');
    expect(lastWritten().nodes.find((node) => node.id === 'cart')?.position).toEqual({ x: 300, y: 40 });
    const writes = api.write.mock.calls.length;
    await click('Undo');
    expect(api.write).toHaveBeenCalledTimes(writes);
    await click('More');
    await click('Redo');
    expect(lastWritten().nodes.find((node) => node.id === 'cart')?.position).toEqual({ x: 320, y: 40 });
  });

  it('picks scoped files, a workspace story, or a note without writing on Cancel', async () => {
    fileReads.list.mockImplementation(async ({ query }) => ({
      ok: true,
      data: { items: [{ path: query.scope === 'temporary' ? 'draft.png' : 'review.pdf', modifiedAt: 1 }] },
    }));
    api.searchFiles.mockResolvedValue(['workspace:docs/spec.md', 'app/src/Card.stories.tsx']);
    await mount();
    await click('+ Add card');
    const sheet = () => host.querySelector('[data-testid="sheet"]');
    expect(sheet()?.textContent).toContain('temporary:draft.pngTemporary');
    expect(sheet()?.textContent).toContain('artifact:review.pdfArtifact');
    expect(sheet()?.textContent).toContain('docs/spec.mdWorkspace');
    expect(sheet()?.textContent).not.toMatch(/workspace:|Inspect preview|Card size/u);
    await click('Cancel');
    expect(api.write).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    for (const [scope, suggestion, reference] of [
      ['Temporary', 'temporary:draft.pngTemporary', { path: 'temporary:draft.png' }],
      ['Artifact', 'artifact:review.pdfArtifact', { path: 'artifact:review.pdf' }],
      ['Workspace', 'docs/spec.mdWorkspace', { path: 'docs/spec.md' }],
      ['Story', 'app/src/Card.stories.tsxWorkspace', { projectPath: 'app', storyPath: 'src/Card.stories.tsx' }],
    ] as const) {
      await click('+ Add card');
      await click(scope);
      await click(suggestion);
      await click('Add card');
      expect(lastWritten().nodes.at(-1)?.ref).toEqual(reference);
      await click('Close details');
    }
    await click('+ Add card');
    await click('Note');
    await click('Add card');
    expect(lastWritten().nodes.at(-1)).toMatchObject({ type: 'note', text: 'New note' });
  });

  it('does not create a missing board when the Add card picker is cancelled', async () => {
    api.read.mockRejectedValueOnce(new CanvasNativeApiError({ message: 'Not found', status: 404 }));
    await mount();
    await click('+ Add card');
    await click('Note');
    await click('Cancel');
    expect(api.create).not.toHaveBeenCalled();
    expect(api.write).not.toHaveBeenCalled();
  });

  it('inspects sealed media and HTML on demand, and releases the preview on close', async () => {
    const renderMediaPreview = vi.fn(() => createElement('div', null, 'Media preview mounted'));
    const renderFilePreview = vi.fn(() => createElement('div', null, 'HTML preview mounted'));
    api.previews.mockResolvedValueOnce({
      home: { kind: 'image', src: { scope: 'workspace', path: 'shots/home.png' }, mimeType: 'image/png' },
      cart: { kind: 'html', html: '<h1>Cart</h1>', truncated: false },
    });
    fileReads.source.mockResolvedValue({ size: 5 * 1024 * 1024 });
    fileReads.bytes.mockResolvedValue({ bytes: new Uint8Array([1, 2]), mimeType: 'image/png' });
    await mount({ renderMediaPreview, renderFilePreview });
    await openCard('Home');
    expect(fileReads.source).not.toHaveBeenCalled();
    expect(renderMediaPreview).not.toHaveBeenCalled();
    await click('Inspect preview');
    expect(fileReads.bytes).toHaveBeenCalledWith(expect.anything(), 5 * 1024 * 1024, expect.anything());
    expect(renderMediaPreview).toHaveBeenLastCalledWith({
      key: 'home',
      data: 'AQI=',
      mimeType: 'image/png',
      title: 'Home',
      path: 'shots/home.png',
    });
    const signal = fileReads.bytes.mock.calls[0]?.[2] as AbortSignal;
    await click('Close details');
    expect(signal.aborted).toBe(true);
    expect(host.textContent).not.toContain('Media preview mounted');
    await openCard('Checkout');
    await click('Inspect preview');
    expect(renderFilePreview).toHaveBeenLastCalledWith({ key: 'cart', html: '<h1>Cart</h1>', title: 'Checkout' });
  });

  it('inspects a bounded HTML file and audio when no rich board preview is available', async () => {
    const doc = board();
    doc.nodes[0]!.ref = { path: 'page.html' };
    doc.nodes[1]!.ref = { path: 'temporary:clip.mp3' };
    api.read.mockResolvedValueOnce({ document: doc, sha256: 's1', writable: true });
    const html = '<h1>Héllo</h1>';
    const read = vi.fn(async () => new TextEncoder().encode(html));
    fileReads.source.mockResolvedValueOnce({ size: 2 * 1024 * 1024, read }).mockResolvedValueOnce({ size: 2 });
    fileReads.bytes.mockResolvedValue({ bytes: new Uint8Array([1, 2]), mimeType: 'audio/mpeg' });
    const renderFilePreview = vi.fn();
    const renderMediaPreview = vi.fn();
    await mount({ renderFilePreview, renderMediaPreview });
    await openCard('Home');
    await click('Inspect preview');
    expect(read).toHaveBeenCalledWith(0, 1024 * 1024, expect.anything());
    expect(renderFilePreview).toHaveBeenCalledWith({ key: 'home', html, title: 'Home' });
    await click('Close details');
    await openCard('Checkout');
    await click('Inspect preview');
    expect(renderMediaPreview).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: 'audio/mpeg', path: 'temporary:clip.mp3' }),
    );
  });

  it('offers a range-backed save instead of fetching oversized media bytes', async () => {
    const renderMediaPreview = vi.fn();
    const nativeSaveFile = vi.fn(async ({ read, signal }) => read(0, 4, signal));
    const read = vi.fn(async () => new Uint8Array(4));
    fileReads.source.mockImplementation(async (_path, _load, signal) => ({
      name: 'home.png',
      mimeType: 'image/png',
      size: 6 * 1024 * 1024,
      read,
      signal,
    }));
    await mount({ renderMediaPreview, nativeSaveFile });
    await openCard('Home');
    await click('Inspect preview');
    expect(host.textContent).toContain('image/png, 6.0 MiB. Too large to preview (5 MiB limit).');
    expect(fileReads.bytes).not.toHaveBeenCalled();
    expect(renderMediaPreview).not.toHaveBeenCalled();
    expect(nativeSaveFile).not.toHaveBeenCalled();
    await click('Save file');
    expect(nativeSaveFile).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'home.png', size: 6 * 1024 * 1024, mimeType: 'image/png', read }),
    );
    expect(read).toHaveBeenCalledWith(0, 4, expect.anything());
  });

  it('saves sizes and the trimmed board title with the board SHA and undoes and redoes each', async () => {
    await mount();
    await openCard('Checkout');
    for (const [label, width, height] of [
      ['S', 220, 150],
      ['M', 280, 200],
      ['L', 380, 280],
    ] as const) {
      await click(label);
      expect(lastWritten().nodes[1]?.size).toEqual({ width, height });
    }
    // L reaches the Payment note, so that neighbour moves in the same write.
    expect(lastWritten().nodes[2]?.position).not.toEqual({ x: 600, y: 80 });
    await click('Reset');
    expect(lastWritten().nodes[1]).not.toHaveProperty('size');
    await click('Close details');
    await click('Undo');
    expect(lastWritten().nodes[1]?.size).toEqual({ width: 380, height: 280 });
    await click('More');
    await click('Redo');
    expect(lastWritten().nodes[1]).not.toHaveProperty('size');
    await click('Edit board title');
    await type(host.querySelector('input[aria-label="Board title"]') as HTMLInputElement, '  Storefront  ');
    await click('Save title');
    expect(lastWritten().title).toBe('Storefront');
    expect(api.write.mock.calls.at(-1)?.[2]).toBe('s2');
    await click('Undo');
    expect(lastWritten().title).toBe('Checkout');
    await click('More');
    await click('Redo');
    expect(lastWritten().title).toBe('Storefront');
  });

  it('removes a temporary file card from only the writable board', async () => {
    const doc = board();
    doc.nodes[0]!.ref = { path: 'temporary:shot.png' };
    api.read.mockResolvedValueOnce({ document: doc, sha256: 's1', writable: true });
    await mount();
    await openCard('Home');
    const label = 'Remove from board (file stays untouched)';
    expect(button(label).textContent).toBe('Remove from board');
    await click(label);
    expect(api.write).toHaveBeenCalledExactlyOnceWith(
      PATH,
      expect.objectContaining({ nodes: doc.nodes.slice(1) }),
      's1',
    );
    expect(api.create).not.toHaveBeenCalled();
  });

  it('renders installed stage node fills by stored and preview type, then falls back without a fill', async () => {
    const doc = board();
    doc.nodes[1]!.type = 'demo';
    api.read.mockResolvedValueOnce({ document: doc, sha256: 's1', writable: true });
    api.previews.mockResolvedValueOnce({ home: { kind: 'custom', type: 'demo', data: { count: 1 } } });
    const render = vi.fn(({ node }: { node: { id: string } }) =>
      createElement('span', null, `Custom body: ${node.id}`),
    );
    const slotData = vi.fn((slot) =>
      slot === canvasNodeTypeSlot ? [{ data: { version: 1, type: 'demo', label: 'Demo', render } }] : [],
    );
    await mount({ slotData });
    expect(slotData).toHaveBeenCalledWith(canvasNodeTypeSlot);
    expect(host.textContent).toContain('Custom body: home');
    expect(host.textContent).toContain('Custom body: cart');
    expect(render.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's1',
      width: expect.any(Number),
      height: expect.any(Number),
    });
    await mount({ slotData: () => [] });
    expect(host.textContent).not.toContain('Custom body:');
    expect(host.textContent).toContain('Home');
  });

  it('edits and removes a connection from its sheet', async () => {
    await mount();
    await click('Edit connection Checkout to Payment');
    await click('Sequence');
    await click('Done');
    expect(lastWritten().edges[0]?.kind).toBe('sequence');
    await click('Edit connection Checkout to Payment');
    await click('Remove connection');
    expect(lastWritten().edges).toEqual([]);
  });

  it('labels video and PDF cards it cannot draw with their timecode and type', async () => {
    const src = { scope: 'workspace', path: 'clip.mp4' };
    api.previews.mockResolvedValueOnce({
      home: { kind: 'pdf', src, mimeType: 'application/pdf' },
      cart: { kind: 'video', src, mimeType: 'video/mp4', timeSeconds: 6.5 },
    });
    await mount();
    expect(host.textContent).toContain('PDF');
    expect(host.textContent).toContain('0:06.5');
    expect(api.media).not.toHaveBeenCalled();
  });

  it('saves a label edit with the read SHA and leaves positions untouched', async () => {
    await mount();
    await openCard('Checkout');
    await type(host.querySelector('input[aria-label="Label for Checkout"]') as HTMLInputElement, 'Basket');
    await click('Save label');
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.write.mock.calls[0]?.[0]).toBe(PATH);
    expect(api.write.mock.calls[0]?.[2]).toBe('s1');
    expect(lastWritten().nodes.map((node) => [node.id, node.label, node.position])).toEqual([
      ['home', 'Home', { x: 0, y: 0 }],
      ['cart', 'Basket', { x: 300, y: 40 }],
      ['pay', 'Payment', { x: 600, y: 80 }],
    ]);
  });

  it('connects two cards and removes a connection, saving with the newest SHA', async () => {
    await mount();
    await openCard('Checkout');
    await type(host.querySelector('select') as HTMLSelectElement, 'home');
    await type(host.querySelector('input[aria-label="Connection label"]') as HTMLInputElement, 'Back');
    await click('Sequence');
    await click('Connect');
    expect(lastWritten().edges.at(-1)).toEqual({
      id: 'edge-1',
      source: 'cart',
      target: 'home',
      label: 'Back',
      kind: 'sequence',
    });
    await click('Remove connection to Payment');
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(api.write.mock.calls[1]?.[2]).toBe('s2');
    expect(lastWritten().edges.map((edge) => edge.id)).toEqual(['edge-1']);
  });

  it('preserves the exact paused draft and base SHA on Back and discards only after confirmation', async () => {
    const before = await makeConflict();
    expect(host.textContent).toContain('Po paused saving so nothing is overwritten.');
    expect(host.querySelector('[aria-label="Remove connection to Payment"]')).toBeNull();
    await back();
    await mount();
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(local().draftDocument).toBe(before.draftDocument);
    expect(local()).toMatchObject({ baseSha256: 's1', dirty: true, conflict: true });
    expect(button('Save a copy')).toBeTruthy();
    await click('Reload');
    await click('Keep draft');
    expect(local()).toBe(before);
    expect(api.read).toHaveBeenCalledTimes(1);
    await click('Reload');
    await click('Discard & reload');
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('Po paused saving');
    expect(local().pendingReloadId).toBeUndefined();
    expect(local()).toMatchObject({
      draftDocument: board(),
      dirty: false,
      conflict: false,
      generation: before.generation + 1,
      revisionLineage: before.revisionLineage + 1,
    });
  });

  it('isolates draft, mode and viewport by board and host-qualified session', async () => {
    const hostA = '00000000-0000-0000-0000-000000000001';
    const hostB = '00000000-0000-0000-0000-000000000002';
    const sessionId = `${hostA}/same`;
    const before = await makeConflict({ sessionId });
    await click('Close details');
    await click('Zoom in');
    const viewport = local(sessionId).viewport;
    expect(viewport?.zoom).toBeGreaterThan(0);
    const transform = host.querySelector('[data-transform]')?.getAttribute('data-transform');
    expect(transform).toContain(`"scale":${viewport?.zoom}`);
    await click('Threads');
    for (const [otherSession, otherPath] of [
      [`${hostB}/same`, PATH],
      [`${hostA}/other`, PATH],
      [sessionId, 'boards/other.canvas.json'],
    ] as const) {
      await mount({ sessionId: otherSession, source: { path: otherPath } });
      expect(local(otherSession, otherPath)).toMatchObject({ draftDocument: board(), mode: 'map', dirty: false });
      expect(local(otherSession, otherPath).viewport).toBeUndefined();
      expect(host.textContent).not.toContain('Po paused saving');
    }
    await mount({ sessionId, source: { path: `workspace:${PATH}` } });
    expect(local(sessionId)).toMatchObject({ mode: 'threads', viewport, conflict: true });
    expect(local(sessionId).draftDocument).toBe(before.draftDocument);
    expect(host.textContent).toContain('No open threads');
    await click('Map');
    expect(host.querySelector('[data-transform]')?.getAttribute('data-transform')).toBe(transform);
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(lastWritten()).not.toHaveProperty('viewport');
  });

  it('retries a failed copy then skips a collision and opens the saved sibling without changing the original', async () => {
    const before = await makeConflict();
    api.create
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new CanvasNativeApiError({ message: 'exists', status: 409 }));
    await click('Save a copy');
    expect(host.textContent).toContain('Could not save copy. Your local edits are still intact and paused.');
    expect(local().draftDocument).toBe(before.draftDocument);
    await back();
    await mount();
    await click('Retry save a copy');
    const first = 'boards/checkout-copy.canvas.json';
    const second = 'boards/checkout-copy-2.canvas.json';
    expect(api.create.mock.calls).toEqual([
      [first, before.draftDocument],
      [first, before.draftDocument],
      [second, before.draftDocument],
    ]);
    expect(host.textContent).toContain(`Draft saved as ${second}.`);
    expect(local()).toMatchObject({ baseSha256: 's1', dirty: true, conflict: true });
    expect(local().draftDocument).toBe(before.draftDocument);
    expect(api.write).toHaveBeenCalledTimes(1);
    await click('Open saved copy');
    expect(openTransientTab).toHaveBeenCalledWith({ id: second });
  });

  it('retains the draft through offline and invalid reloads, then atomically accepts a valid retry', async () => {
    const before = await makeConflict();
    const offline = deferred<never>();
    api.read.mockReturnValueOnce(offline.promise);
    await click('Reload');
    await click('Discard & reload');
    expect(local().draftDocument).toBe(before.draftDocument);
    expect(local()).toMatchObject({ reloadBusy: true, pendingReloadId: expect.any(Symbol) });
    await back();
    await act(async () => offline.reject(new Error('offline')));
    await mount();
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(
      'Could not reload latest board (host offline). Your local edits are still preserved.',
    );
    expect(button('Save a copy')).toBeTruthy();
    api.read.mockResolvedValueOnce({ document: { ...board(), version: 9 }, sha256: 'invalid', writable: true });
    await click('Retry reload');
    expect(local().draftDocument).toBe(before.draftDocument);
    expect(local()).toMatchObject({
      baseSha256: 's1',
      pendingReloadId: undefined,
      reloadBusy: false,
      reloadError: 'invalid',
    });
    const newest = { ...board(), title: 'Newest' };
    api.read.mockResolvedValueOnce({ document: newest, sha256: 'disk', writable: true });
    await click('Retry reload');
    expect(local()).toMatchObject({
      draftDocument: newest,
      baseSha256: 'disk',
      dirty: false,
      conflict: false,
      generation: before.generation + 1,
      revisionLineage: before.revisionLineage + 1,
    });
    expect(local().reloadError).toBeUndefined();
    expect(host.textContent).toContain('Newest');
  });

  it('rejects a delayed reload after Back, reopen and a newer edit without disturbing a newer reload request', async () => {
    const before = await makeConflict();
    const delayed = deferred<unknown>();
    api.read.mockReturnValueOnce(delayed.promise);
    await click('Reload');
    await click('Discard & reload');
    const firstId = local().pendingReloadId;
    await back();
    await mount();
    expect(local().pendingReloadId).toBe(firstId);
    await click('Add a note');
    const newer = local();
    expect(newer.draftDocument?.nodes).toHaveLength(4);
    expect(newer.generation).toBe(before.generation + 1);
    expect(newer.revisionLineage).toBe(before.revisionLineage);
    const second = deferred<unknown>();
    api.read.mockReturnValueOnce(second.promise);
    await click('Reload');
    await click('Discard & reload');
    const secondId = local().pendingReloadId;
    expect(secondId).not.toBe(firstId);
    await act(async () =>
      delayed.resolve({ document: { ...board(), title: 'Stale' }, sha256: 'stale', writable: true }),
    );
    expect(local()).toMatchObject({ baseSha256: 's1', pendingReloadId: secondId, dirty: true });
    expect(local().draftDocument).toBe(newer.draftDocument);
    expect(api.write).toHaveBeenCalledTimes(1);
    await act(async () => second.reject(new Error('offline')));
  });

  it('advances the SHA for an in-flight save across Back and writes the newer edit without a conflict', async () => {
    const a = deferred<{ sha256: string }>();
    const b = deferred<{ sha256: string }>();
    api.write.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    await mount();
    await openCard('Checkout');
    await click('Remove connection to Payment');
    const started = local();
    expect(started.inFlightSave).toBeDefined();
    expect(api.write).toHaveBeenCalledTimes(1);
    await back();
    await mount();
    expect(local().inFlightSave).toBe(started.inFlightSave);
    expect(api.read).toHaveBeenCalledTimes(1);
    await click('Add a note');
    const newer = local();
    expect(newer.generation).toBe(started.generation + 1);
    expect(newer.revisionLineage).toBe(started.revisionLineage);
    expect(api.write).toHaveBeenCalledTimes(1);
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 'a' }));
    expect(host.textContent).not.toContain('Po paused saving');
    await act(async () => a.resolve({ sha256: 'a' }));
    expect(local()).toMatchObject({ baseSha256: 'a', dirty: true, conflict: false });
    expect(local().ownShas.has('a')).toBe(true);
    expect(local().draftDocument).toBe(newer.draftDocument);
    expect(api.write).toHaveBeenNthCalledWith(2, PATH, newer.draftDocument, 'a');
    await act(async () => b.resolve({ sha256: 'b' }));
    expect(local()).toMatchObject({ baseSha256: 'b', dirty: false, conflict: false, inFlightSave: undefined });
    expect(local().ownShas).toEqual(new Set(['a', 'b']));
    expect(host.textContent).not.toContain('Po paused saving');
  });

  it('pauses the follow-up save when an in-flight write also sees a foreign SSE SHA', async () => {
    const a = deferred<{ sha256: string }>();
    api.write.mockReturnValueOnce(a.promise);
    await mount();
    await click('Add a note');
    await click('Close details');
    await click('Add a note');
    const newest = local().draftDocument;
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 'a' }));
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 'theirs' }));
    await act(async () => a.resolve({ sha256: 'a' }));
    await settle();
    expect(local()).toMatchObject({ baseSha256: 'a', dirty: true, conflict: true });
    expect(local().draftDocument).toBe(newest);
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(button('Save a copy')).toBeTruthy();
  });

  it.each(['success', '409'] as const)('ignores stale save %s after a board reset', async (result) => {
    const a = deferred<{ sha256: string }>();
    api.write.mockReturnValueOnce(a.promise);
    await mount();
    await click('Add a note');
    const started = local();
    const newest = { ...board(), title: 'Replacement' };
    await act(async () =>
      updateCanvasBoardLocal(canvasBoardLocalKey('s1', PATH), (current) =>
        replaceCanvasBoardLocal(current, { document: newest, sha256: 'replacement', writable: true }),
      ),
    );
    expect(local().inFlightSave).toBe(started.inFlightSave);
    await act(async () => {
      if (result === 'success') a.resolve({ sha256: 'stale' });
      else a.reject(new CanvasNativeApiError({ message: 'Changed elsewhere', status: 409 }));
    });
    expect(local()).toMatchObject({
      baseSha256: 'replacement',
      dirty: false,
      conflict: false,
      inFlightSave: undefined,
    });
    expect(local().ownShas.size).toBe(0);
    expect(local().draftDocument).toBe(newest);
  });

  it('stops searching for a copy name at the fiftieth collision', async () => {
    const before = await makeConflict();
    api.create.mockRejectedValue(new CanvasNativeApiError({ message: 'Already exists', status: 409 }));
    await click('Save a copy');
    expect(api.create).toHaveBeenCalledTimes(50);
    expect(api.create).toHaveBeenLastCalledWith('boards/checkout-copy-50.canvas.json', before.draftDocument);
    expect(button('Retry save a copy')).toBeTruthy();
    expect(local().draftDocument).toBe(before.draftDocument);
  });

  it('reloads when someone else saves the board and ignores its own saves', async () => {
    await mount();
    await openCard('Checkout');
    await click('Remove connection to Payment');
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 's2' }));
    await settle();
    expect(api.read).toHaveBeenCalledTimes(1);
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: 'other.canvas.json', sha256: 'x' }));
    await settle();
    expect(api.read).toHaveBeenCalledTimes(1);
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 'theirs' }));
    await settle();
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  it('opens a card in Author through the open-source slot', async () => {
    await mount();
    await openCard('Checkout');
    await click('Open file');
    expect(createTab).toHaveBeenCalledWith({ sessionId: 's1', path: 'shots/cart.png' });
    expect(openTransientTab).toHaveBeenCalledWith({ id: 'shots/cart.png' });
  });

  it('offers a retry when the board cannot be opened', async () => {
    api.read.mockRejectedValueOnce(new Error('Not found'));
    await mount();
    expect(host.textContent).toContain('This board could not be opened');
    await click('Try again');
    expect(host.textContent).toContain('Checkout');
  });

  it('lists numbered sequences and says when there are none', async () => {
    const story = board();
    story.edges = [
      { id: 'q1', source: 'home', target: 'cart', label: 'Buy', kind: 'sequence' },
      { id: 'q2', source: 'cart', target: 'pay', kind: 'sequence' },
    ];
    api.read.mockResolvedValueOnce({ document: story, sha256: 'story', writable: true });
    await mount();
    await click('Sequences');
    expect(host.textContent).toContain('Sequence 1: Home → Checkout → Payment');
    expect(host.textContent).toContain('Step 1 of 3: Home');
    await click('Next step');
    expect(host.textContent).toContain('Step 2 of 3: Checkout');
    await click('Map');
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount();
    await click('Sequences');
    expect(host.textContent).toContain('No sequences yet');
  });

  it('shows an empty board and a read-only sheet', async () => {
    api.read.mockResolvedValueOnce({ document: { version: 1, nodes: [], edges: [] }, sha256: 's1', writable: false });
    await mount();
    expect(host.textContent).toContain('No cards on this board yet');
    await act(async () => root.unmount());
    root = createRoot(host);
    api.read.mockResolvedValueOnce({ document: board(), sha256: 'read-only', writable: false });
    await mount();
    await openCard('Home');
    expect(host.textContent).toContain('This board is read-only here.');
    expect(host.querySelector('input[aria-label="Label for Home"]')).toBeNull();
    await click('Close details');
    expect(host.querySelector('[data-testid="sheet"]')).toBeNull();
  });

  it('reports a failed save in red and retries it', async () => {
    api.write.mockRejectedValueOnce(new Error('Disk full'));
    await mount();
    await openCard('Checkout');
    vi.useFakeTimers();
    try {
      await act(async () => button('Remove connection to Payment').click());
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(api.write).toHaveBeenCalledTimes(1);
      expect(host.textContent).toContain('Po could not save your changes.');
      // The failed save keeps the edit and tries again after a backoff; the second answer clears the error.
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    } finally {
      vi.useRealTimers();
    }
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(lastWritten().edges).toEqual([]);
    expect(host.textContent).not.toContain('Disk full');
    expect(host.textContent).not.toContain('Po could not save your changes.');
  });

  it('backs off on server faults and stops after six retries', async () => {
    api.write.mockRejectedValue(new CanvasNativeApiError({ message: 'upstream exploded', status: 503 }));
    await mount();
    await openCard('Checkout');
    vi.useFakeTimers();
    try {
      await act(async () => button('Remove connection to Payment').click());
      await act(async () => vi.advanceTimersByTimeAsync(0));
      for (const wait of [1000, 2000, 4000, 8000, 16000, 30000]) {
        const before = api.write.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(wait - 1));
        expect(api.write).toHaveBeenCalledTimes(before);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(api.write).toHaveBeenCalledTimes(before + 1);
      }
      await act(async () => vi.advanceTimersByTimeAsync(120_000));
    } finally {
      vi.useRealTimers();
    }
    expect(api.write).toHaveBeenCalledTimes(7);
    expect(host.textContent).toContain('The session had a problem.');
    expect(host.textContent).not.toContain('upstream exploded');
    expect(button('Reload')).toBeTruthy();
  });

  it('stops on a refusal a retry cannot fix, locks editing, and reloads on request', async () => {
    api.write.mockRejectedValueOnce(new CanvasNativeApiError({ message: 'EACCES /secret/path', status: 403 }));
    await mount();
    await openCard('Checkout');
    await click('Remove connection to Payment');
    await settle();
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('This board is read-only here.');
    expect(host.textContent).not.toContain('EACCES');
    expect(host.querySelector('input[aria-label="Label for Checkout"]')).toBeNull();
    expect(host.querySelector('[aria-label="Add comment"]')).toBeNull();
    await click('Reload');
    await click('Discard & reload');
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('Po could not save your changes.');
  });

  it('opens a missing board empty and creates the file on the first edit', async () => {
    api.read.mockRejectedValueOnce(new CanvasNativeApiError({ message: 'Not found', status: 404 }));
    await mount();
    expect(host.textContent).toContain('No cards on this board yet');
    await click('Threads');
    await click('Add board comment');
    await type(host.querySelector('textarea[aria-label="New comment"]') as HTMLTextAreaElement, 'Start here');
    await click('Save');
    expect(api.write).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]?.[0]).toBe(PATH);
    expect(api.create.mock.calls[0]?.[1]).toMatchObject({ version: 1, nodes: [], edges: [] });
    // Once created, later saves are SHA-guarded writes against the new file.
    await click('Resolve');
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.write.mock.calls[0]?.[2]).toBe('c1');
  });

  it('names a board that will not open in calm words, never the raw error', async () => {
    api.read.mockRejectedValueOnce(new CanvasNativeApiError({ message: 'ECONNRESET 10.0.0.1', status: 502 }));
    await mount();
    expect(host.textContent).toContain('This board could not be opened');
    expect(host.textContent).not.toContain('ECONNRESET');
  });

  it('asks before reloading when someone saves while an edit is waiting', async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
    const props = {
      sessionId: 's1',
      source: { path: PATH },
      canvasApi: api as unknown as CanvasNativeApi,
      saveDelayMs: 1000,
      slotData: () => [],
      openTransientTab,
    } as unknown as CanvasBoardProps;
    await act(async () => root.render(createElement(CanvasBoard, props)));
    await settle();
    await openCard('Checkout');
    await click('Remove connection to Payment');
    await act(async () => canvasNativeChangedChannel.apply('s1', { path: PATH, sha256: 'theirs' }));
    await settle();
    expect(host.textContent).toContain('Po paused saving so nothing is overwritten.');
    expect(api.read).toHaveBeenCalledTimes(1);
    await click('Open file');
    expect(host.textContent).toContain('Author is not installed on this computer.');
  });

  it('asks Po about a card: saves the thread first, then sends it to the session', async () => {
    const sendSessionFrame = vi.fn();
    await mount({ sendSessionFrame });
    await openCard('Checkout');
    await click('Add comment');
    await type(host.querySelector('textarea[aria-label="New comment"]') as HTMLTextAreaElement, 'Tighten the copy');
    await click('Ask Po');
    expect(lastWritten().comments).toEqual([
      expect.objectContaining({ anchor: { kind: 'node', nodeId: 'cart' }, status: 'asked' }),
    ]);
    expect(api.write.mock.invocationCallOrder[0]).toBeLessThan(sendSessionFrame.mock.invocationCallOrder[0] ?? 0);
    expect(sendSessionFrame).toHaveBeenCalledWith('s1', {
      type: 'prompt',
      message: expect.stringContaining('Person: Tighten the copy'),
    });
    expect(host.textContent).toContain('Waiting on Po.');
    expect(button('Threads (1)')).toBeTruthy();
    await click('Add note');
    await type(host.querySelector('textarea[aria-label="Note for Po"]') as HTMLTextAreaElement, 'Keep it short');
    await click('Add note');
    expect(lastWritten().comments?.[0]?.messages.map((message) => message.body)).toEqual([
      'Tighten the copy',
      'Keep it short',
    ]);
  });

  it('saves, resolves, reopens, and deletes a card thread', async () => {
    await mount();
    await openCard('Checkout');
    await click('Add comment');
    await type(host.querySelector('textarea[aria-label="New comment"]') as HTMLTextAreaElement, 'Tighten the copy');
    await click('Save');
    expect(lastWritten().comments).toEqual([expect.objectContaining({ status: 'open' })]);
    await type(host.querySelector('textarea[aria-label="Reply"]') as HTMLTextAreaElement, 'And the title');
    await click('Add reply');
    expect(lastWritten().comments?.[0]?.messages).toHaveLength(2);
    await click('Resolve');
    expect(lastWritten().comments?.[0]?.status).toBe('resolved');
    expect(host.textContent).toContain('No open comments.');
    await click('Close details');
    await click('Threads');
    expect(host.textContent).toContain('No open threads');
    await click('Resolved');
    await openCard('On Checkout');
    await click('Reopen');
    expect(lastWritten().comments?.[0]?.status).toBe('open');
    await click('Resolve');
    await openCard('On Checkout');
    await click('Delete');
    expect(host.textContent).toContain('Delete this thread?');
    await click('Delete');
    expect(lastWritten().comments).toEqual([]);
    expect(host.textContent).toContain('No resolved threads');
  });

  it('keeps an asked thread open and unsent when its save fails', async () => {
    api.write.mockRejectedValueOnce(new Error('Disk full'));
    const sendSessionFrame = vi.fn();
    await mount({ sendSessionFrame });
    await openCard('Checkout');
    await click('Add comment');
    await type(host.querySelector('textarea[aria-label="New comment"]') as HTMLTextAreaElement, 'Tighten the copy');
    await click('Ask Po');
    await settle();
    expect(sendSessionFrame).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Po could not save this comment. Try again.');
    // The retry save keeps the thread, back to open so nothing claims Po has it.
    expect(lastWritten().comments?.map((comment) => comment.status)).toEqual(['open']);
  });

  it('enforces read-only mode on temporary boards on native even when the server reports writable: true', async () => {
    api.read.mockResolvedValueOnce({
      document: {
        version: 1,
        title: 'Scratch Journey',
        nodes: [
          {
            id: 'a',
            type: 'artifact',
            position: { x: 0, y: 0 },
            label: 'Temp Card',
            ref: { path: 'temporary:shot.png' },
          },
        ],
        edges: [],
      },
      sha256: 'tmp-sha',
      writable: true,
    });
    api.previews.mockResolvedValueOnce({
      a: { kind: 'image', src: { scope: 'temporary', path: 'shot.png' }, mimeType: 'image/png' },
    });
    api.media.mockResolvedValueOnce('data:image/png;base64,AQI=');
    const fileTabFor = vi.fn(() => ({ id: 'temp-file' }));
    const renderMediaPreview = vi.fn();
    fileReads.source.mockResolvedValue({ size: 2 });
    fileReads.bytes.mockResolvedValue({ bytes: new Uint8Array([1, 2]), mimeType: 'image/png' });
    await mount({
      source: { path: 'temporary:ux-journey.canvas.json', hasUnsavedChanges: false },
      fileTabFor,
      renderMediaPreview,
    });
    expect(host.querySelector('[aria-label="+ Add card"]')).toBeNull();
    expect(host.querySelector('[aria-label="Edit board title"]')).toBeNull();
    expect(button('Arrange').disabled).toBe(true);
    expect(button('Comment').disabled).toBe(true);
    await click('Fit board');
    await openCard('Temp Card');
    expect(host.querySelector('input[aria-label="Label for Temp Card"]')).toBeNull();
    expect(host.textContent).not.toMatch(/Card size|Remove from board/u);
    await click('Inspect preview');
    expect(renderMediaPreview).toHaveBeenCalledWith(expect.objectContaining({ path: 'temporary:shot.png' }));
    await click('Open file');
    expect(fileTabFor).toHaveBeenCalledWith('temporary:shot.png');
    expect(openTransientTab).toHaveBeenCalledWith({ id: 'temp-file' });
    await click('Close details');
    await click('Threads');
    expect(host.textContent).toContain('No open threads');
    await click('Sequences');
    expect(host.textContent).toContain('No sequences yet');
    expect(host.querySelector('[aria-label="Add comment"]')).toBeNull();
    expect(api.write).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('isolates a trimmed temporary image (404) beside a readable workspace image of the same name and shows distinct 403/503/offline copy', async () => {
    api.read.mockResolvedValueOnce({
      document: {
        version: 1,
        title: 'Mixed Scopes',
        nodes: [
          { id: 'ws', type: 'artifact', position: { x: 0, y: 0 }, label: 'WS Diagram', ref: { path: 'diagram.png' } },
          {
            id: 'tmp404',
            type: 'artifact',
            position: { x: 300, y: 0 },
            label: 'Temp 404',
            ref: { path: 'temporary:diagram.png' },
          },
          {
            id: 'tmp403',
            type: 'artifact',
            position: { x: 600, y: 0 },
            label: 'Temp 403',
            ref: { path: 'temporary:denied.png' },
          },
          {
            id: 'tmp503',
            type: 'artifact',
            position: { x: 900, y: 0 },
            label: 'Temp 503',
            ref: { path: 'temporary:nohost.png' },
          },
        ],
        edges: [],
      },
      sha256: 'mix-sha',
      writable: true,
    });
    api.previews.mockResolvedValueOnce({
      ws: { kind: 'image', src: { scope: 'workspace', path: 'diagram.png' }, mimeType: 'image/png' },
      tmp404: { kind: 'image', src: { scope: 'temporary', path: 'diagram.png' }, mimeType: 'image/png' },
      tmp403: { kind: 'image', src: { scope: 'temporary', path: 'denied.png' }, mimeType: 'image/png' },
      tmp503: { kind: 'image', src: { scope: 'temporary', path: 'nohost.png' }, mimeType: 'image/png' },
    });
    api.media.mockImplementation(async (src: { scope: string; path: string }) => {
      if (src.scope === 'workspace' && src.path === 'diagram.png') return 'data:image/png;base64,WS';
      if (src.scope === 'temporary' && src.path === 'diagram.png')
        throw new CanvasNativeApiError({ message: 'Gone', status: 404 });
      if (src.scope === 'temporary' && src.path === 'denied.png')
        throw new CanvasNativeApiError({ message: 'Denied', status: 403 });
      throw new CanvasNativeApiError({ message: 'No temp', status: 503 });
    });
    await mount();
    await settle();
    expect(host.querySelector('img[src="data:image/png;base64,WS"]')).toBeTruthy();
    await openCard('Temp 404');
    expect(host.textContent).toContain('Temporary file is no longer available.');
    await click('Close details');
    await openCard('Temp 403');
    expect(host.textContent).toContain('Temporary file cannot be read.');
    await click('Close details');
    await openCard('Temp 503');
    expect(host.textContent).toContain('Temporary files are not available on this host.');
  });
});

describe('preview batching', () => {
  it('asks for at most 50 node previews per call', async () => {
    const previews = vi.fn(async (_path: string, ids: readonly string[]) =>
      Object.fromEntries(ids.map((id) => [id, { kind: 'unavailable', reason: id }])),
    );
    const ids = Array.from({ length: 120 }, (_, index) => `n${index}`);
    const merged = await nativePreviewsInBatches({ previews } as unknown as CanvasNativeApi, PATH, ids);
    expect(previews.mock.calls.map((call) => call[1].length)).toEqual([50, 50, 20]);
    expect(Object.keys(merged)).toHaveLength(120);
  });
});
