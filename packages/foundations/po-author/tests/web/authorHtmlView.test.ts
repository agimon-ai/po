import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthorHtmlView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorHtmlView';
import type { AuthorDisplayedRegion } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import * as workspace from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorWorkspaceStore';

const hooks = vi.hoisted(() => ({
  refs: [] as unknown[],
  states: [] as unknown[],
  setters: [] as ReturnType<typeof vi.fn>[],
  cleanups: [] as (() => void)[],
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useState: (initial: unknown) => {
    const setter = vi.fn();
    hooks.setters.push(setter);
    return [hooks.states.length ? hooks.states.shift() : initial, setter];
  },
  useRef: (current: unknown) => ({ current: hooks.refs.length ? hooks.refs.shift() : current }),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
}));

type Pointer = {
  clientX: number;
  clientY: number;
  button: number;
  pointerId: number;
  preventDefault: () => void;
  currentTarget: { getBoundingClientRect: () => DOMRect; setPointerCapture: (id: number) => void };
};
type Props = {
  children?: ReactNode;
  'data-testid'?: string;
  'data-author-region'?: number;
  'data-author-point'?: number;
  sandbox?: string;
  srcDoc?: string;
  style?: Record<string, string | undefined>;
  onPointerDown?: (event: Pointer) => void;
  onPointerMove?: (event: Pointer) => void;
  onPointerUp?: (event: Pointer) => void;
  onPointerCancel?: () => void;
};
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Props>(node)) return [];
  // Function components (Pin, Stroke) are expanded so their markup is inspectable.
  if (typeof node.type === 'function') return [node, ...nodes((node.type as (props: Props) => ReactNode)(node.props))];
  return [node, ...nodes(node.props.children)];
}
const byTestId = (tree: ReactElement<Props>[], id: string) => tree.find((node) => node.props['data-testid'] === id);

const bounds = { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 } as DOMRect;
const pointer = (x: number, y: number): Pointer => ({
  clientX: x,
  clientY: y,
  button: 0,
  pointerId: 1,
  preventDefault: vi.fn(),
  currentTarget: { getBoundingClientRect: () => bounds, setPointerCapture: vi.fn() },
});
const view = { scrollX: 0, scrollY: 200, width: 800, height: 400 };
const base = { documentPath: 'deck.html', revision: 0, comment: 'Edit', createdAt: 1 };
const displayed: AuthorDisplayedRegion[] = [
  {
    ordinal: 1,
    region: {
      ...base,
      id: 'rect',
      anchor: { kind: 'html-rect', rect: { x: 0.1, y: 0.5, width: 0.2, height: 0.25 } },
      viewport: { width: 800, height: 400, scrollX: 0, scrollY: 0 },
    },
  },
  {
    ordinal: 2,
    region: {
      ...base,
      id: 'point',
      anchor: { kind: 'html-point', point: { x: 0.5, y: 0.5 } },
      viewport: { width: 800, height: 400, scrollY: 200 },
    },
  },
  {
    ordinal: 3,
    region: {
      ...base,
      id: 'stroke',
      mode: 'region',
      stroke: [
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.2 },
      ],
      anchor: { kind: 'html-rect', rect: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 } },
      viewport: { width: 800, height: 400, scrollX: 0, scrollY: 200 },
    },
  },
  {
    ordinal: 4,
    region: {
      ...base,
      id: 'other',
      anchor: { kind: 'text-range', startOffset: 0, endOffset: 1, startLine: 1, endLine: 1 },
      viewport: { width: 800, height: 400 },
    },
  },
];

function stubWindow() {
  const listeners: ((event: { source: unknown; data: unknown }) => void)[] = [];
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: (typeof listeners)[number]) => listeners.push(listener),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('no', { status: 404 })),
  );
  return listeners;
}

function render(states: unknown[], refs: unknown[], activeTool: 'select' | 'mark' | 'comment' | 'draw' = 'mark') {
  hooks.states = states;
  hooks.refs = refs;
  const document = workspace.putAuthorDocument('s', { path: 'deck.html', kind: 'html', content: '<h1>Hi</h1>' });
  return {
    document,
    tree: nodes(AuthorHtmlView({ sessionId: 's', document, activeTool, displayedRegions: displayed })),
  };
}

