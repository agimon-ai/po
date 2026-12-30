import { isValidElement, type ReactNode, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthorFormattingSheet } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorFormattingSheet';
import { AuthorMediaView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorMediaView';
import { AuthorTextView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorTextView';
import {
  authorGrid,
  resolveAuthorGridCell,
  resolveAuthorGridNativeAnchor,
  updateAuthorGridGeometry,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorGrid';
import { authorMarkdownFormat } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownText';
import type { AuthorDisplayedRegion } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';
const hooks = vi.hoisted(() => ({
  refs: [] as unknown[],
  boxes: [] as { current: unknown }[],
  states: [] as unknown[],
  setters: [] as ReturnType<typeof vi.fn>[],
  cleanups: [] as (() => void)[],
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (initial: unknown) => {
    const setter = vi.fn();
    hooks.setters.push(setter);
    return [hooks.states.length ? hooks.states.shift() : initial, setter];
  },
  useRef: (current: unknown) => {
    const ref = { current: hooks.refs.length ? hooks.refs.shift() : current };
    hooks.boxes.push(ref);
    return ref;
  },
  useCallback: <T>(callback: T) => callback,
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useLayoutEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
}));
type Range = { from: number; to: number; text: string; startLine: number; endLine: number };
type Pointer = {
  target: unknown;
  clientX: number;
  clientY: number;
  button: number;
  pointerId: number;
  pointerType?: string;
  preventDefault: () => void;
  currentTarget: { setPointerCapture: (id: number) => void };
};
type Props = {
  children?: ReactNode;
  'data-testid'?: string;
  'aria-label'?: string;
  onClick?: () => void;
  disabled?: boolean;
  onPointerDown?: () => void;
  'data-author-point'?: number;
  onChange?: (value: string) => void;
  onSelect?: (range: Range) => void;
  onPointerMove?: (event: Pointer) => void;
  onPointerDownCapture?: (event: Pointer) => void;
  onPointerUp?: (event: Pointer) => void;
  onPointerCancel?: (event: Pointer) => void;
  onLostPointerCapture?: () => void;
  className?: string;
  style?: { touchAction?: string };
  value?: string;
  text?: string;
};
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...nodes(node.props.children)];
}
const bounds = { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 };
function setup(kind: 'text' | 'image' | 'pdf' | 'video' | 'opaque' = 'text') {
  const document = workspace.putAuthorDocument('s', { path: 'doc', kind, sourceSha256: 'sha' });
  workspace.focusAuthorDocument('s', 'doc');
  const geometry = updateAuthorGridGeometry('s', {
    documentPath: 'doc',
    revision: 0,
    sourceSha256: 'sha',
    viewport: { width: 800, height: 400 },
  });
  return { document, cell: resolveAuthorGridCell('s', 'A1', geometry.geometryToken) };
}
const range: Range = { from: 0, to: 3, text: 'abc', startLine: 1, endLine: 1 };
const displayed: AuthorDisplayedRegion[] = [
  {
    ordinal: 2,
    region: {
      id: 'r',
      documentPath: 'doc',
      revision: 0,
      comment: 'Edit',
      anchor: { kind: 'text-range', startOffset: 0, endOffset: 3, startLine: 1, endLine: 1 },
      viewport: { width: 800, height: 400 },
      createdAt: 1,
    },
  },
];
afterEach(() => {
  hooks.cleanups.splice(0).forEach((cleanup) => cleanup());
  hooks.refs = [];
  hooks.boxes = [];
  hooks.setters = [];
  workspace.authorWorkspace.reset();
  authorGrid.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Author text selection integration', () => {
  it('maps visible text grid cells and editor selection to current native anchors', () => {
    const { document, cell } = setup();
    const controller = { resolveViewportRegion: vi.fn(() => range), setMarkedRanges: vi.fn() };
    hooks.refs = [{ getBoundingClientRect: () => bounds }, controller];
    const controls = nodes(
      AuthorTextView({
        sessionId: 's',
        document,
        preview: false,
        activeTool: 'mark',
        displayedRegions: [
          ...displayed,
          {
            ordinal: 3,
            region: { ...displayed[0]!.region, anchor: { kind: 'cell', fragmentId: 'f', location: 'A1' } },
          },
        ],
      }),
    );
    expect(resolveAuthorGridNativeAnchor('s', cell)).toMatchObject({
      quote: 'abc',
      anchor: { kind: 'text-range', startOffset: 0, endOffset: 3 },
    });
    expect(controller.resolveViewportRegion).toHaveBeenCalledWith({ left: 0, top: 0, right: 100, bottom: 50 });
    expect(controller.setMarkedRanges).toHaveBeenCalledWith([{ from: 0, to: 3, label: '2' }]);
    const editor = controls.find((node) => node.props['data-testid'] === 'author-editor')!;
    expect(editor.props.value).toBe('');
    editor.props.onSelect!(range);
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toMatchObject({
      quote: 'abc',
      viewport: { width: 800, height: 400 },
    });
    editor.props.onChange!('new');
    expect(workspace.authorDocument('s', 'doc')?.content).toBe('new');
  });
  it('formats the selected Markdown source from the toolbar above the editor', () => {
    const document = workspace.putAuthorDocument('s', { path: 'doc.md', kind: 'markdown', content: 'abc def' });
    const controller = {
      resolveViewportRegion: vi.fn(),
      setMarkedRanges: vi.fn(),
      applyEdits: vi.fn(),
      revealAndSelect: vi.fn(),
      focus: vi.fn(),
    };
    hooks.refs = [{ getBoundingClientRect: () => bounds }, controller, null, { from: 4, to: 7 }];
    const controls = nodes(AuthorTextView({ sessionId: 's', document, preview: false, displayedRegions: [] }));
    expect(controls.some((node) => node.props['data-testid'] === 'author-format-toolbar')).toBe(true);
    // Plain Select edits the source, so a selection never becomes a note candidate.
    controls.find((node) => node.props['data-testid'] === 'author-editor')!.props.onSelect!({
      from: 4,
      to: 7,
      text: 'def',
      startLine: 1,
      endLine: 1,
    });
    expect(workspace.authorDocumentAnnotations('s', 'doc.md').candidate).toBeUndefined();
    (
      controls.find((node) => (node.props as { 'aria-label'?: string })['aria-label'] === 'Bold')!.props as {
        onClick: () => void;
      }
    ).onClick();
    expect(controller.applyEdits).toHaveBeenCalledWith([{ from: 4, to: 7, insert: '**def**' }]);
    expect(controller.revealAndSelect).toHaveBeenCalledWith({ from: 6, to: 9 });
    expect(
      nodes(AuthorTextView({ sessionId: 's', document, preview: true, displayedRegions: [] })).some(
        (node) => node.props['data-testid'] === 'author-format-toolbar',
      ),
    ).toBe(false);
  });
  it.each(['bold', 'heading', 'link', 'list', 'cancel', 'stale', 'session'] as const)(
    'keeps the saved selection through a formatting sheet %s',
    (mode) => {
      const document = workspace.putAuthorDocument('s', { path: 'doc.md', kind: 'markdown', content: 'abc def' });
      const controller = {
        resolveViewportRegion: vi.fn(),
        setMarkedRanges: vi.fn(),
        applyEdits: vi.fn(),
        revealAndSelect: vi.fn(),
        focus: vi.fn(),
      };
      hooks.refs = [{ getBoundingClientRect: () => bounds }, controller, null, { from: 4, to: 7 }];
      const controls = nodes(AuthorTextView({ sessionId: 's', document, preview: false, displayedRegions: [] }));
      const trigger = controls.find((node) => node.props['aria-label'] === 'Formatting')!;
      const sheet = controls.find((node) => node.type === AuthorFormattingSheet)!.props as unknown as Parameters<
        typeof AuthorFormattingSheet
      >[0];
      trigger.props.onPointerDown!();
      controls.find((node) => node.props['data-testid'] === 'author-editor')!.props.onSelect!({
        from: 0,
        to: 0,
        text: '',
        startLine: 1,
        endLine: 1,
      });
      trigger.props.onClick!();
      if (mode === 'stale') workspace.reviseAuthorDocument('s', 'doc.md', 'rewritten elsewhere');
      if (mode === 'session') (hooks.boxes[4]!.current as { sessionId: string }).sessionId = 'foreign-session';
      if (mode !== 'cancel') sheet.onFormat(mode === 'stale' || mode === 'session' ? 'bold' : mode);
      const event = new Event('closeAutoFocus', { cancelable: true });
      sheet.onCloseAutoFocus!(event);
      expect(event.defaultPrevented).toBe(true);
      if (mode === 'session') {
        expect(controller.applyEdits).not.toHaveBeenCalled();
        expect(controller.focus).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'cancel' || mode === 'stale') {
        expect(controller.applyEdits).not.toHaveBeenCalled();
        if (mode === 'cancel')
          expect(controller.revealAndSelect).toHaveBeenCalledWith(expect.objectContaining({ from: 4, to: 7 }));
        else expect(hooks.setters[1]).toHaveBeenCalledWith('Text changed while formatting was open. Select it again.');
      } else {
        const edit = authorMarkdownFormat('abc def', 4, 7, mode);
        expect(controller.applyEdits).toHaveBeenCalledExactlyOnceWith([
          { from: edit.from, to: edit.to, insert: edit.insert },
        ]);
        expect(controller.revealAndSelect).toHaveBeenCalledWith(edit.select);
      }
      expect(controller.focus).toHaveBeenCalledOnce();
    },
  );
  it.each([false, true])('offers the four sheet options with disabled=%s', (disabled) => {
    const onFormat = vi.fn();
    const actions = nodes(AuthorFormattingSheet({ open: true, onOpenChange: vi.fn(), onFormat, disabled })).filter(
      (node) =>
        typeof node.props.children === 'string' && ['Bold', 'Heading', 'Link', 'List'].includes(node.props.children),
    );
    expect(actions.map((node) => node.props.children)).toEqual(['Bold', 'Heading', 'Link', 'List']);
    expect(actions.every((node) => node.props.disabled === disabled)).toBe(true);
    if (!disabled) {
      actions.forEach((node) => node.props.onClick!());
      expect(onFormat.mock.calls.map((call) => call[0])).toEqual(['bold', 'heading', 'link', 'list']);
    } else expect(onFormat).not.toHaveBeenCalled();
  });
  it.each(['loading', 'missing'] as const)('keeps formatting closed when the editor is %s', (mode) => {
    const document = workspace.putAuthorDocument('s', { path: 'doc.md', kind: 'markdown', content: 'abc def' });
    const controller = {
      resolveViewportRegion: vi.fn(),
      setMarkedRanges: vi.fn(),
      applyEdits: vi.fn(),
      revealAndSelect: vi.fn(),
      focus: vi.fn(),
    };
    hooks.refs = [null, mode === 'loading' ? null : controller, null, { from: 4, to: 7 }];
    const controls = nodes(
      AuthorTextView({
        sessionId: mode === 'missing' ? 'absent' : 's',
        document,
        preview: false,
        displayedRegions: [],
      }),
    );
    const trigger = controls.find((node) => node.props['aria-label'] === 'Formatting')!;
    trigger.props.onPointerDown!();
    trigger.props.onClick!();
    expect(hooks.setters[1]).toHaveBeenCalledWith('The editor is still loading. Try formatting again.');
    expect(hooks.setters[3]).not.toHaveBeenCalledWith(true);
    expect(controller.applyEdits).not.toHaveBeenCalled();
  });
  it('rejects preview, unavailable editors and collapsed ranges as mutation authority', () => {
    const { document, cell } = setup();
    for (const resolved of [null, { ...range, to: 0 }]) {
      hooks.refs = [null, { resolveViewportRegion: () => resolved, setMarkedRanges: vi.fn() }];
      nodes(AuthorTextView({ sessionId: 's', document, preview: false, displayedRegions: [] }));
      expect(() => resolveAuthorGridNativeAnchor('s', cell)).toThrow();
    }
    hooks.refs = [null, null];
    const controls = nodes(AuthorTextView({ sessionId: 's', document, preview: true, displayedRegions: [] }));
    expect(controls.some((node) => node.props.text === '')).toBe(true);
    expect(() => resolveAuthorGridNativeAnchor('s', cell)).toThrow();
    hooks.refs = [null, null];
    nodes(AuthorTextView({ sessionId: 's', document, preview: false, displayedRegions: [] }));
    expect(() => resolveAuthorGridNativeAnchor('s', cell)).toThrow();
  });
  it('ignores selection when its host, document or nonempty range is unavailable', () => {
    const { document } = setup();
    for (const host of [null, { getBoundingClientRect: () => bounds }]) {
      hooks.refs = [host, null];
      const editor = nodes(AuthorTextView({ sessionId: 's', document, preview: false, displayedRegions: [] })).find(
        (node) => node.props.onSelect,
      )!;
      editor.props.onSelect!({ ...range, to: 0 });
      expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
      if (!host) {
        editor.props.onSelect!(range);
        expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
      }
      workspace.dropAuthorSession('s');
      editor.props.onSelect!(range);
      expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    }
  });
});

class ImageElement {
  naturalWidth = 1600;
  naturalHeight = 800;
  getBoundingClientRect() {
    return bounds;
  }
}
class VideoElement {
  getBoundingClientRect() {
    return bounds;
  }
}
class CanvasElement {
  getBoundingClientRect() {
    return bounds;
  }
}
function mediaFixture(
  kind: 'image' | 'video' | 'pdf' | 'opaque' = 'image',
  options: {
    image?: ImageElement | null;
    video?: unknown;
    pdf?: unknown;
    blob?: Blob | null;
    context?: boolean;
    activeTool?: 'select' | 'mark' | 'comment' | 'draw' | 'pan';
    host?: { scrollLeft: number; scrollTop: number; getBoundingClientRect: () => typeof bounds };
    displayedRegions?: readonly AuthorDisplayedRegion[];
  } = {},
) {
  const { document, cell } = setup(kind);
  vi.stubGlobal('HTMLImageElement', ImageElement);
  vi.stubGlobal('HTMLVideoElement', VideoElement);
  vi.stubGlobal('HTMLCanvasElement', CanvasElement);
  const drawImage = vi.fn();
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => (options.context === false ? null : { drawImage }),
      toBlob: (callback: (blob: Blob | null) => void) =>
        callback(options.blob === undefined ? new Blob(['image']) : options.blob),
    }),
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:selection');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const image = options.image === undefined ? new ImageElement() : options.image;
  hooks.refs = [options.host ?? null, image, options.video ?? null, options.pdf ?? null, undefined];
  const root = AuthorMediaView({
    sessionId: 's',
    document,
    activeTool: options.activeTool ?? 'mark',
    displayedRegions: options.displayedRegions ?? displayed,
  }) as ReactElement<Props>;
  const pointer = (target: unknown, x: number, y: number): Pointer => ({
    target,
    clientX: x,
    clientY: y,
    button: 0,
    pointerId: 1,
    preventDefault: vi.fn(),
    currentTarget: { setPointerCapture: vi.fn() },
  });
  async function drag(target: unknown = image, end = { x: 400, y: 200 }) {
    root.props.onPointerDownCapture!(pointer(target, 0, 0));
    root.props.onPointerUp!(pointer(target, end.x, end.y));
    await Promise.resolve();
    await Promise.resolve();
  }
  return { root, image, cell, document, pointer, drag, drawImage };
}
describe('Author media selection integration', () => {
  it.each(['image', 'video'] as const)('renders the selected rectangle over %s', (kind) => {
    hooks.states = [
      1,
      undefined,
      undefined,
      { playing: false, currentTime: 0, duration: 3 },
      true,
      { path: 'doc', rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } },
      undefined,
      { source: undefined, url: 'blob:media' },
    ];
    const { root } = mediaFixture(kind);
    expect(nodes(root).some((node) => node.props['data-testid'] === 'author-media-selection')).toBe(true);
  });
  it('shows normalized drag feedback, pauses video, and clears cancelled selections', () => {
    const pause = vi.fn();
    const { root, pointer } = mediaFixture('video', { video: { pause } });
    const element = new VideoElement();
    root.props.onPointerDownCapture!(pointer(element, 0, 0));
    root.props.onPointerMove!(pointer(element, 400, 200));
    expect(pause).toHaveBeenCalledOnce();
    expect(hooks.setters.at(-3)).toHaveBeenLastCalledWith({
      path: 'doc',
      rect: { x: 0, y: 0, width: 0.5, height: 0.5 },
    });
    root.props.onPointerCancel!(pointer(element, 400, 200));
    expect(hooks.setters.at(-3)).toHaveBeenLastCalledWith(undefined);
  });
  it('creates and renders point annotations from Comment clicks', async () => {
    const pointRegion: AuthorDisplayedRegion = {
      ordinal: 1,
      region: {
        ...displayed[0]!.region,
        id: 'point',
        mode: 'point',
        anchor: { kind: 'image-point', point: { x: 0.25, y: 0.5 }, naturalWidth: 1600, naturalHeight: 800 },
      },
    };
    hooks.states = [
      1,
      undefined,
      undefined,
      { playing: false, currentTime: 0, duration: 3 },
      true,
      undefined,
      undefined,
      { source: undefined, url: 'blob:media' },
    ];
    const fixture = mediaFixture('image', { activeTool: 'comment', displayedRegions: [pointRegion] });
    await fixture.drag(fixture.image, { x: 200, y: 300 });

    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toMatchObject({
      mode: 'point',
      anchor: { kind: 'image-point', point: { x: 0.25, y: 0.75 } },
      thumbnailUrl: 'blob:selection',
    });
    expect(nodes(fixture.root).some((node) => node.props['data-author-point'] === 1)).toBe(true);
  });
  it('resolves image cells and captures source-normalized rectangles', async () => {
    const fixture = mediaFixture();
    expect(resolveAuthorGridNativeAnchor('s', fixture.cell)).toMatchObject({
      anchor: {
        kind: 'image-rect',
        rect: { x: 0, y: 0, width: 0.125, height: 0.125 },
        naturalWidth: 1600,
        naturalHeight: 800,
      },
    });
    await fixture.drag();
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toMatchObject({
      anchor: { kind: 'image-rect', rect: { x: 0, y: 0, width: 0.5, height: 0.5 } },
      thumbnailUrl: 'blob:selection',
    });
    expect(fixture.drawImage).toHaveBeenCalledWith(fixture.image, 0, 0, 1600, 800);
  });
  it('records freehand image feedback without making the stroke an authored region', async () => {
    const { root, image, pointer } = mediaFixture('image', { activeTool: 'draw' });
    root.props.onPointerDownCapture!(pointer(image, 80, 80));
    root.props.onPointerMove!(pointer(image, 160, 120));
    root.props.onPointerUp!(pointer(image, 240, 160));
    await Promise.resolve();
    await Promise.resolve();
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toMatchObject({
      mode: 'region',
      stroke: [
        { x: 0.1, y: 0.2 },
        { x: 0.2, y: 0.3 },
        { x: 0.3, y: 0.4 },
      ],
    });
  });
  it.each(['select', 'pan', 'mark', 'comment', 'draw'] as const)(
    'pinches in %s without creating feedback',
    (activeTool) => {
      const { root, image, pointer } = mediaFixture('image', { activeTool });
      root.props.onPointerDownCapture!(pointer(image, 0, 0));
      root.props.onPointerDownCapture!({ ...pointer(image, 100, 0), pointerId: 2 });
      root.props.onPointerMove!({ ...pointer(image, 200, 0), pointerId: 2 });
      expect(hooks.setters[0]).toHaveBeenCalledWith(2);
      root.props.onPointerMove!({ ...pointer(image, 1, 0), pointerId: 2 });
      expect(hooks.setters[0]).toHaveBeenLastCalledWith(0.25);
      root.props.onPointerUp!({ ...pointer(image, 200, 0), pointerId: 2 });
      root.props.onPointerUp!(pointer(image, 0, 0));
      expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    },
  );
  it('pans with one touch in Select without turning desktop Select into a pan tool', () => {
    const host = { scrollLeft: 40, scrollTop: 20, getBoundingClientRect: () => bounds };
    const { root, image, pointer } = mediaFixture('image', { activeTool: 'select', host });
    const down = { ...pointer(image, 30, 30), pointerType: 'touch' };
    root.props.onPointerDownCapture!(down);
    root.props.onPointerMove!({ ...down, clientX: 10, clientY: 15 });
    root.props.onPointerUp!({ ...down, clientX: 10, clientY: 15 });
    expect(host).toMatchObject({ scrollLeft: 60, scrollTop: 35 });
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    root.props.onPointerDownCapture!(pointer(image, 30, 30));
    root.props.onPointerMove!(pointer(image, 10, 15));
    expect(host).toMatchObject({ scrollLeft: 60, scrollTop: 35 });
  });
  it.each(['select', 'pan'] as const)('double-taps to reset only touch navigation in %s', (activeTool) => {
    const host = { scrollLeft: 100, scrollTop: 60, getBoundingClientRect: () => bounds };
    const { root, image, pointer } = mediaFixture('image', { activeTool, host });
    const event = { ...pointer(image, 30, 30), pointerType: 'touch' };
    const zoom = hooks.setters[0]!;
    zoom.mockClear();
    root.props.onPointerDownCapture!(event);
    root.props.onPointerUp!(event);
    expect(zoom).not.toHaveBeenCalled();
    root.props.onLostPointerCapture!();
    root.props.onPointerDownCapture!(event);
    root.props.onPointerUp!(event);
    expect(zoom).toHaveBeenCalledExactlyOnceWith(1);
    expect(host).toMatchObject({ scrollLeft: 0, scrollTop: 0 });
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
  });
  it.each(['drag', 'pinch', 'cancel', 'lost capture', 'late', 'held', 'distant'] as const)(
    'does not reset for taps separated by a %s',
    (interruption) => {
      const host = { scrollLeft: 100, scrollTop: 60, getBoundingClientRect: () => bounds };
      const { root, image, pointer } = mediaFixture('image', { activeTool: 'pan', host });
      const event = { ...pointer(image, 30, 30), pointerType: 'touch' };
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const zoom = hooks.setters[0]!;
      zoom.mockClear();
      root.props.onPointerDownCapture!(event);
      root.props.onPointerUp!(event);
      if (interruption === 'late') now += 1000;
      const second = interruption === 'distant' ? { ...event, clientX: 80 } : event;
      root.props.onPointerDownCapture!(second);
      if (interruption === 'drag') {
        root.props.onPointerMove!({ ...event, clientX: 80 });
        root.props.onPointerMove!(event);
      } else if (interruption === 'pinch') {
        root.props.onPointerDownCapture!({ ...event, pointerId: 2, clientX: 80 });
        root.props.onPointerUp!({ ...event, pointerId: 2, clientX: 80 });
      } else if (interruption === 'cancel') root.props.onPointerCancel!(event);
      else if (interruption === 'lost capture') root.props.onLostPointerCapture!();
      else if (interruption === 'held') now += 1000;
      root.props.onPointerUp!(second);
      expect(zoom).not.toHaveBeenCalled();
      expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    },
  );
  it.each(['pan', 'comment', 'mark', 'draw'] as const)(
    'does not reset for non-navigation taps in %s',
    async (activeTool) => {
      const host = { scrollLeft: 100, scrollTop: 60, getBoundingClientRect: () => bounds };
      const { root, image, pointer } = mediaFixture('image', { activeTool, host });
      const event = { ...pointer(image, 30, 30), pointerType: activeTool === 'pan' ? 'mouse' : 'touch' };
      const zoom = hooks.setters[0]!;
      zoom.mockClear();
      for (let tap = 0; tap < 2; tap++) {
        root.props.onPointerDownCapture!(event);
        root.props.onPointerUp!(event);
        await Promise.resolve();
        await Promise.resolve();
      }
      expect(zoom).not.toHaveBeenCalled();
      expect(host).toMatchObject({ scrollLeft: 100, scrollTop: 60 });
    },
  );
  it('does not resolve image coordinates before load or outside the rendered image', () => {
    for (const image of [
      null,
      Object.assign(new ImageElement(), { naturalWidth: 0 }),
      Object.assign(new ImageElement(), { naturalHeight: 0 }),
      Object.assign(new ImageElement(), { getBoundingClientRect: () => ({ ...bounds, left: 900 }) }),
      Object.assign(new ImageElement(), { getBoundingClientRect: () => ({ ...bounds, top: 900 }) }),
    ]) {
      const fixture = mediaFixture('image', { image });
      expect(() => resolveAuthorGridNativeAnchor('s', fixture.cell)).toThrow();
    }
  });
  it('ignores non-primary, non-media, cancelled and empty drags', async () => {
    const { root, image, pointer, drag } = mediaFixture();
    root.props.onPointerUp!(pointer(image, 400, 200));
    root.props.onPointerDownCapture!({ ...pointer(image, 0, 0), button: 1 });
    root.props.onPointerUp!(pointer(image, 400, 200));
    await drag({});
    await drag(image, { x: 0, y: 0 });
    root.props.onPointerDownCapture!(pointer(image, 0, 0));
    root.props.onPointerCancel!(pointer(image, 0, 0));
    root.props.onPointerUp!(pointer(image, 400, 200));
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    hooks.refs = [null, image, null, null, undefined];
    const select = AuthorMediaView({
      sessionId: 's',
      document: workspace.authorDocument('s', 'doc')!,
      activeTool: 'select',
      displayedRegions: [],
    }) as ReactElement<Props>;
    select.props.onPointerDownCapture!(pointer(image, 0, 0));
    expect(pointer(image, 0, 0).preventDefault).not.toHaveBeenCalled();
  });
  it('reports unloaded images, canvas failures and missing capture bytes', async () => {
    for (const options of [
      { image: Object.assign(new ImageElement(), { naturalWidth: 0 }) },
      { image: Object.assign(new ImageElement(), { naturalHeight: 0 }) },
      { context: false },
      { blob: null },
    ]) {
      const fixture = mediaFixture('image', options);
      await fixture.drag();
      expect(hooks.setters.at(-2)).toHaveBeenCalledWith(
        expect.stringMatching(/not ready|unavailable|Unable to capture/),
      );
    }
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
  });
  it('captures native video timestamps and PDF page numbers', async () => {
    const video = mediaFixture('video', {
      video: {
        pause: vi.fn(),
        getState: () => ({ currentTime: 12 }),
        isFrameReady: () => true,
        captureFrame: async () => ({ timeSeconds: 12, width: 1920, height: 1080, blob: new Blob(['frame']) }),
      },
    });
    await video.drag(new VideoElement());
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate?.anchor).toMatchObject({
      kind: 'video-time-rect',
      timeSeconds: 12,
      intrinsicWidth: 1920,
    });
    const pdf = mediaFixture('pdf', {
      pdf: { getState: () => ({ sourceWidth: 600, page: 2 }), capturePage: async () => new Blob(['page']) },
    });
    await pdf.drag(new CanvasElement());
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate?.anchor).toMatchObject({
      kind: 'pdf-page-rect',
      page: 2,
    });
    expect(() => resolveAuthorGridNativeAnchor('s', pdf.cell)).toThrow();
  });
  it('rejects unavailable native PDF/video controllers', async () => {
    const video = mediaFixture('video');
    await video.drag(new VideoElement());
    expect(hooks.setters.at(-2)).toHaveBeenCalledWith('Video frame is not ready.');
    const pdf = mediaFixture('pdf');
    await pdf.drag(new CanvasElement());
    expect(hooks.setters.at(-2)).toHaveBeenCalledWith('PDF page is not ready.');
    mediaFixture('opaque');
  });
  it('discards captures when focus moves before or during asynchronous capture', async () => {
    let fixture = mediaFixture();
    workspace.focusAuthorDocument('s', 'other');
    await fixture.drag();
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    fixture = mediaFixture();
    workspace.dropAuthorSession('s');
    await fixture.drag();
    expect(workspace.authorDocumentAnnotations('s', 'doc').candidate).toBeUndefined();
    fixture = mediaFixture();
    fixture.root.props.onPointerDownCapture!(fixture.pointer(fixture.image, 0, 0));
    fixture.root.props.onPointerUp!(fixture.pointer(fixture.image, 400, 200));
    workspace.focusAuthorDocument('s', 'other');
    await Promise.resolve();
    await Promise.resolve();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