afterEach(() => {
  for (const cleanup of hooks.cleanups.splice(0)) cleanup();
  hooks.states = [];
  hooks.refs = [];
  hooks.setters = [];
  workspace.authorWorkspace.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Author rendered HTML view', () => {
  it('renders the page in a script-only sandbox and keeps saved marks on the page as it scrolls', () => {
    stubWindow();
    const page = { html: '<h1>Hi</h1>', missing: ['deck/gone.png'] };
    const { tree } = render(
      [
        page,
        undefined,
        view,
        { rect: { x: 0, y: 0, width: 0.5, height: 0.5 } },
        [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      ],
      [],
    );
    const frame = byTestId(tree, 'author-html-frame');
    expect(frame?.props.sandbox).toBe('allow-scripts');
    expect(frame?.props.srcDoc).toBe(page.html);
    expect(byTestId(tree, 'author-html-overlay')?.props.style?.pointerEvents).toBe('auto');
    expect(byTestId(tree, 'author-html-selection')).toBeDefined();
    expect(byTestId(tree, 'author-html-stroke-selection')).toBeDefined();
    // Captured at scroll 0, now scrolled 200px (half the frame): the mark moves up by 50%.
    const rect = tree.find((node) => node.props['data-author-region'] === 1);
    expect(rect?.props.style).toMatchObject({ left: '10%', top: '0%', width: '20%', height: '25%' });
    const point = tree.find((node) => node.props['data-author-point'] === 2);
    expect(point?.props.style).toMatchObject({ left: '50%', top: '50%' });
    expect(byTestId(tree, 'author-html-stroke')).toBeDefined();
    expect(tree.some((node) => node.props['data-author-region'] === 4)).toBe(false);
    expect(JSON.stringify(tree.at(-1)?.props.children)).toContain('deck/gone.png');
  });

  it('shows loading, then a refusal, and leaves the page interactive outside annotation tools', () => {
    stubWindow();
    let { tree } = render([], [], 'select');
    expect(JSON.stringify(tree.map((node) => node.props.children))).toContain('Loading page...');
    expect(byTestId(tree, 'author-html-overlay')?.props.style?.pointerEvents).toBe('none');
    ({ tree } = render([undefined, 'Workspace is unavailable'], []));
    expect(JSON.stringify(tree.map((node) => node.props.children))).toContain('Page unavailable.');
    expect(JSON.stringify(tree.map((node) => node.props.children))).toContain('Workspace is unavailable');
  });

  it('turns a drawn region into a candidate naming the element the page reports', async () => {
    const listeners = stubWindow();
    const contentWindow = {
      postMessage: vi.fn((request: { id: number }) => {
        for (const listener of listeners) {
          listener({ source: {}, data: { type: 'po-author-html:view', ...view } });
          listener({
            source: contentWindow,
            data: {
              type: 'po-author-html:inspected',
              id: request.id,
              view,
              element: { selector: 'section > h1', tag: 'h1' },
              quote: 'Domains',
              image: 'data:image/png;base64,iVBORw0KGgo=',
            },
          });
        }
      }),
    };
    const candidate = vi.spyOn(workspace, 'setAuthorRegionCandidate');
    const { tree, document } = render([{ html: '<h1>Hi</h1>', missing: [] }], [{ contentWindow }]);
    workspace.focusAuthorDocument('s', document.path);
    const overlay = byTestId(tree, 'author-html-overlay')!;
    overlay.props.onPointerDown?.(pointer(80, 40));
    overlay.props.onPointerMove?.(pointer(240, 140));
    overlay.props.onPointerUp?.(pointer(400, 200));
    await vi.waitFor(() => expect(candidate).toHaveBeenCalled());
    expect(contentWindow.postMessage).toHaveBeenCalledWith(
      { type: 'po-author-html:inspect', id: 1, rect: { x: 80, y: 40, width: 320, height: 160 } },
      '*',
    );
    const [, , value] = candidate.mock.calls[0]!;
    expect(value).toMatchObject({
      mode: 'region',
      anchor: {
        kind: 'html-rect',
        rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 },
        element: { selector: 'section > h1', tag: 'h1' },
      },
      quote: 'Domains',
      viewport: view,
    });
    expect(value?.evidence?.type).toBe('image/png');
  });

  it('places a comment pin even when the page does not answer', async () => {
    vi.useFakeTimers();
    stubWindow();
    const candidate = vi.spyOn(workspace, 'setAuthorRegionCandidate');
    const { tree, document } = render(
      [{ html: '<h1>Hi</h1>', missing: [] }],
      [{ contentWindow: { postMessage: vi.fn() } }],
      'comment',
    );
    workspace.focusAuthorDocument('s', document.path);
    const overlay = byTestId(tree, 'author-html-overlay')!;
    overlay.props.onPointerDown?.(pointer(400, 200));
    overlay.props.onPointerUp?.(pointer(400, 200));
    await vi.advanceTimersByTimeAsync(4000);
    vi.useRealTimers();
    expect(candidate.mock.calls[0]?.[2]).toMatchObject({
      mode: 'point',
      anchor: { kind: 'html-point', point: { x: 0.5, y: 0.5 } },
      viewport: { scrollX: 0, scrollY: 0, width: 800, height: 400 },
    });
    expect(candidate.mock.calls[0]?.[2]).not.toHaveProperty('evidence');
  });

  it('records a drawn stroke and drops a cancelled gesture', async () => {
    stubWindow();
    const candidate = vi.spyOn(workspace, 'setAuthorRegionCandidate');
    const { tree, document } = render([{ html: '<h1>Hi</h1>', missing: [] }], [{ contentWindow: null }], 'draw');
    workspace.focusAuthorDocument('s', document.path);
    const overlay = byTestId(tree, 'author-html-overlay')!;
    overlay.props.onPointerDown?.(pointer(80, 40));
    overlay.props.onPointerMove?.(pointer(160, 120));
    overlay.props.onPointerUp?.(pointer(240, 200));
    await vi.waitFor(() => expect(candidate).toHaveBeenCalled());
    expect(candidate.mock.calls[0]?.[2]?.stroke?.length).toBe(3);
    overlay.props.onPointerDown?.(pointer(80, 40));
    overlay.props.onPointerCancel?.();
    overlay.props.onPointerUp?.(pointer(240, 200));
    expect(candidate).toHaveBeenCalledTimes(1);
  });
});
